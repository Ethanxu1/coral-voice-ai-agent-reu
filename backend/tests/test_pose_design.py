"""Tests for the Pose Designer (services/pose_design.py, /pose-design/*)."""

from __future__ import annotations

import json

import mujoco
import numpy as np
import pytest
from fastapi.testclient import TestClient

from app.collision.collision_checker import CollisionChecker
from app.main import create_app
from app.robot.hardware_angle_utils import hardware_units_to_rad
from app.robot.servo_config import STAND_PULSE
from app.services import pose_design
from app.services.pose_design import CONTROLS, Change, apply_changes, merge_changes
from app.state import state

ARM_STAND = {j: p for j, p in STAND_PULSE.items() if "_sho_" in j or "_el_" in j}


def _arm_points(checker: CollisionChecker, pulses: dict[str, int], side: str):
    """World positions of the hand and shoulder for a pose (x forward, y left, z up)."""
    checker.render_pose({j: hardware_units_to_rad(p, j) for j, p in pulses.items()})
    body = lambda name: checker.data.xpos[mujoco.mj_name2id(checker.model, mujoco.mjtObj.mjOBJ_BODY, name)].copy()  # noqa: E731
    return body(f"{side}_gripper_link"), body(f"{side}_sho_pitch_link")


@pytest.mark.parametrize("name", list(CONTROLS))
def test_each_control_moves_the_arm_the_way_it_says(name):
    """The LLM is told what positive means for each control; the sim must agree."""
    checker = CollisionChecker()
    side = CONTROLS[name].joint[0]
    outward = 1 if side == "l" else -1  # the robot's left is +y
    hand0, shoulder = _arm_points(checker, ARM_STAND, side)
    hand, _ = _arm_points(checker, apply_changes(ARM_STAND, {name: -20 if "elbow" in name and side == "r" else 20}), side)
    moved = hand - hand0

    if name.endswith("arm_forward"):
        assert moved[0] > 0.01 and moved[2] > 0.01
    elif name.endswith("arm_out"):
        assert outward * moved[1] > 0.01
    elif name.endswith("elbow_bend"):
        # The right elbow servo is damaged and can't bend past the stand, so it
        # is checked straightening (negative): the hand moves away from the shoulder.
        bent = np.linalg.norm(hand - shoulder) < np.linalg.norm(hand0 - shoulder)
        assert bent == (side == "l")
    else:
        assert outward * moved[1] > 0.01


def test_changes_stay_inside_the_joint_safe_range():
    pulses = apply_changes(ARM_STAND, {"right_elbow_bend": 90})
    assert pulses["r_el_yaw"] == 850  # damaged servo: never past its stand


@pytest.mark.parametrize("name", list(CONTROLS))
def test_a_change_never_goes_past_where_the_sims_joint_stops(name):
    """The ghost draws a proposal's angles directly, but the sim's motors stop
    at each joint's mechanical range (ainex.xml). "Lift your arms higher" on
    arms near the stop used to show a ghost the robot could never reach, so
    saying yes left it where it was (2026-12-08)."""
    model = CollisionChecker().model
    joint = CONTROLS[name].joint
    lo, hi = model.jnt_range[mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_JOINT, joint)]
    for degrees in (-180, 180):
        rad = hardware_units_to_rad(apply_changes(ARM_STAND, {name: degrees})[joint], joint)
        assert lo - 1e-6 <= rad <= hi + 1e-6


def test_raising_arms_already_near_the_stop_proposes_only_what_is_left():
    """Arms raised to within a degree of the sim's stop (2.09 rad ~ pulse 232 /
    768): "a bit higher" (+10 deg) can only be the degree that's left."""
    high = {**ARM_STAND, "l_sho_pitch": 235, "r_sho_pitch": 765}
    left = pose_design.reachable_changes(high, {"left_arm_forward": 10, "right_arm_forward": 10})
    assert all(abs(d) <= 1 for d in left.values()), left


def test_merge_sums_a_control_named_twice_and_drops_no_ops():
    changes = [
        Change(control="left_arm_out", degrees=10),
        Change(control="left_arm_out", degrees=5),
        Change(control="right_arm_out", degrees=0.2),
    ]
    assert merge_changes(changes) == {"left_arm_out": 15}


# ── Routes ───────────────────────────────────────────────────────────────────


class _Message:
    def __init__(self, content: str) -> None:
        self.content = content


class _Response:
    def __init__(self, content: str) -> None:
        self.choices = [type("Choice", (), {"message": _Message(content)})()]


def _llm_answers(monkeypatch, content: str, seen: list | None = None) -> None:
    def create(*args, **kwargs):
        if seen is not None:
            seen.append(kwargs["messages"])
        return _Response(content)

    monkeypatch.setattr(pose_design.openai.chat.completions, "create", create)


@pytest.fixture
def client():
    with TestClient(create_app()) as c:
        state.simulator.reset_pose()
        yield c


@pytest.mark.db
def test_a_proposal_comes_back_as_a_pose_without_moving_the_robot(client, monkeypatch):
    seen: list = []
    _llm_answers(
        monkeypatch,
        json.dumps({
            "action": "propose",
            "reply": "I'll lift my right arm up by 10 degrees.",
            "changes": [{"control": "right_arm_forward", "degrees": 10}],
        }),
        seen,
    )
    before = state.simulator.get_all_joint_states()

    data = client.post("/pose-design/turn", json={
        "text": "lift your right arm up some more",
        "pulses": ARM_STAND,
        "proposal": {"right_arm_forward": 20},
        "history": [{"role": "assistant", "content": "I'll lift my right arm up by 20 degrees."}],
    }).json()

    assert data["action"] == "propose"
    assert data["changes"] == [{"control": "right_arm_forward", "label": "Right arm forward/up", "degrees": 10}]
    assert data["proposed_pulses"]["r_sho_pitch"] == STAND_PULSE["r_sho_pitch"] + 42
    assert state.simulator.get_all_joint_states() == before
    # The LLM saw the history and the waiting proposal.
    assert seen[0][1]["content"].startswith("I'll lift")
    assert "right_arm_forward +20" in seen[0][-1]["content"]


@pytest.mark.db
def test_a_proposal_shows_only_what_the_arms_can_really_do(client, monkeypatch):
    """The right elbow can't bend past its stand (damaged servo): a proposal
    asking for it lists only the change that will happen, and one asking only
    for it is no proposal at all."""
    both = [{"control": "right_elbow_bend", "degrees": 10}, {"control": "left_elbow_bend", "degrees": 10}]
    _llm_answers(monkeypatch, json.dumps({"action": "propose", "reply": "Bending!", "changes": both}))
    data = client.post("/pose-design/turn", json={"text": "bend your elbows", "pulses": ARM_STAND}).json()
    assert [c["control"] for c in data["changes"]] == ["left_elbow_bend"]

    _llm_answers(monkeypatch, json.dumps({"action": "propose", "reply": "Bending!", "changes": both[:1]}))
    data = client.post("/pose-design/turn", json={"text": "bend your right elbow", "pulses": ARM_STAND}).json()
    assert data["action"] == "chat"
    assert data["changes"] == [] and data["proposed_pulses"] is None


@pytest.mark.db
def test_an_unusable_llm_answer_asks_again_and_changes_nothing(client, monkeypatch):
    _llm_answers(monkeypatch, '{"action": "propose", "reply": "ok", "changes": [{"control": "left_leg", "degrees": 5}]}')

    data = client.post("/pose-design/turn", json={"text": "kick", "pulses": ARM_STAND}).json()

    assert data["action"] == "chat"
    assert data["proposed_pulses"] is None


@pytest.mark.db
def test_an_unknown_control_in_the_proposal_is_rejected(client):
    res = client.post("/pose-design/turn", json={"text": "yes", "pulses": ARM_STAND, "proposal": {"nose": 5}})
    assert res.status_code == 422


@pytest.mark.db
def test_preview_poses_the_ghost_without_touching_the_live_sim(client):
    targets = state.simulator.get_all_joint_states()
    live = np.frombuffer(state.simulator.get_geom_poses(), dtype=np.float32)

    raised = client.post("/pose-design/preview", json={"pulses": {"l_sho_pitch": 300}}).json()["poses"]

    assert len(raised) == len(live)
    # The left arm is raised in the ghost: some geom moved far more than the
    # live robot settles between two frames.
    assert np.abs(np.asarray(raised) - live).max() > 0.02
    assert state.simulator.get_all_joint_states() == targets
    assert state.simulator.get_actual_joint_positions(["l_sho_pitch"])["l_sho_pitch"] == pytest.approx(
        hardware_units_to_rad(STAND_PULSE["l_sho_pitch"], "l_sho_pitch"), abs=0.1
    )


@pytest.mark.parametrize("text", [
    "Save this pose!", "save it", "save", "Save my pose now.", "freeze", "Freeze!",
    "capture this", "keep this one", "remember that pose", "lock it in", "That's it, save!",
])
def test_save_command_is_recognised(text):
    assert pose_design.is_save_command(text)


@pytest.mark.parametrize("text", [
    "", "Thank you.", "keep moving", "hello coral", "look at my arms", "I'm going to raise my arm",
    "don't save this pose", "don't save it yet", "do not freeze",
])
def test_other_speech_is_not_a_save_command(text):
    assert not pose_design.is_save_command(text)


def test_save_command_route(client):
    assert client.post("/pose-design/save-command", json={"text": "save this pose"}).json() == {"save": True}
    assert client.post("/pose-design/save-command", json={"text": "keep going"}).json() == {"save": False}


# ── Wake word ("hey CORAL") for spoken turns ──────────────────────────────────


@pytest.mark.parametrize("text, rest", [
    ("Hey CORAL, lift your right arm higher.", "lift your right arm higher"),
    ("hi coral lift your arm", "lift your arm"),
    ("Hello, Coral! Yes.", "Yes"),
    ("Okay hey Carol, bend your left elbow", "bend your left elbow"),  # Whisper's usual mishearing
    ("Hey Corral, I'm done", "I'm done"),
    ("Hey coral.", ""),
])
def test_wake_word_is_found_and_stripped(text, rest):
    assert pose_design.strip_wake_word(text) == rest


@pytest.mark.parametrize("text", [
    "lift your right arm higher", "Thank you.", "hey", "I like coral reefs", "hey mom, look",
])
def test_speech_without_the_wake_word_is_not_for_coral(text):
    assert pose_design.strip_wake_word(text) is None


@pytest.mark.db
def test_asleep_speech_without_wake_word_is_ignored_without_asking_the_llm(client, monkeypatch):
    seen: list = []
    _llm_answers(monkeypatch, "{}", seen)
    data = client.post("/pose-design/turn", json={
        "text": "lift your right arm higher", "pulses": ARM_STAND, "needs_wake_word": True,
    }).json()
    assert data == {"action": "ignore", "reply": "", "changes": [], "proposed_pulses": None}
    assert seen == []


@pytest.mark.db
def test_wake_word_and_request_in_one_go_gets_the_llm_only_the_request(client, monkeypatch):
    seen: list = []
    _llm_answers(monkeypatch, json.dumps({"action": "chat", "reply": "Okay!", "changes": []}), seen)
    client.post("/pose-design/turn", json={
        "text": "Hey CORAL, lift your right arm higher", "pulses": ARM_STAND, "needs_wake_word": True,
    })
    assert seen[0][-1]["content"].endswith('Child said: "lift your right arm higher"')


@pytest.mark.parametrize("needs_wake_word", [True, False])
@pytest.mark.db
def test_wake_word_alone_wakes_coral_without_asking_the_llm(client, monkeypatch, needs_wake_word):
    seen: list = []
    _llm_answers(monkeypatch, "{}", seen)
    data = client.post("/pose-design/turn", json={
        "text": "Hey coral!", "pulses": ARM_STAND, "needs_wake_word": needs_wake_word,
    }).json()
    assert data == {"action": "wake", "reply": "", "changes": [], "proposed_pulses": None}
    assert seen == []


@pytest.mark.parametrize("text", ["lift your right arm higher", "Hey coral, lift your right arm higher"])
@pytest.mark.db
def test_awake_or_typed_turn_needs_no_wake_word(client, monkeypatch, text):
    seen: list = []
    _llm_answers(monkeypatch, json.dumps({"action": "chat", "reply": "Okay!", "changes": []}), seen)
    client.post("/pose-design/turn", json={"text": text, "pulses": ARM_STAND})
    assert seen[0][-1]["content"].endswith('Child said: "lift your right arm higher"')


def test_skeletons_are_the_poses_joint_points_and_leave_the_sim_alone(client):
    """Dance Game icons: one stick figure per pose, from the robot's own
    geometry (x forward, y the robot's left, z up), drawn standing at the
    origin whatever the live sim is doing."""
    targets = state.simulator.get_all_joint_states()
    arms_out = {"l_sho_roll": 513, "r_sho_roll": 487}

    data = client.post("/pose-design/skeletons", json={"poses": {"stand": {}, "t": arms_out}}).json()

    stand, t = data["skeletons"]["stand"], data["skeletons"]["t"]
    assert set(stand) == {
        "head", "l_shoulder", "r_shoulder", "l_elbow", "r_elbow", "l_hand", "r_hand",
        "l_hip", "r_hip", "l_knee", "r_knee", "l_ankle", "r_ankle",
    }
    assert stand["head"][2] > stand["l_shoulder"][2] > stand["l_hip"][2] > stand["l_ankle"][2]
    assert stand["l_hand"][1] > 0 > stand["r_hand"][1]
    # Arms out to the sides: the hands are much further apart, and higher.
    assert t["l_hand"][1] - t["r_hand"][1] > stand["l_hand"][1] - stand["r_hand"][1] + 0.1
    assert t["l_hand"][2] > stand["l_hand"][2] + 0.05
    assert t["l_ankle"] == pytest.approx(stand["l_ankle"])
    assert state.simulator.get_all_joint_states() == targets


def test_skeletons_cap_how_many_poses_one_call_asks_for(client):
    poses = {str(i): {} for i in range(101)}
    assert client.post("/pose-design/skeletons", json={"poses": poses}).status_code == 422

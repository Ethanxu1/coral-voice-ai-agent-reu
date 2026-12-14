"""Stick figures and 3D robot poses sent with a study session, so the study
portal (which has no simulator) can draw every pose in the timeline."""

from __future__ import annotations

import base64
import io
import json
import zipfile

import httpx
import pytest

from app.services import study_figures, study_upload
from app.services.study_log import StudyLog

@pytest.fixture(scope="module")
def sim():
    from app.simulator.mujoco_sim import AiNexSimulator

    return AiNexSimulator()


POSE_A = {"l_sho_pitch": 232, "r_sho_pitch": 768}
POSE_B = {"r_sho_pitch": 500, "l_sho_pitch": 600}
POSE_C = {"l_sho_pitch": 400, "r_sho_pitch": 600}


def fake_figure(pulses):
    return {"head": [0.0, 0.0, float(pulses["l_sho_pitch"])]}


PARTS = [{"mesh": "body_link", "rgba": [1, 1, 1, 1], "mesh_pos": [0, 0, 0], "mesh_quat": [1, 0, 0, 0], "joint": None}]


class FakeDrawer:
    """What the simulator does (study_figures.SimDrawer), without one."""

    def skeleton(self, pulses):
        return fake_figure(pulses)

    def parts(self):
        return PARTS

    def part_poses(self, pulses):
        return bytes(4 * 10)  # one part: 7 floats, + the 3-float centre of mass


fake_drawer = FakeDrawer()


def session_with_poses(store: StudyLog) -> str:
    session_id = store.start("G")["id"]
    store.record(session_id, [
        {"t": 1, "type": "convo.turn", "data": {"text": "higher", "pose_before": POSE_A, "proposed_pulses": POSE_B}},
        {"t": 2, "type": "dance.edit", "data": {"program": [], "moves": {"m1": {"name": "Wave", "pulses": POSE_C}}}},
        {"t": 3, "type": "convo.turn", "data": {"text": "again", "pose_before": dict(POSE_A)}},
    ])
    store.end(session_id)
    return session_id


def test_every_pose_in_the_events_is_found_once():
    events = [
        {"data": {"pose_before": POSE_A, "proposed_pulses": POSE_B, "changes": [{"control": "x", "degrees": 10}]}},
        {"data": {"moves": {"m1": {"pulses": POSE_C}}, "before": {"pulses": dict(POSE_A)}}},
        {"data": {"text": "no pose here", "landmarks": [[0.5, 0.5, 0.9]]}},
    ]
    keys = {study_figures.pose_key(p) for p in study_figures.poses_in(events)}
    assert keys == {study_figures.pose_key(p) for p in (POSE_A, POSE_B, POSE_C)}


def test_the_key_ignores_joint_order():
    # The portal's browser builds the same key: JSON with the joints sorted, no spaces.
    assert study_figures.pose_key(POSE_B) == '{"l_sho_pitch":600,"r_sho_pitch":500}'


def test_export_carries_a_figure_for_each_pose(tmp_path):
    store = StudyLog(tmp_path)
    session_id = session_with_poses(store)
    with zipfile.ZipFile(io.BytesIO(store.export_zip(session_id, drawer=fake_drawer))) as z:
        figures = json.loads(z.read("figures.json"))
    assert figures == {study_figures.pose_key(p): fake_figure(p) for p in (POSE_A, POSE_B, POSE_C)}
    with zipfile.ZipFile(io.BytesIO(store.export_zip(session_id))) as z:
        assert "figures.json" not in z.namelist()  # no simulator: no figures, export still works


def test_a_pose_the_simulator_cant_draw_is_left_out(tmp_path):
    class Blind(FakeDrawer):
        def skeleton(self, pulses):
            return None

    store = StudyLog(tmp_path)
    session_id = session_with_poses(store)
    with zipfile.ZipFile(io.BytesIO(store.export_zip(session_id, drawer=Blind()))) as z:
        assert json.loads(z.read("figures.json")) == {}


def test_export_carries_the_robot_in_3d_for_each_pose(tmp_path):
    store = StudyLog(tmp_path)
    session_id = session_with_poses(store)
    with zipfile.ZipFile(io.BytesIO(store.export_zip(session_id, drawer=fake_drawer))) as z:
        robot = json.loads(z.read("robot3d.json"))
    assert robot["parts"] == [{k: v for k, v in PARTS[0].items() if k != "joint"}]  # only what the portal draws with
    assert set(robot["poses"]) == {study_figures.pose_key(p) for p in (POSE_A, POSE_B, POSE_C)}
    assert base64.b64decode(robot["poses"][study_figures.pose_key(POSE_A)]) == bytes(40)


def test_the_upload_sends_the_figures(tmp_path):
    store = StudyLog(tmp_path)
    session_with_poses(store)
    sent = []

    def portal(request):
        sent.append(request.content)
        return httpx.Response(200, json={"ok": True})

    study_upload.upload_pending(store, "https://p/api/sessions", "t", transport=httpx.MockTransport(portal), drawer=fake_drawer)
    with zipfile.ZipFile(io.BytesIO(sent[0])) as z:
        assert len(json.loads(z.read("figures.json"))) == 3
        assert len(json.loads(z.read("robot3d.json"))["poses"]) == 3


def test_the_simulator_poses_the_robot_standing_in_the_same_place(sim):
    """Part positions for a pose: the stand keyframe with the pose's joints, wherever the live robot is."""
    drawer = study_figures.SimDrawer(sim)
    n = len(drawer.parts())
    down = drawer.part_poses({"l_sho_pitch": 835, "r_sho_pitch": 165})
    up = drawer.part_poses({"l_sho_pitch": 300, "r_sho_pitch": 700})
    assert len(down) == len(up) == (n * 7 + 3) * 4
    assert down != up
    sim.data.qpos[:3] += 0.5  # the live robot walked off
    assert drawer.part_poses({"l_sho_pitch": 835, "r_sho_pitch": 165}) == down

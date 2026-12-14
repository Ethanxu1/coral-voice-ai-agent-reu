"""MuJoCo simulator for AiNex humanoid robot."""

import threading
import time
from typing import Callable, Iterable

import mujoco
import mujoco.viewer
import numpy as np
from loguru import logger

from app.config import AINEX_MODEL_PATH
from app.validation import JOINT_LIMITS


class AiNexSimulator:
    """MuJoCo simulator wrapper for the AiNex humanoid robot.

    AiNex has 24 DOF: 6-DOF legs (×2), 5-DOF arms + gripper (×2), 2-DOF head.
    No torso joints — the body is a single rigid link.
    """

    # Short name → actuator name in the MuJoCo XML
    JOINT_NAMES = {
        # Head (2-DOF)
        "head_pan": "head_pan_act",
        "head_tilt": "head_tilt_act",
        # Left arm (5-DOF)
        "l_sho_pitch": "l_sho_pitch_act",
        "l_sho_roll": "l_sho_roll_act",
        "l_el_pitch": "l_el_pitch_act",
        "l_el_yaw": "l_el_yaw_act",
        "l_gripper": "l_gripper_act",
        # Right arm (5-DOF)
        "r_sho_pitch": "r_sho_pitch_act",
        "r_sho_roll": "r_sho_roll_act",
        "r_el_pitch": "r_el_pitch_act",
        "r_el_yaw": "r_el_yaw_act",
        "r_gripper": "r_gripper_act",
        # Left leg (6-DOF)
        "l_hip_yaw": "l_hip_yaw_act",
        "l_hip_roll": "l_hip_roll_act",
        "l_hip_pitch": "l_hip_pitch_act",
        "l_knee": "l_knee_act",
        "l_ank_pitch": "l_ank_pitch_act",
        "l_ank_roll": "l_ank_roll_act",
        # Right leg (6-DOF)
        "r_hip_yaw": "r_hip_yaw_act",
        "r_hip_roll": "r_hip_roll_act",
        "r_hip_pitch": "r_hip_pitch_act",
        "r_knee": "r_knee_act",
        "r_ank_pitch": "r_ank_pitch_act",
        "r_ank_roll": "r_ank_roll_act",
    }

    STEP_SIZE = 0.2

    # timestep 0.002 s × 5 steps = one 10 ms frame; the loop sleeps 10 ms per
    # frame, so physics runs at about real time.
    STEPS_PER_FRAME = 5

    # How far above its settled height to lift the floating base on reset, so the
    # robot drops and settles into a stable stand (re-stands after a fall).
    DROP_HEIGHT = 0.05

    def __init__(self, model_path: str | None = None):
        if model_path is None:
            model_path = str(AINEX_MODEL_PATH)

        logger.info(f"Loading MuJoCo model from: {model_path}")
        self.model = mujoco.MjModel.from_xml_path(model_path)
        self.data = mujoco.MjData(self.model)

        # Guards every mjData access (step, forward, sync, keyframe reset). The
        # MuJoCo solver stack is not thread-safe, so the physics thread, the
        # viewer sync, and command/reset paths must be mutually exclusive.
        self._lock = threading.Lock()
        # Scratch state for get_geom_poses(preview=...).
        self._preview_data = mujoco.MjData(self.model)

        self._apply_stand_keyframe()

        # Floating-base (free joint) slices of qpos/qvel, and its upright stand
        # pose, for holding the robot upright on the test pages.
        root_id = mujoco.mj_name2id(self.model, mujoco.mjtObj.mjOBJ_JOINT, "root")
        self._root_qpos = slice(int(self.model.jnt_qposadr[root_id]), int(self.model.jnt_qposadr[root_id]) + 7)
        self._root_qvel = slice(int(self.model.jnt_dofadr[root_id]), int(self.model.jnt_dofadr[root_id]) + 6)
        self._upright_base = self.data.qpos[self._root_qpos].copy()
        self.upright_pinned = False

        self._actuator_ids: dict[str, int] = {}
        for i in range(self.model.nu):
            name = mujoco.mj_id2name(self.model, mujoco.mjtObj.mjOBJ_ACTUATOR, i)
            if name:
                self._actuator_ids[name] = i

        self._joint_ids: dict[str, int] = {}
        for i in range(self.model.njnt):
            name = mujoco.mj_id2name(self.model, mujoco.mjtObj.mjOBJ_JOINT, i)
            if name:
                self._joint_ids[name] = i

        # Precompute the mesh geoms we stream to the browser viewer (/ws/sim →
        # RobotViewer.tsx). Each visual link is a single mesh geom, so we render
        # every geom independently in world space and let MuJoCo own all the
        # forward kinematics — the client just moves pre-loaded meshes to match.
        self._render_geom_ids: list[int] = []
        self._render_geoms: list[dict] = []
        for gid in range(self.model.ngeom):
            if self.model.geom_type[gid] != mujoco.mjtGeom.mjGEOM_MESH:
                continue
            mesh_id = int(self.model.geom_dataid[gid])
            if mesh_id < 0:
                continue
            mesh_name = mujoco.mj_id2name(self.model, mujoco.mjtObj.mjOBJ_MESH, mesh_id)
            # Effective color: material overrides the geom's own rgba when set.
            mat_id = int(self.model.geom_matid[gid])
            rgba = self.model.mat_rgba[mat_id] if mat_id >= 0 else self.model.geom_rgba[gid]
            # MuJoCo recenters mesh vertices at compile time and stores the
            # original offset in mesh_pos/mesh_quat. The streamed geom pose is
            # for that recentered frame, so the client must bake this offset into
            # the raw STL (v_proc = R(mesh_quat)^T @ (v_raw - mesh_pos)) or every
            # link renders displaced by its own centroid ("exploded" robot).
            # Associate the geom with the joint of its owning body so the
            # browser viewer can map a clicked mesh back to a joint (manual
            # mode). MuJoCo joint names == our short names (see ainex.xml);
            # bodies with no joint (or the root freejoint) get None.
            body_id = int(self.model.geom_bodyid[gid])
            jnt_id = int(self.model.body_jntadr[body_id])
            geom_joint: str | None = None
            if jnt_id >= 0:
                jnt_name = mujoco.mj_id2name(self.model, mujoco.mjtObj.mjOBJ_JOINT, jnt_id)
                if jnt_name in self.JOINT_NAMES:
                    geom_joint = jnt_name
            self._render_geom_ids.append(gid)
            self._render_geoms.append({
                "mesh": mesh_name,
                "rgba": [float(c) for c in rgba],
                "mesh_pos": [float(c) for c in self.model.mesh_pos[mesh_id]],
                "mesh_quat": [float(c) for c in self.model.mesh_quat[mesh_id]],  # wxyz
                "joint": geom_joint,
            })

        self._viewer_thread: threading.Thread | None = None
        self._running = False

        logger.info(
            f"AiNex simulator initialized with {self.model.nu} actuators, "
            f"{len(self._render_geom_ids)} render geoms"
        )

    def get_stand_joint_positions(self) -> dict[str, float]:
        """Return stand-keyframe joint positions (radians) without touching the live sim."""
        key_id = mujoco.mj_name2id(self.model, mujoco.mjtObj.mjOBJ_KEY, "stand")
        if key_id < 0:
            return {}
        temp = mujoco.MjData(self.model)
        mujoco.mj_resetDataKeyframe(self.model, temp, key_id)
        for i in range(self.model.nu):
            joint_id = self.model.actuator_trnid[i, 0]
            temp.ctrl[i] = temp.qpos[self.model.jnt_qposadr[joint_id]]
        positions: dict[str, float] = {}
        for short_name, full_name in self.JOINT_NAMES.items():
            actuator_id = self._actuator_ids.get(full_name)
            if actuator_id is not None:
                positions[short_name] = float(temp.ctrl[actuator_id])
        return positions

    def _apply_stand_keyframe(self, lift: float = 0.0) -> None:
        key_id = mujoco.mj_name2id(self.model, mujoco.mjtObj.mjOBJ_KEY, "stand")
        if key_id >= 0:
            # Lock so a runtime reset (reset_pose command) can't rewrite qpos/ctrl
            # while the physics thread is mid-step. Uncontended during __init__.
            with self._lock:
                mujoco.mj_resetDataKeyframe(self.model, self.data, key_id)
                if lift:
                    # Raise the floating base (qpos[0:3] = free-joint xyz; the
                    # keyframe already sets an upright quat in qpos[3:7]) above its
                    # settled height and zero velocity, so physics drops it into a
                    # stable stand. Recovers from a fallen pose, which animating
                    # joints alone cannot.
                    self.data.qpos[2] += lift
                    self.data.qvel[:] = 0.0
                # Sync ctrl targets to the keyframe joint positions so PD
                # controllers hold the pose rather than pulling toward zero.
                for i in range(self.model.nu):
                    joint_id = self.model.actuator_trnid[i, 0]
                    qpos_addr = self.model.jnt_qposadr[joint_id]
                    self.data.ctrl[i] = self.data.qpos[qpos_addr]
            logger.info(f"Applied 'stand' keyframe (lift={lift:.3f})")
        else:
            logger.warning("'stand' keyframe not found, using default pose")

    def set_upright_pinned(self, enabled: bool) -> None:
        """Hold the robot's body at its upright stand pose so it can't tip or
        fall (the joints still move). Enabling also stands a fallen robot up."""
        with self._lock:
            self.upright_pinned = enabled
            if enabled:
                self._hold_base_upright()
                mujoco.mj_forward(self.model, self.data)
        logger.info(f"Sim upright pin {'on' if enabled else 'off'}")

    def _hold_base_upright(self) -> None:
        self.data.qpos[self._root_qpos] = self._upright_base
        self.data.qvel[self._root_qvel] = 0.0

    def base_pose(self) -> np.ndarray:
        """Floating-base pose: xyz position + wxyz orientation quaternion."""
        with self._lock:
            return self.data.qpos[self._root_qpos].copy()

    def step(self) -> None:
        """Advance physics by one 10 ms frame (5 × 2 ms timesteps)."""
        with self._lock:
            for _ in range(self.STEPS_PER_FRAME):
                mujoco.mj_step(self.model, self.data)
                if self.upright_pinned:
                    self._hold_base_upright()

    def get_joint_position(self, joint_name: str) -> float:
        full_name = self.JOINT_NAMES.get(joint_name, joint_name)
        actuator_id = self._actuator_ids.get(full_name)
        if actuator_id is None:
            raise ValueError(f"Unknown joint: {joint_name}")
        with self._lock:
            return float(self.data.ctrl[actuator_id])

    def set_joint_position(self, joint_name: str, position: float) -> None:
        full_name = self.JOINT_NAMES.get(joint_name, joint_name)
        actuator_id = self._actuator_ids.get(full_name)
        if actuator_id is None:
            raise ValueError(f"Unknown joint: {joint_name}")

        # Clamp to the joint's MECHANICAL range (jnt_range), not the tighter
        # retargeting caps in validation.JOINT_LIMITS. Those safety caps are a
        # planning-layer concern — enforced in compute_joint_targets (live
        # retarget/legacy leg mapping) and validate_waypoint, so the sim renders
        # whatever it's commanded, bounded only by what the hardware can
        # physically reach.
        joint_id = int(self.model.actuator_trnid[actuator_id, 0])
        lo, hi = self.model.jnt_range[joint_id]
        if lo < hi:  # jnt_range is (0, 0) for unlimited joints — skip those
            position = max(float(lo), min(float(hi), float(position)))

        with self._lock:
            self.data.ctrl[actuator_id] = position
        # TRACE, not DEBUG: this fires once per joint per interpolation sub-step
        # (every ~20ms during a move, or ~50ms per joint during Follow), so at
        # DEBUG it drowns out actually-useful DEBUG/INFO logs (e.g. map-features'
        # leg_mode / bucket-classification lines). loguru's default level is
        # DEBUG, so TRACE is silent unless explicitly enabled (LOGURU_LEVEL=TRACE).
        logger.trace(f"Set {joint_name} to {position:.3f} rad")

    def reset_pose(self) -> None:
        """Re-stand the robot: place it upright slightly above the floor in the
        stand pose and let physics drop it into a settled stand. Recovers from a
        fallen state, which animating the joints alone cannot."""
        self._apply_stand_keyframe(lift=self.DROP_HEIGHT)
        logger.info("Reset: dropped into standing pose")

    def get_actual_joint_positions(self, joint_names: Iterable[str]) -> dict[str, float]:
        """Where the joints physically are (qpos), in radians.

        The getters above return the motor targets (ctrl); the position motors
        trail those, the soft arm motors by a lot during a fast glide.
        """
        addrs = {}
        for name in joint_names:
            actuator_id = self._actuator_ids[self.JOINT_NAMES.get(name, name)]
            addrs[name] = int(self.model.jnt_qposadr[int(self.model.actuator_trnid[actuator_id, 0])])
        with self._lock:
            return {name: float(self.data.qpos[addr]) for name, addr in addrs.items()}

    def get_all_joint_states(self) -> dict[str, float]:
        states = {}
        for short_name, full_name in self.JOINT_NAMES.items():
            actuator_id = self._actuator_ids.get(full_name)
            if actuator_id is not None:
                with self._lock:
                    states[short_name] = float(self.data.ctrl[actuator_id])
        return states

    def get_render_geom_info(self) -> list[dict]:
        """Static per-geom metadata (mesh file name + color) for the browser viewer.

        The list order defines the index order of the float buffer returned by
        get_geom_poses(), so the client pairs each pose with its mesh once at
        setup time and thereafter only needs the streamed numbers.
        """
        return self._render_geoms

    def get_joint_metadata(self) -> dict:
        """Static per-joint metadata for the browser viewer's manual mode.

        Per joint (short name): rotation limits in sim radians (from
        validation.JOINT_LIMITS, the same source /test jogs clamp with, falling
        back to the model's mechanical range) and the render-geom indices that
        belong to it (matching get_geom_poses() order), so the client can map
        hovered/clicked meshes to joints.
        """
        joints: dict[str, dict] = {}
        for short_name in self.JOINT_NAMES:
            limit = JOINT_LIMITS.get(short_name)
            if limit is not None:
                lo, hi = limit.min, limit.max
            else:
                jnt_id = self._joint_ids[short_name]
                lo, hi = (float(v) for v in self.model.jnt_range[jnt_id])
            joints[short_name] = {"min": lo, "max": hi, "geom_indices": []}
        for idx, geom in enumerate(self._render_geoms):
            if geom["joint"] is not None:
                joints[geom["joint"]]["geom_indices"].append(idx)
        return joints

    def get_joint_frames(self) -> list[dict]:
        """Live per-joint world frame for the browser viewer's manual mode.

        Per joint (short name): current angle (rad), world-space anchor
        (xanchor) and rotation axis (xaxis), all in the MuJoCo world frame
        (Z-up). The client uses the anchor/axis to place a rotation gizmo and
        the angle for tooltips.
        """
        with self._lock:
            # Refresh FK so xanchor/xaxis/qpos are current even when the physics
            # loop isn't stepping (same reasoning as get_geom_poses).
            mujoco.mj_forward(self.model, self.data)
            frames = []
            for short_name in self.JOINT_NAMES:
                jnt_id = self._joint_ids[short_name]
                frames.append({
                    "name": short_name,
                    "angle": float(self.data.qpos[self.model.jnt_qposadr[jnt_id]]),
                    "pos": [float(v) for v in self.data.xanchor[jnt_id]],
                    "axis": [float(v) for v in self.data.xaxis[jnt_id]],
                })
        return frames

    # Stick-figure point -> robot link. Hands use the gripper link's centre of
    # mass (xipos); every other point is the link's joint origin (xpos).
    SKELETON_LINKS = {
        "head": "head_tilt_link",
        **{
            f"{side}_{point}": f"{side}_{link}_link"
            for side in ("l", "r")
            for point, link in (
                ("shoulder", "sho_pitch"), ("elbow", "el_yaw"), ("hand", "gripper"),
                ("hip", "hip_pitch"), ("knee", "knee"), ("ankle", "ank_roll"),
            )
        },
    }

    def get_skeleton(self, joints: dict[str, float]) -> dict[str, list[float]]:
        """Stick-figure points ({name: [x, y, z]}, x forward, y the robot's
        left, z up) of the robot in its stand pose with `joints` (radians) set,
        standing upright at the origin. Uses scratch state; the live sim is untouched."""
        key_id = mujoco.mj_name2id(self.model, mujoco.mjtObj.mjOBJ_KEY, "stand")
        with self._lock:
            data = self._preview_data
            mujoco.mj_resetDataKeyframe(self.model, data, key_id)
            data.qpos[self._root_qpos] = [0, 0, 0, 1, 0, 0, 0]
            for name, rad in joints.items():
                data.qpos[self.model.jnt_qposadr[self._joint_ids[name]]] = rad
            mujoco.mj_kinematics(self.model, data)
            points = {}
            for point, link in self.SKELETON_LINKS.items():
                body = mujoco.mj_name2id(self.model, mujoco.mjtObj.mjOBJ_BODY, link)
                xyz = data.xipos[body] if point.endswith("_hand") else data.xpos[body]
                points[point] = [round(float(v), 4) for v in xyz]
        return points

    def get_geom_poses(self, preview: dict[str, float] | None = None) -> bytes:
        """World-space pose of every render geom as a packed float32 buffer.

        Layout: for each geom (in get_render_geom_info() order) 7 little-endian
        float32s — [x, y, z, qw, qx, qy, qz]. MuJoCo has already resolved forward
        kinematics into geom_xpos/geom_xmat, so the browser only applies these
        transforms to pre-loaded meshes. Coordinates are MuJoCo world frame (Z-up).

        A trailing 3 float32s carry the whole-robot center of mass in the same
        world frame (MuJoCo's subtree_com for body 0, i.e. the mass-weighted
        average over every body). The browser uses this for a balance readout.

        `preview` ({joint: radians}) poses those joints over the robot as it is
        now, on a scratch copy (the live sim is untouched): the Pose Designer's
        ghost of a proposed pose.
        """
        with self._lock:
            if preview is None:
                # Refresh forward kinematics so geom_xpos/geom_xmat reflect the
                # current qpos even when the physics loop isn't stepping (e.g. the
                # native viewer thread never started / failed to launch on macOS).
                # It recomputes from state without integrating, so it's safe to
                # interleave with the stepping loop under the same lock.
                data = self.data
            else:
                data = self._preview_data
                data.qpos[:] = self.data.qpos
                for name, rad in preview.items():
                    data.qpos[self.model.jnt_qposadr[self._joint_ids[name]]] = rad
            mujoco.mj_forward(self.model, data)
            return self._pack_geom_poses(data)

    def get_standing_geom_poses(self, joints: dict[str, float]) -> bytes:
        """get_geom_poses' layout for the robot in its stand keyframe (where it
        starts, upright) with `joints` (radians) set: the same place whatever
        the live robot is doing. Scratch state; the live sim is untouched."""
        key_id = mujoco.mj_name2id(self.model, mujoco.mjtObj.mjOBJ_KEY, "stand")
        with self._lock:
            data = self._preview_data
            mujoco.mj_resetDataKeyframe(self.model, data, key_id)
            for name, rad in joints.items():
                data.qpos[self.model.jnt_qposadr[self._joint_ids[name]]] = rad
            mujoco.mj_forward(self.model, data)
            return self._pack_geom_poses(data)

    def _pack_geom_poses(self, data: mujoco.MjData) -> bytes:
        """[x, y, z, qw, qx, qy, qz] per render geom, then the centre of mass (float32). Caller holds the lock."""
        n = len(self._render_geom_ids)
        buf = np.empty(n * 7 + 3, dtype=np.float32)
        quat = np.empty(4, dtype=np.float64)
        for row, gid in enumerate(self._render_geom_ids):
            o = row * 7
            buf[o:o + 3] = data.geom_xpos[gid]
            mujoco.mju_mat2Quat(quat, data.geom_xmat[gid])
            buf[o + 3:o + 7] = quat
        buf[n * 7:n * 7 + 3] = data.subtree_com[0]
        return buf.tobytes()

    def start_viewer(
        self, on_close: Callable[[], None] | None = None, open_window: bool = True
    ) -> None:
        """Start the simulation loop (physics + native viewer) in one thread.

        Stepping and rendering run in the SAME thread so they never touch mjData
        concurrently — MuJoCo's solver stack is not thread-safe, and splitting
        them races even during launch_passive's own setup (→ NaN QACC / stack
        corruption / hard exit). Physics keeps stepping even if the native window
        is closed or never opens (headless), so command handling and the browser
        pose stream (/ws/sim) stay live regardless.

        Pass open_window=False to run headless on purpose — same physics loop, no
        native window (the browser viewer is unaffected).
        """
        if self._running:
            logger.warning("Simulator already running")
            return

        self._running = True
        self._viewer_thread = threading.Thread(
            target=self._run, args=(on_close, open_window), daemon=True
        )
        self._viewer_thread.start()

    def _run(
        self, on_close: Callable[[], None] | None = None, open_window: bool = True
    ) -> None:
        # Open the native window before the stepping loop, unlocked and on this
        # same thread — matching the original working code and coordinating with
        # mjpython's main thread without holding self._lock across it (avoids any
        # startup deadlock). No browser client exists yet, so nothing races the
        # mjData reads in its setup. Failure (e.g. no mjpython) is non-fatal — we
        # still run physics headlessly for the browser stream.
        viewer = None
        if not open_window:
            logger.info("MuJoCo viewer window disabled; running headless")
        else:
            try:
                viewer = mujoco.viewer.launch_passive(self.model, self.data)
                logger.info("MuJoCo viewer window opened")
            except Exception as e:
                logger.warning(f"Native viewer unavailable ({e}); running headless")

        logger.info("Starting MuJoCo physics loop")
        try:
            while self._running:
                self.step()
                with self._lock:
                    if viewer is not None:
                        if viewer.is_running():
                            viewer.sync()
                        else:  # window closed — keep stepping without rendering
                            viewer.close()
                            viewer = None
                            logger.info("Viewer window closed (physics continues)")
                time.sleep(0.01)
        finally:
            if viewer is not None:
                viewer.close()
            logger.info("MuJoCo physics loop stopped")

        if on_close:
            on_close()

    def stop_viewer(self) -> None:
        self._running = False
        if self._viewer_thread is not None:
            self._viewer_thread.join(timeout=2.0)
            self._viewer_thread = None

    def is_running(self) -> bool:
        return self._running


# Command mapping for LLM integration
# /test page jog buttons: command → (joint, direction). Each press targets the
# joint STEP_SIZE radians further in that direction.
JOG_COMMANDS: dict[str, tuple[str, int]] = {
    # Head
    "head_left": ("head_pan", -1),
    "head_right": ("head_pan", +1),
    "head_up": ("head_tilt", +1),
    "head_down": ("head_tilt", -1),
    # Left arm
    "left_arm_up": ("l_sho_pitch", +1),
    "left_arm_down": ("l_sho_pitch", -1),
    "left_arm_out": ("l_sho_roll", +1),
    "left_arm_in": ("l_sho_roll", -1),
    "left_elbow_bend": ("l_el_yaw", -1),
    "left_elbow_extend": ("l_el_yaw", +1),
    "left_elbow_rotate_in": ("l_el_pitch", -1),
    "left_elbow_rotate_out": ("l_el_pitch", +1),
    "left_gripper_open": ("l_gripper", -1),
    "left_gripper_close": ("l_gripper", +1),
    # Right arm
    "right_arm_up": ("r_sho_pitch", +1),
    "right_arm_down": ("r_sho_pitch", -1),
    "right_arm_out": ("r_sho_roll", -1),
    "right_arm_in": ("r_sho_roll", +1),
    "right_elbow_bend": ("r_el_yaw", +1),
    "right_elbow_extend": ("r_el_yaw", -1),
    "right_elbow_rotate_in": ("r_el_pitch", -1),
    "right_elbow_rotate_out": ("r_el_pitch", +1),
    "right_gripper_open": ("r_gripper", +1),
    "right_gripper_close": ("r_gripper", -1),
    # Left leg
    "left_hip_forward": ("l_hip_pitch", -1),
    "left_hip_backward": ("l_hip_pitch", +1),
    "left_hip_out": ("l_hip_roll", -1),
    "left_hip_in": ("l_hip_roll", +1),
    "left_hip_rotate_in": ("l_hip_yaw", +1),
    "left_hip_rotate_out": ("l_hip_yaw", -1),
    "left_knee_bend": ("l_knee", +1),
    "left_knee_extend": ("l_knee", -1),
    "left_ankle_up": ("l_ank_pitch", +1),
    "left_ankle_down": ("l_ank_pitch", -1),
    "left_ankle_roll_in": ("l_ank_roll", -1),
    "left_ankle_roll_out": ("l_ank_roll", +1),
    # Right leg
    "right_hip_forward": ("r_hip_pitch", +1),
    "right_hip_backward": ("r_hip_pitch", -1),
    "right_hip_out": ("r_hip_roll", +1),
    "right_hip_in": ("r_hip_roll", -1),
    "right_hip_rotate_in": ("r_hip_yaw", -1),
    "right_hip_rotate_out": ("r_hip_yaw", +1),
    "right_knee_bend": ("r_knee", -1),
    "right_knee_extend": ("r_knee", +1),
    "right_ankle_up": ("r_ank_pitch", -1),
    "right_ankle_down": ("r_ank_pitch", +1),
    "right_ankle_roll_in": ("r_ank_roll", +1),
    "right_ankle_roll_out": ("r_ank_roll", -1),
}


# /test page preset buttons: command → joint targets (radians).
PRESET_POSES: dict[str, dict[str, float]] = {
    "wave": {"r_sho_pitch": 0.8, "r_sho_roll": 0.5, "r_el_yaw": 1.0},
    "point": {"r_sho_pitch": 0.8, "r_sho_roll": 1.4, "r_el_yaw": 0.0},
    "look_around": {"head_pan": -0.5},
    "nod": {"head_tilt": 0.3},
    "shake": {"head_pan": -0.4},
}


def command_targets(simulator: AiNexSimulator, command: str) -> dict[str, float] | None:
    """Joint targets (radians) for a /test page jog or preset button, or None if
    the command is unknown. Doesn't move the sim — the caller safety-checks and
    dispatches the targets like any other motion."""
    command = command.lower().strip()
    if command in JOG_COMMANDS:
        joint, direction = JOG_COMMANDS[command]
        target = simulator.get_joint_position(joint) + direction * simulator.STEP_SIZE
        if joint in JOINT_LIMITS:
            target = JOINT_LIMITS[joint].clamp(target)
        return {joint: target}
    if command in PRESET_POSES:
        return dict(PRESET_POSES[command])
    return None

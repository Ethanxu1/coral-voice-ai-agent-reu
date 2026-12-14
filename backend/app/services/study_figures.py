"""Drawings of the poses in a study session, sent with its export so the study
portal (no simulator there) can show them in its timeline like the local log
viewer does:

- ``figures.json``: {pose_key(pulses): stick-figure points} (the viewer's
  /pose-design/skeletons figures);
- ``robot3d.json``: {"parts": the render geoms (mesh, colour, offset),
  "poses": {pose_key(pulses): base64 float32 part poses}}, the /ws/sim frame
  layout, for the click-to-3D view.

The portal's browser builds the same key from a pose's pulses.
"""

from __future__ import annotations

import base64
import json
from collections.abc import Iterator
from typing import Any, Protocol

Pulses = dict[str, int]
Skeleton = dict[str, list[float]]

FIGURES_FILE = "figures.json"
ROBOT3D_FILE = "robot3d.json"
# What the portal needs of each render geom (get_render_geom_info has more).
_PART_FIELDS = ("mesh", "rgba", "mesh_pos", "mesh_quat")

# Every logged pose has the arm joints; nothing else in an event looks like this.
_POSE_JOINT = "l_sho_pitch"


class Drawer(Protocol):
    def skeleton(self, pulses: Pulses) -> Skeleton | None: ...
    def parts(self) -> list[dict[str, Any]]: ...
    def part_poses(self, pulses: Pulses) -> bytes: ...


def pose_key(pulses: Pulses) -> str:
    """JSON with the joints sorted and no spaces (the portal builds the same)."""
    return json.dumps(pulses, sort_keys=True, separators=(",", ":"))


def _is_pose(value: Any) -> bool:
    return isinstance(value, dict) and _POSE_JOINT in value and all(
        isinstance(v, int) and not isinstance(v, bool) for v in value.values()
    )


def poses_in(events: list[dict[str, Any]]) -> Iterator[Pulses]:
    """Every pose anywhere in the events' data (before/after, proposals, moves)."""
    stack: list[Any] = [e.get("data") for e in events]
    while stack:
        value = stack.pop()
        if _is_pose(value):
            yield value
        elif isinstance(value, dict):
            stack.extend(value.values())
        elif isinstance(value, list):
            stack.extend(value)


def drawing_files(events: list[dict[str, Any]], drawer: Drawer) -> dict[str, str]:
    """figures.json and robot3d.json for these events (a pose the drawer can't draw is left out)."""
    unique = {pose_key(p): p for p in poses_in(events)}
    figures = {k: s for k, p in unique.items() if (s := drawer.skeleton(p)) is not None}
    robot = {
        "parts": [{f: part[f] for f in _PART_FIELDS} for part in drawer.parts()],
        "poses": {k: base64.b64encode(drawer.part_poses(p)).decode() for k, p in unique.items()},
    }
    return {FIGURES_FILE: json.dumps(figures), ROBOT3D_FILE: json.dumps(robot)}


class SimDrawer:
    """Draws with the simulator (thread-safe scratch state; the live robot is untouched)."""

    def __init__(self, simulator: Any):
        self._sim = simulator

    def _joints(self, pulses: Pulses) -> dict[str, float]:
        from app.robot.hardware_angle_utils import hardware_units_to_rad  # noqa: PLC0415

        return {n: hardware_units_to_rad(p, n) for n, p in pulses.items() if n in self._sim.JOINT_NAMES}

    def skeleton(self, pulses: Pulses) -> Skeleton:
        return self._sim.get_skeleton(self._joints(pulses))

    def parts(self) -> list[dict[str, Any]]:
        return self._sim.get_render_geom_info()

    def part_poses(self, pulses: Pulses) -> bytes:
        return self._sim.get_standing_geom_poses(self._joints(pulses))


def sim_drawer() -> SimDrawer | None:
    """A drawer for the running simulator; None without one."""
    from app.state import state  # noqa: PLC0415 (app.state imports the routes)

    return SimDrawer(state.simulator) if state.simulator is not None else None

"""Study logs: what children did in a recorded Dance Game session, for research.

One folder per session under ``logs/study/<session id>/``:

- ``meta.json``         id, group, started_at, ended_at
- ``events.jsonl``      one event per line: {seq, t (client ms), at (server ISO), type, data, image?}
- ``images/<seq>.jpg``  camera snapshots, named after their event
- ``annotations.json``  the researcher's title, notes and tags (log viewer)

At most one session records at a time; ``active.json`` points at it, so the
session survives page reloads and backend restarts until it is ended.
Files, not Postgres: the pose database is cleared on every backend start.
"""

from __future__ import annotations

import io
import json
import re
import secrets
import threading
import zipfile
from datetime import datetime
from pathlib import Path
from typing import Any

from app.services import study_figures

SESSION_ID_RE = re.compile(r"^\d{8}-\d{6}-[0-9a-f]{6}$")
IMAGE_NAME_RE = re.compile(r"^\d{1,7}\.jpg$")
JPEG_MAGIC = b"\xff\xd8\xff"
MAX_IMAGE_BYTES = 4 * 1024 * 1024
MAX_IMPORT_FILE_BYTES = 64 * 1024 * 1024

ACTIVE_FILE = "active.json"
META_FILE = "meta.json"
EVENTS_FILE = "events.jsonl"
ANNOTATIONS_FILE = "annotations.json"
IMAGES_DIR = "images"


def _now() -> str:
    return datetime.now().isoformat(timespec="seconds")


def _now_ms() -> int:
    return int(datetime.now().timestamp() * 1000)


class StudyLog:
    """The study sessions kept under ``root``. Thread-safe."""

    def __init__(self, root: Path):
        self.root = root
        self._lock = threading.Lock()
        self._next_seq: dict[str, int] = {}

    # ── Paths ────────────────────────────────────────────────────────────────

    def _dir(self, session_id: str) -> Path:
        """The folder of an existing session; LookupError for anything else."""
        if not SESSION_ID_RE.match(session_id):
            raise LookupError(f"no session {session_id!r}")
        path = self.root / session_id
        if not (path / META_FILE).is_file():
            raise LookupError(f"no session {session_id!r}")
        return path

    def image_path(self, session_id: str, name: str) -> Path:
        if not IMAGE_NAME_RE.match(name):
            raise LookupError(f"no image {name!r}")
        path = self._dir(session_id) / IMAGES_DIR / name
        if not path.is_file():
            raise LookupError(f"no image {name!r}")
        return path

    # ── Recording ────────────────────────────────────────────────────────────

    def active(self) -> dict[str, Any] | None:
        """The session recording now, if any."""
        try:
            session_id = json.loads((self.root / ACTIVE_FILE).read_text())["id"]
            return self._meta(self._dir(session_id))
        except (OSError, ValueError, KeyError, LookupError):
            return None

    def start(self, group: str) -> dict[str, Any]:
        """Start recording (or return the session already recording)."""
        with self._lock:
            current = self.active()
            if current:
                return current
            session_id = f"{datetime.now():%Y%m%d-%H%M%S}-{secrets.token_hex(3)}"
            path = self.root / session_id
            path.mkdir(parents=True)
            meta = {"id": session_id, "group": group, "started_at": _now(), "ended_at": None}
            self._write_json(path / META_FILE, meta)
            (path / EVENTS_FILE).touch()
            self._write_json(self.root / ACTIVE_FILE, {"id": session_id})
            self._append(session_id, [{"t": _now_ms(), "type": "session.start", "data": {"group": group}}])
            return meta

    def record(self, session_id: str, events: list[dict[str, Any]]) -> int:
        """Append events to the recording session; an event's ``image`` (JPEG bytes) is saved beside the log."""
        with self._lock:
            self._require_active(session_id)
            return self._append(session_id, events)

    def end(self, session_id: str) -> dict[str, Any]:
        with self._lock:
            self._require_active(session_id)
            self._append(session_id, [{"t": _now_ms(), "type": "session.end", "data": {}}])
            path = self._dir(session_id)
            meta = {**self._meta(path), "ended_at": _now()}
            self._write_json(path / META_FILE, meta)
            (self.root / ACTIVE_FILE).unlink(missing_ok=True)
            return meta

    def _require_active(self, session_id: str) -> None:
        current = self.active()
        if not current or current["id"] != session_id:
            raise LookupError(f"session {session_id!r} is not recording")

    def _append(self, session_id: str, events: list[dict[str, Any]]) -> int:
        path = self._dir(session_id)
        seq = self._next_seq.get(session_id)
        if seq is None:
            seq = len(self._read_events(path))
        lines = []
        for e in events:
            line: dict[str, Any] = {"seq": seq, "t": e["t"], "at": _now(), "type": e["type"], "data": e.get("data", {})}
            image = e.get("image")
            if image:
                (path / IMAGES_DIR).mkdir(exist_ok=True)
                (path / IMAGES_DIR / f"{seq}.jpg").write_bytes(image)
                line["image"] = f"{seq}.jpg"
            lines.append(json.dumps(line, ensure_ascii=False) + "\n")
            seq += 1
        with (path / EVENTS_FILE).open("a", encoding="utf-8") as f:
            f.writelines(lines)
        self._next_seq[session_id] = seq
        return len(lines)

    # ── Reading and annotating ───────────────────────────────────────────────

    def sessions(self) -> list[dict[str, Any]]:
        """Every session, newest first, with its title, tags and event count."""
        out = []
        if not self.root.is_dir():
            return out
        for path in self.root.iterdir():
            if not (SESSION_ID_RE.match(path.name) and (path / META_FILE).is_file()):
                continue
            notes = self._annotations(path)
            out.append({
                **self._meta(path),
                "title": notes.get("title", ""),
                "tags": notes.get("tags", []),
                "events": len(self._read_events(path)),
            })
        return sorted(out, key=lambda s: s["started_at"], reverse=True)

    def load(self, session_id: str) -> dict[str, Any]:
        path = self._dir(session_id)
        return {"meta": self._meta(path), "events": self._read_events(path), "annotations": self._annotations(path)}

    def save_annotations(self, session_id: str, annotations: dict[str, Any]) -> None:
        with self._lock:
            self._write_json(self._dir(session_id) / ANNOTATIONS_FILE, annotations)

    # ── Uploading to the study portal (services/study_upload.py) ────────────

    def pending_uploads(self) -> list[str]:
        """Ended sessions recorded here that the portal doesn't have yet, oldest first."""
        return [
            s["id"] for s in reversed(self.sessions())
            if s.get("ended_at") and not s.get("uploaded_at") and not s.get("imported_from")
        ]

    def mark_uploaded(self, session_id: str) -> None:
        with self._lock:
            path = self._dir(session_id)
            self._write_json(path / META_FILE, {**self._meta(path), "uploaded_at": _now()})

    # ── Export / import ──────────────────────────────────────────────────────

    def export_zip(self, session_id: str, drawer: study_figures.Drawer | None = None) -> bytes:
        """The session as a zip. With ``drawer`` (the simulator; see study_figures),
        also drawings of every pose for the study portal (figures.json, robot3d.json)."""
        path = self._dir(session_id)
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
            for name in (META_FILE, EVENTS_FILE, ANNOTATIONS_FILE):
                if (path / name).is_file():
                    z.write(path / name, name)
            if drawer is not None:
                for name, text in study_figures.drawing_files(self._read_events(path), drawer).items():
                    z.writestr(name, text)
            for image in sorted((path / IMAGES_DIR).glob("*.jpg")):
                z.write(image, f"{IMAGES_DIR}/{image.name}")
        return buf.getvalue()

    def import_zip(self, data: bytes) -> dict[str, Any]:
        """Add an exported session as a new, ended session. Only the known
        files are read (by exact name, never extracted), so nothing can land
        outside its folder. ValueError if it isn't a session export."""
        try:
            z = zipfile.ZipFile(io.BytesIO(data))
        except zipfile.BadZipFile as e:
            raise ValueError("not a zip file") from e
        files: dict[str, bytes] = {}
        for info in z.infolist():
            name = info.filename
            known = name in (META_FILE, EVENTS_FILE, ANNOTATIONS_FILE) or (
                name.startswith(f"{IMAGES_DIR}/") and IMAGE_NAME_RE.match(name.removeprefix(f"{IMAGES_DIR}/"))
            )
            if known and info.file_size <= MAX_IMPORT_FILE_BYTES:
                files[name] = z.read(info)
        try:
            old = json.loads(files[META_FILE])
            events = [json.loads(line) for line in files.get(EVENTS_FILE, b"").decode().splitlines() if line.strip()]
            annotations = json.loads(files[ANNOTATIONS_FILE]) if ANNOTATIONS_FILE in files else {}
            started = str(old["started_at"])
        except (KeyError, ValueError, TypeError) as e:
            raise ValueError("not a study session export") from e

        with self._lock:
            session_id = f"{datetime.now():%Y%m%d-%H%M%S}-{secrets.token_hex(3)}"
            path = self.root / session_id
            (path / IMAGES_DIR).mkdir(parents=True)
            meta = {
                "id": session_id,
                "group": str(old.get("group", ""))[:40],
                "started_at": started,
                "ended_at": old.get("ended_at") or (events[-1].get("at") if events else started),
                "imported_from": str(old.get("id", ""))[:40],
            }
            self._write_json(path / META_FILE, meta)
            (path / EVENTS_FILE).write_text("".join(json.dumps(e, ensure_ascii=False) + "\n" for e in events))
            if isinstance(annotations, dict) and annotations:
                self._write_json(path / ANNOTATIONS_FILE, annotations)
            for name, blob in files.items():
                if name.startswith(f"{IMAGES_DIR}/") and blob.startswith(JPEG_MAGIC):
                    (path / name).write_bytes(blob)
            return meta

    # ── Helpers ──────────────────────────────────────────────────────────────

    @staticmethod
    def _meta(path: Path) -> dict[str, Any]:
        return json.loads((path / META_FILE).read_text())

    @staticmethod
    def _read_events(path: Path) -> list[dict[str, Any]]:
        try:
            text = (path / EVENTS_FILE).read_text(encoding="utf-8")
        except OSError:
            return []
        events = []
        for line in text.splitlines():
            try:
                events.append(json.loads(line))
            except ValueError:
                continue  # a line cut short by a crash mid-write
        return events

    @staticmethod
    def _annotations(path: Path) -> dict[str, Any]:
        try:
            return json.loads((path / ANNOTATIONS_FILE).read_text())
        except (OSError, ValueError):
            return {}

    @staticmethod
    def _write_json(path: Path, value: Any) -> None:
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(value, ensure_ascii=False, indent=1))
        tmp.replace(path)

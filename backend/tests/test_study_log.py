"""Study logs: a recorded session's events, pictures and annotations on disk,
and the /study routes the Dance Game and the log viewer use.

The routes are mounted on a bare app (no lifespan): create_app() would clear the
shared pose_db.
"""

from __future__ import annotations

import base64
import io
import json
import zipfile

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.routes import study as study_routes
from app.services.study_log import StudyLog

JPEG = b"\xff\xd8\xff\xe0fake-jpeg\xff\xd9"
PASSWORD = "8888"


@pytest.fixture
def store(tmp_path):
    return StudyLog(tmp_path / "study")


@pytest.fixture
def client(store, monkeypatch):
    monkeypatch.setattr(study_routes, "store", store)
    monkeypatch.setattr(study_routes, "END_PASSWORD", PASSWORD)
    app = FastAPI()
    app.include_router(study_routes.router)
    with TestClient(app) as c:
        yield c


def start(client, group="Group 3"):
    res = client.post("/study/sessions", json={"group": group})
    assert res.status_code == 200, res.text
    return res.json()


def event(type_="dance.play", **data):
    return {"t": 1_765_000_000_000, "type": type_, "data": data}


# ── Store ────────────────────────────────────────────────────────────────────


def test_a_started_session_is_active_until_ended(store):
    assert store.active() is None
    meta = store.start("Group 1")
    assert store.active()["id"] == meta["id"]
    assert meta["group"] == "Group 1"
    store.end(meta["id"])
    assert store.active() is None
    assert store.load(meta["id"])["meta"]["ended_at"] is not None


def test_active_session_survives_a_restart(store, tmp_path):
    meta = store.start("")
    again = StudyLog(tmp_path / "study")
    assert again.active()["id"] == meta["id"]


def test_starting_while_one_is_active_returns_that_one(store):
    first = store.start("A")
    assert store.start("B")["id"] == first["id"]


def test_events_are_numbered_in_order_and_bracketed_by_start_and_end(store):
    meta = store.start("")
    store.record(meta["id"], [event("dance.play"), event("dance.stop")])
    store.record(meta["id"], [event("studio.open")])
    store.end(meta["id"])
    events = store.load(meta["id"])["events"]
    assert [e["type"] for e in events] == ["session.start", "dance.play", "dance.stop", "studio.open", "session.end"]
    assert [e["seq"] for e in events] == [0, 1, 2, 3, 4]


def test_numbering_continues_after_a_restart(store, tmp_path):
    meta = store.start("")
    store.record(meta["id"], [event()])
    again = StudyLog(tmp_path / "study")
    again.record(meta["id"], [event()])
    assert [e["seq"] for e in again.load(meta["id"])["events"]] == [0, 1, 2]


def test_a_picture_is_saved_beside_the_log(store):
    meta = store.start("")
    store.record(meta["id"], [{**event("studio.snapshot"), "image": JPEG}])
    snap = store.load(meta["id"])["events"][-1]
    assert snap["image"] == "1.jpg"
    assert store.image_path(meta["id"], "1.jpg").read_bytes() == JPEG
    assert "image_b64" not in snap


def test_events_for_an_ended_session_are_refused(store):
    meta = store.start("")
    store.end(meta["id"])
    with pytest.raises(LookupError):
        store.record(meta["id"], [event()])


@pytest.mark.parametrize("name", ["../meta.json", "1.png", "..", "a/1.jpg"])
def test_image_names_cannot_leave_the_images_folder(store, name):
    meta = store.start("")
    with pytest.raises(LookupError):
        store.image_path(meta["id"], name)


def test_unknown_session_ids_are_rejected(store):
    with pytest.raises(LookupError):
        store.load("../../etc")


# ── Routes ───────────────────────────────────────────────────────────────────


def test_status_shows_the_recording_session(client):
    assert client.get("/study/status").json() == {"active": None}
    meta = start(client)
    assert client.get("/study/status").json()["active"]["id"] == meta["id"]


def test_ending_needs_the_password(client):
    meta = start(client)
    wrong = client.post(f"/study/sessions/{meta['id']}/end", json={"password": "1234"})
    assert wrong.status_code == 403
    assert client.get("/study/status").json()["active"]["id"] == meta["id"]
    right = client.post(f"/study/sessions/{meta['id']}/end", json={"password": PASSWORD})
    assert right.status_code == 200
    assert client.get("/study/status").json() == {"active": None}


def test_events_round_trip_through_the_routes(client):
    meta = start(client)
    res = client.post(
        f"/study/sessions/{meta['id']}/events",
        json={"events": [event("convo.turn", text="lift your arm", action="propose")]},
    )
    assert res.status_code == 200
    got = client.get(f"/study/sessions/{meta['id']}").json()
    assert got["events"][-1]["data"] == {"text": "lift your arm", "action": "propose"}


def test_events_after_the_session_ended_get_409(client):
    meta = start(client)
    client.post(f"/study/sessions/{meta['id']}/end", json={"password": PASSWORD})
    res = client.post(f"/study/sessions/{meta['id']}/events", json={"events": [event()]})
    assert res.status_code == 409


@pytest.mark.parametrize("type_", ["", "Dance", "a b", "x" * 61, "dance.<script>"])
def test_bad_event_types_are_rejected(client, type_):
    meta = start(client)
    res = client.post(f"/study/sessions/{meta['id']}/events", json={"events": [event(type_)]})
    assert res.status_code == 422


def test_images_are_served(client):
    meta = start(client)
    client.post(
        f"/study/sessions/{meta['id']}/events",
        json={"events": [{**event("studio.snapshot"), "image_b64": base64.b64encode(JPEG).decode()}]},
    )
    res = client.get(f"/study/sessions/{meta['id']}/images/1.jpg")
    assert res.status_code == 200
    assert res.content == JPEG
    assert res.headers["content-type"] == "image/jpeg"


def test_a_picture_that_is_not_a_jpeg_is_rejected(client):
    meta = start(client)
    res = client.post(
        f"/study/sessions/{meta['id']}/events",
        json={"events": [{**event("studio.snapshot"), "image_b64": base64.b64encode(b"<svg/>").decode()}]},
    )
    assert res.status_code == 422


def test_annotations_are_saved_and_listed(client):
    meta = start(client)
    notes = {"title": "Group 3, morning", "notes": "shy at first", "tags": ["frustration"],
             "events": {"0": {"tags": ["frustration"], "note": "retook 3 times"}}}
    assert client.put(f"/study/sessions/{meta['id']}/annotations", json=notes).status_code == 200
    assert client.get(f"/study/sessions/{meta['id']}").json()["annotations"] == notes
    listed = client.get("/study/sessions").json()["sessions"]
    assert listed[0]["id"] == meta["id"]
    assert listed[0]["title"] == "Group 3, morning"
    assert listed[0]["tags"] == ["frustration"]


def test_export_then_import_makes_a_copy(client):
    meta = start(client)
    client.post(
        f"/study/sessions/{meta['id']}/events",
        json={"events": [{**event("studio.snapshot"), "image_b64": base64.b64encode(JPEG).decode()}]},
    )
    client.post(f"/study/sessions/{meta['id']}/end", json={"password": PASSWORD})
    exported = client.get(f"/study/sessions/{meta['id']}/export")
    assert exported.status_code == 200
    res = client.post("/study/import", content=exported.content, headers={"Content-Type": "application/zip"})
    assert res.status_code == 200, res.text
    copy = res.json()
    assert copy["id"] != meta["id"]
    got = client.get(f"/study/sessions/{copy['id']}").json()
    assert [e["type"] for e in got["events"]] == ["session.start", "studio.snapshot", "session.end"]
    assert client.get(f"/study/sessions/{copy['id']}/images/1.jpg").content == JPEG
    assert client.get("/study/status").json() == {"active": None}


def _zip(files: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for name, data in files.items():
            z.writestr(name, data)
    return buf.getvalue()


def test_import_ignores_paths_outside_the_session(client, store):
    meta = json.dumps({"id": "20261208-101010-abcdef", "group": "", "started_at": "2026-12-08T10:10:10"}).encode()
    bad = _zip({"meta.json": meta, "events.jsonl": b"", "../evil.txt": b"x", "images/../../x.jpg": JPEG})
    res = client.post("/study/import", content=bad, headers={"Content-Type": "application/zip"})
    assert res.status_code == 200
    assert not (store.root.parent / "evil.txt").exists()
    folder = store.root / res.json()["id"]
    assert sorted(p.name for p in folder.rglob("*") if p.is_file()) == ["events.jsonl", "meta.json"]


def test_import_of_a_non_zip_is_rejected(client):
    res = client.post("/study/import", content=b"not a zip", headers={"Content-Type": "application/zip"})
    assert res.status_code == 400

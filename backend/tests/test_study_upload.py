"""Uploading finished study sessions to the remote study portal
(CORAL_STUDY_UPLOAD_URL / CORAL_STUDY_UPLOAD_TOKEN)."""

from __future__ import annotations

import io
import json
import zipfile

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.routes import study as study_routes
from app.services import study_upload
from app.services.study_log import StudyLog

URL = "https://portal.example/api/sessions"
TOKEN = "upload-token"


@pytest.fixture
def store(tmp_path):
    return StudyLog(tmp_path / "study")


class Portal:
    """A fake portal: records what it receives, answers with ``status``."""

    def __init__(self, status: int = 200):
        self.status = status
        self.received: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.received.append(request)
        return httpx.Response(self.status, json={"ok": self.status == 200})

    def session_ids(self) -> list[str]:
        out = []
        for r in self.received:
            with zipfile.ZipFile(io.BytesIO(r.content)) as z:
                out.append(json.loads(z.read("meta.json"))["id"])
        return out


def ended(store: StudyLog) -> str:
    session_id = store.start("Group 1")["id"]
    store.end(session_id)
    return session_id


def upload(store, portal, url=URL):
    return study_upload.upload_pending(store, url, TOKEN, transport=httpx.MockTransport(portal))


def test_an_ended_session_is_sent_as_its_export_zip_with_the_token(store):
    session_id = ended(store)
    portal = Portal()
    assert upload(store, portal) == 1
    (request,) = portal.received
    assert str(request.url) == URL
    assert request.headers["authorization"] == f"Bearer {TOKEN}"
    assert request.headers["content-type"] == "application/zip"
    assert portal.session_ids() == [session_id]
    assert store.load(session_id)["meta"]["uploaded_at"]


def test_each_session_is_uploaded_once(store):
    ended(store)
    portal = Portal()
    upload(store, portal)
    assert upload(store, portal) == 0
    assert len(portal.received) == 1


def test_recording_and_imported_sessions_are_not_uploaded(store):
    imported = store.import_zip(store.export_zip(ended(store)))
    upload(store, Portal())  # the original goes; the import never does
    store.start("Group 2")  # still recording
    portal = Portal()
    assert upload(store, portal) == 0
    assert imported["id"] not in portal.session_ids()


def test_a_failed_upload_is_retried_next_time(store):
    session_id = ended(store)
    assert upload(store, Portal(status=500)) == 0
    assert "uploaded_at" not in store.load(session_id)["meta"]

    def unreachable(request):
        raise httpx.ConnectError("no network", request=request)

    assert study_upload.upload_pending(store, URL, TOKEN, transport=httpx.MockTransport(unreachable)) == 0
    portal = Portal()
    assert upload(store, portal) == 1
    assert portal.session_ids() == [session_id]


def test_nothing_is_sent_without_an_upload_url(store):
    ended(store)
    portal = Portal()
    assert upload(store, portal, url="") == 0
    assert portal.received == []


def test_ending_a_session_starts_an_upload(store, monkeypatch):
    started = []
    monkeypatch.setattr(study_routes, "store", store)
    monkeypatch.setattr(study_routes, "END_PASSWORD", "8888")
    monkeypatch.setattr(study_upload, "upload_pending_in_background", lambda s: started.append(s))
    app = FastAPI()
    app.include_router(study_routes.router)
    with TestClient(app) as client:
        session_id = client.post("/study/sessions", json={"group": "G"}).json()["id"]
        assert client.post(f"/study/sessions/{session_id}/end", json={"password": "8888"}).status_code == 200
    assert started == [store]


def test_the_test_suite_never_uploads_to_a_real_portal():
    # .env may point at the real portal; ending a session in a test must not
    # send it there (it once did: test sessions appeared on the portal).
    assert study_upload.STUDY_UPLOAD_URL == ""

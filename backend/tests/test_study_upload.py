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


# ── The log viewer: is it on the portal? upload it now ───────────────────────


class FullPortal:
    """A fake portal that keeps what it's sent and answers "do you have it?"."""

    def __init__(self, has=(), token=TOKEN, answers_checks=True):
        self.has = set(has)
        self.token = token
        self.answers_checks = answers_checks
        self.posts = 0

    def __call__(self, request: httpx.Request) -> httpx.Response:
        if request.headers.get("authorization") != f"Bearer {self.token}":
            return httpx.Response(401, json={"detail": "bad upload token"})
        if request.method == "GET" and request.url.path.startswith("/api/uploads/"):
            if not self.answers_checks:
                return httpx.Response(404, json={"detail": "Not Found"})
            return httpx.Response(200, json={"uploaded": request.url.path.rsplit("/", 1)[1] in self.has})
        if request.method == "POST" and request.url.path == "/api/sessions":
            self.posts += 1
            with zipfile.ZipFile(io.BytesIO(request.content)) as z:
                self.has.add(json.loads(z.read("meta.json"))["id"])
            return httpx.Response(200, json={"ok": True})
        return httpx.Response(404)


def check(store, session_id, portal, token=TOKEN):
    return study_upload.on_portal(store, session_id, URL, token, transport=httpx.MockTransport(portal))


def test_the_viewer_asks_the_portal_whether_it_has_a_session(store):
    session_id = ended(store)
    portal = FullPortal()
    assert check(store, session_id, portal) is False
    portal.has.add(session_id)
    assert check(store, session_id, portal) is True
    assert portal.posts == 0  # asking sends nothing


def test_the_portal_is_asked_not_the_local_mark(store):
    # The portal lost its data: the laptop's "uploaded" mark is stale, the portal is right.
    session_id = ended(store)
    upload(store, Portal())
    assert store.load(session_id)["meta"]["uploaded_at"]
    assert check(store, session_id, FullPortal()) is False


def test_an_import_counts_as_uploaded_when_its_original_is(store):
    original = ended(store)
    imported = store.import_zip(store.export_zip(original))["id"]
    assert check(store, imported, FullPortal()) is False
    assert check(store, imported, FullPortal(has={original})) is True


def test_upload_one_sends_it_and_then_the_portal_has_it(store):
    session_id = ended(store)
    portal = FullPortal()
    study_upload.upload_one(store, session_id, URL, TOKEN, transport=httpx.MockTransport(portal))
    assert portal.posts == 1
    assert check(store, session_id, portal) is True
    assert store.load(session_id)["meta"]["uploaded_at"]


@pytest.mark.parametrize(
    ("portal", "message"),
    [
        (FullPortal(token="other-token"), "upload token"),
        (FullPortal(answers_checks=False), "update the portal"),
    ],
)
def test_when_the_portal_cant_say_the_viewer_is_told_why(store, portal, message):
    session_id = ended(store)
    with pytest.raises(study_upload.PortalError, match=message):
        check(store, session_id, portal)


def test_an_unreachable_portal_is_an_error_not_a_no(store):
    session_id = ended(store)

    def unreachable(request):
        raise httpx.ConnectError("no network", request=request)

    with pytest.raises(study_upload.PortalError, match="can't reach"):
        check(store, session_id, unreachable)
    with pytest.raises(study_upload.PortalError, match="can't reach"):
        study_upload.upload_one(store, session_id, URL, TOKEN, transport=httpx.MockTransport(unreachable))
    assert "uploaded_at" not in store.load(session_id)["meta"]


@pytest.fixture
def viewer(store, monkeypatch):
    """The study routes with a fake portal behind them."""
    portal = FullPortal()
    monkeypatch.setattr(study_routes, "store", store)
    monkeypatch.setattr(study_upload, "STUDY_UPLOAD_URL", URL)
    monkeypatch.setattr(study_upload, "STUDY_UPLOAD_TOKEN", TOKEN)
    real_client = httpx.Client
    monkeypatch.setattr(study_upload.httpx, "Client", lambda **kw: real_client(**{**kw, "transport": httpx.MockTransport(portal)}))
    monkeypatch.setattr(study_upload.study_figures, "sim_drawer", lambda: None)
    app = FastAPI()
    app.include_router(study_routes.router)
    with TestClient(app) as client:
        yield client, portal


def test_the_viewer_routes_check_then_upload(store, viewer):
    client, portal = viewer
    session_id = ended(store)
    assert client.get(f"/study/sessions/{session_id}/portal").json() == {"configured": True, "uploaded": False, "error": None}
    assert client.post(f"/study/sessions/{session_id}/portal").json() == {"uploaded": True}
    assert client.get(f"/study/sessions/{session_id}/portal").json()["uploaded"] is True
    assert portal.posts == 1


def test_a_session_still_recording_is_not_uploaded(store, viewer):
    client, portal = viewer
    session_id = store.start("Group 1")["id"]
    assert client.post(f"/study/sessions/{session_id}/portal").status_code == 409
    assert portal.posts == 0


def test_without_a_portal_the_viewer_shows_no_button(store, monkeypatch):
    monkeypatch.setattr(study_routes, "store", store)
    app = FastAPI()
    app.include_router(study_routes.router)
    session_id = ended(store)
    with TestClient(app) as client:
        assert client.get(f"/study/sessions/{session_id}/portal").json()["configured"] is False
        assert client.post(f"/study/sessions/{session_id}/portal").status_code == 409

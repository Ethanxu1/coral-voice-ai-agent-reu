"""Send finished study sessions to the remote study portal (coral-study-portal),
where the teacher labels the photos and they are anonymized.

On when ``CORAL_STUDY_UPLOAD_URL`` is set. Each ended session is POSTed once,
as the same zip the log viewer exports, with ``CORAL_STUDY_UPLOAD_TOKEN`` as a
bearer token; ``meta.json`` then gets ``uploaded_at``. A session that fails
(portal down, no network) is tried again the next time a session ends and
when the backend starts. The log viewer can also ask the portal whether it
has a session (``on_portal``) and upload one by hand (``upload_one``).
"""

from __future__ import annotations

import threading

import httpx
from loguru import logger

from app.config import STUDY_UPLOAD_TOKEN, STUDY_UPLOAD_URL
from app.services import study_figures
from app.services.study_log import StudyLog

UPLOAD_TIMEOUT_S = 120.0
CHECK_TIMEOUT_S = 10.0

# One upload pass at a time; a pass re-reads the pending list, so a session
# that ends mid-pass is still picked up.
_running = threading.Lock()


def upload_pending(
    store: StudyLog,
    url: str,
    token: str,
    transport: httpx.BaseTransport | None = None,
    drawer: study_figures.Drawer | None = None,
) -> int:
    """Upload every ended session not uploaded yet, with drawings of its poses
    when there's a ``drawer`` (study_figures). Returns how many went."""
    if not url or not _running.acquire(blocking=False):
        return 0
    uploaded, failed = 0, set()
    try:
        with httpx.Client(timeout=UPLOAD_TIMEOUT_S, transport=transport) as client:
            while todo := [s for s in store.pending_uploads() if s not in failed]:
                session_id = todo[0]
                if _upload(client, store, session_id, url, token, drawer):
                    uploaded += 1
                else:
                    failed.add(session_id)
    finally:
        _running.release()
    return uploaded


def _upload(
    client: httpx.Client, store: StudyLog, session_id: str, url: str, token: str, drawer: study_figures.Drawer | None
) -> bool:
    try:
        _send(client, store, session_id, url, token, drawer)
    except (httpx.HTTPError, LookupError) as e:
        logger.warning(f"study upload: session {session_id} not uploaded, will retry later ({e})")
        return False
    return True


def _send(
    client: httpx.Client, store: StudyLog, session_id: str, url: str, token: str, drawer: study_figures.Drawer | None
) -> None:
    res = client.post(
        url,
        content=store.export_zip(session_id, drawer),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/zip"},
    )
    res.raise_for_status()
    store.mark_uploaded(session_id)
    logger.info(f"study upload: session {session_id} uploaded")


# ── One session, from the log viewer ─────────────────────────────────────────


class PortalError(Exception):
    """The portal couldn't be reached or refused; the message says which, for the page."""


def _check_url(url: str, source_id: str) -> str:
    """The portal's "do you have this session?" address, beside the upload one
    (…/api/sessions → …/api/uploads/<id>)."""
    return f"{url.rstrip('/').removesuffix('/sessions')}/uploads/{source_id}"


def _describe(e: httpx.HTTPError) -> str:
    if isinstance(e, httpx.HTTPStatusError):
        if e.response.status_code == 401:
            return "the portal refused the upload token (check CORAL_STUDY_UPLOAD_TOKEN)"
        return f"the portal answered {e.response.status_code}"
    return f"can't reach the portal ({type(e).__name__})"


def on_portal(
    store: StudyLog, session_id: str, url: str, token: str, transport: httpx.BaseTransport | None = None
) -> bool:
    """Whether the portal has this session. An imported session counts as
    there when the portal has the original it was exported from. Reads only;
    PortalError when the portal can't say (unreachable, wrong token, or a
    portal too old to answer)."""
    meta = store.load(session_id)["meta"]
    ids = [session_id] + ([meta["imported_from"]] if meta.get("imported_from") else [])
    try:
        with httpx.Client(timeout=CHECK_TIMEOUT_S, transport=transport) as client:
            for source_id in ids:
                res = client.get(_check_url(url, source_id), headers={"Authorization": f"Bearer {token}"})
                if res.status_code == 404:
                    raise PortalError("this portal can't say which sessions it has (update the portal)")
                res.raise_for_status()
                if res.json().get("uploaded"):
                    return True
    except httpx.HTTPError as e:
        raise PortalError(_describe(e)) from e
    except ValueError as e:  # not JSON: not the portal
        raise PortalError("the upload URL doesn't answer like the study portal") from e
    return False


def upload_one(
    store: StudyLog,
    session_id: str,
    url: str,
    token: str,
    transport: httpx.BaseTransport | None = None,
    drawer: study_figures.Drawer | None = None,
) -> None:
    """Upload one ended session now (the log viewer's button). Sending one the
    portal already has is harmless: it keeps the copy it has. PortalError if
    it didn't go; LookupError for an unknown session."""
    try:
        with httpx.Client(timeout=UPLOAD_TIMEOUT_S, transport=transport) as client:
            _send(client, store, session_id, url, token, drawer)
    except httpx.HTTPError as e:
        logger.warning(f"study upload: session {session_id} not uploaded ({e})")
        raise PortalError(_describe(e)) from e


def upload_pending_in_background(store: StudyLog) -> None:
    """Upload without holding up the caller (end of a session, backend start)."""
    if not STUDY_UPLOAD_URL:
        return
    if not STUDY_UPLOAD_TOKEN:
        logger.warning("study upload: CORAL_STUDY_UPLOAD_TOKEN is not set; the portal will refuse uploads")
    threading.Thread(
        target=upload_pending,
        args=(store, STUDY_UPLOAD_URL, STUDY_UPLOAD_TOKEN),
        kwargs={"drawer": study_figures.sim_drawer()},
        name="study-upload",
        daemon=True,
    ).start()

"""Send finished study sessions to the remote study portal (coral-study-portal),
where the teacher labels the photos and they are anonymized.

On when ``CORAL_STUDY_UPLOAD_URL`` is set. Each ended session is POSTed once,
as the same zip the log viewer exports, with ``CORAL_STUDY_UPLOAD_TOKEN`` as a
bearer token; ``meta.json`` then gets ``uploaded_at``. A session that fails
(portal down, no network) is tried again the next time a session ends and
when the backend starts.
"""

from __future__ import annotations

import threading

import httpx
from loguru import logger

from app.config import STUDY_UPLOAD_TOKEN, STUDY_UPLOAD_URL
from app.services import study_figures
from app.services.study_log import StudyLog

UPLOAD_TIMEOUT_S = 120.0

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
        res = client.post(
            url,
            content=store.export_zip(session_id, drawer),
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/zip"},
        )
        res.raise_for_status()
    except (httpx.HTTPError, LookupError) as e:
        logger.warning(f"study upload: session {session_id} not uploaded, will retry later ({e})")
        return False
    store.mark_uploaded(session_id)
    logger.info(f"study upload: session {session_id} uploaded")
    return True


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

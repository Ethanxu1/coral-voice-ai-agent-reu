"""Study logging: record what children do in a Dance Game session, and read
it back in the log viewer (`/study-logs` page). See services/study_log.py.

Ending a recorded session needs the facilitator password (CORAL_STUDY_PASSWORD).
"""

import base64
import binascii
import hmac
from typing import Any

from app.config import STUDY_END_PASSWORD, STUDY_LOGS_DIR
from app.schemas.study import Annotations, EndSessionRequest, RecordEventsRequest, StartSessionRequest
from app.services import study_figures, study_upload
from app.services.study_log import JPEG_MAGIC, MAX_IMAGE_BYTES, StudyLog
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse, Response
from loguru import logger

router = APIRouter(prefix="/study")

store = StudyLog(STUDY_LOGS_DIR)
END_PASSWORD = STUDY_END_PASSWORD
MAX_IMPORT_BYTES = 512 * 1024 * 1024


def _not_found(e: LookupError) -> HTTPException:
    return HTTPException(status_code=404, detail=str(e))


def _jpeg(image_b64: str) -> bytes:
    try:
        image = base64.b64decode(image_b64, validate=True)
    except (binascii.Error, ValueError) as e:
        raise HTTPException(status_code=422, detail="image_b64 is not base64") from e
    if not image.startswith(JPEG_MAGIC) or len(image) > MAX_IMAGE_BYTES:
        raise HTTPException(status_code=422, detail="image must be a JPEG under 4 MB")
    return image


@router.get("/status")
def status() -> dict[str, Any]:
    """The session recording now (null: nothing is being recorded)."""
    return {"active": store.active()}


@router.post("/sessions")
def start_session(req: StartSessionRequest) -> dict[str, Any]:
    meta = store.start(req.group.strip())
    logger.info(f"study log: recording session {meta['id']} ({meta['group'] or 'no group'})")
    return meta


@router.post("/sessions/{session_id}/events")
def record_events(session_id: str, req: RecordEventsRequest) -> dict[str, int]:
    events = [
        {"t": e.t, "type": e.type, "data": e.data, "image": _jpeg(e.image_b64) if e.image_b64 else None}
        for e in req.events
    ]
    try:
        return {"recorded": store.record(session_id, events)}
    except LookupError as e:
        raise HTTPException(status_code=409, detail=str(e)) from e


@router.post("/sessions/{session_id}/end")
def end_session(session_id: str, req: EndSessionRequest) -> dict[str, Any]:
    if not hmac.compare_digest(req.password.encode(), END_PASSWORD.encode()):
        raise HTTPException(status_code=403, detail="wrong password")
    try:
        meta = store.end(session_id)
    except LookupError as e:
        raise HTTPException(status_code=409, detail=str(e)) from e
    logger.info(f"study log: session {session_id} ended")
    study_upload.upload_pending_in_background(store)
    return meta


@router.get("/sessions")
def list_sessions() -> dict[str, Any]:
    return {"sessions": store.sessions()}


@router.get("/sessions/{session_id}")
def get_session(session_id: str) -> dict[str, Any]:
    try:
        return store.load(session_id)
    except LookupError as e:
        raise _not_found(e) from e


@router.get("/sessions/{session_id}/images/{name}")
def get_image(session_id: str, name: str) -> FileResponse:
    try:
        return FileResponse(store.image_path(session_id, name), media_type="image/jpeg")
    except LookupError as e:
        raise _not_found(e) from e


@router.put("/sessions/{session_id}/annotations")
def put_annotations(session_id: str, req: Annotations) -> dict[str, bool]:
    try:
        store.save_annotations(session_id, req.model_dump())
    except LookupError as e:
        raise _not_found(e) from e
    return {"ok": True}


@router.get("/sessions/{session_id}/export")
def export_session(session_id: str) -> Response:
    try:
        data = store.export_zip(session_id, study_figures.sim_drawer())
    except LookupError as e:
        raise _not_found(e) from e
    return Response(
        data,
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="coral-study-{session_id}.zip"'},
    )


@router.get("/sessions/{session_id}/portal")
def portal_status(session_id: str) -> dict[str, Any]:
    """Whether the study portal has this session, for the log viewer's upload
    button. ``uploaded`` is null when the portal can't say (``error`` says why);
    ``configured`` is false when no portal is set up (CORAL_STUDY_UPLOAD_URL)."""
    if not study_upload.STUDY_UPLOAD_URL:
        return {"configured": False, "uploaded": None, "error": None}
    try:
        uploaded = study_upload.on_portal(store, session_id, study_upload.STUDY_UPLOAD_URL, study_upload.STUDY_UPLOAD_TOKEN)
    except LookupError as e:
        raise _not_found(e) from e
    except study_upload.PortalError as e:
        return {"configured": True, "uploaded": None, "error": str(e)}
    return {"configured": True, "uploaded": uploaded, "error": None}


@router.post("/sessions/{session_id}/portal")
def upload_to_portal(session_id: str) -> dict[str, bool]:
    """Upload this session to the study portal now (the log viewer's button)."""
    if not study_upload.STUDY_UPLOAD_URL:
        raise HTTPException(status_code=409, detail="no study portal is set up (CORAL_STUDY_UPLOAD_URL)")
    try:
        if not store.load(session_id)["meta"].get("ended_at"):
            raise HTTPException(status_code=409, detail="this session is still recording")
        study_upload.upload_one(
            store, session_id, study_upload.STUDY_UPLOAD_URL, study_upload.STUDY_UPLOAD_TOKEN,
            drawer=study_figures.sim_drawer(),
        )
    except LookupError as e:
        raise _not_found(e) from e
    except study_upload.PortalError as e:
        raise HTTPException(status_code=502, detail=str(e)) from e
    return {"uploaded": True}


@router.post("/import")
async def import_session(request: Request) -> dict[str, Any]:
    """A session exported from this or another laptop (the raw zip as the body)."""
    data = await request.body()
    if len(data) > MAX_IMPORT_BYTES:
        raise HTTPException(status_code=413, detail="file too large")
    try:
        return store.import_zip(data)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e

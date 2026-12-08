"""Live transcription over a WebSocket (the Pose Studio's microphone)."""

import asyncio
import contextlib

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from app.services.live_transcription import STEP_S, LiveListener
from app.services.pose_design import strip_wake_word

router = APIRouter()

# A mic frame is ~0.1 s (3.2 KB); anything far bigger isn't one.
MAX_FRAME_BYTES = 64 * 1024


@router.websocket("/ws/listen")
async def listen_endpoint(websocket: WebSocket) -> None:
    """Binary frames in: 16 kHz 16-bit mono PCM. JSON out, per utterance:
    `{"type": "speech_start"}`, then `{"type": "partial", "text", "wake"}`
    while talking and `{"type": "final", "text", "wake"}` once it stops.
    `wake`: the text contains "hey CORAL" (pose_design.strip_wake_word)."""
    await websocket.accept()
    listener = LiveListener()

    async def receive() -> None:
        while True:
            frame = await websocket.receive_bytes()
            if len(frame) <= MAX_FRAME_BYTES:
                listener.feed(frame)

    receiving = asyncio.create_task(receive())
    try:
        while not receiving.done():
            await asyncio.sleep(STEP_S)
            for event in await asyncio.to_thread(listener.step):
                if "text" in event:
                    event["wake"] = strip_wake_word(event["text"]) is not None
                await websocket.send_json(event)
    except (WebSocketDisconnect, RuntimeError):  # the client went away mid-send
        pass
    finally:
        receiving.cancel()
        # The receiver ends with the client's disconnect (or our cancel); nothing to report.
        with contextlib.suppress(asyncio.CancelledError, WebSocketDisconnect, RuntimeError):
            await receiving

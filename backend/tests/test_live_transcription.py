"""Tests for live transcription (services/live_transcription.py, /ws/listen):
the Pose Studio spots "hey CORAL" in partial text while it's being said."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pytest

from app.services.live_transcription import SAMPLE_RATE, LiveListener

# "hey coral" (espeak-ng, 16 kHz 16-bit mono PCM, ~1 s).
HEY_CORAL = (Path(__file__).parent / "fixtures" / "hey_coral_16k.pcm").read_bytes()
CHUNK_S = 0.1


def _noise(seconds: float, seed: int = 0) -> bytes:
    rng = np.random.default_rng(seed)
    return (rng.standard_normal(int(seconds * SAMPLE_RATE)) * 300).astype("<i2").tobytes()


def _stream(listener: LiveListener, pcm: bytes) -> list[tuple[float, dict]]:
    """Feed `pcm` in mic-sized chunks, stepping after each; events with the stream time they came at."""
    size = int(CHUNK_S * SAMPLE_RATE) * 2
    out = []
    for i in range(0, len(pcm), size):
        listener.feed(pcm[i : i + size])
        out += [((i + size) / 2 / SAMPLE_RATE, e) for e in listener.step()]
    return out


class _FakeWhisper:
    def __init__(self) -> None:
        self.calls: list[tuple[int, bool]] = []

    def __call__(self, samples: np.ndarray, fast: bool = False) -> str:
        self.calls.append((len(samples), fast))
        return "hey coral"


def test_background_noise_alone_is_never_transcribed():
    whisper = _FakeWhisper()
    listener = LiveListener(transcribe=whisper)

    assert _stream(listener, _noise(5)) == []
    assert whisper.calls == []


def test_partial_text_comes_while_talking_and_final_text_after_a_pause():
    """The wake word must be seen before the child stops talking: partials while
    the speech goes on, then one final once ~0.6 s of quiet ends it."""
    whisper = _FakeWhisper()
    listener = LiveListener(transcribe=whisper)
    speech_from = 1.0
    speech_to = speech_from + len(HEY_CORAL) / 2 / SAMPLE_RATE

    events = _stream(listener, _noise(speech_from) + HEY_CORAL + _noise(1.5, seed=1))
    kinds = [e["type"] for _, e in events]

    assert kinds[0] == "speech_start"
    assert kinds.count("final") == 1 and kinds[-1] == "final"
    assert "partial" in kinds
    first_partial = next(t for t, e in events if e["type"] == "partial")
    final_at = next(t for t, e in events if e["type"] == "final")
    assert first_partial <= speech_to
    assert speech_to < final_at <= speech_to + 1.0
    # Partials are decoded greedily (fast); the final one isn't.
    assert [fast for _, fast in whisper.calls] == [True] * kinds.count("partial") + [False]


def test_two_utterances_give_two_finals():
    listener = LiveListener(transcribe=_FakeWhisper())

    events = _stream(listener, _noise(0.5) + HEY_CORAL + _noise(1.2, 1) + HEY_CORAL + _noise(1.2, 2))

    assert [e["type"] for _, e in events].count("final") == 2


def test_the_real_model_hears_the_wake_word_in_a_partial():
    """With the real Whisper model, 'hey coral' is in the text before the final."""
    pytest.importorskip("faster_whisper")
    events = _stream(LiveListener(), _noise(0.5) + HEY_CORAL + _noise(1.2, 1))

    texts = [e["text"].lower() for _, e in events if e["type"] in ("partial", "final")]
    assert any("coral" in t for t in texts), texts


def test_listen_socket_streams_events_with_the_wake_flag(monkeypatch):
    """/ws/listen: PCM frames in, events out; finals and partials say whether
    "hey CORAL" was in them."""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from app.api.routes import listen
    from app.services import live_transcription

    monkeypatch.setattr(live_transcription, "transcribe_pcm", lambda samples, fast=False: "Hey, CORAL.")
    monkeypatch.setattr(listen, "LiveListener", lambda: LiveListener(transcribe=live_transcription.transcribe_pcm))
    app = FastAPI()
    app.include_router(listen.router)
    pcm = _noise(0.5) + HEY_CORAL + _noise(1.2, 1)
    size = int(CHUNK_S * SAMPLE_RATE) * 2

    with TestClient(app).websocket_connect("/ws/listen") as ws:
        for i in range(0, len(pcm), size):
            ws.send_bytes(pcm[i : i + size])
        events = []
        while not events or events[-1]["type"] != "final":
            events.append(ws.receive_json())

    assert events[0] == {"type": "speech_start"}
    assert events[-1] == {"type": "final", "text": "Hey, CORAL.", "wake": True}

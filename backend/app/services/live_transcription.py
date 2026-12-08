"""Live transcription of a mic stream: partial text while someone talks, final
text when they stop.

The Pose Studio streams its microphone here continuously (`/ws/listen`) so the
wake word ("hey CORAL") is spotted in the partial text while it's still being
said, instead of after the whole utterance was recorded, uploaded and
transcribed. Speech is found with the Silero VAD that ships with
faster-whisper, so steady background noise neither starts an utterance nor
keeps one from ending.

`LiveListener` holds no clock and no socket: `feed()` adds audio, `step()`
says what happened since the last step. The route calls `step()` every
`STEP_S`; tests call it directly.
"""

from __future__ import annotations

import threading

import numpy as np
from faster_whisper.vad import VadOptions, get_speech_timestamps

from app.services.transcription import transcribe_pcm

SAMPLE_RATE = 16000
# How often the route checks the stream (s).
STEP_S = 0.25
# Silence that ends an utterance.
END_SILENCE_MS = 600
# Audio kept before speech is detected, so its first syllable isn't cut off.
PREROLL_S = 0.5
# New speech needed before transcribing again for a fresh partial (s).
PARTIAL_EVERY_S = 0.3
# An utterance this long is finished even if the talking hasn't stopped.
MAX_UTTERANCE_S = 12.0

_VAD = VadOptions(min_silence_duration_ms=END_SILENCE_MS, speech_pad_ms=200)


def pcm16_to_float(data: bytes) -> np.ndarray:
    """Little-endian 16-bit mono PCM -> float32 in [-1, 1]."""
    return np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768.0


class LiveListener:
    """One mic stream -> `speech_start`, `partial` and `final` events, per utterance."""

    def __init__(self, transcribe=transcribe_pcm) -> None:
        self._transcribe = transcribe
        self._lock = threading.Lock()
        self._incoming: list[np.ndarray] = []
        self._audio = np.zeros(0, dtype=np.float32)
        self._speaking = False
        self._partial_at = 0  # samples of audio when the last partial was made

    def feed(self, pcm16: bytes) -> None:
        """Add audio (16 kHz, 16-bit mono PCM). Safe to call while step() runs."""
        with self._lock:
            self._incoming.append(pcm16_to_float(pcm16))

    def step(self) -> list[dict]:
        """Take in the audio fed since the last step; return what happened:
        `{"type": "speech_start"}`, `{"type": "partial", "text"}` while talking,
        `{"type": "final", "text"}` once the talking stops."""
        with self._lock:
            incoming, self._incoming = self._incoming, []
        if incoming:
            self._audio = np.concatenate([self._audio, *incoming])

        speech = get_speech_timestamps(self._audio, _VAD)
        if not speech:
            if not self._speaking:
                self._audio = self._audio[-int(PREROLL_S * SAMPLE_RATE):]
            return []

        events: list[dict] = []
        if not self._speaking:
            self._speaking = True
            self._partial_at = 0
            events.append({"type": "speech_start"})

        start, end = speech[0]["start"], speech[-1]["end"]
        finished = end < len(self._audio) or len(self._audio) - start >= MAX_UTTERANCE_S * SAMPLE_RATE
        if finished:
            text = self._transcribe(self._audio[start:end])
            self._audio = self._audio[end:]
            self._speaking = False
            events.append({"type": "final", "text": text})
        elif len(self._audio) - self._partial_at >= PARTIAL_EVERY_S * SAMPLE_RATE:
            self._partial_at = len(self._audio)
            events.append({"type": "partial", "text": self._transcribe(self._audio[start:], fast=True)})
        return events

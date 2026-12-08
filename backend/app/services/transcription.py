"""Whisper speech-to-text."""

import re
import tempfile
from pathlib import Path

import numpy as np

from app.config import WHISPER_MODEL_SIZE
from app.llm.prompts import load_prompt
from loguru import logger

_whisper_model = None


def _get_whisper_model_size() -> str:
    """Return the configured Whisper model size, defaulting to English 'base.en'."""
    size = WHISPER_MODEL_SIZE.strip().lower()
    # Allow plain sizes; default to the English-only variant for short commands.
    if size in ("tiny", "base", "small"):
        return f"{size}.en"
    return size


def _get_whisper_model():
    global _whisper_model
    if _whisper_model is None:
        from faster_whisper import WhisperModel
        model_size = _get_whisper_model_size()
        logger.info(f"Loading Whisper model ({model_size})...")
        _whisper_model = WhisperModel(model_size, device="cpu", compute_type="int8")
        logger.info("Whisper model loaded.")
    return _whisper_model


# Known Whisper hallucinations that appear on noisy or very short audio.
_HALLUCINATION_RE = re.compile(
    r"\b(?:www\.[\w.-]+\.[a-z]{2,}|https?://\S+|\S+@\S+|\S+\.(?:com|info|org|net|gov|edu))\b",
    re.IGNORECASE,
)


def clean_transcription(text: str) -> str:
    """Strip common Whisper hallucinations and normalize whitespace."""
    # Remove URLs/email-like tokens.
    text = _HALLUCINATION_RE.sub("", text)
    # Collapse repeated words (e.g. "the the the").
    text = re.sub(r"\b(\w+)(\s+\1)+", r"\1", text, flags=re.IGNORECASE)
    # Normalize whitespace.
    text = re.sub(r"\s+", " ", text).strip()
    return text


def _transcribe(audio, **options) -> str:
    """`audio`: a file path, or 16 kHz mono float32 samples."""
    segments, _ = _get_whisper_model().transcribe(
        audio,
        language="en",
        no_speech_threshold=0.6,
        initial_prompt=load_prompt("whisper"),
        condition_on_previous_text=False,
        compression_ratio_threshold=2.4,
        log_prob_threshold=-1.0,
        **options,
    )
    raw_text = " ".join(
        seg.text.strip() for seg in segments if seg.no_speech_prob < 0.6
    ).strip()
    return clean_transcription(raw_text)


def transcribe_audio(audio_bytes: bytes) -> str:
    with tempfile.NamedTemporaryFile(suffix=".webm", delete=False) as f:
        f.write(audio_bytes)
        tmp_path = f.name
    try:
        return _transcribe(tmp_path, vad_filter=True)
    finally:
        Path(tmp_path).unlink(missing_ok=True)


def transcribe_pcm(samples: np.ndarray, fast: bool = False) -> str:
    """Transcribe 16 kHz mono float32 samples already cut to speech (live
    transcription). `fast`: greedy decoding, for partial text while talking."""
    return _transcribe(samples, beam_size=1 if fast else 5, without_timestamps=True)

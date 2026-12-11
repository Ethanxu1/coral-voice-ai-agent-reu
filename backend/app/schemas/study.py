"""Request models for study logging (/study routes)."""

from typing import Annotated, Any

from pydantic import BaseModel, Field

Tag = Annotated[str, Field(min_length=1, max_length=40)]


class StartSessionRequest(BaseModel):
    # Free text the facilitator types ("Group 3"); may be empty.
    group: str = Field(default="", max_length=40)


class EndSessionRequest(BaseModel):
    password: str = Field(max_length=100)


class StudyEvent(BaseModel):
    # Client time, ms since the epoch: the order things happened in the browser.
    t: int = Field(ge=0)
    # "area.what", e.g. "studio.snapshot", "convo.turn", "dance.play".
    type: str = Field(pattern=r"^[a-z][a-z_]{0,29}\.[a-z][a-z_]{0,29}$")
    data: dict[str, Any] = Field(default_factory=dict)
    # A camera snapshot (base64 JPEG), stored as a file beside the log.
    image_b64: str | None = Field(default=None, max_length=6_000_000)


class RecordEventsRequest(BaseModel):
    events: list[StudyEvent] = Field(min_length=1, max_length=100)


class EventNote(BaseModel):
    tags: list[Tag] = Field(default_factory=list, max_length=30)
    note: str = Field(default="", max_length=4000)


class Annotations(BaseModel):
    """The researcher's notes on a session, from the log viewer."""

    title: str = Field(default="", max_length=120)
    notes: str = Field(default="", max_length=20000)
    tags: list[Tag] = Field(default_factory=list, max_length=100)
    # Keyed by event seq (as a string: JSON object keys).
    events: dict[Annotated[str, Field(pattern=r"^\d{1,7}$")], EventNote] = Field(default_factory=dict, max_length=20000)

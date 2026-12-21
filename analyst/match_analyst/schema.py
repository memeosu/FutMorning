"""What the bot sends (a match's stats and events) and what the analyst sends back."""
from typing import Literal

from pydantic import BaseModel, Field, field_validator

Side = Literal["home", "away"]


class Team(BaseModel):
    id: int | None = None
    name: str
    score: int = 0
    formation: str | None = None


class Event(BaseModel):
    """A goal, missed penalty, red card, VAR decision or substitution."""
    kind: str
    minute: str
    side: Side
    player: str = ""
    detail: str = ""


class Stat(BaseModel):
    key: str
    title: str
    home: str
    away: str


class Shot(BaseModel):
    minute: int
    side: Side
    xg: float = 0.0
    result: str = ""        # Goal, AttemptSaved, Miss, Post, ...
    player: str = ""
    situation: str = ""     # OpenPlay, SetPiece, FromCorner, Penalty, ...


class PastMeeting(BaseModel):
    date: str
    home: str
    away: str
    score: str
    competition: str = ""


class Match(BaseModel):
    """One finished match, as the bot has it from the primary source."""
    match_id: str
    league: str = ""
    round: str = ""
    kickoff: str = ""
    status: str = "FT"                     # FT, AET or PEN
    pens: list[int] | None = None
    home: Team
    away: Team
    events: list[Event] = []
    stats: dict[str, list[Stat]] = {}      # period (All, FirstHalf, SecondHalf) -> stats
    shots: list[Shot] = []
    head_to_head: list[PastMeeting] = []
    ratings: dict[Side, list[tuple[str, float]]] = {}
    player_of_match: tuple[str, float | None] | None = None


class AnalysisRequest(BaseModel):
    match: Match
    focus_team_id: int | None = Field(None, description="The side the reader follows; neutral if None")


class Analysis(BaseModel):
    headline: str
    points: list[str]
    verdict: str

    @field_validator("headline")
    @classmethod
    def _short_headline(cls, v):
        return _clip(v, 120)

    @field_validator("points")
    @classmethod
    def _few_points(cls, v):
        return [_clip(p, 400) for p in v if p.strip()][:5]

    @field_validator("verdict")
    @classmethod
    def _short_verdict(cls, v):
        return _clip(v, 300)


class AnalysisResponse(Analysis):
    match_id: str
    focus_team_id: int | None
    model: str
    tool_calls: int
    cached: bool = False


def _clip(s, n):
    s = " ".join(str(s).split())
    return s if len(s) <= n else s[: n - 1].rstrip() + "…"

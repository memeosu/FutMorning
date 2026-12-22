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
    verdict: str                    # empty if its numbers didn't check out

    @field_validator("headline")
    @classmethod
    def _short_headline(cls, v):
        return _clip(v, 120)

    @field_validator("points")
    @classmethod
    def _few_points(cls, v):
        return [_clip(p, 500) for p in v if p.strip()][:5]

    @field_validator("verdict")
    @classmethod
    def _short_verdict(cls, v):
        return _clip(v, 300)


class Usage(BaseModel):
    """Tokens over every model call of one analysis. cached_tokens are part of input_tokens."""
    input_tokens: int = 0
    cached_tokens: int = 0
    output_tokens: int = 0
    cost_usd: float | None = None   # None when the model's price isn't known


class Checks(BaseModel):
    """What the number check found (grounding.py)."""
    unsupported_first: int = 0      # numbers in the first submission that the data doesn't have
    revised: bool = False           # it was sent back once to be fixed
    dropped: int = 0                # points left out because they still had one


class AnalysisResponse(Analysis):
    match_id: str
    focus_team_id: int | None
    model: str
    tool_calls: int
    seconds: float
    usage: Usage
    checks: Checks
    cached: bool = False


def _clip(s, n):
    """At most n characters: whole sentences if one fits, so no figure is cut in half."""
    s = " ".join(str(s).split())
    if len(s) <= n:
        return s
    end = max(s.rfind(stop, 0, n) for stop in (". ", "! ", "? "))
    return s[: end + 1] if end > 0 else s[: n - 1].rsplit(" ", 1)[0].rstrip() + "…"

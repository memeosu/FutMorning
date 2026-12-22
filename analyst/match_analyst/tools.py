"""The analyst's tools: stats lookup, the xG timeline, head-to-head history, events and ratings,
and submit_analysis, which the agent calls last to hand in.

Each tool reads the match from the graph's state (the model never sees or passes the
raw data) and answers in short plain text, which models read more reliably than JSON
tables. The plain functions are tested on their own; the @tool wrappers only adapt them.
"""
import re
from typing import Annotated, Literal

from langchain_core.tools import tool
from langgraph.prebuilt import InjectedState

from .schema import Analysis, Match

PERIODS = ("All", "FirstHalf", "SecondHalf")


def minute_of(text):
    """ "45+2'" -> 45, "90'" -> 90."""
    hit = re.match(r"\s*(\d+)", text or "")
    return int(hit.group(1)) if hit else 0


def shown(stat):
    """(home, away) as text. Possession comes without its % sign from the source."""
    pct = stat.key == "BallPossesion"
    return tuple(f"{v}%" if pct and v.isdigit() else v for v in (stat.home, stat.away))


def lookup_stats(m: Match, period="All", query=None):
    if period not in m.stats:
        have = ", ".join(p for p in PERIODS if p in m.stats) or "none"
        return f"No stats for period {period!r}. Periods with stats: {have}."
    rows = m.stats[period]
    if query:
        words = query.lower().split()
        rows = [s for s in rows if any(w in s.title.lower() or w in s.key.lower() for w in words)]
        if not rows:
            titles = ", ".join(s.title for s in m.stats[period])
            return f"No stat matches {query!r} in {period}. Available: {titles}."
    lines = [f"{period}: stat | {m.home.name} | {m.away.name}"]
    lines += [" | ".join((s.title, *shown(s))) for s in rows]
    return "\n".join(lines)


def xg_timeline(m: Match, bucket_minutes=15):
    if not m.shots:
        return "No shot data for this match, so no xG timeline."
    bucket = max(5, min(45, int(bucket_minutes)))
    last = max(90, max(s.minute for s in m.shots))
    marks = {}
    for e in m.events:
        if e.kind in ("goal", "red"):
            name = m.home.name if e.side == "home" else m.away.name
            label = f"{'goal' if e.kind == 'goal' else 'red card'} {e.minute} {e.player} ({name})"
            marks.setdefault(minute_of(e.minute) // bucket, []).append(label)
    lines = [f"xG by {bucket}-minute spell, {m.home.name} v {m.away.name} (shots in brackets; cumulative after =>)"]
    cum = {"home": 0.0, "away": 0.0}
    for start in range(0, last + 1, bucket):
        end = start + bucket
        spell = [s for s in m.shots if start <= s.minute < end or (end > last and s.minute >= start)]
        if start >= 90 and not spell:
            continue
        xg = {side: sum(s.xg for s in spell if s.side == side) for side in cum}
        n = {side: sum(1 for s in spell if s.side == side) for side in cum}
        for side in cum:
            cum[side] += xg[side]
        line = (f"{start}-{end}': {xg['home']:.2f} ({n['home']}) v {xg['away']:.2f} ({n['away']})"
                f" => {cum['home']:.2f} v {cum['away']:.2f}")
        if marks.get(start // bucket):
            line += " | " + "; ".join(marks[start // bucket])
        lines.append(line)
    best = sorted(m.shots, key=lambda s: -s.xg)[:5]
    lines.append("Best chances: " + "; ".join(
        f"{s.minute}' {s.player or '?'} ({m.home.name if s.side == 'home' else m.away.name}) "
        f"{s.xg:.2f} xG, {s.result or '?'}{', ' + s.situation if s.situation else ''}" for s in best))
    return "\n".join(lines)


def head_to_head(m: Match, limit=5):
    if not m.head_to_head:
        return "No head-to-head history in the data."
    wins = {m.home.name: 0, m.away.name: 0}
    draws = 0
    for g in m.head_to_head:
        hit = re.match(r"\s*(\d+)\s*[-–:]\s*(\d+)", g.score)
        if not hit:
            continue
        a, b = int(hit.group(1)), int(hit.group(2))
        if a == b:
            draws += 1
        elif (a > b and g.home in wins) or (b > a and g.away in wins):
            wins[g.home if a > b else g.away] += 1
    shown = m.head_to_head[: max(1, min(10, int(limit)))]
    lines = [f"{len(m.head_to_head)} earlier meetings: {m.home.name} {wins[m.home.name]} wins, "
             f"{m.away.name} {wins[m.away.name]} wins, {draws} draws."]
    lines += [f"{g.date[:10]} {g.home} {g.score} {g.away}{' (' + g.competition + ')' if g.competition else ''}"
              for g in shown]
    return "\n".join(lines)


def match_events(m: Match, kinds=None):
    events = [e for e in m.events if not kinds or e.kind in kinds]
    if not events:
        return "No such events."
    name = {"home": m.home.name, "away": m.away.name}
    return "\n".join(f"{e.minute} {e.kind}: {e.player}{' (' + e.detail + ')' if e.detail else ''} [{name[e.side]}]"
                     for e in events)


def player_ratings(m: Match, side=None):
    sides = [side] if side in ("home", "away") else ["home", "away"]
    lines = []
    for s in sides:
        team = m.home if s == "home" else m.away
        rated = m.ratings.get(s) or []
        if rated:
            lines.append(f"{team.name}" + (f" ({team.formation})" if team.formation else "") + ": "
                         + ", ".join(f"{n} {r:.1f}" for n, r in rated))
    if m.player_of_match:
        n, r = m.player_of_match
        lines.append(f"Player of the match: {n}" + (f" {r:.1f}" if r else ""))
    return "\n".join(lines) or "No player ratings for this match."


# ----------------------------------------------------------------- LangChain tools ----

State = Annotated[dict, InjectedState]


@tool
def stats_lookup(period: Literal["All", "FirstHalf", "SecondHalf"] = "All", query: str | None = None,
                 state: State = None) -> str:
    """Team stats for both sides in one period of the match. `query` filters by words in
    the stat name (for example "duels", "pass", "tackles", "touches box"); leave it out for
    every stat. Compare FirstHalf with SecondHalf to see how the game changed."""
    return lookup_stats(state["match"], period, query)


@tool("xg_timeline")
def xg_timeline_tool(bucket_minutes: int = 15, state: State = None) -> str:
    """Expected goals (xG) and shots for each side, spell by spell, with the running total
    and the goals and red cards in each spell, then the five best chances. Use it to see
    who was on top when, and whether the score matched the chances."""
    return xg_timeline(state["match"], bucket_minutes)


@tool("head_to_head")
def head_to_head_tool(limit: int = 5, state: State = None) -> str:
    """The two teams' earlier meetings: the record and the most recent results."""
    return head_to_head(state["match"], limit)


@tool("match_events")
def match_events_tool(kinds: list[Literal["goal", "miss", "red", "var", "sub"]] | None = None,
                      state: State = None) -> str:
    """Goals, missed penalties, red cards, VAR decisions and substitutions, in order, with the
    minute and team. Pass `kinds` to see only some of them."""
    return match_events(state["match"], kinds)


@tool("player_ratings")
def player_ratings_tool(side: Literal["home", "away"] | None = None, state: State = None) -> str:
    """Player ratings (out of 10) for one side or both, best first, with the formation and the
    player of the match."""
    return player_ratings(state["match"], side)


@tool("submit_analysis", args_schema=Analysis)
def submit_analysis(headline: str, points: list[str], verdict: str) -> str:
    """Hand in the finished breakdown. Call this once, last.
    headline: the one tactical story of the match, at most 12 words.
    points: three to five, at most 50 words each, one claim a point, backed by a number from the tools,
    quoted as the tools give it (numbers you add up or work out yourself are rejected).
    verdict: one sentence on what decided it."""
    return "Submitted."


RESEARCH_TOOLS = [stats_lookup, xg_timeline_tool, head_to_head_tool, match_events_tool, player_ratings_tool]

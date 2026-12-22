"""The match-analyst agent, as a LangGraph graph.

    START -> brief -> analyst <-> tools
                       ^   |
              (once)   |   v
                       check -> END

brief     states the plain facts (score, goals, red cards, the headline numbers) and who the
          reader supports, so the model starts from the facts instead of hunting for them
analyst   the model, with the research tools and submit_analysis
tools     runs the research tools; after MAX_ROUNDS it asks the model to hand in
check     takes the submit_analysis arguments (or, failing that, parses a plain reply) and looks
          up every number in them in what the model was shown (grounding.py). The first time
          some aren't there it sends them back to be fixed; after that it drops the points
          that still have one
"""
import operator
import re
from dataclasses import dataclass
from typing import Annotated, Any, TypedDict

from langchain_core.messages import AIMessage, AnyMessage, HumanMessage, SystemMessage, ToolMessage
from langgraph.graph import END, START, StateGraph
from langgraph.graph.message import add_messages
from langgraph.prebuilt import ToolNode
from pydantic import ValidationError

from .grounding import Evidence
from .schema import Analysis, Checks, Match, Usage
from .tools import RESEARCH_TOOLS, minute_of, shown, submit_analysis

MIN_POINTS = 2          # fewer left after the check: no breakdown at all
MAX_ROUNDS = 6          # rounds of tool calls before the model is asked to hand in
HEADLINE_STATS = ("BallPossesion", "expected_goals", "total_shots", "ShotsOnTarget", "big_chance",
                  "accurate_passes", "duel_won", "touches_opp_box")

SYSTEM = """You are a football match analyst writing the morning-after breakdown for a fan who \
slept through the match. They have already seen the score, the goals and the full stats card, \
so don't repeat those back. Your job is the why: the one tactical story that explains the result \
(where the game was won or lost, which phase or zone one side controlled, what changed after a \
goal, a red card or a substitution, whether the score was fair on the chances).

Work from the data, not from reputation. Use the tools to test your idea before you commit to \
it: compare the halves, follow the xG spell by spell, look at the duels and the passing, check \
whose players stood out. Every point you make should carry a number from the tools, quoted as \
the tools give it: don't add up, subtract or average figures yourself, because every number is \
checked against what the tools showed you. If the data \
can't support a tactical claim (no shot map, few stats), say less rather than guess. Never \
name a tactic the numbers don't show (a press, a high line, a switch of system), and never \
invent instructions or quotes. Earlier meetings matter only if they change how this \
result reads.

Write for the reader's side when one is given: name their team plainly and be honest about it, \
win or lose. Plain words, no clichés, no hype. \
They read it on a phone: at most 50 words a point, with the two or three figures that matter most.

When you're done, call submit_analysis once with the headline, three to five points and the verdict."""


class AnalystState(TypedDict):
    match: Match
    focus_team_id: int | None
    messages: Annotated[list[AnyMessage], add_messages]
    rounds: int
    tool_calls: Annotated[int, operator.add]
    first: Analysis | None      # the first submission, before any correction
    checks: Checks
    result: Analysis | None


@dataclass
class Outcome:
    result: Analysis
    first: Analysis
    checks: Checks
    tool_calls: int
    usage: Usage


class AnalysisFailed(RuntimeError):
    pass


def focus_name(m: Match, focus_team_id):
    if focus_team_id is not None:
        if m.home.id == focus_team_id:
            return m.home.name
        if m.away.id == focus_team_id:
            return m.away.name
    return None


def brief_text(m: Match, focus_team_id):
    score = f"{m.home.name} {m.home.score}-{m.away.score} {m.away.name}"
    if m.status == "PEN" and m.pens:
        score += f" ({m.pens[0]}-{m.pens[1]} on penalties)"
    elif m.status == "AET":
        score += " (after extra time)"
    lines = [f"Match: {score}", " · ".join(x for x in (m.league, m.round, m.kickoff[:10]) if x)]
    forms = [f"{t.name} {t.formation}" for t in (m.home, m.away) if t.formation]
    if forms:
        lines.append("Formations: " + ", ".join(forms))
    names = {"home": m.home.name, "away": m.away.name}
    key = [e for e in m.events if e.kind in ("goal", "red")]
    if key:
        lines.append("Goals and red cards: " + "; ".join(
            f"{e.minute} {e.player}{' (' + e.detail + ')' if e.detail else ''} {e.kind} for {names[e.side]}"
            for e in sorted(key, key=lambda e: minute_of(e.minute))))
    top = {s.key: s for s in m.stats.get("All", [])}
    headline = [top[k] for k in HEADLINE_STATS if k in top]
    if headline:
        lines.append("Headline stats (home v away): " + "; ".join(f"{s.title} {' v '.join(shown(s))}" for s in headline))
    have = [p for p in ("All", "FirstHalf", "SecondHalf") if p in m.stats]
    lines.append(f"Data available: stats for {', '.join(have) or 'no period'}; "
                 f"{len(m.shots)} shots with xG; {len(m.head_to_head)} earlier meetings; "
                 f"ratings for {len(m.ratings.get('home', []))} + {len(m.ratings.get('away', []))} players.")
    who = focus_name(m, focus_team_id)
    lines.append(f"The reader supports {who}." if who else "The reader supports neither side: stay neutral.")
    return "\n".join(lines)


def parse_reply(text):
    """A plain-text answer, for when the model replies instead of calling submit_analysis."""
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    if not lines:
        return None
    headline = re.sub(r"^[#*\s]+|[*\s]+$", "", lines[0])
    verdict = ""
    points = []
    for ln in lines[1:]:
        if re.match(r"(?i)^\**verdict\**\s*:", ln):
            verdict = ln.split(":", 1)[1].strip(" *")
        elif re.match(r"^([-•*]|\d+[.)])\s+", ln):
            points.append(re.sub(r"^([-•*]|\d+[.)])\s+", "", ln))
        elif not points:
            points.append(ln)
    if not points:
        return None
    return Analysis(headline=headline, points=points, verdict=verdict or points[-1])


def text_of(msg: AIMessage):
    if isinstance(msg.content, str):
        return msg.content
    return "\n".join(b.get("text", "") for b in msg.content if isinstance(b, dict) and b.get("type") == "text")


def evidence_in(messages):
    """What the model was shown: the brief and the research tools' answers. Not its own words,
    nor the check's replies, which repeat the numbers that failed."""
    return Evidence([messages[0].content] + [str(m.content) for m in messages if isinstance(m, ToolMessage) and m.name in RESEARCH])


def unsupported(evidence, a: Analysis):
    """The numbers in each part of the breakdown that the evidence doesn't have."""
    return {"headline": evidence.unsupported(a.headline), "points": [evidence.unsupported(p) for p in a.points],
            "verdict": evidence.unsupported(a.verdict)}


def all_bad(bad):
    return [*bad["headline"], *(n for p in bad["points"] for n in p), *bad["verdict"]]


def usage_of(messages):
    total = Usage()
    for m in messages:
        u = getattr(m, "usage_metadata", None)
        if u:
            total.input_tokens += u["input_tokens"]
            total.output_tokens += u["output_tokens"]
            total.cached_tokens += (u.get("input_token_details") or {}).get("cache_read") or 0
    return total


RESEARCH = {t.name for t in RESEARCH_TOOLS}
HAND_IN = "Nothing was handed in. Call submit_analysis with your analysis."


def is_empty(msg):
    return not (text_of(msg).strip() or msg.tool_calls or msg.invalid_tool_calls)


def submission(msg):
    """The analysis in the model's message, or None if there isn't one."""
    for call in getattr(msg, "tool_calls", None) or []:
        if call["name"] == "submit_analysis":
            try:
                return Analysis(**call["args"])
            except ValidationError as e:
                raise AnalysisFailed(f"the analysis came back malformed: {e.error_count()} problem(s)") from None
    if (getattr(msg, "response_metadata", None) or {}).get("stop_reason") == "refusal":
        raise AnalysisFailed("the model declined to analyse this match")
    return parse_reply(text_of(msg)) if isinstance(msg, AIMessage) and not (msg.tool_calls or msg.invalid_tool_calls) else None


def send_back(msg, bad):
    """The messages that ask for a corrected analysis. Every tool call needs an answer."""
    text = (f"Not accepted: these numbers aren't in anything the tools showed you: {', '.join(dict.fromkeys(all_bad(bad)))}. "
            "Replace each with a figure exactly as a tool gave it, or make the point without it, then call submit_analysis again.")
    calls = getattr(msg, "tool_calls", None) or []
    if not calls:
        return [HumanMessage(text)]
    return [ToolMessage(text if c["name"] == "submit_analysis" else "Not run.", tool_call_id=c["id"], name="submit_analysis")
            for c in calls] + answer_unreadable(msg)


def answer_unreadable(msg):
    """An answer for each tool call whose arguments weren't valid JSON: the API refuses the next
    request if any call is left without one."""
    return [ToolMessage("The arguments weren't valid JSON. Call it again.", tool_call_id=c["id"], name="unreadable")
            for c in getattr(msg, "invalid_tool_calls", None) or [] if c.get("id")]


def prune(a: Analysis, bad):
    """The analysis without what still has an unsupported number: (analysis, points dropped)."""
    if bad["headline"]:
        raise AnalysisFailed(f"the headline has numbers the data doesn't: {', '.join(bad['headline'])}")
    points = [p for p, b in zip(a.points, bad["points"]) if not b]
    if len(points) < MIN_POINTS:
        raise AnalysisFailed(f"only {len(points)} of {len(a.points)} points had numbers the data supports")
    return a.model_copy(update={"points": points, "verdict": "" if bad["verdict"] else a.verdict}), len(a.points) - len(points)


def build_graph(llm, max_rounds=MAX_ROUNDS):
    """The compiled graph. `llm` is any LangChain chat model that supports bind_tools
    (DeepSeek's by default, a scripted fake in the tests)."""
    model = llm.bind_tools([*RESEARCH_TOOLS, submit_analysis])
    run_tools = ToolNode(RESEARCH_TOOLS, handle_tool_errors=True)

    def brief(state: AnalystState) -> dict[str, Any]:
        return {"messages": [HumanMessage(brief_text(state["match"], state.get("focus_team_id")))],
                "rounds": 0, "tool_calls": 0, "first": None, "checks": Checks(), "result": None}

    async def analyst(state: AnalystState) -> dict[str, Any]:
        said = [m for m in state["messages"] if not (isinstance(m, AIMessage) and is_empty(m))]  # an API may refuse those
        reply = await model.ainvoke([SystemMessage(SYSTEM), *said])
        return {"messages": [reply], "tool_calls": sum(c["name"] != "submit_analysis" for c in reply.tool_calls)}

    def route(state: AnalystState) -> str:
        last = state["messages"][-1]
        calls = getattr(last, "tool_calls", None) or []
        unreadable = answer_unreadable(last)
        if not (calls or unreadable) or any(c["name"] == "submit_analysis" for c in calls):
            return "check"
        if state["rounds"] > max_rounds:  # asked to hand in and still researching: stop here
            return "check"
        return "tools"

    async def tools(state: AnalystState) -> dict[str, Any]:
        last = state["messages"][-1]
        msgs = list((await run_tools.ainvoke(state))["messages"]) if last.tool_calls else []
        msgs += answer_unreadable(last)
        rounds = state["rounds"] + 1
        if rounds >= max_rounds:
            msgs.append(HumanMessage("That's your research budget. Call submit_analysis now with what you have."))
        return {"messages": msgs, "rounds": rounds}

    def check(state: AnalystState) -> dict[str, Any]:
        last, first = state["messages"][-1], state["first"]
        try:
            found = submission(last) or first  # no second submission: what's left of the first
        except AnalysisFailed:
            if first is None:
                raise
            found = first
        if found is None and is_empty(last) and not any(m.content == HAND_IN for m in state["messages"]):
            return {"messages": [HumanMessage(HAND_IN)]}  # it happens now and then: ask once
        if found is None:
            raise AnalysisFailed("no analysis came back")
        bad = unsupported(evidence_in(state["messages"]), found)
        n = len(all_bad(bad))
        if first is None:
            checks = Checks(unsupported_first=n, revised=n > 0)
            if n:
                return {"messages": send_back(last, bad), "first": found, "checks": checks}
            return {"first": found, "checks": checks, "result": found}
        result, dropped = prune(found, bad)
        return {"checks": state["checks"].model_copy(update={"dropped": dropped}), "result": result}

    g = StateGraph(AnalystState)
    g.add_node("brief", brief)
    g.add_node("analyst", analyst)
    g.add_node("tools", tools)
    g.add_node("check", check)
    g.add_edge(START, "brief")
    g.add_edge("brief", "analyst")
    g.add_conditional_edges("analyst", route, {"tools": "tools", "check": "check"})
    g.add_edge("tools", "analyst")
    g.add_conditional_edges("check", lambda state: "done" if state["result"] else "analyst", {"done": END, "analyst": "analyst"})
    return g.compile()


async def analyse(graph, match: Match, focus_team_id=None, max_rounds=MAX_ROUNDS) -> Outcome:
    """Run the graph on one match."""
    out = await graph.ainvoke({"match": match, "focus_team_id": focus_team_id, "messages": []},
                              config={"recursion_limit": 4 * max_rounds + 16})
    return Outcome(out["result"], out["first"], out["checks"], out["tool_calls"], usage_of(out["messages"]))

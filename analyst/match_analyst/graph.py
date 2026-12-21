"""The match-analyst agent, as a LangGraph graph.

    START -> brief -> analyst <-> tools
                         |
                         v
                      finalize -> END

brief     states the plain facts (score, goals, red cards, the headline numbers) and who the
          reader supports, so the model starts from the facts instead of hunting for them
analyst   the model, with the research tools and submit_analysis
tools     runs the research tools; after MAX_ROUNDS it asks the model to hand in
finalize  takes the submit_analysis arguments (or, failing that, parses a plain reply)
"""
import operator
import re
from typing import Annotated, Any, TypedDict

from langchain_core.messages import AIMessage, AnyMessage, HumanMessage, SystemMessage
from langgraph.graph import END, START, StateGraph
from langgraph.graph.message import add_messages
from langgraph.prebuilt import ToolNode
from pydantic import ValidationError

from .schema import Analysis, Match
from .tools import RESEARCH_TOOLS, minute_of, submit_analysis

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
whose players stood out. Every point you make should carry a number from the tools. If the data \
can't support a tactical claim (no shot map, few stats), say less rather than guess. Never \
name a tactic the numbers don't show (a press, a high line, a switch of system), and never \
invent instructions or quotes. Earlier meetings matter only if they change how this \
result reads.

Write for the reader's side when one is given: name their team plainly and be honest about it, \
win or lose. Plain words, no clichés, no hype.

When you're done, call submit_analysis once with the headline, three to five points and the verdict."""


class AnalystState(TypedDict):
    match: Match
    focus_team_id: int | None
    messages: Annotated[list[AnyMessage], add_messages]
    rounds: int
    tool_calls: Annotated[int, operator.add]
    result: Analysis | None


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
    shown = [top[k] for k in HEADLINE_STATS if k in top]
    if shown:
        lines.append("Headline stats (home v away): " + "; ".join(f"{s.title} {s.home} v {s.away}" for s in shown))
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


def build_graph(llm, max_rounds=MAX_ROUNDS):
    """The compiled graph. `llm` is any LangChain chat model that supports bind_tools
    (DeepSeek's by default, a scripted fake in the tests)."""
    model = llm.bind_tools([*RESEARCH_TOOLS, submit_analysis])
    run_tools = ToolNode(RESEARCH_TOOLS, handle_tool_errors=True)

    def brief(state: AnalystState) -> dict[str, Any]:
        return {"messages": [HumanMessage(brief_text(state["match"], state.get("focus_team_id")))],
                "rounds": 0, "tool_calls": 0, "result": None}

    async def analyst(state: AnalystState) -> dict[str, Any]:
        reply = await model.ainvoke([SystemMessage(SYSTEM), *state["messages"]])
        return {"messages": [reply], "tool_calls": sum(c["name"] != "submit_analysis" for c in reply.tool_calls)}

    def route(state: AnalystState) -> str:
        last = state["messages"][-1]
        calls = getattr(last, "tool_calls", None) or []
        if not calls or any(c["name"] == "submit_analysis" for c in calls):
            return "finalize"
        if state["rounds"] > max_rounds:  # asked to hand in and still researching: stop here
            return "finalize"
        return "tools"

    async def tools(state: AnalystState) -> dict[str, Any]:
        out = await run_tools.ainvoke(state)
        rounds = state["rounds"] + 1
        msgs = list(out["messages"])
        if rounds >= max_rounds:
            msgs.append(HumanMessage("That's your research budget. Call submit_analysis now with what you have."))
        return {"messages": msgs, "rounds": rounds}

    def finalize(state: AnalystState) -> dict[str, Any]:
        last = state["messages"][-1]
        for call in getattr(last, "tool_calls", None) or []:
            if call["name"] == "submit_analysis":
                try:
                    return {"result": Analysis(**call["args"])}
                except ValidationError as e:
                    raise AnalysisFailed(f"the analysis came back malformed: {e.error_count()} problem(s)") from None
        stop = (getattr(last, "response_metadata", None) or {}).get("stop_reason")
        if stop == "refusal":
            raise AnalysisFailed("the model declined to analyse this match")
        parsed = parse_reply(text_of(last)) if isinstance(last, AIMessage) else None
        if parsed is None:
            raise AnalysisFailed(f"no analysis came back (stop reason: {stop or 'unknown'})")
        return {"result": parsed}

    g = StateGraph(AnalystState)
    g.add_node("brief", brief)
    g.add_node("analyst", analyst)
    g.add_node("tools", tools)
    g.add_node("finalize", finalize)
    g.add_edge(START, "brief")
    g.add_edge("brief", "analyst")
    g.add_conditional_edges("analyst", route, {"tools": "tools", "finalize": "finalize"})
    g.add_edge("tools", "analyst")
    g.add_edge("finalize", END)
    return g.compile()


async def analyse(graph, match: Match, focus_team_id=None, max_rounds=MAX_ROUNDS):
    """Run the graph on one match; (Analysis, number of tool calls)."""
    out = await graph.ainvoke({"match": match, "focus_team_id": focus_team_id, "messages": []},
                              config={"recursion_limit": 4 * max_rounds + 10})
    return out["result"], out["tool_calls"]

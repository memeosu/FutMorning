"""The agent: the brief, the tool loop, its budget, and handing in the analysis."""
import pytest
from conftest import BARCA, REAL, SUBMIT, asks, call
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage

from match_analyst.graph import AnalysisFailed, analyse, brief_text, build_graph, parse_reply


async def test_the_agent_researches_then_hands_in(model, match):
    llm = model(asks(call("stats_lookup", {"period": "SecondHalf", "query": "duels"}), call("xg_timeline", {}, 1)),
                asks(call("player_ratings", {"side": "away"})),
                asks(call("submit_analysis", SUBMIT)))
    result, calls = await analyse(build_graph(llm), match, REAL)
    assert result.headline == SUBMIT["headline"] and len(result.points) == 3
    assert calls == 3  # research calls; handing in isn't counted
    second = llm.seen[1]
    results = [m for m in second if isinstance(m, ToolMessage)]
    assert [r.name for r in results] == ["stats_lookup", "xg_timeline"]  # both parallel calls answered
    assert results[0].content.endswith("Duels won | 19 | 34")
    assert {t["name"] if isinstance(t, dict) else t.name for t in llm.tools} >= {"stats_lookup", "submit_analysis"}


def test_the_brief_gives_the_facts_and_the_readers_side(match):
    text = brief_text(match, REAL)
    assert text.startswith("Match: Real Madrid 1-2 Barcelona\nLaLiga · Round 14 · 2026-11-29")
    assert "21' Vinícius Júnior (assist Bellingham) goal for Real Madrid; 64' Raphinha goal for Barcelona" in text
    assert "Expected goals (xG) 0.93 v 1.88" in text
    assert "7 shots with xG; 4 earlier meetings" in text
    assert text.endswith("The reader supports Real Madrid.")
    assert brief_text(match, BARCA).endswith("supports Barcelona.")
    assert brief_text(match, None).endswith("stay neutral.")
    pens = match.model_copy(update={"status": "PEN", "pens": [4, 3]})
    assert "(4-3 on penalties)" in brief_text(pens, None)
    assert "(after extra time)" in brief_text(match.model_copy(update={"status": "AET"}), None)


async def test_after_the_budget_the_model_is_asked_to_hand_in(model, match):
    research = [asks(call("match_events", {}, i)) for i in range(2)]
    llm = model(*research, asks(call("submit_analysis", SUBMIT)))
    result, calls = await analyse(build_graph(llm, max_rounds=2), match, REAL, max_rounds=2)
    assert result.verdict == SUBMIT["verdict"]
    nudge = llm.seen[2][-1]
    assert isinstance(nudge, HumanMessage) and "submit_analysis now" in nudge.content


async def test_a_model_that_never_hands_in_fails(model, match):
    llm = model(*[asks(call("match_events", {}, i)) for i in range(4)])
    with pytest.raises(AnalysisFailed, match="no analysis came back"):
        await analyse(build_graph(llm, max_rounds=2), match, REAL, max_rounds=2)


async def test_a_plain_reply_is_used_when_the_model_doesnt_call_the_tool(model, match):
    reply = AIMessage(content=[{"type": "text", "text": "**Madrid lost the middle**\n\n- Duels 19-34 after the break.\n"
                                                        "- Barcelona's xG 1.47 after the hour.\n\nVerdict: the midfield decided it."}])
    result, _ = await analyse(build_graph(model(reply)), match, REAL)
    assert result.headline == "Madrid lost the middle"
    assert result.points == ["Duels 19-34 after the break.", "Barcelona's xG 1.47 after the hour."]
    assert result.verdict == "the midfield decided it."


async def test_a_malformed_hand_in_fails_cleanly(model, match):
    with pytest.raises(AnalysisFailed, match="malformed"):
        await analyse(build_graph(model(asks(call("submit_analysis", {"headline": "No points"})))), match, None)


async def test_a_refusal_fails_cleanly(model, match):
    refused = AIMessage(content="", response_metadata={"stop_reason": "refusal"})
    with pytest.raises(AnalysisFailed, match="declined"):
        await analyse(build_graph(model(refused)), match, None)


def test_parse_reply_edge_cases():
    assert parse_reply("") is None
    assert parse_reply("Just a headline") is None
    one = parse_reply("Headline\nA paragraph with no bullet.")
    assert one.points == ["A paragraph with no bullet."] and one.verdict == "A paragraph with no bullet."


def test_long_answers_are_trimmed():
    from match_analyst.schema import Analysis
    a = Analysis(headline="x" * 300, points=[f"point {i}" for i in range(8)] + ["  "], verdict="y " * 300)
    assert len(a.headline) == 120 and a.headline.endswith("…")
    assert len(a.points) == 5 and len(a.verdict) <= 300

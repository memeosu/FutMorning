"""The agent: the brief, the tool loop, its budget, and handing in the analysis."""
import pytest
from conftest import BARCA, REAL, SUBMIT, asks, call
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage

from match_analyst.graph import AnalysisFailed, analyse, brief_text, build_graph, parse_reply
from match_analyst.schema import Checks, Usage


async def test_the_agent_researches_then_hands_in(model, match):
    llm = model(asks(call("stats_lookup", {"period": "SecondHalf", "query": "duels"}), call("xg_timeline", {}, 1)),
                asks(call("player_ratings", {"side": "away"})),
                asks(call("submit_analysis", SUBMIT)))
    out = await analyse(build_graph(llm), match, REAL)
    assert out.result.headline == SUBMIT["headline"] and len(out.result.points) == 3
    assert out.tool_calls == 3  # research calls; handing in isn't counted
    assert out.checks == Checks() and out.first == out.result  # every number was in the data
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
    out = await analyse(build_graph(llm, max_rounds=2), match, REAL, max_rounds=2)
    assert out.result.verdict == SUBMIT["verdict"]
    nudge = llm.seen[2][-1]
    assert isinstance(nudge, HumanMessage) and "submit_analysis now" in nudge.content


async def test_an_empty_reply_is_asked_once_to_hand_in(model, match):
    llm = model(AIMessage(content=""), asks(call("submit_analysis", SUBMIT)))
    out = await analyse(build_graph(llm), match, REAL)
    assert out.result.verdict == SUBMIT["verdict"]
    assert "Nothing was handed in" in llm.seen[1][-1].content
    assert not any(isinstance(m, AIMessage) for m in llm.seen[1])  # the empty reply isn't sent back
    with pytest.raises(AnalysisFailed, match="no analysis came back"):
        await analyse(build_graph(model(AIMessage(content=""), AIMessage(content=""))), match, REAL)


async def test_a_model_that_never_hands_in_fails(model, match):
    llm = model(*[asks(call("match_events", {}, i)) for i in range(4)])
    with pytest.raises(AnalysisFailed, match="no analysis came back"):
        await analyse(build_graph(llm, max_rounds=2), match, REAL, max_rounds=2)


async def test_a_plain_reply_is_used_when_the_model_doesnt_call_the_tool(model, match):
    reply = AIMessage(content=[{"type": "text", "text": "**Madrid lost the middle**\n\n- Shots 9-15.\n"
                                                        "- Barcelona's xG 1.88 was twice Madrid's.\n\nVerdict: the midfield decided it."}])
    result = (await analyse(build_graph(model(reply)), match, REAL)).result
    assert result.headline == "Madrid lost the middle"
    assert result.points == ["Shots 9-15.", "Barcelona's xG 1.88 was twice Madrid's."]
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
    long = Analysis(headline="h", points=["Shots were 9-15. " * 40], verdict="")
    assert len(long.points[0]) <= 500 and long.points[0].endswith("9-15.")  # cut after a whole sentence


def with_points(*points, **kw):
    return {**SUBMIT, "points": [*SUBMIT["points"][:2], *points], **kw}


def tokens(msg, n_in, n_out, cached=0):
    msg.usage_metadata = {"input_tokens": n_in, "output_tokens": n_out, "total_tokens": n_in + n_out,
                          "input_token_details": {"cache_read": cached}}
    return msg


async def test_numbers_the_data_doesnt_have_are_sent_back_once(model, match):
    llm = model(tokens(asks(call("submit_analysis", with_points("Madrid won 58% of duels.")), call("match_events", {}, 1)), 1000, 50),
                tokens(asks(call("submit_analysis", with_points("Madrid had 9 shots."))), 1200, 60, cached=1000))
    out = await analyse(build_graph(llm), match, REAL)
    assert out.result.points[-1] == "Madrid had 9 shots." and out.first.points[-1] == "Madrid won 58% of duels."
    assert out.checks == Checks(unsupported_first=1, revised=True, dropped=0)
    answers = [m for m in llm.seen[1] if isinstance(m, ToolMessage)]
    assert "58%" in answers[0].content and answers[1].content == "Not run."  # both calls answered
    assert out.usage == Usage(input_tokens=2200, cached_tokens=1000, output_tokens=110)


async def test_a_point_that_still_has_one_is_dropped_and_so_is_the_verdict(model, match):
    bad = asks(call("submit_analysis", with_points("Madrid won 58% of duels.", verdict="58% decided it.")))
    out = await analyse(build_graph(model(bad, bad.model_copy())), match, REAL)
    assert out.result.points == SUBMIT["points"][:2] and out.result.verdict == ""
    assert out.checks.dropped == 1  # and naming the number in the reply sent back didn't make it evidence


@pytest.mark.parametrize("change, why", [({"headline": "Madrid's 77% night"}, "headline"),
                                         ({"points": ["77% of it.", "78% of it.", "Shots 9-15."]}, "only 1 of 3")])
async def test_a_breakdown_with_too_little_left_fails(model, match, change, why):
    args = {**SUBMIT, **change}
    with pytest.raises(AnalysisFailed, match=why):
        await analyse(build_graph(model(*[asks(call("submit_analysis", args, i)) for i in range(2)])), match, REAL)


@pytest.mark.parametrize("second", [asks(call("submit_analysis", {"headline": "No points"})), AIMessage(content="")])
async def test_without_a_usable_second_submission_the_first_is_pruned(model, match, second):
    first = asks(call("submit_analysis", with_points("Madrid won 58% of duels.")))
    out = await analyse(build_graph(model(first, second)), match, REAL)
    assert out.result.points == SUBMIT["points"][:2] and out.checks.dropped == 1


async def test_a_plain_reply_is_sent_back_too(model, match):
    llm = model(AIMessage(content="Headline\n- 77% of it.\n- Shots 9-15.\n- xG 1.88."), asks(call("submit_analysis", SUBMIT)))
    out = await analyse(build_graph(llm), match, REAL)
    assert out.result.headline == SUBMIT["headline"] and isinstance(llm.seen[1][-1], HumanMessage)


async def test_calls_with_unreadable_arguments_are_answered_too(model, match):
    """The API refuses a request that leaves any tool call unanswered."""
    broken = {"name": "stats_lookup", "args": '{"period": ', "id": "broken", "error": "bad JSON", "type": "invalid_tool_call"}
    some = AIMessage(content="", tool_calls=[call("match_events")], invalid_tool_calls=[broken])
    only = AIMessage(content="", invalid_tool_calls=[{**broken, "id": "broken2"}])
    beside = AIMessage(content="", tool_calls=[call("submit_analysis", with_points("77% of it."))],
                       invalid_tool_calls=[{**broken, "id": "broken3"}])
    llm = model(some, only, beside, asks(call("submit_analysis", SUBMIT, 1)))
    out = await analyse(build_graph(llm), match, REAL)
    assert out.result.points == SUBMIT["points"]
    answered = {m.tool_call_id for m in llm.seen[-1] if isinstance(m, ToolMessage)}
    assert {"broken", "broken2", "broken3", "toolu_match_events_0", "toolu_submit_analysis_0"} <= answered

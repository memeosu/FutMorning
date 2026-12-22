"""The tactical breakdown: what the bot sends the analyst service, and how the answer reaches each chat."""
import json

import pytest
import test_delivery
from test_delivery import KEY, run

from factories import BARCA, REAL, load, primary_match, user
from futmorning import analysis
from futmorning.primary import from_primary

# the Telegram and Worker stand-ins from the delivery tests
telegram, worker, worker_with_history = test_delivery.telegram, test_delivery.worker, test_delivery.worker_with_history

ANSWER = {"headline": "Madrid's press won the ball back high", "points": ["Duels 29–21 before the break.", "xG 1.84 v 0.92."],
          "verdict": "Pressing <decided> it.", "tool_calls": 3}


def rich_match():
    """The factory match plus what only the analyst reads: halves, the shot map, earlier meetings, a substitution."""
    d = primary_match()
    d["general"]["matchId"] = 4002
    d["content"]["stats"]["Periods"]["FirstHalf"] = {"stats": [{"title": "Top stats", "stats": [
        {"key": "duel_won", "title": "Duels won", "stats": [29, 21]},
        {"key": "half_title", "title": "Header row", "type": "title", "stats": None},
        {"key": "expected_goals", "title": "Expected goals (xG)", "stats": ["1.10", None]}]}]}
    d["content"]["shotmap"] = {"shots": [
        {"teamId": REAL, "min": 12, "expectedGoals": 0.41, "eventType": "Goal", "playerName": "Vinícius Júnior",
         "situation": "OpenPlay"},
        {"teamId": BARCA, "min": 90, "minAdded": 3, "expectedGoals": 0.76, "eventType": "Miss", "playerName": "Lewandowski"},
        {"teamId": BARCA, "min": None}]}
    d["content"]["h2h"] = {"matches": [
        {"time": {"utcTime": "2026-04-12T19:00:00Z"}, "home": {"name": "Barcelona"}, "away": {"name": "Real Madrid"},
         "status": {"scoreStr": "2 - 2"}, "league": {"name": "LaLiga"}},
        {"time": {"utcTime": "2026-08-01T19:00:00Z"}, "home": {"name": "Barcelona"}, "away": {"name": "Real Madrid"},
         "status": {}}]}  # not played: left out
    d["content"]["matchFacts"]["events"]["events"].append(
        {"type": "Substitution", "time": 46, "isHome": False, "swap": [{"name": "Pedri"}, {"name": "Gavi"}]})
    return d


def built():
    d = rich_match()
    m = from_primary(d, {REAL})
    m["match_id"] = 4002
    return m


def test_the_payload_carries_the_stats_and_events():
    p = analysis.match_payload(built(), REAL, 4002)
    assert p["focus_team_id"] == REAL
    mt = p["match"]
    assert mt["match_id"] == "4002" and mt["status"] == "FT" and mt["league"] == "LaLiga"
    assert mt["home"] == {"id": REAL, "name": "Real Madrid", "score": 2, "formation": "4-3-3"}
    assert mt["stats"]["FirstHalf"] == [{"key": "duel_won", "title": "Duels won", "home": "29", "away": "21"}]
    assert {"key": "expected_goals", "title": "expected_goals", "home": "1.84", "away": "0.92"} in mt["stats"]["All"]
    assert mt["shots"] == [
        {"minute": 12, "side": "home", "xg": 0.41, "result": "Goal", "player": "Vinícius Júnior", "situation": "OpenPlay"},
        {"minute": 93, "side": "away", "xg": 0.76, "result": "Miss", "player": "Lewandowski", "situation": ""}]
    assert mt["head_to_head"] == [{"date": "2026-04-12T19:00:00Z", "home": "Barcelona", "away": "Real Madrid",
                                   "score": "2 - 2", "competition": "LaLiga"}]
    kinds = [(e["kind"], e["minute"], e["side"], e["detail"]) for e in mt["events"]]
    assert ("goal", "45+2'", "home", "own goal") in kinds and ("goal", "77'", "away", "penalty") in kinds
    assert ("red", "70'", "home", "second yellow") in kinds and ("var", "75'", "away", "Penalty confirmed") in kinds
    assert ("sub", "46'", "away", "for Gavi") in kinds
    assert mt["ratings"]["away"][0] == ["Lamine Yamal", 7.9]
    assert mt["player_of_match"] == ["Vinícius Júnior", 8.9]
    json.dumps(p)  # it goes over the wire as is


def test_each_user_reads_it_from_their_own_side():
    m = built()
    assert analysis.focus_of(m, user("1")) == REAL
    assert analysis.focus_of(m, user("2", teams=((BARCA, "Barcelona"),))) == BARCA
    both = user("3", teams=((BARCA, "Barcelona"), (REAL, "Real Madrid")))
    assert analysis.focus_of(m, both) == BARCA  # their first team
    assert analysis.focus_of(m, user("4", teams=((9875, "Juventus"),))) is None


def test_the_message_is_escaped_for_telegram():
    text = analysis.analysis_text(ANSWER)
    assert text.startswith("🧠 <b>Madrid's press won the ball back high</b>\n\n▸ Duels 29–21")
    assert text.endswith("<i>Pressing &lt;decided&gt; it.</i>")


def test_the_request_goes_to_the_service_with_the_key(patch, monkeypatch):
    seen = {}

    def fake_http(url, *, headers=None, data=None, timeout=30, **kw):
        seen.update(url=url, headers=headers, body=json.loads(data), timeout=timeout)
        return json.dumps(ANSWER).encode()
    monkeypatch.setenv("ANALYST_API_KEY", "k")
    patch("ANALYST_URL", "http://analyst.futmorning")
    monkeypatch.setattr(analysis, "http", fake_http)
    assert analysis.request_analysis({"match": {}}) == ANSWER
    assert seen["url"] == "http://analyst.futmorning/v1/analyses"
    assert seen["headers"]["Authorization"] == "Bearer k" and seen["timeout"] == analysis.ANALYST_TIMEOUT


@pytest.fixture
def analyst(patch):
    """The analyst service, in memory: records what it was asked."""
    asked = []

    def answer(payload, timeout):
        asked.append(payload["focus_team_id"])
        return {**ANSWER, "headline": f"Breakdown for {payload['focus_team_id']}"}
    patch("ANALYST_URL", "http://analyst")
    patch("request_analysis", answer)
    patch("primary_match", lambda mid: rich_match())
    return asked


def test_the_breakdown_comes_after_everything_else_and_is_asked_for_once(telegram, cfg, worker_with_history, analyst):
    w = worker_with_history
    state = {}
    run([user("1"), user("2")], cfg, state)
    assert analyst == [REAL]  # one analysis for both Madrid fans
    sent = telegram.to("1")
    assert [m for m, _ in sent] == ["sendMediaGroup", "sendMessage"]
    assert sent[1][1]["text"].startswith("🎬")  # the card and the link don't wait for the analyst
    assert w.status("1", "analysis") == w.status("2", "analysis") == "queued"  # plain text: the queue sends it
    assert [[s["kind"] for s in j["steps"]] for j in w.jobs if j["chat"] == "2"] == [["report", "link"], ["analysis"]]
    texts = [j["steps"][-1]["calls"][0]["body"]["text"] for j in w.jobs if j["steps"][-1]["kind"] == "analysis"]
    assert len(texts) == 2 and all(t.startswith(f"🧠 <b>Breakdown for {REAL}</b>") for t in texts)

    before, jobs = len(telegram.calls), len(w.jobs)
    run([user("1"), user("2")], cfg, state)
    assert analyst == [REAL] and (len(telegram.calls), len(w.jobs)) == (before, jobs), "kept in the match state, sent once"


def test_fans_of_each_side_get_their_own(telegram, cfg, worker_with_history, analyst):
    run([user("1"), user("2", teams=((BARCA, "Barcelona"),)), user("3")], cfg, {})
    assert sorted(analyst) == [REAL, BARCA]  # one per side, however many fans each has
    got = {j["chat"]: j["steps"][0]["calls"][0]["body"]["text"] for j in worker_with_history.jobs if j["steps"][0]["kind"] == "analysis"}
    assert got["1"].startswith(f"🧠 <b>Breakdown for {REAL}</b>") and got["3"] == got["1"]
    assert got["2"].startswith(f"🧠 <b>Breakdown for {BARCA}</b>")


def test_only_chats_that_got_the_report_get_the_breakdown(telegram, cfg, patch, worker_with_history, analyst):
    def blocked(*a, **kw):
        raise RuntimeError("HTTP 403: bot was blocked by the user")
    patch("tg_call", blocked)
    run([user("1")], cfg, {})
    assert analyst == [] and worker_with_history.status("1", "analysis") is None


def test_each_new_analysis_reports_its_time_and_cost(telegram, cfg, patch, worker_with_history, analyst):
    patch("request_analysis", lambda payload, timeout: {
        **ANSWER, "verdict": "", "model": "m", "seconds": 41.5,
        "usage": {"input_tokens": 9000, "cached_tokens": 4000, "output_tokens": 1200, "cost_usd": 0.0042},
        "checks": {"unsupported_first": 2, "revised": True, "dropped": 1}})
    state = {}
    run([user("1")], cfg, state)
    run([user("1")], cfg, state, force=True)  # /report: sent again, not analysed again
    assert worker_with_history.analyses == [{
        "match_key": KEY, "focus": str(REAL), "model": "m", "seconds": 41.5, "input_tokens": 9000, "cached_tokens": 4000,
        "output_tokens": 1200, "cost_usd": 0.0042, "tool_calls": 3, "revised": True, "unsupported_first": 2, "dropped": 1}]
    assert state[KEY]["analysis"][str(REAL)].endswith("xG 1.84 v 0.92.")  # no verdict line


def test_an_older_analyst_and_worker_are_fine(telegram, cfg, worker_with_history, analyst, capsys):
    worker_with_history.old = True
    run([user("1")], cfg, {})
    assert worker_with_history.status("1", "analysis") == "queued"
    assert "analysis figures not saved" in capsys.readouterr().out


def test_analyses_stop_when_the_run_is_out_of_time(telegram, cfg, patch, worker_with_history, analyst, capsys):
    patch("BUDGET", 10)
    run([user("1")], cfg, {})
    assert analyst == [] and "out of time" in capsys.readouterr().out
    assert worker_with_history.status("1") == "sent"

def test_a_failing_analyst_never_holds_up_the_report(telegram, cfg, worker_with_history, patch, capsys):
    patch("ANALYST_URL", "http://analyst")
    patch("primary_match", lambda mid: rich_match())

    def down(payload, timeout):
        raise RuntimeError("HTTP 502 from http://analyst: the model declined")
    patch("request_analysis", down)
    state = {}
    run([user("1")], cfg, state)
    assert [m for m, _ in telegram.to("1")] == ["sendMediaGroup", "sendMessage"]
    assert "🧠" not in telegram.to("1")[1][1]["text"]
    assert worker_with_history.status("1", "analysis") is None
    assert state[KEY]["analysis"] == {}  # not kept: the next run asks again
    assert "the analyst failed" in capsys.readouterr().out


def test_without_the_service_nothing_changes(telegram, cfg, worker_with_history, patch):
    patch("ANALYST_URL", "")

    def never(payload, timeout):
        raise AssertionError("the analyst shouldn't be asked")
    patch("request_analysis", never)
    run([user("1")], cfg, {})
    assert [m for m, _ in telegram.to("1")] == ["sendMediaGroup", "sendMessage"]


def test_the_payload_matches_the_shared_contract():
    """tests/fixtures/analysis_request.json is what the analyst service's tests read too
    (analyst/tests/test_contract.py): change the payload, then regenerate that file."""
    assert analysis.match_payload(built(), REAL, 4002) == load("analysis_request.json")

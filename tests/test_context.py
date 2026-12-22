"""The season context line: what it says, and what it won't claim."""
import pytest

import bot
from factories import BARCA, REAL, at, primary_match
from futmorning import context, history
from futmorning.primary import from_primary


def game(score, xg=1.5, against=1.0, status="FT", home=1, mid=0):
    gf, ga = map(int, score.split("-"))
    return {"match_id": str(mid), "home": home, "goals_for": gf, "goals_against": ga, "xg": xg, "opponent_xg": against, "status": status}


def say(now, *past, complete=True):  # past: newest first
    return context.facts(now, list(past), complete)


W, D, L = game("2-1"), game("1-1"), game("1-2")
AWAY = game("2-1", home=0)


@pytest.mark.parametrize("now, past, said", [
    (W, [W, W, D], ["3 wins in a row"]),
    (W, [W, L], []),
    (W, [D, L, D, W], ["first win in 4 games"]),
    (W, [D, W, W, D, L], ["unbeaten in 5 games"]),
    (W, [W, W, D, *[W, D] * 4], ["unbeaten in 12 games"]),  # says more than three wins
    (W, [game("1-1", home=0), W, game("0-3", home=0), W, W, L], ["4 home wins in a row"]),
    (L, [L, W], ["2 defeats in a row"]),
    (L, [W, D, W, W, L], ["first defeat in 5 games"]),
    (L, [D, D, W], ["no win in 3 games"]),
    (D, [W, W, W, L], ["a run of 3 wins ends"]),
    (D, [L, D, W], ["no win in 3 games"]),
    (D, [D, W, D, W, L], ["unbeaten in 5 games"]),
    (game("1-1", status="PEN"), [W, W, W], []),                      # a shoot-out is neither
    (W, [W, game("1-1", status="PEN"), W, W], []),                   # and ends a run
    (game("1-0"), [game("3-0"), game("0-0"), L], ["3 clean sheets in a row"]),
    (game("0-1"), [game("0-0"), W], ["2 games without scoring"]),
    (W, [], []),
])
def test_results(now, past, said):
    assert say(now, *past) == said


def test_a_run_that_reaches_a_missing_match_isnt_claimed():
    assert say(W, W, W, complete=False) == []
    assert say(W, W, W, D, complete=False) == ["3 wins in a row"]


def test_xg_needs_enough_matches_and_every_one_known():
    low = [game("1-1", xg=1.0 + i / 10) for i in range(7)]
    best = game("1-2", xg=3.05)
    assert say(best, *low, L) == ["first defeat in 8 games", "most xG in 9 games (3.05)"]
    assert not [t for t in say(best, *low[:6]) if "xG" in t]  # 7 games in all
    unknown = game("1-1", xg=None)
    assert not [t for t in say(best, *low[:3], unknown, *low[3:]) if "xG" in t]
    assert not [t for t in say(best, game("1-1", xg=3.05), *low) if "xG" in t]  # as many isn't more
    assert "least xG allowed in 8 games (0.20)" in say(game("1-1", against=0.2), *[W] * 7)


def fixture(mid, day, finished=True, competition="LaLiga"):
    return {"match_id": mid, "kickoff": at(f"2026-11-{day:02}T20:00:00+00:00"), "finished": finished, "competition": competition}


def test_the_matches_before_this_one_without_friendlies():
    fixtures = [fixture(1, 1), fixture(2, 5, competition="Club Friendlies"), fixture(3, 9), fixture(4, 29), fixture(5, 30, finished=False)]
    rows = [game("1-0", mid=i) for i in (1, 2, 3, 4)]
    past, complete = context.past_matches(rows, fixtures, at("2026-11-29T20:00:00+00:00"))
    assert ([r["match_id"] for r in past], complete) == (["3", "1"], True)
    past, complete = context.past_matches(rows[1:], fixtures, at("2026-11-29T20:00:00+00:00"))
    assert ([r["match_id"] for r in past], complete) == (["3"], False)


def built(teams=(REAL,), league=None):
    m = from_primary(primary_match(), set(teams))
    if league:
        m["league"] = league
    fixtures = [fixture(1, 1), fixture(2, 5)]
    return ({"key": "k", "match_id": 4002, "kickoff": m["kickoff"], "schedule": {t: fixtures for t in teams}}, [], {"m": m, "st": {}})


@pytest.fixture
def seasons(patch):
    asked = []

    def api(path, payload=None):
        asked.append(path)
        return {"matches": [{**W, "team_id": REAL, "match_id": "1"}, {**W, "team_id": REAL, "match_id": "2"},
                            {**L, "team_id": BARCA, "match_id": "1"}, {**L, "team_id": BARCA, "match_id": "2"}]}
    patch("api", api)
    return asked


def test_the_line_is_in_the_caption_and_the_text_report(seasons):
    b = built()
    context.add_context([b])
    m = b[2]["m"]
    assert m["context"] == {REAL: "3 wins in a row"} and "ids=8633&since=" in seasons[0]
    zone = bot.ZoneInfo("Asia/Singapore")
    first, second, _ = bot.report_caption(m, zone).split("\n", 2)
    assert first.startswith("✅") and second == "📈 3 wins in a row"
    assert "📈 3 wins in a row" in bot.build_report(m, zone)


def test_someone_who_follows_both_is_told_whose_it_is(seasons):
    b = built((REAL, BARCA))
    context.add_context([b])
    assert context.context_lines(b[2]["m"]) == ["📈 Real Madrid: 3 wins in a row", "📈 Barcelona: 3 defeats in a row"]
    b[2]["m"]["away"]["followed"] = False  # as another reader sees it
    assert context.context_lines(b[2]["m"]) == ["📈 3 wins in a row"]


def test_friendlies_and_an_older_worker_get_no_line(seasons, patch, capsys):
    context.add_context([built(league="Club Friendlies")])
    assert seasons == []

    def api(path, payload=None):
        raise RuntimeError("HTTP 404 from https://worker: not found")
    patch("api", api)
    b = built()
    context.add_context([b])
    assert "context" not in b[2]["m"] and "no season context" in capsys.readouterr().out


def test_gaps_are_filled_after_a_run_newest_first(patch, capsys):
    patch("api", lambda path, payload=None: {"ids": ["1"]})
    added = []
    patch("add_matches", lambda ids, dry: added.append(ids) or len(ids))
    b = built()
    b[0]["schedule"][REAL] = [fixture(1, 1), fixture(2, 5), fixture(3, 9), fixture(4, 30, finished=False)]
    history.fill_gaps([b], limit=1)
    assert added == [["3"]] and "2 missing, 1 added" in capsys.readouterr().out

    def broken(path, payload=None):
        raise RuntimeError("HTTP 404")
    patch("api", broken)
    history.fill_gaps([b])
    assert "not filled" in capsys.readouterr().out

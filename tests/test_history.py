"""Match history: what a finished match is stored as, once per match, and filling in the season."""
import pytest

from factories import BARCA, REAL, at, primary_match, user
from futmorning import history
from futmorning.primary import from_primary

KO = at("2026-11-29T20:00:00+00:00")


def halfs(start, end):
    return {"firstHalfStarted": start, "gameEnded": end}


def raw_match(clock=None, **kw):
    d = primary_match(**kw)
    d["header"]["status"]["halfs"] = clock or halfs("29.11.2026 21:02:10", "29.11.2026 22:53:40")
    return d


def test_a_record_has_the_score_goals_and_numbers():
    r = history.match_record(from_primary(raw_match(), set()), 4002)
    assert (r["match_id"], r["kickoff"], r["league_id"], r["league"], r["round"]) == ("4002", 1795982400000, 87, "LaLiga", "Round 14")
    assert (r["status"], r["pens"], r["motm"]) == ("FT", None, "Vinícius Júnior")
    assert (r["home"]["id"], r["home"]["name"], r["home"]["score"]) == (REAL, "Real Madrid", 2)
    assert r["home"]["stats"] == {"xg": 1.84, "possession": 55, "shots": 14, "shots_on_target": 6, "big_chances": 3,
                                  "passes": 480, "pass_accuracy": 88, "corners": 5, "fouls": 11, "yellows": 2, "reds": 1}
    assert r["away"]["stats"]["passes"] == 402 and r["away"]["stats"]["pass_accuracy"] == 85
    assert r["goals"] == [{"minute": "12'", "side": "home", "player": "Vinícius Júnior", "kind": "goal"},
                          {"minute": "45+2'", "side": "home", "player": "Ronald Araújo", "kind": "og"},
                          {"minute": "77'", "side": "away", "player": "Robert Lewandowski", "kind": "pen"}]


def test_the_shootout_score_from_the_match_status():
    d = raw_match()
    d["header"]["status"]["reason"] = {"short": "Pen", "long": "Pen 5 - 3", "penalties": [5, 3]}
    r = history.match_record(from_primary(d, set()), 4002)
    assert r["status"] == "PEN" and r["pens"] == [5, 3]


def test_penalties_and_missing_numbers():
    d = raw_match(pens=(4, 3))
    d["content"]["stats"] = None
    r = history.match_record(from_primary(d, set()), 4002)
    assert r["status"] == "PEN" and r["pens"] == [4, 3] and r["home"]["stats"] == {}


@pytest.mark.parametrize("kickoff, clock, expected", [
    ("2026-12-20T20:00:00+00:00", halfs("20.12.2026 21:00:36", "20.12.2026 22:51:51"), "2026-12-20T21:51:51+00:00"),  # winter
    ("2026-09-12T19:00:00+00:00", halfs("12.09.2026 21:02:21", "12.09.2026 22:58:23"), "2026-09-12T20:58:23+00:00"),  # summer time
    ("2026-09-12T19:00:00+00:00", halfs("12.09.2026 21:25:00", "12.09.2026 23:20:00"), "2026-09-12T21:20:00+00:00"),  # kicked off late
    ("2026-07-25T22:00:00+00:00", halfs("26.07.2026 00:08:38", "26.07.2026 01:57:23"), "2026-07-25T23:57:23+00:00"),  # past midnight
    ("2026-12-20T20:00:00+00:00", halfs("20.12.2026 21:00:36", ""), None),
    ("2026-12-20T20:00:00+00:00", halfs("20.12.2026 21:00:36", "20.12.2026 21:10:00"), None),  # over in ten minutes
    ("2026-12-20T20:00:00+00:00", halfs("20.12.2026 15:00:00", "20.12.2026 16:50:00"), None),  # before it kicked off
    ("2026-12-20T20:00:00+00:00", None, None),
])
def test_full_time_from_the_sources_clock(kickoff, clock, expected):
    raw = {"header": {"status": {"halfs": clock}}}
    assert history.finished_at(raw, at(kickoff)) == (at(expected) if expected else None)


@pytest.fixture
def stored(patch):
    """The Worker's match history: ids it has, and what it was sent."""
    sent = []

    def api(path, payload=None):
        if path == "/api/matches/ids":
            return {"ids": ["1"]}
        assert path == "/api/matches"
        sent.append(payload["matches"])
        return {"stored": len(payload["matches"])}
    patch("api", api)
    return sent


def built(mid=4002, raw=True, st=None):
    m = from_primary(raw_match(), set())
    if not raw:
        m["raw"] = None
    return ({"key": f"k-{mid}", "match_id": mid}, [], {"m": m, "st": st if st is not None else {}})


def test_a_run_stores_each_match_once(stored):
    first = built()
    history.save_built([first, built(5, raw=False), built(6, st={"stored": True})])  # the backup source has no ids to store
    assert [[r["match_id"] for r in b] for b in stored] == [["4002"]]
    history.save_built([first])
    assert len(stored) == 1


def test_a_worker_without_history_only_warns(patch, capsys):
    def api(path, payload=None):
        raise RuntimeError("HTTP 404 from https://worker: not found")
    patch("api", api)
    b = built()
    history.save_built([b])
    assert "match history not saved" in capsys.readouterr().out and "stored" not in b[2]["st"]


@pytest.fixture
def season(patch, monkeypatch):
    """Two clubs with a shared match (3), one stored already (1) and one still to play (9)."""
    def fixtures(team):
        if team["team_id"] == 99:
            raise RuntimeError("HTTP 500")
        ids = {REAL: [1, 2, 3, 9], BARCA: [3, 4]}[team["team_id"]]
        return [{"match_id": i, "finished": i != 9, "kickoff": at(f"2026-11-0{i}T20:00:00+00:00")} for i in ids]
    asked, naps = [], []

    def one(mid):
        asked.append(mid)
        return raw_match()
    patch("primary_fixtures", fixtures)
    patch("primary_match", one)
    monkeypatch.setattr(history.time, "sleep", naps.append)
    return asked, naps


FANS = [user("1"), user("2", teams=((REAL, "Real Madrid"), (BARCA, "Barcelona"), (99, "Broken")))]


def test_backfill_adds_whats_missing_newest_first(stored, season):
    asked, naps = season
    assert history.backfill(FANS, False) == 3
    assert asked == ["4", "3", "2"] and naps == [1.0, 1.0]
    assert [[r["match_id"] for r in b] for b in stored] == [["4", "3", "2"]]


def test_backfill_is_bounded_and_batched(stored, season, patch):
    patch("BATCH", 1)
    assert history.backfill(FANS, False, limit=2) == 2
    assert [[r["match_id"] for r in b] for b in stored] == [["4"], ["3"]]


def test_backfill_skips_a_match_it_cant_read(stored, season, patch, capsys):
    patch("primary_match", lambda mid: {} if mid == "3" else raw_match(finished=mid != "2"))
    assert history.backfill(FANS, False) == 1
    assert "match 3 skipped" in capsys.readouterr().out
    assert [[r["match_id"] for r in b] for b in stored] == [["4"]]


def test_a_dry_backfill_stores_nothing(stored, season, capsys):
    history.backfill(FANS, True, limit=1)
    assert stored == [] and "Real Madrid 2-1 Barcelona" in capsys.readouterr().out

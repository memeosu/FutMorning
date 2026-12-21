"""The /next and /table pictures: what they show and their fingerprints.

The fingerprints must be the same as the Worker's (worker/test/pictures.test.js
checks the same golden file), or pictures would be redrawn forever or never sent.
"""
from datetime import datetime

import bot
from factories import load, user

TEAM = load("primary_team_8633.json")
GOLDEN = load("primary_team_8633.sigs.json")
NOW = datetime.fromisoformat(GOLDEN["now"].replace("Z", "+00:00"))


def test_next_sig_matches_golden():
    assert bot.next_sig(user(tz=GOLDEN["tz"]), {GOLDEN["team"]: TEAM}, NOW) == GOLDEN["next"]


def test_table_sigs_match_golden():
    tables = bot.team_tables(TEAM, GOLDEN["team"], NOW)
    assert [{"key": k, "sig": bot.table_sig(k, rows)} for k, _, _, rows, _ in tables] == GOLDEN["tables"]


def test_team_tables_drop_finished_competitions():
    names = [name for _, name, _, _, _ in bot.team_tables(TEAM, 8633, NOW)]
    assert names == ["LaLiga", "Champions League · League phase"]  # the cup ended weeks ago


def test_week_days(cfg):
    days = bot.week_days(user(), {8633: TEAM}, cfg, NOW)
    assert [d["label"] for d in days] == ["Today", "Thu 10 Dec", "Sun 13 Dec"]
    today = days[0]["rows"][0]
    assert today["home"]["name"] == "Girona" and today["time"] == "19:00"
    assert days[2]["rows"][0]["time"] == "TBC"
    assert days[1]["rows"][0]["morning"] is None  # every match is sent: nothing to mark
    windowed = bot.week_days(user(window_on=True), {8633: TEAM}, cfg, NOW)
    assert windowed[1]["rows"][0]["morning"] is True  # 04:00 Singapore, inside 01:00-08:00
    assert windowed[0]["rows"][0]["morning"] is False  # 19:00 Singapore


def test_user_pictures_raise_when_data_is_missing(cfg, patch):
    def boom(fid):
        raise RuntimeError("HTTP 500")
    patch("primary_team", boom)
    try:
        bot.user_pictures(user(), {}, cfg, NOW)
    except RuntimeError as e:
        assert "keeping the current pictures" in str(e)
    else:
        raise AssertionError("expected an error, so the old pictures stay")

"""Turning the primary and backup sources match data into the bot's match dict."""
from datetime import datetime, timezone

import bot
from factories import BARCA, REAL, backup_summary, primary_match


def test_primary_score_and_status():
    m = bot.from_primary(primary_match(), {REAL})
    assert m["source"] == "primary"
    assert m["finished"] is True
    assert m["status"] == "FT" and m["pens"] is None
    assert (m["home"]["name"], m["home"]["score"], m["home"]["followed"]) == ("Real Madrid", 2, True)
    assert (m["away"]["name"], m["away"]["score"], m["away"]["followed"]) == ("Barcelona", 1, False)
    assert m["kickoff"] == datetime(2026, 11, 29, 20, 0, tzinfo=timezone.utc)
    assert m["league"] == "LaLiga" and m["round"] == "Round 14"
    assert m["league_ref"] == 87


def test_primary_events():
    m = bot.from_primary(primary_match(), {REAL})
    kinds = [(e["kind"], e["minute"], e["player"]) for e in m["events"]]
    assert kinds == [
        ("goal", "12'", "Vinícius Júnior"),
        ("goal", "45+2'", "Ronald Araújo"),
        ("red", "60'", "Gavi"),
        ("red", "70'", "Fede Valverde"),
        ("var", "75'", "Lamine Yamal"),
        ("goal", "77'", "Robert Lewandowski"),
        ("miss", "88'", "Kylian Mbappé"),
    ]
    og, pen = m["events"][1], m["events"][5]
    assert og["og"] and og["home"] and og["score"] == (2, 0)
    assert pen["pen"] and not pen["home"] and pen["score"] == (2, 1)
    assert m["events"][3]["second_yellow"] is True
    assert m["timeline"][0] == "⚽ 12' <b>Vinícius Júnior</b>, assist Jude Bellingham · Real Madrid · 1–0"
    assert "(OG)" in m["timeline"][1] and "assist" not in m["timeline"][1]


def test_primary_stats_ratings_and_motm():
    m = bot.from_primary(primary_match(), {REAL})
    stats = {label: (h, a) for label, h, a in m["stats"]}
    assert stats["Possession"] == ("55%", "45%")
    assert stats["xG"] == ("1.84", "0.92")
    assert "Saves" not in stats  # not in the data: left out, not shown as zero
    assert [label for label, _, _ in m["stats"]][:3] == ["Possession", "xG", "Shots"]  # fixed order
    real = next(r for r in m["ratings"] if r[0] == "Real Madrid")
    assert real[1] is True and real[2][0] == ("Vinícius Júnior", 8.9)
    barca = next(r for r in m["ratings"] if r[0] == "Barcelona")
    assert [n for n, _ in barca[2]] == ["Lamine Yamal", "Pedri", "Raphinha", "Gavi"]  # best first, unrated left out
    assert m["motm"] == ("Vinícius Júnior", 8.9)


def test_primary_penalties_and_extra_time():
    assert bot.from_primary(primary_match(pens=(4, 3)), {REAL})["pens"] == (4, 3)
    assert bot.from_primary(primary_match(pens=(4, 3)), {REAL})["status"] == "PEN"
    assert bot.from_primary(primary_match(extra_time=True), {REAL})["status"] == "AET"


def test_primary_unfinished():
    assert bot.from_primary(primary_match(finished=False), {REAL})["finished"] is False


def test_primary_followed_away_side():
    m = bot.from_primary(primary_match(), {BARCA})
    assert not m["home"]["followed"] and m["away"]["followed"]


def test_backup_match():
    m = bot.from_backup(backup_summary(), {"86"})
    assert m["source"] == "backup" and m["finished"]
    assert (m["home"]["score"], m["away"]["score"]) == (2, 1)
    assert m["home"]["followed"] and not m["away"]["followed"]
    assert m["timeline"][1].startswith("⚽ 45'+2' <b>Ronald Araújo</b> (OG) · Real Madrid · 2–0")
    stats = {label: (h, a) for label, h, a in m["stats"]}
    assert stats["Possession"] == ("55%", "45%")
    assert stats["Passes"] == ("480 (88%)", "402 (85%)")


def test_backup_own_goal_credited_either_way():
    """Whichever team the backup source credits an own goal to, the timeline adds up to the final score."""
    for credited in (False, True):
        m = bot.from_backup(backup_summary(own_goal_credited_to_scorer_team=credited), {"86"})
        assert m["timeline"][-2].endswith("2–1"), m["timeline"]

"""Finding the official highlights video on YouTube."""
import bot
from factories import at, youtube_feed, youtube_results_page

KICKOFF = at("2026-11-29T20:00:00+00:00")
NAMES = ["Real Madrid", "Barcelona"]
REAL_CH = "UC" + "r" * 22


def test_feed_picks_highlights_after_kickoff(cfg):
    xml = youtube_feed([
        ("Real Madrid v Barcelona | Press conference", "pc", at("2026-11-29T23:00:00+00:00")),
        ("HIGHLIGHTS | Real Madrid 2-1 Barcelona | LaLiga", "hl", at("2026-11-29T22:30:00+00:00")),
        ("Real Madrid Femenino vs Barcelona highlights", "wm", at("2026-11-29T22:00:00+00:00")),
    ])
    assert bot.parse_highlights(xml, NAMES, KICKOFF, cfg) == (
        "HIGHLIGHTS | Real Madrid 2-1 Barcelona | LaLiga", "https://www.youtube.com/watch?v=hl")


def test_feed_reads_arabic_titles_through_arabic_club_names(cfg):
    # beIN SPORTS' Arabic channel posts every Champions League match: "ملخص" is summary
    cfg = {**cfg, "aliases": {"Real Madrid": ["ريال مدريد"], "Barcelona": ["برشلونة"]}}
    xml = youtube_feed([
        ("ملخص مباراة ريال مدريد وجيرونا | الدوري الإسباني", "other", at("2026-11-29T22:40:00+00:00")),
        ("ملخص مباراة ريال مدريد وبرشلونة | دوري أبطال أوروبا", "hl", at("2026-11-29T22:30:00+00:00")),
        ("مؤتمر صحفي ريال مدريد وبرشلونة", "pc", at("2026-11-29T22:50:00+00:00")),
    ])
    assert bot.parse_highlights(xml, NAMES, KICKOFF, cfg) == (
        "ملخص مباراة ريال مدريد وبرشلونة | دوري أبطال أوروبا", "https://www.youtube.com/watch?v=hl")
    assert bot.parse_highlights(xml, NAMES, KICKOFF, {**cfg, "aliases": {}}) is None  # no Arabic names known


def test_feed_ignores_videos_before_kickoff_and_other_matches(cfg):
    xml = youtube_feed([
        ("Real Madrid 3-0 Getafe | HIGHLIGHTS", "x", at("2026-11-29T23:00:00+00:00")),
        ("Real Madrid v Barcelona highlights (last season)", "y", at("2026-11-28T10:00:00+00:00")),
    ])
    assert bot.parse_highlights(xml, NAMES, KICKOFF, cfg) is None


def test_feed_uses_aliases(cfg):
    cfg["aliases"] = {"Tottenham Hotspur": ["Spurs"]}
    xml = youtube_feed([("Spurs 1-1 Real Madrid | Highlights", "s", at("2026-11-29T22:00:00+00:00"))])
    assert bot.parse_highlights(xml, ["Tottenham Hotspur", "Real Madrid"], KICKOFF, cfg)[1].endswith("=s")


def test_search_prefers_followed_club_then_league(cfg):
    m = {"home": {"name": "Real Madrid"}, "away": {"name": "Barcelona"}, "kickoff": KICKOFF, "league": "LaLiga"}
    page = youtube_results_page([
        {"title": "Real Madrid vs Barcelona Highlights", "id": "fan", "owner": "Football Fan HD", "owner_id": "UC" + "f" * 22},
        {"title": "Real Madrid vs Barcelona Highlights", "id": "lg", "owner": "LALIGA EA SPORTS", "owner_id": "UC" + "l" * 22},
        {"title": "Real Madrid vs Barcelona Highlights", "id": "rm", "owner": "Real Madrid", "owner_id": REAL_CH},
        {"title": "Real Madrid vs Barcelona Highlights", "id": "nv", "owner": "Real Madrid", "owner_id": REAL_CH,
         "verified": False},
    ])
    clubs = [("Real Madrid", "team:8633"), ("Barcelona", "team:8634")]
    hit = bot.search_youtube(m, [], cfg, page=page, now=at("2026-11-29T23:00:00+00:00"), clubs=clubs,
                             league_key="league:87")
    assert hit == ("Real Madrid vs Barcelona Highlights", "https://www.youtube.com/watch?v=rm", REAL_CH, "team:8633")


def test_search_rejects_too_old_and_too_long(cfg):
    m = {"home": {"name": "Real Madrid"}, "away": {"name": "Barcelona"}, "kickoff": KICKOFF, "league": "LaLiga"}
    page = youtube_results_page([
        {"title": "Real Madrid vs Barcelona Highlights", "id": "old", "owner": "Real Madrid", "owner_id": REAL_CH,
         "age": "3 days ago"},
        {"title": "Real Madrid vs Barcelona Highlights", "id": "long", "owner": "Real Madrid", "owner_id": REAL_CH,
         "length": "1:32:00"},
    ])
    assert bot.search_youtube(m, [], cfg, page=page, now=at("2026-11-29T23:00:00+00:00")) is None


def test_time_parsers():
    assert bot.age_seconds("2h ago") == 7200
    assert bot.age_seconds("Streamed 1 day ago") == 86400
    assert bot.age_seconds("35 minutes ago") == 2100
    assert bot.age_seconds("") is None
    assert bot.iso_seconds("PT2M17S") == 137
    assert bot.iso_seconds("P1DT1H") == 90000
    assert bot.iso_seconds("nonsense") is None
    assert bot.length_seconds("1:02:03") == 3723
    assert bot.length_seconds(None) is None


def test_channel_names(cfg):
    assert bot.club_channel("Chelsea FC", "Chelsea", cfg)
    assert bot.club_channel("Man City", "Manchester City", cfg)
    assert not bot.club_channel("Chelsea Fan TV Daily", "Chelsea", cfg)
    assert bot.official_channel("LALIGA EA SPORTS", "LaLiga")
    assert bot.official_channel("Serie A", "Serie A")
    assert not bot.official_channel("Serie A Fans", "Serie A")
    # FotMob says "Champions League"; the channel is "UEFA Champions League", and bare "UEFA" is no league
    assert bot.official_channel("UEFA Champions League", "Champions League")
    assert bot.official_channel("UEFA Europa League", "Europa League")
    assert not bot.official_channel("UEFA", "Champions League")
    assert not bot.official_channel("UEFA Champions League Highlights", "Champions League")

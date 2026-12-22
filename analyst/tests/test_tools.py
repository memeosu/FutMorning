"""The research tools read the match the bot sent and answer in short plain text."""
from match_analyst import tools
from match_analyst.schema import Match, Stat


def test_stats_lookup_filters_by_words_and_compares_halves(match):
    first = tools.lookup_stats(match, "FirstHalf", "duels")
    second = tools.lookup_stats(match, "SecondHalf", "duels")
    assert first.splitlines() == ["FirstHalf: stat | Real Madrid | Barcelona", "Duels won | 29 | 21"]
    assert second.endswith("Duels won | 19 | 34")
    assert "Accurate passes | 390 (84%) | 512 (89%)" in tools.lookup_stats(match)


def test_possession_gets_its_percent_sign(match):
    """The source sends possession as bare numbers."""
    bare = match.model_copy(update={"stats": {"All": [Stat(key="BallPossesion", title="Ball possession", home="44", away="56")]}})
    assert tools.lookup_stats(bare).endswith("Ball possession | 44% | 56%")


def test_stats_lookup_says_what_there_is_when_nothing_matches(match):
    assert "Available: Ball possession, Duels won" in tools.lookup_stats(match, "FirstHalf", "tackles")
    missing = Match.model_validate({**match.model_dump(), "stats": {"All": match.stats["All"]}})
    assert tools.lookup_stats(missing, "SecondHalf") == "No stats for period 'SecondHalf'. Periods with stats: All."


def test_xg_timeline_runs_spell_by_spell_with_goals_marked(match):
    lines = tools.xg_timeline(match, 15).splitlines()
    assert lines[2] == "15-30': 0.41 (1) v 0.00 (0) => 0.49 v 0.00 | goal 21' Vinícius Júnior (Real Madrid)"
    assert lines[5].startswith("60-75': 0.00 (0) v 0.36 (1) => 0.81 v 0.41 | goal 64' Raphinha (Barcelona); red card 70'")
    assert lines[-2].startswith("90-105': 0.00 (0) v 0.76 (1) => 0.81 v 1.88")  # stoppage time counts
    assert lines[-1].startswith("Best chances: 93' Lewandowski (Barcelona) 0.76 xG, Goal, Penalty")


def test_xg_timeline_keeps_spells_sensible_and_says_when_there_are_no_shots(match):
    assert "0-45'" in tools.xg_timeline(match, 400)  # at most a half
    assert "0-5'" in tools.xg_timeline(match, 1)     # at least five minutes
    assert tools.xg_timeline(Match.model_validate({**match.model_dump(), "shots": []})).startswith("No shot data")


def test_head_to_head_counts_the_record_from_the_scores(match):
    out = tools.head_to_head(match, 2).splitlines()
    assert out[0] == "4 earlier meetings: Real Madrid 1 wins, Barcelona 1 wins, 1 draws."  # postponed one skipped
    assert out[1:] == ["2026-04-12 Barcelona 2 - 2 Real Madrid (LaLiga)", "2025-10-26 Real Madrid 2 - 1 Barcelona (LaLiga)"]
    assert tools.head_to_head(Match.model_validate({**match.model_dump(), "head_to_head": []})).startswith("No head")


def test_events_and_ratings(match):
    assert tools.match_events(match, ["red"]) == "70' red: Fede Valverde (second yellow) [Real Madrid]"
    assert tools.match_events(match, ["miss"]) == "No such events."
    assert tools.match_events(match).count("\n") == 4
    assert tools.player_ratings(match, "away") == "Barcelona (4-2-3-1): Pedri 8.4, Lewandowski 7.9\nPlayer of the match: Pedri 8.4"
    bare = Match.model_validate({**match.model_dump(), "ratings": {}, "player_of_match": None})
    assert tools.player_ratings(bare) == "No player ratings for this match."


def test_the_model_never_sees_the_injected_state():
    for t in tools.RESEARCH_TOOLS:
        assert "state" not in t.tool_call_schema.model_json_schema()["properties"]

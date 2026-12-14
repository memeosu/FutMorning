"""Finding each morning's matches: merging the primary and backup sources, and the same match seen from both clubs."""
from factories import BARCA, REAL, at, timedelta, user
from futmorning.matches import find_matches

SINCE, UNTIL = at("2026-11-29T17:00:00+00:00"), at("2026-11-30T00:00:00+00:00")  # 01:00-08:00 Singapore
KO = at("2026-11-29T20:00:00+00:00")


def fixture(kickoff, match_id=None, backup_match_id=None, finished=True):
    fx = {"kickoff": kickoff, "finished": finished}
    if match_id:
        fx["match_id"] = match_id
    if backup_match_id:
        fx["backup_match_id"] = backup_match_id
    return fx


def sources(patch, primary=None, backup=None):
    """the primary and backup sources schedules by team id; a team mapped to an Exception has that source down."""
    def serve(table):
        def fn(team):
            got = (table or {}).get(team["team_id"], [])
            if isinstance(got, Exception):
                raise got
            return got
        return fn
    patch("primary_fixtures", serve(primary))
    patch("backup_fixtures", serve(backup))


def with_backup(u, backup_match_id):
    for t in u["teams"]:
        t["backup_team_id"] = backup_match_id
    return u


def test_the_same_match_followed_from_both_clubs_is_built_once(patch):
    sources(patch, primary={REAL: [fixture(KO, match_id=4002)], BARCA: [fixture(KO, match_id=4002)]})
    users = [user("1"), user("2", teams=((BARCA, "Barcelona"),))]
    [m] = find_matches(users, SINCE, UNTIL)
    assert m["teams"] == {REAL, BARCA}
    assert m["match_id"] == 4002
    assert m["key"] == "20261129T2000-4002"
    assert [t["name"] for t in m["team_info"]] == ["Real Madrid", "Barcelona"]


def test_primary_and_backup_listings_of_one_match_are_merged(patch):
    # The # source lists the kickoff 10 minutes off: still the same match, now with both ids
    sources(patch, primary={REAL: [fixture(KO, match_id=4002)]},
            backup={REAL: [fixture(KO + timedelta(minutes=10), backup_match_id=77)]})
    [m] = find_matches([with_backup(user(), 86)], SINCE, UNTIL)
    assert (m["match_id"], m["backup_match_id"]) == (4002, 77)


def test_matches_further_apart_than_same_match_stay_separate(patch):
    sources(patch, primary={REAL: [fixture(KO, match_id=1), fixture(KO + timedelta(hours=2), match_id=2)]})
    assert [m["match_id"] for m in find_matches([user()], SINCE, UNTIL)] == [1, 2]


def test_two_clubs_kicking_off_together_are_two_matches(patch):
    sources(patch, primary={REAL: [fixture(KO, match_id=1)], BARCA: [fixture(KO, match_id=2)]})
    users = [user(teams=((REAL, "Real Madrid"), (BARCA, "Barcelona")))]
    assert sorted((m["match_id"], tuple(m["teams"])) for m in find_matches(users, SINCE, UNTIL)) == [
        (1, (REAL,)), (2, (BARCA,))]


def test_only_kickoffs_inside_the_range_count_and_the_ends_are_included(patch):
    sources(patch, primary={REAL: [fixture(SINCE - timedelta(minutes=1), match_id=1), fixture(SINCE, match_id=2),
                                  fixture(UNTIL, match_id=3), fixture(UNTIL + timedelta(minutes=1), match_id=4)]})
    assert [m["match_id"] for m in find_matches([user()], SINCE, UNTIL)] == [2, 3]


def test_backup_down_still_finds_the_match_from_primary(patch):
    sources(patch, primary={REAL: [fixture(KO, match_id=4002)]}, backup={REAL: RuntimeError("the backup source 503")})
    [m] = find_matches([with_backup(user(), 86)], SINCE, UNTIL)
    assert m["match_id"] == 4002 and "backup_match_id" not in m


def test_primary_down_falls_back_to_backup(patch):
    sources(patch, primary={REAL: RuntimeError("the primary source 500")}, backup={REAL: [fixture(KO, backup_match_id=77)]})
    [m] = find_matches([with_backup(user(), 86)], SINCE, UNTIL)
    assert m["backup_match_id"] == 77 and "match_id" not in m
    assert m["key"] == "20261129T2000-backup77"
    assert m["next"] == {}  # no primary source schedule, so no next match to show


def test_next_match_is_the_first_unfinished_one_after_this(patch):
    later = fixture(KO + timedelta(days=4), match_id=5000, finished=False)
    sources(patch, primary={REAL: [fixture(KO, match_id=4002), later,
                                  fixture(KO + timedelta(days=9), match_id=6000, finished=False)]})
    [m] = find_matches([user()], SINCE, UNTIL)
    assert m["next"] == {REAL: later}


def test_youtube_channels_of_a_shared_team_are_combined_without_repeats(patch):
    sources(patch, primary={REAL: [fixture(KO, match_id=4002)]})
    a, b = user("1"), user("2")
    a["teams"][0]["youtube"], b["teams"][0]["youtube"] = ["UC1", "UC2"], ["UC2", "UC3"]
    [m] = find_matches([a, b], SINCE, UNTIL)
    assert m["team_info"][0]["youtube"] == ["UC1", "UC2", "UC3"]


def test_no_followed_team_plays_means_no_matches(patch):
    sources(patch, primary={REAL: []})
    assert find_matches([user()], SINCE, UNTIL) == []

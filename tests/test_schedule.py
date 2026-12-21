"""When a match is sent: as soon as it's over, whatever time it kicked off."""
import bot
from factories import at, user


def test_every_kickoff_counts():
    u = user()
    for t in ("2026-11-29T20:00:00+00:00", "2026-11-29T16:30:00+00:00", "2026-11-29T14:00:00+00:00", "2026-11-30T05:00:00+00:00"):
        assert bot.in_window(u, at(t))  # 04:00, 00:30, 22:00 and 13:00 Singapore alike


def test_due_from_full_time_until_twelve_hours_after_kickoff():
    u = user()
    ko = at("2026-11-29T14:00:00+00:00")                            # 22:00 Singapore: an evening match
    assert not bot.due(u, ko, ko + bot.FINISH_AFTER - bot.timedelta(minutes=1))
    assert bot.due(u, ko, ko + bot.FINISH_AFTER)
    assert bot.due(u, ko, ko + bot.timedelta(hours=11, minutes=59))  # still looking for a late video
    assert not bot.due(u, ko, ko + bot.DELIVER_FOR)


def test_anyone_with_a_team_may_be_due_at_any_hour():
    assert bot.delivering(user(), at("2026-11-29T10:00:00+00:00"))
    assert not bot.delivering(user(teams=()), at("2026-11-29T10:00:00+00:00"))


def test_a_test_day_is_the_whole_local_day():
    start, end = bot.window(user(tz="Europe/London"), bot.date(2026, 7, 1))
    assert start == at("2026-06-30T23:00:00+00:00") and end == at("2026-07-01T23:00:00+00:00")  # BST

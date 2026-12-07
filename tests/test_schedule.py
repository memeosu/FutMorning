"""Who gets which match, and when: morning windows across time zones."""
import bot
from factories import at, user


def test_in_window_singapore():
    u = user()  # 01:00-08:00 Singapore
    assert bot.in_window(u, at("2026-11-29T20:00:00+00:00"))      # 04:00 SGT
    assert bot.in_window(u, at("2026-11-29T17:00:00+00:00"))      # 01:00 SGT: start included
    assert not bot.in_window(u, at("2026-11-30T00:00:00+00:00"))  # 08:00 SGT: end excluded
    assert not bot.in_window(u, at("2026-11-29T14:00:00+00:00"))  # 22:00 SGT


def test_in_window_london_across_dst():
    u = user(tz="Europe/London", start="00:00", end="08:00")
    assert bot.in_window(u, at("2026-07-01T23:30:00+00:00"))      # 00:30 BST
    assert not bot.in_window(u, at("2026-12-01T23:30:00+00:00"))  # 23:30 GMT, the evening before


def test_due_from_finish_until_five_hours_after_window():
    u = user()
    ko = at("2026-11-29T20:00:00+00:00")                            # 04:00 SGT
    assert not bot.due(u, ko, ko + bot.FINISH_AFTER - bot.timedelta(minutes=1))
    assert bot.due(u, ko, ko + bot.FINISH_AFTER)
    window_end = at("2026-11-30T00:00:00+00:00")                    # 08:00 SGT
    assert bot.due(u, ko, window_end + bot.DELIVER_FOR - bot.timedelta(minutes=1))
    assert not bot.due(u, ko, window_end + bot.DELIVER_FOR)


def test_delivering():
    u = user()
    assert not bot.delivering(u, at("2026-11-29T18:00:00+00:00"))  # 02:00 SGT: too early for anything to be over
    assert bot.delivering(u, at("2026-11-29T19:00:00+00:00"))      # 03:00 SGT
    assert bot.delivering(u, at("2026-11-30T04:59:00+00:00"))      # 12:59 SGT
    assert not bot.delivering(u, at("2026-11-30T05:00:00+00:00"))  # 13:00 SGT


def test_delivering_late_window_crosses_midnight():
    u = user(tz="America/New_York", start="20:00", end="23:30")
    # 02:00 New York the next day: still within 5 hours of yesterday's window end
    assert bot.delivering(u, at("2026-12-02T07:00:00+00:00"))

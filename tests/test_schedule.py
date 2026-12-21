"""When a match is sent: as soon as it's over by default; with a time window, only kickoffs inside it."""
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


# --- with a time window turned on --------------------------------------------------------------------

def test_in_window_singapore():
    u = user(window_on=True)  # 01:00-08:00 Singapore
    assert bot.in_window(u, at("2026-11-29T20:00:00+00:00"))      # 04:00 SGT
    assert bot.in_window(u, at("2026-11-29T17:00:00+00:00"))      # 01:00 SGT: start included
    assert not bot.in_window(u, at("2026-11-30T00:00:00+00:00"))  # 08:00 SGT: end excluded
    assert not bot.in_window(u, at("2026-11-29T14:00:00+00:00"))  # 22:00 SGT


def test_in_window_london_across_dst():
    u = user(tz="Europe/London", start="00:00", end="08:00", window_on=True)
    assert bot.in_window(u, at("2026-07-01T23:30:00+00:00"))      # 00:30 BST
    assert not bot.in_window(u, at("2026-12-01T23:30:00+00:00"))  # 23:30 GMT, the evening before


def test_a_window_off_ignores_the_stored_hours():
    assert bot.in_window(user(window_on=False), at("2026-11-29T14:00:00+00:00"))


def test_due_from_finish_until_five_hours_after_window():
    u = user(window_on=True)
    ko = at("2026-11-29T20:00:00+00:00")                            # 04:00 SGT
    assert not bot.due(u, ko, ko + bot.FINISH_AFTER - bot.timedelta(minutes=1))
    assert bot.due(u, ko, ko + bot.FINISH_AFTER)
    window_end = at("2026-11-30T00:00:00+00:00")                    # 08:00 SGT
    assert bot.due(u, ko, window_end + bot.WINDOW_GRACE - bot.timedelta(minutes=1))
    assert not bot.due(u, ko, window_end + bot.WINDOW_GRACE)


def test_delivering_with_a_window():
    u = user(window_on=True)
    assert not bot.delivering(u, at("2026-11-29T18:00:00+00:00"))  # 02:00 SGT: too early for anything to be over
    assert bot.delivering(u, at("2026-11-29T19:00:00+00:00"))      # 03:00 SGT
    assert bot.delivering(u, at("2026-11-30T04:59:00+00:00"))      # 12:59 SGT
    assert not bot.delivering(u, at("2026-11-30T05:00:00+00:00"))  # 13:00 SGT
    assert not bot.delivering(user(teams=(), window_on=True), at("2026-11-29T19:00:00+00:00"))


def test_delivering_late_window_crosses_midnight():
    u = user(tz="America/New_York", start="20:00", end="23:30", window_on=True)
    # 02:00 New York the next day: still within 5 hours of yesterday's window end
    assert bot.delivering(u, at("2026-12-02T07:00:00+00:00"))


def test_a_test_day_with_a_window_is_the_window():
    start, end = bot.window(user(window_on=True), bot.date(2026, 11, 30))
    assert start == at("2026-11-29T17:00:00+00:00") and end == at("2026-11-30T00:00:00+00:00")

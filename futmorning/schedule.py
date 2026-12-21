"""When a match is sent.

By default every match of a followed team is sent as soon as it's over, whatever time it
kicked off. Someone who turns on a time window (window_on) gets only the matches that kick
off inside it (say 01:00-08:00 their time), by the end of it."""
from datetime import datetime, time, timedelta

from .config import DELIVER_FOR, FINISH_AFTER, WINDOW_GRACE


def has_window(u):
    return bool(u.get("window_on"))


def window(u, day):
    """The kickoffs u gets on that day, in their time zone: their window, or the whole day."""
    z = u["zone"]
    if not has_window(u):
        start = datetime.combine(day, time(0, 0), z)
        return start, datetime.combine(day + timedelta(days=1), time(0, 0), z)
    return (datetime.combine(day, time.fromisoformat(u["window_start"]), z),
            datetime.combine(day, time.fromisoformat(u["window_end"]), z))


def in_window(u, kickoff):
    if not has_window(u):
        return True
    start, end = window(u, kickoff.astimezone(u["zone"]).date())
    return start <= kickoff < end


def due(u, kickoff, now):
    """Is now the time to send u a match that kicked off at `kickoff`? From when it can be over
    until DELIVER_FOR after kickoff, or with a window until WINDOW_GRACE after it closes."""
    if not has_window(u):
        return kickoff + FINISH_AFTER <= now < kickoff + DELIVER_FOR
    _, end = window(u, kickoff.astimezone(u["zone"]).date())
    return kickoff + FINISH_AFTER <= now < end + WINDOW_GRACE


def delivering(u, now):
    """Might u have something to send now? Anyone with a team, at any hour; with a window,
    only in its delivery period today or (for late windows) yesterday."""
    if not u.get("ids"):
        return False
    if not has_window(u):
        return True
    today = now.astimezone(u["zone"]).date()
    return any(start + FINISH_AFTER <= now < end + WINDOW_GRACE
               for start, end in (window(u, today), window(u, today - timedelta(days=1))))

"""Morning windows: which kickoffs a person gets, and when they're delivered."""
from datetime import datetime, time, timedelta

from .config import DELIVER_FOR, FINISH_AFTER


def window(u, day):
    z = u["zone"]
    return (datetime.combine(day, time.fromisoformat(u["window_start"]), z),
            datetime.combine(day, time.fromisoformat(u["window_end"]), z))


def in_window(u, kickoff):
    start, end = window(u, kickoff.astimezone(u["zone"]).date())
    return start <= kickoff < end


def due(u, kickoff, now):
    """Is now u's delivery time for a match that kicked off at `kickoff`?"""
    _, end = window(u, kickoff.astimezone(u["zone"]).date())
    return kickoff + FINISH_AFTER <= now < end + DELIVER_FOR


def delivering(u, now):
    """Is u in a delivery period today or (for late windows) yesterday?"""
    today = now.astimezone(u["zone"]).date()
    return any(start + FINISH_AFTER <= now < end + DELIVER_FOR
               for start, end in (window(u, today), window(u, today - timedelta(days=1))))

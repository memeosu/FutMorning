"""When a match is sent: as soon as it's over, whatever time it kicked off.

There used to be a morning window (only kickoffs between, say, 01:00 and 08:00 were sent).
Every match of a followed team is sent now; window() and in_window() stay because the
private video sources module is handed these names (see bot.py)."""
from datetime import datetime, time, timedelta

from .config import DELIVER_FOR, FINISH_AFTER


def window(u, day):
    """The whole of that day in the user's time zone (for --date test runs)."""
    start = datetime.combine(day, time(0, 0), u["zone"])
    return start, datetime.combine(day + timedelta(days=1), time(0, 0), u["zone"])


def in_window(u, kickoff):
    """Every kickoff counts."""
    return True


def due(u, kickoff, now):
    """Is now the time to send a match that kicked off at `kickoff`? From when it can be
    over until DELIVER_FOR after kickoff (a video can come hours later)."""
    return kickoff + FINISH_AFTER <= now < kickoff + DELIVER_FOR


def delivering(u, now):
    """Anyone who follows a team may have something to send at any hour."""
    return bool(u.get("ids"))

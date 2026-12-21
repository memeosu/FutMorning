"""Settings shared by every part of the run: timings, limits, settings.json."""
import json
import os
from datetime import timedelta
from pathlib import Path

CONFIG_FILE = Path(os.getenv("CONFIG_FILE", "settings.json"))


PREVIEW_DIR = Path(os.getenv("PREVIEW_DIR", "preview"))  # dry runs save the images here


HIGHLIGHT_WAIT = timedelta(hours=30)  # stop looking for video/link after this


VIDEO_WAIT = timedelta(hours=8)       # after kickoff: how long a source may say a video is still to come


SAME_MATCH = timedelta(minutes=30)    # the primary and backup sources kickoff times may differ slightly


TG_LIMIT = 3900                       # Telegram text limit is 4096 characters


TG_VIDEO_LIMIT = 49 * 1024 * 1024     # bots may upload up to 50 MB


TARGET_VIDEO = 44 * 1024 * 1024       # what we aim for when shrinking


# The Cloudflare Worker (BOT_API_URL + BOT_API_KEY) keeps the approved users,
# each with their own teams, time zone and (optional) time window.
BOT_API = os.getenv("BOT_API_URL", "").rstrip("/")


FINISH_AFTER = timedelta(minutes=105)  # a match can't be over sooner after kickoff: send as soon as it finishes


DELIVER_FOR = timedelta(hours=12)  # after kickoff: keep checking for late videos this long
WINDOW_GRACE = timedelta(hours=5)  # with a time window: keep checking this long after it closes


def load_config():
    """Shared settings: aliases, short names, league YouTube channels, all_clips."""
    try:
        cfg = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
    except FileNotFoundError:
        cfg = {}
    cfg.setdefault("all_clips", False)
    return cfg

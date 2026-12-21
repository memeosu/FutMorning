#!/usr/bin/env python3
"""Morning football report -> Telegram.

For every user of the bot (kept by the Cloudflare Worker in worker/), finds the
matches of their teams (all of them, or only kickoffs inside their time window if
they turned one on) and, once each is finished, sends:
  1. Score, timeline, team stats (xG, big chances...), player ratings
  2. The highlights video itself, where a source has one (shrunk to fit Telegram if needed)
  3. The official YouTube highlights link, when there's no video

Data: the primary source (report), the backup source (fixtures, and a stats-only report if the primary source
fails), YouTube channel RSS (highlights link). No API keys needed.
Env vars: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID (the owner, gets error alerts),
BOT_API_URL + BOT_API_KEY (the Worker: users, their teams, what was sent).
Optional: CONFIG_FILE (settings.json: aliases, short names, league channels).
Standard library only, plus Pillow for the pictures; ffmpeg is used (and
installed on GitHub if missing) only when a video is over Telegram's 50 MB limit.

The code is in the futmorning package. This file is the entry point, and it
keeps every name the bot had when it was one file: the private video sources
module is handed this module in sources.setup() and uses those names.
"""
import sys

from futmorning import (
    backup,
    cli,
    config,
    delivery,
    highlights,
    ledger,
    matches,
    net,
    pictures,
    primary,
    report,
    schedule,
    store,
    telegram,
    util,
    video,
    videosrc,
)

_MODULES = (net, config, util, primary, backup, report, highlights, video, telegram, store, ledger, schedule,
            pictures, matches, delivery, cli)
for _m in _MODULES:
    globals().update({k: v for k, v in vars(_m).items() if not k.startswith("__")})
sources = videosrc.sources


def _setup_sources():
    """Hand the video sources this module, as before the split. Anything it replaces
    here is replaced in the futmorning module that defines it too, so it takes effect."""
    me = sys.modules[__name__]
    before = dict(vars(me))
    sources.setup(me)
    for name, value in vars(me).items():
        if name in before and before[name] is not value:
            for m in _MODULES:
                if hasattr(m, name):
                    setattr(m, name, value)


if sources:
    _setup_sources()


if __name__ == "__main__":
    cli.run()

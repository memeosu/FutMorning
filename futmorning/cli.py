"""Command line: python bot.py [--date] [--match] [--chat] [--refresh-images] [--backfill] [--dry-run]."""
import argparse
import os
import sys
from contextlib import redirect_stderr, redirect_stdout
from datetime import date, datetime, timedelta, timezone
from html import escape

from .config import BOT_API, DELIVER_FOR, SAME_MATCH, VIDEO_WAIT, WINDOW_GRACE, load_config
from .context import add_context
from .delivery import build_match, card_order, deliver, deliver_analyses, send_digest
from .highlights import load_channels, save_channels, save_usage
from .history import backfill, fill_gaps, save_built
from .ledger import Ledger
from .matches import find_matches
from .pictures import refresh_images
from .primary import primary_match
from .privacy import SafeStream, hide_chats
from .schedule import delivering, due, in_window, window
from .store import load_state, load_users, save_state
from .telegram import redact, save_messages, tg_send
from .util import parse_time


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--date", help="test with another day, YYYY-MM-DD in each user's time zone (no state saved; "
                                   "only the owner's chat unless --chat is given)")
    ap.add_argument("--dry-run", action="store_true", help="print instead of sending")
    ap.add_argument("--match", help="send the report and video for this match id now, "
                                    "whatever its kickoff time (the Telegram /report command)")
    ap.add_argument("--chat", help="only this chat id")
    ap.add_argument("--refresh-images", action="store_true",
                    help="only redraw the /next and /table pictures whose data changed")
    ap.add_argument("--backfill", action="store_true",
                    help="only add the followed teams' finished matches to the match history (60 a run)")
    args = ap.parse_args()
    testing = bool(args.date)
    now = datetime.now(timezone.utc)

    if not BOT_API:
        raise RuntimeError("BOT_API_URL isn't set: the bot needs the Cloudflare Worker (see README)")
    cfg = load_config()
    users = load_users()
    if args.chat or args.date:
        only = args.chat or os.getenv("TELEGRAM_CHAT_ID", "")
        users = [u for u in users if u["chat_id"] == str(only)]
        if not users:
            raise RuntimeError(f"chat {only} isn't an approved user")
    if args.refresh_images:
        refresh_images(users, cfg, args.dry_run)
        return
    if args.backfill:
        backfill(users, args.dry_run)
        return
    state = {} if testing else load_state()
    ledger = Ledger(offline=True) if testing else Ledger.load()
    ledger.offline = ledger.offline or args.dry_run  # a dry run changes nothing
    force = bool(args.match)  # asked for again: send it even if it went out before
    load_channels()

    def persist():
        if not testing and not args.dry_run:
            save_state(state)

    if args.match:
        details = primary_match(args.match)
        ko = parse_time(details["general"]["matchTimeUTCDate"])
        matches = [c for c in find_matches(users, ko - SAME_MATCH, ko + SAME_MATCH)
                   if str(c.get("match_id")) == str(args.match)]
        plan = [(c, [u for u in users if u["ids"] & c["teams"]]) for c in matches]
        if not any(r for _, r in plan):
            raise RuntimeError(f"match {args.match} isn't a match of a followed team")
        print(f"match {args.match}: on request")
    elif args.date:  # that day's matches, in each user's own time zone (and window, if they set one)
        day = date.fromisoformat(args.date)
        since = min(window(u, day)[0] for u in users)
        until = max(window(u, day)[1] for u in users)
        matches = find_matches(users, since, until)
        plan = [(c, [u for u in users if u["ids"] & c["teams"] and window(u, day)[0] <= c["kickoff"] < window(u, day)[1]])
                for c in matches]
        print(f"{day}: {len(matches)} match(es)")
    else:  # each match as soon as it's over (with a time window: only kickoffs inside it)
        active = [u for u in users if delivering(u, now)]
        print(f"{len(users)} user(s), {len(active)} who may have something due")
        if not active:
            return
        # a windowed kickoff can be due until a day (the longest window) plus WINDOW_GRACE later
        matches = find_matches(active, now - max(DELIVER_FOR, timedelta(days=1) + WINDOW_GRACE), now)
        plan = [(c, [u for u in active if u["ids"] & c["teams"]
                     and in_window(u, c["kickoff"]) and due(u, c["kickoff"], now)]) for c in matches]

    errors = []
    try:
        built = []  # every finished match first, so a digest can go out before the full cards
        for c, recipients in plan:
            if not recipients:
                continue
            if not (args.match or testing):
                st = state.get(c["key"]) or {}
                still_waiting = st.get("expect_video") and now - c["kickoff"] <= VIDEO_WAIT
                if all(ledger.has(c["key"], u["chat_id"], "report") and
                       (ledger.videos(c["key"], u["chat_id"]) or
                        (ledger.has(c["key"], u["chat_id"], "link") and not still_waiting))
                       for u in recipients):
                    continue  # everyone already has the report and the video/link
            try:
                b = build_match(c, recipients, cfg, state, ledger, testing or force)
                if b:
                    built.append((c, recipients, b))
            except Exception as e:  # one bad match shouldn't stop the others
                errors.append(f"{c['key']}: {type(e).__name__}: {e}")
                print(f"ERROR {errors[-1]}", file=sys.stderr)
        if not args.match:  # two or more new results for someone: a summary picture first
            for u in users:
                new = [(c, b) for c, rec, b in built if u in rec and not ledger.has(c["key"], u["chat_id"], "report")]
                if len(new) >= 2:
                    try:
                        send_digest(u, new, cfg, args.dry_run)
                    except Exception as e:
                        print(f"  ERROR sending the digest to {u['chat_id']}: {type(e).__name__}: {redact(str(e))}",
                              file=sys.stderr)
        keys = [card_order(x, built) for x in built]  # the full cards follow the digest's order
        built = [x for _, x in sorted(zip(keys, built), key=lambda kx: kx[0])]
        try:
            add_context(built)
            deliver(built, users, cfg, ledger, persist, force, args.dry_run)
            if not testing and not args.dry_run:
                save_built(built)
            deliver_analyses(built, users, ledger, persist, force, args.dry_run)
            if not testing and not args.dry_run:
                fill_gaps(built)
        except Exception as e:
            errors.append(f"delivery: {type(e).__name__}: {e}")
            print(f"ERROR {errors[-1]}", file=sys.stderr)
    finally:
        persist()
        if not args.dry_run:
            save_messages()
            save_channels()
            save_usage()
            if not testing:  # results are in: redraw the tables and weeks that changed
                try:
                    refresh_images(users, cfg, False)
                except Exception as e:
                    print(f"warning: pictures failed: {type(e).__name__}: {e}")
    if errors:
        raise RuntimeError(" | ".join(errors))


def run():
    """main(), and if it fails, a ⚠️ message to the owner and a failed (red) GitHub run,
    which GitHub emails about: the bot never fails silently.
    The logs are public, so nothing printed shows a chat id."""
    hide_chats(filter(None, (os.getenv("TELEGRAM_CHAT_ID"), os.getenv("CHAT"))))
    with redirect_stdout(SafeStream(sys.stdout)), redirect_stderr(SafeStream(sys.stderr)):
        _run()


def _run():
    try:
        main()
    except Exception as e:
        msg = redact(f"{type(e).__name__}: {e}")
        print(f"ERROR: {msg}", file=sys.stderr)
        owner = os.getenv("TELEGRAM_CHAT_ID")
        if "--dry-run" not in sys.argv and os.getenv("TELEGRAM_BOT_TOKEN") and owner:
            try:  # tell the owner, so the bot never fails silently
                tg_send(f"⚠️ Football report failed\n<code>{escape(msg[:500])}</code>", owner)
                save_messages()  # so the alert is cleared tomorrow too
            except Exception:
                pass
        sys.exit(1)

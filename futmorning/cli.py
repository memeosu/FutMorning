"""Command line: python bot.py [--date] [--match] [--chat] [--refresh-images] [--dry-run]."""
import argparse
import os
import sys
from datetime import date, datetime, timedelta, timezone
from html import escape

from .config import BOT_API, HIGHLIGHT_WAIT, SAME_MATCH, VIDEO_WAIT, load_config
from .delivery import build_match, card_order, deliver, send_digest
from .fotmob import fotmob_match
from .highlights import load_channels, save_channels
from .matches import find_matches
from .pictures import refresh_images
from .schedule import delivering, due, in_window, window
from .store import load_state, load_users, save_state, state_entry
from .telegram import redact, save_messages, tg_send
from .util import parse_time


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--date", help="test with another day, YYYY-MM-DD in each user's time zone (no state saved; "
                                   "only the owner's chat unless --chat is given)")
    ap.add_argument("--dry-run", action="store_true", help="print instead of sending")
    ap.add_argument("--match", help="send the report and video for this FotMob match id now, "
                                    "whatever its kickoff time (the Telegram /report command)")
    ap.add_argument("--chat", help="only this chat id")
    ap.add_argument("--refresh-images", action="store_true",
                    help="only redraw the /next and /table pictures whose data changed")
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
    state = {} if testing else load_state()
    load_channels()

    def persist():
        if not testing and not args.dry_run:
            save_state(state)

    if args.match:
        details = fotmob_match(args.match)
        ko = parse_time(details["general"]["matchTimeUTCDate"])
        matches = [c for c in find_matches(users, ko - SAME_MATCH, ko + SAME_MATCH)
                   if str(c.get("fotmob_id")) == str(args.match)]
        plan = [(c, [u for u in users if u["ids"] & c["teams"]]) for c in matches]
        if not any(r for _, r in plan):
            raise RuntimeError(f"match {args.match} isn't a match of a followed team")
        for c, rec in plan:  # asked for again: send it even if it went out before
            st = state_entry(state, c)
            for u in rec:
                st["chats"].pop(u["chat_id"], None)
        print(f"match {args.match}: on request")
    elif args.date:
        day = date.fromisoformat(args.date)
        since = min(window(u, day)[0] for u in users)
        until = max(window(u, day)[1] for u in users)
        matches = find_matches(users, since, until)
        plan = [(c, [u for u in users if u["ids"] & c["teams"] and in_window(u, c["kickoff"])]) for c in matches]
        print(f"{day}: {len(matches)} match(es) in the window")
    else:
        active = [u for u in users if u["ids"] and delivering(u, now)]
        print(f"{len(users)} user(s), {len(active)} at their delivery time")
        if not active:
            return
        matches = find_matches(active, now - HIGHLIGHT_WAIT - timedelta(hours=12), now)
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
                if all(((st.get("chats") or {}).get(u["chat_id"]) or {}).get("report") and
                       (((st.get("chats") or {}).get(u["chat_id"]) or {}).get("videos") or
                        (((st.get("chats") or {}).get(u["chat_id"]) or {}).get("link") and not still_waiting))
                       for u in recipients):
                    continue  # everyone already has the report and the video/link
            try:
                b = build_match(c, recipients, cfg, state, testing or bool(args.match))
                if b:
                    built.append((c, recipients, b))
            except Exception as e:  # one bad match shouldn't stop the others
                errors.append(f"{c['key']}: {type(e).__name__}: {e}")
                print(f"ERROR {errors[-1]}", file=sys.stderr)
        if not args.match:  # two or more new results for someone: a summary picture first
            for u in users:
                new = [(c, b) for c, rec, b in built if u in rec and not b["chats"][u["chat_id"]].get("report")]
                if len(new) >= 2:
                    try:
                        send_digest(u, new, cfg, args.dry_run)
                    except Exception as e:
                        print(f"  ERROR sending the digest to {u['chat_id']}: {type(e).__name__}: {redact(str(e))}",
                              file=sys.stderr)
        keys = [card_order(x, built) for x in built]  # the full cards follow the digest's order
        built = [x for _, x in sorted(zip(keys, built), key=lambda kx: kx[0])]
        for c, recipients, b in built:
            try:
                deliver(b, c, recipients, cfg, persist, args.dry_run)
            except Exception as e:
                errors.append(f"{c['key']}: {type(e).__name__}: {e}")
                print(f"ERROR {errors[-1]}", file=sys.stderr)
    finally:
        persist()
        if not args.dry_run:
            save_messages()
            save_channels()
            if not testing:  # results are in: redraw the tables and weeks that changed
                try:
                    refresh_images(users, cfg, False)
                except Exception as e:
                    print(f"warning: pictures failed: {type(e).__name__}: {e}")
    if errors:
        raise RuntimeError(" | ".join(errors))


def run():
    """main(), and if it fails, a ⚠️ message to the owner and a failed (red) GitHub run,
    which GitHub emails about: the bot never fails silently."""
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

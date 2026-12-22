"""Building each match once and delivering it to everyone who follows it."""
import sys
from datetime import datetime, timezone
from html import escape
from pathlib import Path

from . import analysis, videosrc
from .backup import BACKUP_API, from_backup
from .config import HIGHLIGHT_WAIT
from .highlights import find_youtube
from .net import get_json
from .primary import from_primary, primary_match
from .privacy import chat_code
from .report import build_report, next_text, report_caption, result_emoji, score_line, youtube_text
from .store import state_entry
from .telegram import album_calls, multipart, redact, send_album, send_video, text_calls, tg_call, tg_send, video_calls
from .util import short_team


def for_user(m, c, u, cfg):
    """The match as this user sees it: their side marked as followed (for WIN/LOSS)
    and their team's next match."""
    mu = {**m, "home": dict(m["home"]), "away": dict(m["away"])}
    mine = [f for f in sorted(c["teams"]) if f in u["ids"]]
    home_id, away_id = (m["raw"]["header"]["teams"][0]["id"], m["raw"]["header"]["teams"][1]["id"]) if m.get("raw") else (None, None)
    if home_id is not None:
        mu["home"]["followed"] = home_id in u["ids"]
        mu["away"]["followed"] = away_id in u["ids"]
    nxt = c["next"].get(mine[0]) if mine else None
    mu["next"] = nxt and {**nxt, "short_opponent": short_team(nxt["opponent"], cfg)}
    return mu


def report_text(mu, tz):
    """The text report, when there are no images (the primary source down or drawing failed)."""
    text = build_report(mu, tz)
    if next_text(mu, tz):
        text += "\n\n" + next_text(mu, tz)
    return text


def card_variant(mu, u):
    """Users who see the same card (same time zone, side and next match) share one upload."""
    return f"album|{u['tz']}|{int(mu['home']['followed'])}{int(mu['away']['followed'])}|" \
           f"{(mu.get('next') or {}).get('match_id')}"


def card_images(mu, u, key, cache):
    """The match card + lineups for this variant, drawn once per run; [] if they can't be."""
    ck = (key, card_variant(mu, u))
    if ck not in cache:
        cache[ck] = []
        if mu.get("raw"):
            try:
                from futmorning import render  # needs Pillow; only imported when used
                cache[ck] = render.render_all(mu, mu["raw"], u["zone"])
            except Exception as e:
                print(f"  warning: couldn't draw images, sending text instead: {type(e).__name__}: {e}")
    return cache[ck]


def send_report(mu, u, key, dry, st, cache):
    """Match card + lineups as one album when the primary source data is there; the text
    report if the primary source is down or drawing the images fails."""
    chat, tz = u["chat_id"], u["zone"]
    variant = card_variant(mu, u)
    file_ids = st["files"].get(variant)
    images = [] if file_ids else card_images(mu, u, key, cache)
    if not file_ids and not images:
        tg_send(report_text(mu, tz), chat, dry)
        return
    ids = send_album(images, report_caption(mu, tz), chat, dry, file_ids)
    if ids and not dry:
        st["files"][variant] = ids


class Step:
    """One thing to send to one chat: the report, the highlights link, or a video.
    calls() gives the Telegram calls when it needs no upload (so the queue can send it),
    else None; send() sends it from here, uploading what's needed."""

    def __init__(self, match, kind, item, what, calls, send, fallback=None):
        self.match, self.kind, self.item, self.what = match, kind, item, what
        self.calls, self.send = calls, send
        self.fallback = fallback  # a video that can't be sent hands over to this Step (the YouTube link)


def steps_for(u, c, b, cfg, cache, ledger, force):
    """What this user still needs from this match, in order."""
    m, st, videos, link, key = b["m"], b["st"], b["videos"], b["link"], c["key"]
    chat, tz = u["chat_id"], u["zone"]
    mu = for_user(m, c, u, cfg)
    steps = []
    if force or not ledger.has(key, chat, "report"):
        def report_calls():
            file_ids = st["files"].get(card_variant(mu, u))
            if file_ids:
                return album_calls(chat, file_ids, report_caption(mu, tz))
            if not card_images(mu, u, key, cache):
                return text_calls(chat, report_text(mu, tz))
            return None  # the card still has to be uploaded
        steps.append(Step(key, "report", "", f"report ({m['source']})", report_calls,
                          lambda dry: send_report(mu, u, key, dry, st, cache)))
    def link_step(lk):
        return Step(key, "link", "", "YouTube link", lambda: text_calls(chat, youtube_text(lk)),
                    lambda dry: tg_send(youtube_text(lk), chat, dry))

    def link_instead():
        lk = b["fallback_link"]()
        return link_step(lk) if lk else None

    if link and (force or not ledger.has(key, chat, "link")):
        steps.append(link_step(link))
    sent = set() if force else ledger.videos(key, chat)
    for v in videos:
        if v["url"] in sent:
            continue
        if "highlights" in v["title"].lower():
            caption = f"🎬 <b>Highlights</b> · {score_line(mu)}"
        else:  # an individual clip (all_clips mode)
            caption = f"🎞 {escape(v['title'])}"
        def calls(v=v, caption=caption):
            fid = st["files"].get(v["url"])  # uploaded already: anyone else gets it by file id
            return video_calls(chat, fid, caption) if fid else None
        steps.append(Step(key, "video", v["url"], f"video: {v['title']}", calls,
                          lambda dry, v=v, caption=caption: send_video(v, caption, chat, dry, st["files"]),
                          link_instead))
    return steps


def process(c, recipients, cfg, state, ledger, persist, force, dry):
    """Build the match once, then deliver to each recipient what they haven't had."""
    b = build_match(c, recipients, cfg, state, ledger, force)
    if b:
        deliver([(c, recipients, b)], recipients, cfg, ledger, persist, force, dry)
        deliver_analyses([(c, recipients, b)], recipients, ledger, persist, force, dry)


def build_match(c, recipients, cfg, state, ledger, force):
    """Fetch the match, its video and highlights link. None if it isn't finished yet."""
    primary_ids = {t["team_id"] for t in c["team_info"] if t.get("team_id") is not None}
    backup_ids = {str(t["backup_team_id"]) for t in c["team_info"] if t.get("backup_team_id") is not None}

    m = summary = None
    if c.get("backup_match_id"):
        try:
            summary = get_json(f"{BACKUP_API}/summary", event=c["backup_match_id"])
        except Exception as e:
            print(f"  warning: the backup source summary failed: {e}")
    if c.get("match_id"):
        try:
            m = from_primary(primary_match(c["match_id"]), primary_ids)
        except Exception as e:
            print(f"  warning: the primary source match failed: {e}")
    if m is None and summary is not None:
        m = from_backup(summary, backup_ids)
    if m is None:
        raise RuntimeError("neither the primary nor the backup source returned this match")
    m["short_home"] = short_team(m["home"]["name"], cfg)
    m["short_away"] = short_team(m["away"]["name"], cfg)

    label = f"{m['home']['name']} v {m['away']['name']}"
    if not m["finished"]:
        print(f"{label}: not finished yet")
        return
    st = state_entry(state, c)
    looking = force or datetime.now(timezone.utc) - m["kickoff"] <= HIGHLIGHT_WAIT
    videos, expect = ([], False)
    if videosrc.sources and looking:
        try:
            videos, expect = videosrc.sources.videos(m, summary, cfg, force)
        except Exception as e:  # a broken video source never blocks the report
            print(f"  warning: video sources failed: {type(e).__name__}: {e}")
    # a video may still come: a link isn't enough, so the Worker (and the check in main)
    # keep going until each chat has a video or VIDEO_WAIT passes
    st["expect_video"] = bool(expect)
    want_link = looking and not videos and (force or any(not ledger.has(c["key"], u["chat_id"], "link") for u in recipients))
    link = find_youtube(m, c["team_info"], cfg) if want_link else None
    if not videos and not link:
        print(f"{label}: no video or highlights link yet")

    looked = []

    def fallback_link():  # for a video that turns out not to be sendable (e.g. region-restricted)
        if not looked:
            try:
                looked.append(find_youtube(m, c["team_info"], cfg))
            except Exception as e:
                print(f"  warning: no YouTube link to fall back on: {type(e).__name__}: {e}")
                looked.append(None)
        return looked[0]

    return {"m": m, "st": st, "videos": videos, "link": link, "label": label, "fallback_link": fallback_link}


def deliver(built, users, cfg, ledger, persist, force, dry):
    """Each user's steps across every built match, in card order. A user whose steps all
    have file ids (or are text) goes to the Worker's queue; one with something still to
    upload is sent from here, which gives the next users of the same card its file ids."""
    cache = {}
    send_steps(((u, [s for c, rec, b in built if u in rec for s in steps_for(u, c, b, cfg, cache, ledger, force)])
                for u in users), ledger, persist, force, dry)


def deliver_analyses(built, users, ledger, persist, force, dry):
    """The tactical breakdowns, after everything else: writing one takes a minute or more,
    and the cards shouldn't wait for it. Only for chats that have the match's report."""
    if not analysis.enabled():
        return
    jobs, plan = [], {}
    for c, rec, b in built:
        m = b["m"]
        if not m.get("raw"):
            continue
        sides = set()
        for u in rec:
            if ledger.has(c["key"], u["chat_id"], "report") and (force or not ledger.has(c["key"], u["chat_id"], "analysis")):
                focus = analysis.focus_of(m, u)
                sides.add(focus)
                plan.setdefault(u["chat_id"], []).append((c["key"], b["st"], str(focus)))
        if sides:
            jobs.append((m, c, b["st"], sorted(sides, key=str)))
    analysis.analyse_matches(jobs, record=not ledger.offline)
    persist()  # kept, so a later run doesn't pay for them again

    def steps(u):
        chat = u["chat_id"]
        texts = [(key, st["analysis"].get(focus)) for key, st, focus in plan.get(chat, [])]
        return [Step(key, "analysis", "", "tactical breakdown", lambda t=t: text_calls(chat, t),
                     lambda dry, t=t: tg_send(t, chat, dry)) for key, t in texts if t]

    send_steps(((u, steps(u)) for u in users), ledger, persist, force, dry)


def send_steps(per_user, ledger, persist, force, dry):
    """per_user: (user, steps) pairs, one at a time: what one user's upload gives (file ids)
    decides whether the next one's steps can be queued."""
    queued = []
    for u, steps in per_user:
        if not steps:
            continue
        if not ledger.offline:
            calls = [s.calls() for s in steps]
            if all(x is not None for x in calls):
                queued.append((u, steps, calls))
                continue
        send_direct(u, steps, ledger, persist, force, dry)
    jobs = [{"chat": u["chat_id"], "steps": [{"match": s.match, "kind": s.kind, "item": s.item, "calls": x}
                                             for s, x in zip(steps, calls)]} for u, steps, calls in queued]
    if ledger.queue(jobs, force):
        for u, steps, _ in queued:
            print(f"-> {u['chat_id']}: queued " + ", ".join(s.what for s in steps))
    else:
        for u, steps, _ in queued:
            send_direct(u, steps, ledger, persist, force, dry)


def send_direct(u, steps, ledger, persist, force, dry):
    chat = u["chat_id"]
    for s in steps:
        if not ledger.claim(s.match, chat, s.kind, s.item, force):
            continue  # sent (or being sent) already
        try:
            s.send(dry)
        except Exception as e:  # one chat failing (e.g. they blocked the bot) shouldn't stop the rest
            ledger.done(s.match, chat, s.kind, s.item, ok=False, error=redact(str(e)))
            print(f"  ERROR sending {s.match} {s.kind} to {chat}: {type(e).__name__}: {redact(str(e))}", file=sys.stderr)
            if s.fallback:
                send_fallback(s.fallback(), chat, ledger, persist, force, dry)
            return  # the rest for this chat waits for the next run
        ledger.done(s.match, chat, s.kind, s.item)
        persist()  # file ids saved right away
        print(f"{s.match} -> {chat}: {s.what} sent")


def send_fallback(s, chat, ledger, persist, force, dry):
    """What stands in for a video that couldn't be sent: the highlights link, if there is one
    and this chat hasn't had it."""
    if not s or not ledger.claim(s.match, chat, s.kind, s.item, force):
        return
    try:
        s.send(dry)
    except Exception as e:
        ledger.done(s.match, chat, s.kind, s.item, ok=False, error=redact(str(e)))
        print(f"  ERROR sending {s.match} {s.kind} to {chat}: {type(e).__name__}: {redact(str(e))}", file=sys.stderr)
        return
    ledger.done(s.match, chat, s.kind, s.item)
    persist()
    print(f"{s.match} -> {chat}: {s.what} sent (the video couldn't be)")


def user_result(mu):
    return {"✅": "W", "❌": "L", "🟰": "D"}.get(result_emoji(mu))


def digest_groups(u, items, cfg):
    """This user's new results grouped by league: their first-followed team's league first."""
    order = {t["team_id"]: i for i, t in enumerate(u["teams"])}
    tz = u["zone"]
    groups = {}
    for c, b in items:
        m = b["m"]
        mu = for_user(m, c, u, cfg)
        try:
            from futmorning import render
            hc, ac = render.team_colors(m["raw"]) if m.get("raw") else (None, None)
        except Exception:
            hc = ac = None
        ids = [t["id"] for t in m["raw"]["header"]["teams"][:2]] if m.get("raw") else [None, None]
        side_color = hc if mu["home"]["followed"] else ac if mu["away"]["followed"] else None
        note = {"PEN": f"Pens {m['pens'][0]}–{m['pens'][1]}" if m.get("pens") else "Penalties",
                "AET": "After extra time"}.get(m["status"], "")
        motm = f"Player of the match: {m['motm'][0]} {m['motm'][1]:.1f}" if m.get("motm") and m["motm"][0] and m["motm"][1] \
            else f"Player of the match: {m['motm'][0]}" if m.get("motm") and m["motm"][0] else ""
        kick = m["kickoff"].astimezone(tz).strftime("%H:%M")
        rank = min((order.get(f, 99) for f in c["teams"] if f in u["ids"]), default=99)
        row = {"home": {"name": mu.get("short_home") or m["home"]["name"], "id": ids[0], "score": m["home"]["score"]},
               "away": {"name": mu.get("short_away") or m["away"]["name"], "id": ids[1], "score": m["away"]["score"]},
               "color": side_color, "result": user_result(mu),
               "note": " · ".join(x for x in (kick, note) if x), "motm": motm,
               "_rank": rank, "_kickoff": m["kickoff"], "_caption": f"{result_emoji(mu)} {score_line(mu)}"}
        key = m.get("league") or "Other"
        g = groups.setdefault(key, {"league": key, "league_id": m.get("league_ref"), "rows": [], "_rank": rank})
        g["_rank"] = min(g["_rank"], rank)
        g["rows"].append(row)
    out = sorted(groups.values(), key=lambda g: (g["_rank"], g["league"]))
    for g in out:
        g["rows"].sort(key=lambda r: (r["_rank"], r["_kickoff"]))
    return out


def card_order(item, built):
    """Leagues in the order people follow their teams, then the team order, then kickoff."""
    def rank(c, rec):
        return min((next((i for i, t in enumerate(u["teams"]) if t["team_id"] == f), 99)
                    for u in rec for f in c["teams"] if f in u["ids"]), default=99)
    c, rec, b = item
    league = b["m"].get("league") or ""
    league_rank = min(rank(c2, r2) for c2, r2, b2 in built if (b2["m"].get("league") or "") == league)
    return (league_rank, league, rank(c, rec), c["kickoff"])


def send_digest(u, items, cfg, dry):
    """One picture of all of this user's new results, before their full match cards."""
    groups = digest_groups(u, items, cfg)
    n = sum(len(g["rows"]) for g in groups)
    today = datetime.now(timezone.utc).astimezone(u["zone"])
    caption = ("📋 <b>Latest results</b>\n" + "\n".join(r["_caption"] for g in groups for r in g["rows"]))[:1000]
    try:
        from futmorning import render
        png = render.digest_image("Latest results", f"{today.strftime('%a %d %b')} · {n} matches", groups)
    except Exception as e:  # never let the summary block the reports
        print(f"  warning: couldn't draw the digest, sending text: {type(e).__name__}: {e}")
        tg_send(caption, u["chat_id"], dry)
        return
    if dry:
        Path("preview").mkdir(exist_ok=True)
        path = Path("preview") / f"digest-{chat_code(u['chat_id'])}.png"
        path.write_bytes(png)
        print(f"[dry run] digest for {u['chat_id']}: {path} ({len(png) // 1024} KB)\n{caption}\n" + "-" * 40)
        return
    body, ctype = multipart({"chat_id": u["chat_id"], "caption": caption, "parse_mode": "HTML"},
                            [("photo", "digest.png", png, "image/png")])
    tg_call("sendPhoto", data=body, headers={"Content-Type": ctype}, timeout=120)
    print(f"digest -> {u['chat_id']}: {n} matches")

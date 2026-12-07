"""Building each match once and delivering it to everyone who follows it."""
import sys
from datetime import datetime, timezone
from html import escape
from pathlib import Path

from . import videosrc
from .config import HIGHLIGHT_WAIT
from .espn import ESPN, from_espn
from .fotmob import fotmob_match, from_fotmob
from .highlights import find_youtube
from .net import get_json
from .report import build_report, next_text, report_caption, result_emoji, score_line, youtube_text
from .store import state_entry
from .telegram import multipart, redact, send_album, send_video, tg_call, tg_send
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


def send_report(mu, u, link, dry, st, cache, on_first_sent):
    """Match card + lineups as one album when FotMob data is there; the text
    report if FotMob is down or drawing the images fails. Users who see the
    same card (same time zone, side and next match) share one upload."""
    chat, tz = u["chat_id"], u["zone"]
    variant = f"album|{u['tz']}|{int(mu['home']['followed'])}{int(mu['away']['followed'])}|" \
              f"{(mu.get('next') or {}).get('fotmob_id')}"
    caption = report_caption(mu, tz)
    file_ids = st["files"].get(variant)
    images = cache.get(variant)
    if not file_ids and images is None and mu.get("raw"):
        try:
            from futmorning import render  # needs Pillow; only imported when used
            images = cache[variant] = render.render_all(mu, mu["raw"], tz)
        except Exception as e:
            print(f"  warning: couldn't draw images, sending text instead: {type(e).__name__}: {e}")
            images = cache[variant] = []
    if not file_ids and not images:
        text = build_report(mu, tz)
        if next_text(mu, tz):
            text += "\n\n" + next_text(mu, tz)
        if link:
            text += "\n\n" + youtube_text(link)
        tg_send(text, chat, dry)
        return
    ids = send_album(images or [], caption, chat, dry, file_ids)
    if ids and not dry:
        st["files"][variant] = ids
    on_first_sent()  # the score is out: never resend the report after this
    if link:
        tg_send(youtube_text(link), chat, dry)


def process(c, recipients, cfg, state, persist, force, dry):
    """Build the match once, then deliver to each recipient what they haven't had."""
    b = build_match(c, recipients, cfg, state, force)
    if b:
        deliver(b, c, recipients, cfg, persist, dry)


def build_match(c, recipients, cfg, state, force):
    """Fetch the match, its video and highlights link. None if it isn't finished yet."""
    fotmob_ids = {t["fotmob"] for t in c["team_info"] if t.get("fotmob") is not None}
    espn_ids = {str(t["espn"]) for t in c["team_info"] if t.get("espn") is not None}

    m = summary = None
    if c.get("espn_id"):
        try:
            summary = get_json(f"{ESPN}/summary", event=c["espn_id"])
        except Exception as e:
            print(f"  warning: ESPN summary failed: {e}")
    if c.get("fotmob_id"):
        try:
            m = from_fotmob(fotmob_match(c["fotmob_id"]), fotmob_ids)
        except Exception as e:
            print(f"  warning: FotMob match failed: {e}")
    if m is None and summary is not None:
        m = from_espn(summary, espn_ids)
    if m is None:
        raise RuntimeError("neither FotMob nor ESPN returned this match")
    m["short_home"] = short_team(m["home"]["name"], cfg)
    m["short_away"] = short_team(m["away"]["name"], cfg)

    label = f"{m['home']['name']} v {m['away']['name']}"
    if not m["finished"]:
        print(f"{label}: not finished yet")
        return
    st = state_entry(state, c)
    chats = {u["chat_id"]: st["chats"].setdefault(u["chat_id"], {}) for u in recipients}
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
    want_link = looking and not videos and any(not cs.get("link") for cs in chats.values())
    link = find_youtube(m, c["team_info"], cfg) if want_link else None
    return {"m": m, "st": st, "chats": chats, "videos": videos, "link": link, "label": label}


def deliver(b, c, recipients, cfg, persist, dry):
    m, st, chats, videos, link, label = (b[k] for k in ("m", "st", "chats", "videos", "link", "label"))
    cache = {}
    for u in recipients:
        cs, chat = chats[u["chat_id"]], u["chat_id"]
        try:
            mu = for_user(m, c, u, cfg)
            if not cs.get("report"):
                send_report(mu, u, link, dry, st, cache, on_first_sent=lambda: (cs.update(report=True), persist()))
                cs["report"] = True
                cs["link"] = bool(link)
                persist()  # saved right away, so a later failure can't cause a resend
                print(f"{label} -> {chat}: report sent ({m['source']})" + (" with YouTube link" if link else ""))
            elif link and not cs.get("link"):
                tg_send(youtube_text(link), chat, dry)
                cs["link"] = True
                persist()
                print(f"{label} -> {chat}: YouTube link sent")
            sent = set(cs.get("videos", []))
            for v in videos:
                if v["url"] in sent:
                    continue
                if "highlights" in v["title"].lower():
                    caption = f"🎬 <b>Highlights</b> · {score_line(mu)}"
                else:  # an individual clip (all_clips mode)
                    caption = f"🎞 {escape(v['title'])}"
                send_video(v, caption, chat, dry, st["files"])
                sent.add(v["url"])
                cs["videos"] = sorted(sent)
                persist()
                print(f"{label} -> {chat}: video sent: {v['title']}")
        except Exception as e:  # one chat failing (e.g. they blocked the bot) shouldn't stop the rest
            print(f"  ERROR sending {label} to {chat}: {type(e).__name__}: {redact(str(e))}", file=sys.stderr)
    if not videos and not link:
        print(f"{label}: no video or highlights link yet")


def user_result(mu):
    return {"✅": "W", "❌": "L", "🟰": "D"}.get(result_emoji(mu))


def digest_groups(u, items, cfg):
    """This user's overnight results grouped by league: their first-followed team's league first."""
    order = {t["fotmob"]: i for i, t in enumerate(u["teams"])}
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
        g = groups.setdefault(key, {"league": key, "league_id": m.get("fotmob_league"), "rows": [], "_rank": rank})
        g["_rank"] = min(g["_rank"], rank)
        g["rows"].append(row)
    out = sorted(groups.values(), key=lambda g: (g["_rank"], g["league"]))
    for g in out:
        g["rows"].sort(key=lambda r: (r["_rank"], r["_kickoff"]))
    return out


def card_order(item, built):
    """Leagues in the order people follow their teams, then the team order, then kickoff."""
    def rank(c, rec):
        return min((next((i for i, t in enumerate(u["teams"]) if t["fotmob"] == f), 99)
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
    caption = ("🌅 <b>Overnight results</b>\n" + "\n".join(r["_caption"] for g in groups for r in g["rows"]))[:1000]
    try:
        from futmorning import render
        png = render.digest_image("Overnight results", f"{today.strftime('%a %d %b')} · {n} matches", groups)
    except Exception as e:  # never let the summary block the reports
        print(f"  warning: couldn't draw the digest, sending text: {type(e).__name__}: {e}")
        tg_send(caption, u["chat_id"], dry)
        return
    if dry:
        Path("preview").mkdir(exist_ok=True)
        path = Path("preview") / f"digest-{u['chat_id']}.png"
        path.write_bytes(png)
        print(f"[dry run] digest for {u['chat_id']}: {path} ({len(png) // 1024} KB)\n{caption}\n" + "-" * 40)
        return
    body, ctype = multipart({"chat_id": u["chat_id"], "caption": caption, "parse_mode": "HTML"},
                            [("photo", "digest.png", png, "image/png")])
    tg_call("sendPhoto", data=body, headers={"Content-Type": ctype}, timeout=120)
    print(f"digest -> {u['chat_id']}: {n} matches")

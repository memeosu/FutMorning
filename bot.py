#!/usr/bin/env python3
"""Morning football report -> Telegram.

For every team in teams.json, finds today's matches that kicked off inside the
morning window (default 01:00-08:00 local time) and, once each is finished, sends:
  1. Score, timeline, team stats (xG, big chances...), FotMob player ratings
  2. The highlights video itself (from ESPN, shrunk to fit Telegram if needed)
  3. The official YouTube highlights link, when there's no video

Data: FotMob (report), ESPN (video clips, and a stats-only report if FotMob
fails), YouTube channel RSS (highlights link). No API keys needed.
Env vars: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID
Optional: CONFIG_FILE (teams.json), STATE_FILE (state.json)
Standard library only; ffmpeg is used (and installed on GitHub if missing)
only when a video is over Telegram's 50 MB upload limit.
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unicodedata
import uuid
import xml.etree.ElementTree as ET
from datetime import date, datetime, time, timedelta, timezone
from html import escape
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

FOTMOB = "https://www.fotmob.com/api/data"
ESPN = "https://site.api.espn.com/apis/site/v2/sports/soccer/all"
UA = "football-report/2.0"
CONFIG_FILE = Path(os.getenv("CONFIG_FILE", "teams.json"))
STATE_FILE = Path(os.getenv("STATE_FILE", "state.json"))
PREVIEW_DIR = Path(os.getenv("PREVIEW_DIR", "preview"))  # dry runs save the images here
MESSAGES_FILE = Path(os.getenv("MESSAGES_FILE", "messages.json"))  # ids of messages to clear later

HIGHLIGHT_WAIT = timedelta(hours=30)  # stop looking for video/link after this
SAME_MATCH = timedelta(minutes=30)    # FotMob and ESPN kickoff times may differ slightly
TG_LIMIT = 3900                       # Telegram text limit is 4096 characters
TG_VIDEO_LIMIT = 49 * 1024 * 1024     # bots may upload up to 50 MB
TARGET_VIDEO = 44 * 1024 * 1024       # what we aim for when shrinking

# words that carry no identity when matching a team name to a video title
STOP = {"real", "madrid", "fc", "cf", "cd", "ud", "rcd", "sd", "afc", "sc", "ac",
        "club", "de", "deportivo", "the"}
HL_WORDS = {"highlights", "resumen"}
BAD_WORDS = {"femenino", "women", "womens", "castilla", "juvenil", "u19", "u21", "u23",
             "academy", "baloncesto", "basket", "basketball", "preview", "live"}


# ---------------------------------------------------------------- HTTP ----
def http(url, *, params=None, headers=None, data=None, timeout=30):
    if params:
        url = f"{url}?{urlencode(params)}"
    hdrs = {"User-Agent": UA, **(headers or {})}
    try:
        with urlopen(Request(url, data=data, headers=hdrs), timeout=timeout) as r:
            return r.read()
    except HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:200]
        host = url.split("?")[0].split("/bot")[0]  # never include the bot token
        raise RuntimeError(f"HTTP {e.code} from {host}: {detail}") from None


def get_json(url, **params):
    return json.loads(http(url, params=params))


def download(url, path, max_bytes=400 * 1024 * 1024):
    with urlopen(Request(url, headers={"User-Agent": UA}), timeout=120) as r, open(path, "wb") as f:
        total = 0
        while chunk := r.read(1 << 20):
            total += len(chunk)
            if total > max_bytes:
                raise RuntimeError("video too large to download")
            f.write(chunk)


def parse_time(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00")).astimezone(timezone.utc)


# ------------------------------------------------------------- helpers ----
def minute_str(elapsed, extra=None):
    return f"{elapsed}+{extra}'" if extra else f"{elapsed}'"


def to_float(v):
    try:
        return float(str(v).rstrip("%"))
    except (TypeError, ValueError):
        return None


def new_match(**kw):
    m = {"finished": False, "status": "FT", "pens": None, "league": "", "round": "",
         "timeline": [], "stats": [], "ratings": [], "motm": None, "fotmob_league": None}
    m.update(kw)
    return m


# ------------------------------------------------------------- FotMob ----
FOTMOB_STATS = [
    ("Possession", "BallPossesion"),
    ("xG", "expected_goals"),
    ("Shots", "total_shots"),
    ("On target", "ShotsOnTarget"),
    ("Big chances", "big_chance"),
    ("Big ch. miss", "big_chance_missed_title"),
    ("Passes", "accurate_passes"),
    ("Corners", "corners"),
    ("Fouls", "fouls"),
    ("Offsides", "Offsides"),
    ("Saves", "keeper_saves"),
    ("Yellows", "yellow_cards"),
    ("Reds", "red_cards"),
]


def fotmob_fixtures(team):
    data = get_json(f"{FOTMOB}/teams", id=team["fotmob"])
    out = []
    for fx in data["fixtures"]["allFixtures"]["fixtures"]:
        st = fx.get("status") or {}
        if st.get("cancelled") or not st.get("utcTime"):
            continue
        we_home = (fx.get("home") or {}).get("id") == team["fotmob"]
        opp = (fx.get("away") if we_home else fx.get("home")) or {}
        out.append({"kickoff": parse_time(st["utcTime"]), "fotmob_id": fx["id"],
                    "finished": bool(st.get("finished")), "team": team["name"],
                    "opponent": opp.get("name", "?"), "opponent_id": opp.get("id"), "we_home": we_home,
                    "competition": (fx.get("tournament") or {}).get("name", "")})
    return out


def next_fixture(fixtures, after):
    """The team's first match starting after `after` (FotMob fixture list)."""
    later = sorted((f for f in fixtures if f["kickoff"] > after and not f["finished"]),
                   key=lambda f: f["kickoff"])
    return later[0] if later else None


SHORT_NAMES = {
    "Manchester United": "Man Utd", "Manchester City": "Man City", "Paris Saint-Germain": "PSG",
    "Bayern München": "Bayern", "Tottenham Hotspur": "Spurs", "Borussia Dortmund": "Dortmund",
    "Wolverhampton Wanderers": "Wolves", "Brighton & Hove Albion": "Brighton",
    "Atletico Madrid": "Atlético", "Atlético Madrid": "Atlético", "Internazionale": "Inter",
}


def short_team(name, cfg=None):
    custom = (cfg or {}).get("short_names", {})
    if name in custom or name in SHORT_NAMES:
        return custom.get(name) or SHORT_NAMES[name]
    words = name.split()
    if len(words) > 1 and words[0] == "Deportivo" and len(words[1]) > 3:
        words = words[1:]
    words = [w for w in words if w not in ("FC", "CF", "AFC", "SC", "SSC", "AC", "SD", "UD", "CD", "RCD", "KV")] or words
    return " ".join(words)


def from_fotmob(d, followed_ids):
    header, general = d["header"], d["general"]
    status = header["status"]
    (home, away) = header["teams"][:2]
    reason = (status.get("reason") or {})
    short, long_ = reason.get("short", ""), reason.get("long", "").lower()
    events = (((d.get("content") or {}).get("matchFacts") or {}).get("events") or {}).get("events") or []

    pens = None
    for e in events:
        if e.get("isPenaltyShootoutEvent") and e.get("penShootoutScore"):
            pens = tuple(e["penShootoutScore"])
    status_code = ("PEN" if pens or "pen" in long_ or short.lower() in ("pen", "ap")
                   else "AET" if "extra" in long_ or short.lower() in ("aet", "ae") else "FT")

    names = {True: home["name"], False: away["name"]}
    timeline, structured, prev = [], [], (0, 0)
    for e in events:
        if e.get("isPenaltyShootoutEvent"):
            continue
        typ = e.get("type", "")
        when = minute_str(e.get("time"), e.get("overloadTime"))
        name = e.get("nameStr") or (e.get("player") or {}).get("name") or "?"
        who = escape(name)
        is_home = bool(e.get("isHome"))
        side = names[is_home]
        if typ == "Goal":
            ns = e.get("newScore") or [e.get("homeScore"), e.get("awayScore")]
            if None in ns:
                continue
            ns = (int(ns[0]), int(ns[1]))
            home_scored = ns[0] > prev[0]
            scorer_side = home["name"] if home_scored else away["name"]
            prev = ns
            desc = (e.get("goalDescription") or "").lower()
            og, pen = bool(e.get("ownGoal")), "penalty" in desc
            tag = " (OG)" if og else " (pen)" if pen else ""
            assist = e.get("assistInput")
            extra = f", assist {escape(assist)}" if assist and not og else ""
            timeline.append(f"⚽ {when} <b>{who}</b>{tag}{extra} · {escape(scorer_side)} · {ns[0]}–{ns[1]}")
            structured.append({"kind": "goal", "home": home_scored, "minute": when, "player": name,
                               "og": og, "pen": pen, "score": ns})
        elif "miss" in typ.lower() and "pen" in typ.lower():
            timeline.append(f"❌ {when} Penalty missed: {who} ({escape(side)})")
            structured.append({"kind": "miss", "home": is_home, "minute": when, "player": name})
        elif typ == "Card" and e.get("card") in ("Red", "YellowRed"):
            second = e.get("card") == "YellowRed"
            timeline.append(f"🟥 {when} {who}{' (2nd yellow)' if second else ''} ({escape(side)})")
            structured.append({"kind": "red", "home": is_home, "minute": when, "player": name,
                               "second_yellow": second})
        elif typ == "VAR":
            decision = ", ".join(((e.get("VAR") or {}).get("decision") or {}).get("value") or [])
            if decision:
                timeline.append(f"📺 {when} VAR: {escape(decision)} ({escape(side)})")
                structured.append({"kind": "var", "home": is_home, "minute": when, "player": name,
                                   "detail": decision})

    stats = []
    groups = ((((d.get("content") or {}).get("stats") or {}).get("Periods") or {}).get("All") or {}).get("stats") or []
    by_key = {}
    for g in groups:
        for s in g.get("stats") or []:
            vals = s.get("stats")
            if s.get("key") and isinstance(vals, list) and len(vals) == 2 and s["key"] not in by_key:
                by_key[s["key"]] = vals
    for label, key in FOTMOB_STATS:
        if key in by_key:
            h, a = by_key[key]
            if key == "BallPossesion":
                h, a = f"{h}%", f"{a}%"
            stats.append((label, h, a))

    by_team = {}
    for p in ((d.get("content") or {}).get("playerStats") or {}).values():
        try:
            r = p["stats"][0]["stats"]["FotMob rating"]["stat"]["value"]
        except (KeyError, IndexError, TypeError):
            continue
        if to_float(r) is not None:
            by_team.setdefault(p.get("teamId"), []).append((p.get("name", "?"), to_float(r)))
    ratings = []
    for t in (home, away):
        rated = sorted(by_team.get(t["id"], []), key=lambda x: -x[1])
        if rated:
            ratings.append((t["name"], t["id"] in followed_ids, rated))
    motm = None
    pom = ((d.get("content") or {}).get("matchFacts") or {}).get("playerOfTheMatch") or {}
    if pom:
        name = (pom.get("name") or {}).get("fullName") if isinstance(pom.get("name"), dict) else pom.get("name")
        motm = (name, to_float((pom.get("rating") or {}).get("num")))

    rnd = str(general.get("leagueRoundName") or "")
    return new_match(
        source="FotMob",
        finished=bool(status.get("finished")) and not status.get("cancelled"),
        status=status_code, pens=pens,
        kickoff=parse_time(general["matchTimeUTCDate"]),
        home={"name": home["name"], "score": int(home.get("score") or 0), "followed": home["id"] in followed_ids},
        away={"name": away["name"], "score": int(away.get("score") or 0), "followed": away["id"] in followed_ids},
        league=general.get("leagueName", ""), round=f"Round {rnd}" if rnd.isdigit() else rnd,
        timeline=timeline, events=structured, stats=stats, ratings=ratings, motm=motm,
        fotmob_league=general.get("parentLeagueId") or general.get("leagueId"),
        raw=d,
    )


# --------------------------------------------------------------- ESPN ----
ESPN_STATS = [
    ("Possession", "possessionPct"),
    ("Shots", "totalShots"),
    ("On target", "shotsOnTarget"),
    ("Passes", "accuratePasses"),
    ("Corners", "wonCorners"),
    ("Fouls", "foulsCommitted"),
    ("Offsides", "offsides"),
    ("Saves", "saves"),
    ("Yellows", "yellowCards"),
    ("Reds", "redCards"),
]


def espn_fixtures(team):
    data = get_json(f"{ESPN}/teams/{team['espn']}/schedule")
    return [{"kickoff": parse_time(e["date"]), "espn_id": e["id"]} for e in data.get("events", [])]


def from_espn(s, followed_ids):
    comp = s["header"]["competitions"][0]
    sides = {c["homeAway"]: c for c in comp["competitors"]}
    home, away = sides["home"], sides["away"]
    st = comp["status"]["type"]
    name = st.get("name", "")
    pens = None
    if home.get("shootoutScore") is not None and away.get("shootoutScore") is not None:
        pens = (int(home["shootoutScore"]), int(away["shootoutScore"]))
    status_code = "PEN" if pens or "PEN" in name else "AET" if "AET" in name or "EXTRA" in name else "FT"
    gh, ga = int(home.get("score") or 0), int(away.get("score") or 0)
    hid, hname, aname = home["team"]["id"], home["team"]["displayName"], away["team"]["displayName"]

    events = [k for k in s.get("keyEvents") or [] if not k.get("shootout")]

    def run(og_credit_event_team):
        h = a = 0
        lines = []
        for k in events:
            typ = (k.get("type") or {}).get("text", "")
            parts = [p["athlete"]["displayName"] for p in k.get("participants") or [] if p.get("athlete")]
            who = escape(parts[0]) if parts else "?"
            when = (k.get("clock") or {}).get("displayValue", "")
            team = (k.get("team") or {})
            side = hname if team.get("id") == hid else aname
            if k.get("scoringPlay"):
                home_side = team.get("id") == hid
                og = "own goal" in typ.lower()
                if og and not og_credit_event_team:
                    home_side = not home_side
                h, a = (h + 1, a) if home_side else (h, a + 1)
                tag = " (OG)" if og else " (pen)" if "penalty" in typ.lower() else ""
                extra = f", assist {escape(parts[1])}" if len(parts) > 1 and not og else ""
                lines.append(f"⚽ {when} <b>{who}</b>{tag}{extra} · {escape(hname if home_side else aname)} · {h}–{a}")
            elif "penalty" in typ.lower() and ("miss" in typ.lower() or "saved" in typ.lower()):
                lines.append(f"❌ {when} Penalty missed: {who} ({escape(side)})")
            elif typ == "Red Card":
                lines.append(f"🟥 {when} {who} ({escape(side)})")
        return (h, a), lines

    score, timeline = run(False)
    if score != (gh, ga):
        score2, timeline2 = run(True)
        if score2 == (gh, ga):
            timeline = timeline2

    stats = []
    box = {t["team"]["id"]: {x["name"]: x.get("displayValue") for x in t.get("statistics", [])}
           for t in (s.get("boxscore") or {}).get("teams", [])}
    hs, as_ = box.get(hid, {}), box.get(away["team"]["id"], {})
    for label, key in ESPN_STATS:
        h, a = hs.get(key), as_.get(key)
        if h is None and a is None:
            continue
        if key == "possessionPct":
            h, a = f"{h}%", f"{a}%"
        elif key == "accuratePasses":
            def pct(side):
                p = to_float(side.get("passPct"))
                return f" ({p * 100:.0f}%)" if p is not None else ""
            h, a = f"{h}{pct(hs)}", f"{a}{pct(as_)}"
        stats.append((label, h, a))

    league = (s["header"].get("league") or {}).get("name") or ""
    return new_match(
        source="ESPN", finished=bool(st.get("completed")), status=status_code, pens=pens,
        kickoff=parse_time(comp["date"]),
        home={"name": hname, "score": gh, "followed": hid in followed_ids},
        away={"name": aname, "score": ga, "followed": away["team"]["id"] in followed_ids},
        league=league, timeline=timeline, stats=stats,
    )


def espn_videos(s, kickoff, all_clips):
    """Video sources live in a private module, not in this repo."""
    return []


# --------------------------------------------------------------- report ----
def build_report(m, tz):
    home, away = m["home"], m["away"]
    gh, ga = home["score"], away["score"]
    ours = [s for s in (home, away) if s["followed"]]
    if len(ours) == 1:
        us, them = (gh, ga) if ours[0] is home else (ga, gh)
        emoji = "✅" if us > them else "❌" if us < them else "🟰"
    else:
        emoji = "⚽"
    suffix = (f" (pens {m['pens'][0]}–{m['pens'][1]})" if m["status"] == "PEN" and m["pens"]
              else " (after extra time)" if m["status"] == "AET" else "")
    kickoff = m["kickoff"].astimezone(tz)
    league = " · ".join(x for x in (m["league"], m["round"]) if x)
    parts = [
        f"{emoji} <b>{escape(home['name'])} {gh}–{ga} {escape(away['name'])}</b>{suffix}\n"
        f"{escape(league)}\n"
        f"{kickoff.strftime('%a %d %b, %H:%M')} ({tz.key.split('/')[-1].replace('_', ' ')} time)"
    ]
    if m["timeline"]:
        parts.append("<b>Timeline</b>\n" + "\n".join(m["timeline"]))
    if m["stats"]:
        rows = [f"{str(h):>9} │ {label:^12} │ {a}" for label, h, a in m["stats"]]
        parts.append(f"<b>Team stats</b> ({escape(home['name'])} | {escape(away['name'])})\n"
                     "<pre>" + escape("\n".join(rows)) + "</pre>")
    if m["ratings"]:
        out = []
        if m["motm"] and m["motm"][0]:
            r = f" {m['motm'][1]:.1f}" if m["motm"][1] else ""
            out.append(f"🏆 Player of the match: <b>{escape(m['motm'][0])}</b>{r}")
        for name, followed, rated in sorted(m["ratings"], key=lambda t: not t[1]):
            shown = rated if followed else rated[:3]
            label = f"<b>{escape(name)}</b>" + ("" if followed else " (top 3)")
            out.append(label + "\n" + " · ".join(f"{escape(n)} {r:.1f}" for n, r in shown))
        parts.append("<b>Player ratings</b> (FotMob)\n" + "\n".join(out))
    elif m["source"] == "ESPN":
        parts.append("<i>FotMob didn't respond, so there are no ratings or xG this time.</i>")
    return "\n\n".join(parts)


# ---------------------------------------------------------- highlights ----
def norm(s):
    s = unicodedata.normalize("NFKD", s)
    s = "".join(c for c in s if not unicodedata.combining(c))
    return re.sub(r"[^a-z0-9 ]", " ", s.lower())


def name_tokens(name, aliases):
    words = [name] + aliases.get(name, [])
    return {t for w in words for t in norm(w).split() if t not in STOP and len(t) >= 3}


def parse_highlights(xml_text, team_names, kickoff_utc, aliases):
    """Return (title, url) of the newest highlights video for this match, or None."""
    ns = {"a": "http://www.w3.org/2005/Atom", "yt": "http://www.youtube.com/xml/schemas/2015"}
    root = ET.fromstring(xml_text)
    sides = [tok for tok in (name_tokens(n, aliases) for n in team_names) if tok]
    for entry in root.findall("a:entry", ns):  # feed is newest-first
        title = entry.findtext("a:title", "", ns)
        vid = entry.findtext("yt:videoId", "", ns)
        published = datetime.fromisoformat(entry.findtext("a:published", "", ns))
        words = set(norm(title).split())
        if published < kickoff_utc:
            continue
        if not (words & HL_WORDS) or (words & BAD_WORDS):
            continue
        if not all(words & tok for tok in sides):
            continue
        return title, f"https://www.youtube.com/watch?v={vid}"
    return None


def find_youtube(m, teams, cfg):
    channels = [ch for t in teams for ch in t.get("youtube", [])]
    if m.get("fotmob_league") is not None:
        channels += cfg.get("league_channels", {}).get(str(m["fotmob_league"]), [])
    names = [m["home"]["name"], m["away"]["name"]]
    for ch in dict.fromkeys(channels):
        try:
            xml = http("https://www.youtube.com/feeds/videos.xml", params={"channel_id": ch}).decode("utf-8")
            found = parse_highlights(xml, names, m["kickoff"], cfg.get("aliases", {}))
        except Exception as e:  # a broken feed should never block the report
            print(f"  warning: YouTube feed {ch} failed: {e}")
            continue
        if found:
            return found
    return None


# -------------------------------------------------------------- video ----
def ensure_ffmpeg():
    if shutil.which("ffmpeg"):
        return
    if os.getenv("GITHUB_ACTIONS"):  # runners allow sudo; only installed when a video needs it
        print("  installing ffmpeg...")
        subprocess.run("sudo apt-get update -qq && sudo apt-get install -y -qq ffmpeg",
                       shell=True, check=True, stdout=subprocess.DEVNULL)
    if not shutil.which("ffmpeg"):
        raise RuntimeError("ffmpeg is needed to shrink the video but isn't installed")


def probe(path):
    if not shutil.which("ffprobe"):
        return {}
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                          "stream=width,height:format=duration", "-of", "json", str(path)],
                         capture_output=True, text=True)
    try:
        d = json.loads(out.stdout)
        s = (d.get("streams") or [{}])[0]
        return {"width": s.get("width"), "height": s.get("height"),
                "duration": round(float(d["format"]["duration"]))}
    except (ValueError, KeyError, TypeError):
        return {}


def fit_for_telegram(src, duration, workdir):
    """Return a file under Telegram's 50 MB bot upload limit (shrinks if needed)."""
    if src.stat().st_size <= TG_VIDEO_LIMIT:
        return src
    ensure_ffmpeg()
    duration = duration or probe(src).get("duration") or 120
    kbps = TARGET_VIDEO * 8 / 1000 / duration - 96  # leave room for audio
    for attempt in range(3):
        v = max(250, int(kbps * (0.8 ** attempt)))
        height = 720 if v >= 1200 else 480
        out = workdir / f"small{attempt}.mp4"
        subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error", "-i", str(src),
             "-vf", f"scale=-2:'min({height},ih)'", "-c:v", "libx264", "-preset", "veryfast",
             "-b:v", f"{v}k", "-maxrate", f"{int(v * 1.3)}k", "-bufsize", f"{v * 2}k",
             "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", str(out)],
            check=True)
        print(f"  shrank video to {out.stat().st_size / 1e6:.1f} MB ({v} kbps)")
        if out.stat().st_size <= TG_VIDEO_LIMIT:
            return out
    raise RuntimeError("couldn't get the video under 50 MB")


def multipart(fields, files):
    """files: [(field, filename, bytes, content_type)]"""
    boundary = uuid.uuid4().hex
    body = bytearray()
    for k, v in fields.items():
        body += (f"--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n").encode()
    for field, filename, content, content_type in files:
        body += (f"--{boundary}\r\nContent-Disposition: form-data; name=\"{field}\"; "
                 f"filename=\"{filename}\"\r\nContent-Type: {content_type}\r\n\r\n").encode()
        body += content + b"\r\n"
    body += f"--{boundary}--\r\n".encode()
    return bytes(body), f"multipart/form-data; boundary={boundary}"


def send_album(images, caption, dry):
    """images: [(filename, png)] -> one Telegram album, caption on the first."""
    if dry:
        PREVIEW_DIR.mkdir(exist_ok=True)
        for filename, png in images:
            (PREVIEW_DIR / filename).write_bytes(png)
            print(f"[dry run] image {PREVIEW_DIR / filename} ({len(png) / 1e3:.0f} KB)")
        print(f"[dry run] album caption:\n{caption}\n" + "-" * 40)
        return
    media, files = [], []
    for i, (filename, png) in enumerate(images):
        field = f"img{i}"
        item = {"type": "photo", "media": f"attach://{field}"}
        if i == 0:
            item.update(caption=caption, parse_mode="HTML")
        media.append(item)
        files.append((field, filename, png, "image/png"))
    if len(media) == 1:  # albums need 2+ items
        fields = {"chat_id": os.environ["TELEGRAM_CHAT_ID"], "caption": caption, "parse_mode": "HTML"}
        body, ctype = multipart(fields, [("photo", files[0][1], files[0][2], "image/png")])
        tg_call("sendPhoto", data=body, headers={"Content-Type": ctype}, timeout=120)
        return
    fields = {"chat_id": os.environ["TELEGRAM_CHAT_ID"], "media": json.dumps(media)}
    body, ctype = multipart(fields, files)
    tg_call("sendMediaGroup", data=body, headers={"Content-Type": ctype}, timeout=120)


def send_video(video, caption, dry):
    with tempfile.TemporaryDirectory() as tmp:
        workdir = Path(tmp)
        src = workdir / "clip.mp4"
        download(video["url"], src)
        print(f"  downloaded {video['title']!r}: {src.stat().st_size / 1e6:.1f} MB")
        path = fit_for_telegram(src, video["duration"], workdir)
        if dry:
            print(f"[dry run] would send video ({path.stat().st_size / 1e6:.1f} MB): {caption}\n" + "-" * 40)
            return
        info = probe(path)
        fields = {"chat_id": os.environ["TELEGRAM_CHAT_ID"], "caption": caption,
                  "parse_mode": "HTML", "supports_streaming": "true"}
        fields.update({k: v for k, v in info.items() if v})
        if "duration" not in fields and video["duration"]:
            fields["duration"] = video["duration"]
        body, ctype = multipart(fields, [("video", path.name, path.read_bytes(), "video/mp4")])
        tg_call("sendVideo", data=body, headers={"Content-Type": ctype}, timeout=300)


# ------------------------------------------------------------ telegram ----
def split_message(text, limit=TG_LIMIT):
    """Split on section boundaries (keeps <pre> blocks intact), lines as a fallback."""
    pieces = []
    for block in text.split("\n\n"):
        if len(block) <= limit:
            pieces.append(block)
            continue
        cur = ""
        for line in block.split("\n"):
            if cur and len(cur) + len(line) + 1 > limit:
                pieces.append(cur)
                cur = ""
            cur += ("\n" if cur else "") + line
        pieces.append(cur)
    chunks, cur = [], ""
    for p in pieces:
        if cur and len(cur) + len(p) + 2 > limit:
            chunks.append(cur)
            cur = ""
        cur += ("\n\n" if cur else "") + p
    if cur:
        chunks.append(cur)
    return chunks


_kept_messages = []  # earlier messages still in the chat (from messages.json)
_sent_messages = []  # messages sent during this run


def tg_call(method, **kw):
    """Call the Telegram API; remembers the id of any message it sends."""
    resp = json.loads(http(f"https://api.telegram.org/bot{os.environ['TELEGRAM_BOT_TOKEN']}/{method}", **kw))
    result = resp.get("result")
    for msg in result if isinstance(result, list) else [result]:  # albums return a list
        if isinstance(msg, dict) and msg.get("message_id"):
            _sent_messages.append({"id": msg["message_id"],
                                   "sent": datetime.now(timezone.utc).isoformat(timespec="seconds")})
    return resp


def tg_send(text, dry=False):
    if dry:
        print(text, "\n" + "-" * 40)
        return
    chat = os.environ["TELEGRAM_CHAT_ID"]
    for chunk in split_message(text):
        tg_call("sendMessage",
                data=json.dumps({"chat_id": chat, "text": chunk, "parse_mode": "HTML"}).encode("utf-8"),
                headers={"Content-Type": "application/json"})


def load_messages():
    try:
        return json.loads(MESSAGES_FILE.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return []


def save_messages():
    seen, out = set(), []
    for m in _kept_messages + _sent_messages:
        if m["id"] not in seen:
            seen.add(m["id"])
            out.append(m)
    MESSAGES_FILE.write_text(json.dumps(out, indent=1) + "\n", encoding="utf-8")


def clear_old_messages(cfg, tz):
    """Delete what the bot sent before today (or before the last N days).
    Telegram only allows deleting a bot's message within 48 hours of sending,
    so anything older is just forgotten."""
    global _kept_messages
    msgs = load_messages()
    days = int(cfg.get("clear_after_days") or 0)
    if days <= 0:
        _kept_messages = msgs
        return
    now = datetime.now(timezone.utc)
    first_kept_day = now.astimezone(tz).date() - timedelta(days=days - 1)
    old = [m for m in msgs if parse_time(m["sent"]).astimezone(tz).date() < first_kept_day]
    deletable = [m["id"] for m in old if now - parse_time(m["sent"]) < timedelta(hours=47)]
    deleted = 0
    for i in range(0, len(deletable), 100):  # deleteMessages takes up to 100 ids
        try:
            tg_call("deleteMessages",
                    data=json.dumps({"chat_id": os.environ["TELEGRAM_CHAT_ID"],
                                     "message_ids": deletable[i:i + 100]}).encode("utf-8"),
                    headers={"Content-Type": "application/json"})
            deleted += len(deletable[i:i + 100])
        except Exception as e:
            print(f"warning: couldn't delete old messages: {e}")
    _kept_messages = [m for m in msgs if m not in old]
    if old:
        print(f"Cleared {deleted} message(s) from earlier days")


def youtube_text(found):
    title, url = found
    return f"🎬 <b>Highlights</b>\n{escape(title)}\n{url}"


# ----------------------------------------------------------------- main ----
def load_config():
    cfg = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
    cfg.setdefault("timezone", "Asia/Singapore")
    cfg.setdefault("window_start", "01:00")
    cfg.setdefault("window_end", "08:00")
    cfg.setdefault("all_clips", False)
    cfg.setdefault("clear_after_days", 1)
    if not cfg.get("teams"):
        raise RuntimeError(f"No teams in {CONFIG_FILE}")
    return cfg


def load_state():
    try:
        return json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return {}


def save_state(state):
    keep = dict(sorted(state.items(), key=lambda kv: kv[1].get("kickoff", ""))[-40:])
    STATE_FILE.write_text(json.dumps(keep, indent=2) + "\n", encoding="utf-8")


def find_matches(cfg, day, tz):
    """Today's in-window matches for every team, each linked to its FotMob
    and ESPN ids (either may be missing if that source is down)."""
    start = time.fromisoformat(cfg["window_start"])
    end = time.fromisoformat(cfg["window_end"])
    matches, schedules = [], {}
    for team in cfg["teams"]:
        lists = []
        for source, fn, field in (("FotMob", fotmob_fixtures, "fotmob"), ("ESPN", espn_fixtures, "espn")):
            if team.get(field) is None:
                continue
            try:
                lists.append(fn(team))
                if source == "FotMob":
                    schedules[team["name"]] = lists[-1]
            except Exception as e:
                print(f"warning: {source} schedule for {team['name']} failed: {e}")
        for fx in [f for lst in lists for f in lst]:
            ko = fx["kickoff"].astimezone(tz)
            if ko.date() != day or not (start <= ko.time() < end):
                continue
            ids = {k: fx[k] for k in ("fotmob_id", "espn_id") if fx.get(k)}
            for m in matches:  # same match seen from another source or another team
                if (abs(m["kickoff"] - fx["kickoff"]) <= SAME_MATCH
                        and (team["name"] in m["teams"] or any(m.get(k) == v for k, v in ids.items()))):
                    m.update(ids)
                    m["teams"].add(team["name"])
                    break
            else:
                matches.append({"kickoff": fx["kickoff"], **ids, "teams": {team["name"]}})
    for m in matches:
        m["key"] = m["kickoff"].strftime("%Y%m%dT%H%M") + "-" + "+".join(sorted(m["teams"]))
        first = sorted(m["teams"])[0]
        if first in schedules:
            m["next"] = next_fixture(schedules[first], m["kickoff"] + timedelta(hours=3))
    return sorted(matches, key=lambda m: m["kickoff"])


def result_emoji(m):
    home, away = m["home"], m["away"]
    ours = [s for s in (home, away) if s["followed"]]
    if len(ours) != 1:
        return "⚽"
    us, them = (home["score"], away["score"]) if ours[0] is home else (away["score"], home["score"])
    if us == them and m["status"] == "PEN" and m.get("pens"):
        us, them = m["pens"] if ours[0] is home else m["pens"][::-1]
    return "✅" if us > them else "❌" if us < them else "🟰"


def score_line(m):
    pens = f" (pens {m['pens'][0]}–{m['pens'][1]})" if m["status"] == "PEN" and m.get("pens") else ""
    return (f"{escape(m.get('short_home') or m['home']['name'])} {m['home']['score']}–"
            f"{m['away']['score']} {escape(m.get('short_away') or m['away']['name'])}{pens}")


def next_text(m, tz):
    n = m.get("next")
    if not n:
        return ""
    ko = n["kickoff"].astimezone(tz)
    where = "H" if n["we_home"] else "A"
    comp = f" · {escape(n['competition'])}" if n.get("competition") else ""
    return f"📅 Next: {escape(short_team(n['opponent']))} ({where}) · {ko.strftime('%a %d %b, %H:%M')}{comp}"


def report_caption(m, tz):
    """One clean line, with the details folded into a tap-to-expand quote."""
    line = f"{result_emoji(m)} <b>{score_line(m)}</b>"
    if m.get("motm") and m["motm"][0]:
        r = f" {m['motm'][1]:.1f}" if m["motm"][1] else ""
        line += f" · ⭐ {escape(m['motm'][0].split()[-1])}{r}"
    details = []
    goals = [e for e in m.get("events") or [] if e["kind"] == "goal"]
    if goals:
        details.append("⚽ " + ", ".join(
            f"{e['minute']} {escape(e['player'])}{' (OG)' if e.get('og') else ' (pen)' if e.get('pen') else ''}"
            for e in goals))
    reds = [e for e in m.get("events") or [] if e["kind"] == "red"]
    if reds:
        details.append("🟥 " + ", ".join(f"{e['minute']} {escape(e['player'])}" for e in reds))
    league = " · ".join(x for x in (m["league"], m["round"]) if x)
    if league:
        details.append(f"🏆 {escape(league)}")
    if next_text(m, tz):
        details.append(next_text(m, tz))
    caption = line + ("\n<blockquote expandable>" + "\n".join(details) + "</blockquote>" if details else "")
    return caption if len(caption) <= 1000 else line


def send_report(m, tz, link, dry, on_first_sent):
    """Match card + lineups as one album when FotMob data is there; the text
    report if FotMob is down or drawing the images fails."""
    images = []
    if m.get("raw"):
        try:
            import render  # needs Pillow; only imported when used
            images = render.render_all(m, m["raw"], tz)
        except Exception as e:
            print(f"  warning: couldn't draw images, sending text instead: {type(e).__name__}: {e}")
    if not images:
        text = build_report(m, tz)
        if next_text(m, tz):
            text += "\n\n" + next_text(m, tz)
        if link:
            text += "\n\n" + youtube_text(link)
        tg_send(text, dry)
        return
    send_album(images, report_caption(m, tz), dry)
    on_first_sent()  # the score is out: never resend the report after this
    if link:
        tg_send(youtube_text(link), dry)


def process(c, cfg, tz, state, persist, testing, dry):
    teams = [t for t in cfg["teams"] if t["name"] in c["teams"]]
    fotmob_ids = {t["fotmob"] for t in cfg["teams"] if t.get("fotmob") is not None}
    espn_ids = {str(t["espn"]) for t in cfg["teams"] if t.get("espn") is not None}

    m = summary = None
    if c.get("espn_id"):
        try:
            summary = get_json(f"{ESPN}/summary", event=c["espn_id"])
        except Exception as e:
            print(f"  warning: ESPN summary failed: {e}")
    if c.get("fotmob_id"):
        try:
            m = from_fotmob(get_json(f"{FOTMOB}/matchDetails", matchId=c["fotmob_id"]), fotmob_ids)
        except Exception as e:
            print(f"  warning: FotMob match failed: {e}")
    if m is None and summary is not None:
        m = from_espn(summary, espn_ids)
    if m is None:
        raise RuntimeError("neither FotMob nor ESPN returned this match")
    m["next"] = c.get("next") and {**c["next"], "short_opponent": short_team(c["next"]["opponent"], cfg)}
    m["short_home"] = short_team(m["home"]["name"], cfg)
    m["short_away"] = short_team(m["away"]["name"], cfg)

    label = f"{m['home']['name']} v {m['away']['name']}"
    if not m["finished"]:
        print(f"{label}: not finished yet")
        return
    st = state.setdefault(c["key"], {"kickoff": m["kickoff"].isoformat()})
    looking = testing or datetime.now(timezone.utc) - m["kickoff"] <= HIGHLIGHT_WAIT
    videos = espn_videos(summary, m["kickoff"], cfg["all_clips"]) if summary and looking else []
    link = find_youtube(m, teams, cfg) if looking and not st.get("link_sent") and not videos else None

    if not st.get("report_sent"):
        send_report(m, tz, link, dry, on_first_sent=lambda: (st.update(report_sent=True), persist()))
        st["report_sent"] = True
        st["link_sent"] = bool(link)
        persist()  # saved right away, so a later failure can't cause a resend
        print(f"{label}: report sent ({m['source']})" + (" with YouTube link" if link else ""))
    elif link:
        tg_send(youtube_text(link), dry)
        st["link_sent"] = True
        persist()
        print(f"{label}: YouTube link sent")

    sent = set(st.get("videos_sent", []))
    for v in videos:
        if v["url"] in sent:
            continue
        if "highlights" in v["title"].lower():
            caption = f"🎬 <b>Highlights</b> · {score_line(m)}"
        else:  # an individual clip (all_clips mode)
            caption = f"🎞 {escape(v['title'])}"
        send_video(v, caption, dry)
        sent.add(v["url"])
        st["videos_sent"] = sorted(sent)
        persist()
        print(f"{label}: video sent: {v['title']}")
    if not videos and not st.get("link_sent"):
        print(f"{label}: no video or highlights link yet")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--date", help="test with another day, YYYY-MM-DD in your time zone (no state saved)")
    ap.add_argument("--dry-run", action="store_true", help="print instead of sending")
    ap.add_argument("--match", help="send the report and video for this FotMob match id now, "
                                    "whatever its kickoff time (the Telegram /report command)")
    args = ap.parse_args()
    testing = bool(args.date)

    cfg = load_config()
    tz = ZoneInfo(cfg["timezone"])
    state = {} if testing else load_state()

    def persist():
        if not testing and not args.dry_run:
            save_state(state)

    if args.match:
        details = get_json(f"{FOTMOB}/matchDetails", matchId=args.match)
        day = parse_time(details["general"]["matchTimeUTCDate"]).astimezone(tz).date()
        cfg["window_start"], cfg["window_end"] = "00:00", "23:59:59.999999"
        matches = [c for c in find_matches(cfg, day, tz) if str(c.get("fotmob_id")) == str(args.match)]
        if not matches:
            raise RuntimeError(f"match {args.match} isn't one of your teams' matches on {day}")
        for c in matches:
            state.pop(c["key"], None)  # asked for again: send it even if it went out before
        print(f"match {args.match}: on request")
    else:
        if not args.dry_run:
            clear_old_messages(cfg, tz)  # keep the chat to today's reports
        day = date.fromisoformat(args.date) if args.date else datetime.now(tz).date()
        matches = find_matches(cfg, day, tz)
        print(f"{day}: {len(matches)} match(es) kicking off "
              f"{cfg['window_start']}-{cfg['window_end']} {cfg['timezone']}")

    errors = []
    try:
        for c in matches:
            try:
                process(c, cfg, tz, state, persist, testing or bool(args.match), args.dry_run)
            except Exception as e:  # one bad match shouldn't stop the others
                errors.append(f"{c['key']}: {type(e).__name__}: {e}")
                print(f"ERROR {errors[-1]}", file=sys.stderr)
    finally:
        persist()
        if not args.dry_run:
            save_messages()
    if errors:
        raise RuntimeError(" | ".join(errors))


def redact(msg):
    token = os.getenv("TELEGRAM_BOT_TOKEN")
    return msg.replace(token, "***") if token else msg


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        msg = redact(f"{type(e).__name__}: {e}")
        print(f"ERROR: {msg}", file=sys.stderr)
        if "--dry-run" not in sys.argv and os.getenv("TELEGRAM_BOT_TOKEN"):
            try:  # tell the chat, so the bot never fails silently
                tg_send(f"⚠️ Football report failed\n<code>{escape(msg[:500])}</code>")
                save_messages()  # so the alert is cleared tomorrow too
            except Exception:
                pass
        sys.exit(1)

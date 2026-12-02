#!/usr/bin/env python3
"""Morning football report -> Telegram.

For every user of the bot (kept by the Cloudflare Worker in worker/), finds the
matches of their teams that kicked off inside their morning window (default
01:00-08:00 their time) and, once each is finished, sends:
  1. Score, timeline, team stats (xG, big chances...), FotMob player ratings
  2. The highlights video itself, where a source has one (shrunk to fit Telegram if needed)
  3. The official YouTube highlights link, when there's no video

Data: FotMob (report), ESPN (fixtures, and a stats-only report if FotMob
fails), YouTube channel RSS (highlights link). No API keys needed.
Env vars: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID (the owner, gets error alerts),
BOT_API_URL + BOT_API_KEY (the Worker: users, their teams, what was sent).
Optional: CONFIG_FILE (settings.json: aliases, short names, league channels).
Standard library only; ffmpeg is used (and installed on GitHub if missing)
only when a video is over Telegram's 50 MB upload limit.
"""
import argparse
import base64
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

try:  # video sources: not in the repo, written from the VIDEO_SOURCES secret (see README)
    import sources
except ImportError:
    sources = None

FOTMOB = "https://www.fotmob.com/api/data"
ESPN = "https://site.api.espn.com/apis/site/v2/sports/soccer/all"
UA = "football-report/2.0"
CONFIG_FILE = Path(os.getenv("CONFIG_FILE", "settings.json"))
PREVIEW_DIR = Path(os.getenv("PREVIEW_DIR", "preview"))  # dry runs save the images here

HIGHLIGHT_WAIT = timedelta(hours=30)  # stop looking for video/link after this
VIDEO_WAIT = timedelta(hours=8)       # after kickoff: how long a source may say a video is still to come
SAME_MATCH = timedelta(minutes=30)    # FotMob and ESPN kickoff times may differ slightly
TG_LIMIT = 3900                       # Telegram text limit is 4096 characters
TG_VIDEO_LIMIT = 49 * 1024 * 1024     # bots may upload up to 50 MB
TARGET_VIDEO = 44 * 1024 * 1024       # what we aim for when shrinking

# words that carry no identity when matching a team name to a video title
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


# FotMob's data endpoints started refusing requests (HTTP 401) in December 2026.
# Its pages carry the same data in their __NEXT_DATA__ script, so fall back to those.
FOTMOB_WEB = "https://www.fotmob.com"


def fotmob_page(path):
    page = http(FOTMOB_WEB + path, headers={"User-Agent": BROWSER_UA, "Accept": "text/html"}).decode("utf-8")
    hit = re.search(r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', page, re.S)
    if not hit:
        raise RuntimeError(f"no page data at {FOTMOB_WEB}{path}")
    return json.loads(hit.group(1))["props"]["pageProps"]


def refused(e):
    return isinstance(e, RuntimeError) and any(f"HTTP {c} " in str(e) for c in (401, 403))


def fotmob_team(fid):
    """The FotMob team data (details, fixtures, table...), from the API or the team page."""
    try:
        return get_json(f"{FOTMOB}/teams", id=fid)
    except Exception as e:
        if not refused(e):
            raise
    return fotmob_page(f"/teams/{fid}")["fallback"][f"team-{fid}"]


def fotmob_match(mid):
    """The FotMob match data (general, header, content), from the API or the match page."""
    try:
        return get_json(f"{FOTMOB}/matchDetails", matchId=mid)
    except Exception as e:
        if not refused(e):
            raise
    return fotmob_page(f"/match/{mid}")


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
    data = fotmob_team(team["fotmob"])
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


def parse_highlights(xml_text, team_names, kickoff_utc, cfg):
    """Return (title, url) of the newest highlights video for this match in a channel feed, or None."""
    ns = {"a": "http://www.w3.org/2005/Atom", "yt": "http://www.youtube.com/xml/schemas/2015"}
    root = ET.fromstring(xml_text)
    sides = [side_words(n, cfg) for n in team_names]
    for entry in root.findall("a:entry", ns):  # feed is newest-first
        title = entry.findtext("a:title", "", ns)
        vid = entry.findtext("yt:videoId", "", ns)
        published = datetime.fromisoformat(entry.findtext("a:published", "", ns))
        words = set(norm(title).split())
        if published < kickoff_utc:
            continue
        if not (words & SEARCH_HL_WORDS) or (words & BAD_WORDS):
            continue
        if not all(words & tok for tok in sides):
            continue
        return title, f"https://www.youtube.com/watch?v={vid}"
    return None


# Official channels: from settings.json, then the ones saved in the Worker, then
# looked up once with the YouTube Data API (if YOUTUBE_API_KEY is set) or learned
# from a search hit. Each channel is then read through its free RSS feed.
YT_API = "https://www.googleapis.com/youtube/v3"
YT_KEY = os.getenv("YOUTUBE_API_KEY", "").strip()
CHANNEL_RETRY = timedelta(days=30)  # look again this long after finding no channel
MIN_SUBSCRIBERS = 10_000            # an official club or league channel, not a fan's
MAX_LOOKUPS = 6                     # API channel searches per run (100 quota units each)
MAX_LENGTH = 1200                   # seconds: highlights, not a full match or a show
_channels = {}                      # "team:<id>" / "league:<id>" -> {"ids": [...], "t": ms}
_new_channels = {}                  # found this run, saved to the Worker at the end
_lookups = {"left": MAX_LOOKUPS}


def yt_api(path, **params):
    # the key goes in a header, so it never shows up in a URL or an error message
    return json.loads(http(f"{YT_API}/{path}", params=params, headers={"X-goog-api-key": YT_KEY}))


def load_channels():
    try:
        _channels.update(api("/api/channels")["channels"])
    except Exception as e:  # an older Worker without /api/channels: just look them up again
        print(f"warning: couldn't load saved YouTube channels: {e}")


def save_channels():
    if not _new_channels or not BOT_API:
        return
    try:
        api("/api/channels", {"channels": _new_channels})
        _new_channels.clear()
    except Exception as e:
        print(f"warning: couldn't save YouTube channels: {e}")


def remember_channel(key, ids):
    _channels[key] = {"ids": ids, "t": int(datetime.now(timezone.utc).timestamp() * 1000)}
    _new_channels[key] = ids


def lookup_channel(query, accept):
    """The official channel for a club or league: a channel search (100 units), then
    the most-subscribed result whose name is the club's or league's own (1 unit)."""
    found = yt_api("search", part="snippet", type="channel", q=query, maxResults=10)
    cands = [((it.get("id") or {}).get("channelId") or it["snippet"].get("channelId"), it["snippet"].get("title", ""))
             for it in found.get("items", []) if it.get("snippet")]
    cands = [(cid, title) for cid, title in cands if cid and accept(title)]
    if not cands:
        return []
    stats = yt_api("channels", part="statistics", id=",".join(cid for cid, _ in cands))
    subs = {it["id"]: int((it.get("statistics") or {}).get("subscriberCount") or 0) for it in stats.get("items", [])}
    best = max(cands, key=lambda c: subs.get(c[0], 0))[0]
    return [best] if subs.get(best, 0) >= MIN_SUBSCRIBERS else []


def official_channels(key, query, accept):
    entry = _channels.get(key)
    now_ms = datetime.now(timezone.utc).timestamp() * 1000
    if entry and (entry["ids"] or now_ms - entry["t"] < CHANNEL_RETRY.total_seconds() * 1000):
        return entry["ids"]
    if not YT_KEY or _lookups["left"] <= 0:
        return []
    _lookups["left"] -= 1
    try:
        ids = lookup_channel(query, accept)
    except Exception as e:  # e.g. quota used up: try again on a later run
        print(f"  warning: YouTube channel lookup for {query} failed: {e}")
        _lookups["left"] = 0
        return []
    print(f"  YouTube channel for {query}: {ids[0] if ids else 'none found'}")
    remember_channel(key, ids)
    return ids


def iso_seconds(text):
    """'PT2M17S' -> 137."""
    hit = re.fullmatch(r"P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?", text or "")
    if not hit:
        return None
    d, h, mi, sec = (int(x or 0) for x in hit.groups())
    return ((d * 24 + h) * 60 + mi) * 60 + sec


def short_enough(url):
    """With an API key, check the video's length (1 unit); without one, trust the title."""
    if not YT_KEY:
        return True
    try:
        items = yt_api("videos", part="contentDetails", id=url.rsplit("=", 1)[-1]).get("items", [])
    except Exception as e:
        print(f"  warning: YouTube video check failed: {e}")
        return True
    length = items and iso_seconds(items[0]["contentDetails"].get("duration"))
    return bool(items) and (length is None or length <= MAX_LENGTH)


def match_clubs(m, teams):
    """(name, 'team:<id>') for both sides, the followed club first."""
    ids = {}
    if m.get("raw"):
        for t in m["raw"]["header"]["teams"][:2]:
            ids[t["name"]] = t["id"]
    followed = {t["fotmob"] for t in teams if t.get("fotmob") is not None}
    clubs = [(side["name"], ids.get(side["name"])) for side in (m["home"], m["away"])]
    if not any(i is not None for _, i in clubs):  # ESPN report: only the followed names are known
        by_name = {norm(t["name"]).strip(): t.get("fotmob") for t in teams if t.get("name")}
        clubs = [(n, by_name.get(norm(n).strip())) for n, _ in clubs]
    clubs.sort(key=lambda c: c[1] not in followed)
    return [(n, f"team:{i}" if i is not None else None) for n, i in clubs]


def find_youtube(m, teams, cfg):
    clubs = match_clubs(m, teams)
    league_key = f"league:{m['fotmob_league']}" if m.get("fotmob_league") is not None else None

    def channels():  # lazily, so a channel is only looked up if the ones before it had nothing
        yield from (ch for t in teams for ch in t.get("youtube", []))
        yield from (ch for t in teams for ch in cfg.get("team_channels", {}).get(str(t.get("fotmob")), []))
        for name, key in clubs:
            if key:
                yield from official_channels(key, name, lambda title, n=name: club_channel(title, n, cfg))
        if league_key:
            yield from cfg.get("league_channels", {}).get(str(m["fotmob_league"]), [])
            if m.get("league"):
                yield from official_channels(league_key, m["league"], lambda title: official_channel(title, m["league"]))

    names, seen = [m["home"]["name"], m["away"]["name"]], set()
    for ch in channels():
        if ch in seen:
            continue
        seen.add(ch)
        try:
            xml = http("https://www.youtube.com/feeds/videos.xml", params={"channel_id": ch}).decode("utf-8")
            found = parse_highlights(xml, names, m["kickoff"], cfg)
        except Exception as e:  # a broken feed should never block the report
            print(f"  warning: YouTube feed {ch} failed: {e}")
            continue
        if found and short_enough(found[1]):
            return found
    try:  # no known channel has it: search YouTube for the clubs' or league's own upload
        hit = search_youtube(m, teams, cfg, clubs=clubs, league_key=league_key)
    except Exception as e:
        print(f"  warning: YouTube search failed: {e}")
        return None
    if not hit:
        return None
    title, url, owner_id, key = hit
    if key and owner_id and not (_channels.get(key) or {}).get("ids"):
        remember_channel(key, [owner_id])  # next time, read this channel's feed directly
        print(f"  learned YouTube channel for {key}: {owner_id}")
    return title, url


YT_SEARCH = "https://www.youtube.com/results"
BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36"
CHANNEL_NOISE = {"fc", "cf", "afc", "sc", "ac", "official", "ea", "sports", "tv"}
SEARCH_HL_WORDS = HL_WORDS | {"highlight", "resumo", "sintesi", "zusammenfassung"}
GENERIC = {"fc", "cf", "cd", "ud", "rcd", "sd", "afc", "sc", "ac", "sv", "club", "de", "the"}
AGE_UNITS = [("second", 1), ("sec", 1), ("minute", 60), ("min", 60), ("month", 2592000), ("mo", 2592000),
             ("hour", 3600), ("hr", 3600), ("h", 3600), ("day", 86400), ("d", 86400),
             ("week", 604800), ("w", 604800), ("year", 31536000), ("y", 31536000), ("m", 60), ("s", 1)]


def yt_initial_data(page):
    """The JSON that YouTube embeds in a results page (two layouts seen)."""
    for pat in (r"var ytInitialData\s*=\s*", r'id="yt-initial-data"[^>]*>'):
        hit = re.search(pat, page)
        if hit:
            return json.JSONDecoder().raw_decode(page[hit.end():].lstrip())[0]
    raise RuntimeError("no ytInitialData in the results page")


def video_renderers(o):
    if isinstance(o, dict):
        if "videoRenderer" in o:
            yield o["videoRenderer"]
        for v in o.values():
            yield from video_renderers(v)
    elif isinstance(o, list):
        for v in o:
            yield from video_renderers(v)


def age_seconds(text):
    """'2h ago', '35 minutes ago', 'Streamed 1 day ago' -> seconds, or None."""
    hit = re.search(r"(\d+)\s*([a-z]+)", (text or "").lower())
    if not hit:
        return None
    word = hit.group(2)
    for unit, secs in AGE_UNITS:
        if word == unit or word == unit + "s" or (len(unit) > 2 and word.startswith(unit)):
            return int(hit.group(1)) * secs
    return None


def length_seconds(text):
    parts = [int(p) for p in (text or "").split(":") if p.isdigit()]
    return sum(p * 60 ** i for i, p in enumerate(reversed(parts))) if parts else None


def club_channel(channel, club, cfg):
    """True if a channel name is the club's own name, e.g. 'Man City' or 'Chelsea FC'."""
    words = {t for w in [club] + cfg.get("aliases", {}).get(club, []) + [short_team(club, cfg)]
             for t in norm(w).split()}
    ch = set(norm(channel).split()) - CHANNEL_NOISE
    return bool(ch) and ch <= words


def official_channel(channel, league):
    """True for a league's own channel, e.g. 'Serie A' or 'LALIGA EA SPORTS' for LaLiga."""
    lg = set(norm(league).split()) - GENERIC
    ch = set(norm(channel).split())
    return bool(lg) and lg <= ch and not (ch - lg - CHANNEL_NOISE)


def side_words(name, cfg):
    """Every word of a team's names, e.g. Deportivo A Coruna -> {deportivo, coruna}."""
    names = [name, short_team(name, cfg)] + cfg.get("aliases", {}).get(name, [])
    return {t for n in names for t in norm(n).split() if t not in GENERIC and len(t) >= 3}


def search_page(query):
    for attempt in range(2):  # YouTube now and then sends a page without results
        page = http(YT_SEARCH, params={"search_query": query, "hl": "en", "gl": "US"},
                    headers={"User-Agent": BROWSER_UA, "Accept-Language": "en-US,en;q=0.9"}).decode("utf-8")
        if '"videoRenderer"' in page:
            break
    return page


def search_youtube(m, teams, cfg, page=None, now=None, clubs=None, league_key=None):
    """Highlights uploaded by either club's own verified channel, the followed club first.
    YouTube search has no API key here, so only uploads that pass every check count."""
    names = [m["home"]["name"], m["away"]["name"]]
    if page is None:
        page = search_page(f"{names[0]} {names[1]} highlights")
    since = ((now or datetime.now(timezone.utc)) - m["kickoff"]).total_seconds() + 3600  # 'ago' is rounded
    sides = [side_words(n, cfg) for n in names]
    if clubs is None:
        followed = {norm(t["name"]).strip() for t in teams if t.get("name")}
        clubs = [(n, None) for n in sorted(names, key=lambda n: norm(n).strip() not in followed)]
    hits = {}
    for v in video_renderers(yt_initial_data(page)):
        title = "".join(r.get("text", "") for r in v.get("title", {}).get("runs", []))
        run = (v.get("ownerText", {}).get("runs") or [{}])[0]
        owner = run.get("text", "")
        owner_id = (run.get("navigationEndpoint", {}).get("browseEndpoint") or {}).get("browseId", "")
        verified = any("VERIFIED" in (b.get("metadataBadgeRenderer", {}).get("style") or "")
                       for b in v.get("ownerBadges", []))
        age = age_seconds(v.get("publishedTimeText", {}).get("simpleText"))
        length = length_seconds(v.get("lengthText", {}).get("simpleText"))
        words = set(norm(title).split())
        if not (verified and v.get("videoId") and age is not None and age <= since and length and length <= 1200):
            continue
        if (words & BAD_WORDS) or not all(words & tok for tok in sides):
            continue
        if not words & SEARCH_HL_WORDS:  # press conferences, reactions... name both teams too
            continue
        url = f"https://www.youtube.com/watch?v={v['videoId']}"
        if not re.fullmatch(r"UC[\w-]{22}", owner_id):
            owner_id = ""
        for rank, (club, key) in enumerate(clubs):
            if club_channel(owner, club, cfg):
                hits.setdefault(rank, (title, url, owner_id, key))
        if official_channel(owner, m.get("league") or ""):
            hits.setdefault(len(clubs), (title, url, owner_id, league_key))
    return hits[min(hits)] if hits else None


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


def photo_ids(result):
    """file_ids of the photos in a sendMediaGroup/sendPhoto result."""
    msgs = result if isinstance(result, list) else [result]
    return [m["photo"][-1]["file_id"] for m in msgs if isinstance(m, dict) and m.get("photo")]


def send_album(images, caption, chat, dry, file_ids=None):
    """images: [(filename, png)] -> one Telegram album, caption on the first.
    With file_ids (from an earlier upload of the same images) nothing is uploaded.
    Returns the photos' file_ids, for sending the same album to other chats."""
    if dry:
        PREVIEW_DIR.mkdir(exist_ok=True)
        for filename, png in images:
            (PREVIEW_DIR / filename).write_bytes(png)
            print(f"[dry run] image {PREVIEW_DIR / filename} ({len(png) / 1e3:.0f} KB)")
        print(f"[dry run] album caption for {chat}:\n{caption}\n" + "-" * 40)
        return []
    if file_ids:
        if len(file_ids) == 1:
            resp = tg_json("sendPhoto", chat_id=chat, photo=file_ids[0], caption=caption, parse_mode="HTML")
        else:
            media = [{"type": "photo", "media": fid} for fid in file_ids]
            media[0].update(caption=caption, parse_mode="HTML")
            resp = tg_json("sendMediaGroup", chat_id=chat, media=media)
        return photo_ids(resp["result"]) or file_ids
    media, files = [], []
    for i, (filename, png) in enumerate(images):
        field = f"img{i}"
        item = {"type": "photo", "media": f"attach://{field}"}
        if i == 0:
            item.update(caption=caption, parse_mode="HTML")
        media.append(item)
        files.append((field, filename, png, "image/png"))
    if len(media) == 1:  # albums need 2+ items
        fields = {"chat_id": chat, "caption": caption, "parse_mode": "HTML"}
        body, ctype = multipart(fields, [("photo", files[0][1], files[0][2], "image/png")])
        resp = tg_call("sendPhoto", data=body, headers={"Content-Type": ctype}, timeout=120)
    else:
        fields = {"chat_id": chat, "media": json.dumps(media)}
        body, ctype = multipart(fields, files)
        resp = tg_call("sendMediaGroup", data=body, headers={"Content-Type": ctype}, timeout=120)
    return photo_ids(resp["result"])


def send_video(video, caption, chat, dry, files):
    """Uploads the video once; other chats get it by file_id (instant, no re-upload).
    files: the match's saved file_ids, updated here."""
    fid = files.get(video["url"])
    if fid and not dry:
        tg_json("sendVideo", chat_id=chat, video=fid, caption=caption, parse_mode="HTML", supports_streaming=True)
        return
    with tempfile.TemporaryDirectory() as tmp:
        workdir = Path(tmp)
        src = workdir / "clip.mp4"
        if video.get("fetch") and sources:
            sources.fetch(video, src)
        else:
            download(video["url"], src)
        print(f"  downloaded {video['title']!r}: {src.stat().st_size / 1e6:.1f} MB")
        path = fit_for_telegram(src, video["duration"], workdir)
        if dry:
            print(f"[dry run] would send video to {chat} ({path.stat().st_size / 1e6:.1f} MB): {caption}\n" + "-" * 40)
            return
        info = probe(path)
        fields = {"chat_id": chat, "caption": caption, "parse_mode": "HTML", "supports_streaming": "true"}
        fields.update({k: v for k, v in info.items() if v})
        if "duration" not in fields and video["duration"]:
            fields["duration"] = video["duration"]
        body, ctype = multipart(fields, [("video", path.name, path.read_bytes(), "video/mp4")])
        res = tg_call("sendVideo", data=body, headers={"Content-Type": ctype}, timeout=300)["result"]
        sent = res.get("video") or res.get("document") or {}
        if sent.get("file_id"):
            files[video["url"]] = sent["file_id"]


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


_sent_messages = []  # messages sent during this run


def tg_call(method, **kw):
    """Call the Telegram API; remembers the id of any message it sends."""
    resp = json.loads(http(f"https://api.telegram.org/bot{os.environ['TELEGRAM_BOT_TOKEN']}/{method}", **kw))
    result = resp.get("result")
    for msg in result if isinstance(result, list) else [result]:  # albums return a list
        if isinstance(msg, dict) and msg.get("message_id"):
            _sent_messages.append({"id": msg["message_id"], "chat": str((msg.get("chat") or {}).get("id", "")),
                                   "sent": datetime.now(timezone.utc).isoformat(timespec="seconds")})
    return resp


def tg_json(method, **payload):
    return tg_call(method, data=json.dumps(payload).encode("utf-8"),
                   headers={"Content-Type": "application/json"}, timeout=60)


def tg_send(text, chat, dry=False):
    if dry:
        print(f"[to {chat}]", text, "\n" + "-" * 40)
        return
    for chunk in split_message(text):
        tg_json("sendMessage", chat_id=chat, text=chunk, parse_mode="HTML",
                link_preview_options={"is_disabled": False})


def save_messages():
    """Tell the Worker the ids of the messages sent; it deletes them the next morning."""
    if _sent_messages and BOT_API:
        items = [{"chat_id": m["chat"], "message_id": m["id"],
                  "t": int(parse_time(m["sent"]).timestamp() * 1000)} for m in _sent_messages if m["chat"]]
        api("/api/messages", {"messages": items})
        _sent_messages.clear()


def youtube_text(found):
    title, url = found
    return f"🎬 <b>Highlights</b>\n{escape(title)}\n{url}"


# ---------------------------------------------------------------- users ----
# The Cloudflare Worker (BOT_API_URL + BOT_API_KEY) keeps the approved users,
# each with their own teams, time zone and window.
BOT_API = os.getenv("BOT_API_URL", "").rstrip("/")
FINISH_AFTER = timedelta(minutes=105)  # a match can't be over sooner after kickoff: send as soon as it finishes
DELIVER_FOR = timedelta(hours=5)   # and keep checking for late videos this long after


def api(path, payload=None):
    headers = {"Authorization": f"Bearer {os.environ['BOT_API_KEY']}"}
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    return json.loads(http(f"{BOT_API}{path}", headers=headers, data=data))


def load_users():
    users = api("/api/users")["users"]
    for u in users:
        u["chat_id"] = str(u["chat_id"])
        u["zone"] = ZoneInfo(u["tz"])
        u["ids"] = {t["fotmob"] for t in u["teams"] if t.get("fotmob") is not None}
    return users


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


# ------------------------------------------------ /next and /table images ----
# The Worker can't draw (Cloudflare's free plan allows ~10 ms per request), so
# this run draws each person's week and league tables and stores them in the
# Worker; /next and /table send them instantly and fall back to text.
# Each picture is stored with a fingerprint of the data it shows (the Worker computes the
# same one from live FotMob data and never sends a picture whose fingerprint differs).


def team_data(fid, cache):
    if fid not in cache:
        cache[fid] = fotmob_team(fid)
    return cache[fid]


def league_tables(data):
    """[(key, name, league_id, rows, legend)] for each table in a FotMob team page."""
    out = []
    for entry in data.get("table") or []:
        d = entry.get("data") or {}
        subs = [(d.get("leagueName"), d.get("table"))] if d.get("table") else \
            [(f"{d.get('leagueName')} · {x.get('leagueName')}", x.get("table")) for x in d.get("tables") or []]
        for i, (name, table) in enumerate(subs):
            rows = (table or {}).get("all") or []
            if rows:
                out.append((f"{d.get('leagueId')}" + (f"-{i}" if len(subs) > 1 else ""), name, d.get("leagueId"),
                            rows, d.get("legend") or []))
    return out


def week_days(u, cache, cfg, now):
    tz, seen, rows = u["zone"], set(), []
    for t in u["teams"]:
        try:
            data = team_data(t["fotmob"], cache)
        except Exception as e:
            print(f"  warning: FotMob team {t['name']} failed: {e}")
            continue
        for fx in data.get("fixtures", {}).get("allFixtures", {}).get("fixtures", []):
            st = fx.get("status") or {}
            if st.get("finished") or st.get("cancelled") or not st.get("utcTime") or fx["id"] in seen:
                continue
            ko = parse_time(st["utcTime"])
            if not (now - timedelta(hours=2) <= ko <= now + timedelta(days=7)):
                continue
            seen.add(fx["id"])
            tour = fx.get("tournament") or {}
            rows.append({"kickoff": ko, "time": "TBC" if st.get("matchTimeTbd") or st.get("matchDateTbd")
                         else ko.astimezone(tz).strftime("%H:%M"),
                         "home": {"name": short_team(fx["home"]["name"], cfg), "id": fx["home"].get("id")},
                         "away": {"name": short_team(fx["away"]["name"], cfg), "id": fx["away"].get("id")},
                         "league": tour.get("name", ""), "league_id": tour.get("leagueId"),
                         "morning": in_window(u, ko)})
    rows.sort(key=lambda r: r["kickoff"])
    days, today = {}, now.astimezone(tz).date()
    for r in rows[:14]:
        d = r["kickoff"].astimezone(tz).date()
        label = "Today" if d == today else "Tomorrow" if d == today + timedelta(days=1) else d.strftime("%a %d %b")
        days.setdefault(d, {"label": label, "rows": []})["rows"].append(r)
    return list(days.values())


def val(v):
    return "" if v is None else str(v)


def next_sig(u, cache, now):
    """What /next shows: the user's local date and the next 14 matches of the coming week.
    Must match nextSig() in the Worker."""
    items = {}
    for t in u["teams"]:
        for fx in team_data(t["fotmob"], cache).get("fixtures", {}).get("allFixtures", {}).get("fixtures", []):
            st = fx.get("status") or {}
            if st.get("finished") or st.get("cancelled") or not st.get("utcTime"):
                continue
            ko = parse_time(st["utcTime"])
            if now - timedelta(hours=2) <= ko <= now + timedelta(days=7):
                tbc = "?" if st.get("matchTimeTbd") or st.get("matchDateTbd") else ""
                items[str(fx["id"])] = (ko, st["utcTime"] + tbc)
    rows = sorted(items.items(), key=lambda kv: (kv[1][0], kv[0]))[:14]
    return now.astimezone(u["zone"]).strftime("%Y-%m-%d") + "|" + ",".join(f"{i}@{v[1]}" for i, v in rows)


def table_sig(key, rows):
    """What a table picture shows: each club's games and points, in order. Must match tableSig()."""
    return key + "#3|" + ",".join(f"{val(r.get('id'))}:{val(r.get('played'))}:{val(r.get('pts'))}" for r in rows)


COMPETITION_GRACE = timedelta(days=14)  # a competition stays this long after a team's last match in it


def team_tables(data, fid, now):
    """[(key, name, league_id, rows, legend)] this club is in: its first (own) table always,
    then the other competitions only while they're ongoing for it (a match still to play,
    or one played in the last two weeks). Must match teamTables() in the Worker."""
    mine = [x for x in league_tables(data) if any(r.get("id") == fid for r in x[3])]
    fixtures = data.get("fixtures", {}).get("allFixtures", {}).get("fixtures", [])

    def ongoing(league_id):
        for f in fixtures:
            st = f.get("status") or {}
            if str((f.get("tournament") or {}).get("leagueId")) != str(league_id) or st.get("cancelled"):
                continue
            if not st.get("finished") or (st.get("utcTime") and now - parse_time(st["utcTime"]) < COMPETITION_GRACE):
                return True
        return False

    return [x for i, x in enumerate(mine) if i == 0 or ongoing(x[2])]


def user_tables(u, cache):
    """The user's tables: each club's own league first (in team order), then the other competitions."""
    now = datetime.now(timezone.utc)
    found, done, out = [], set(), []
    for t in u["teams"]:
        found.append(team_tables(team_data(t["fotmob"], cache), t["fotmob"], now))
    for key, name, league_id, rows, legend in [ts[0] for ts in found if ts] + [x for ts in found for x in ts[1:]]:
        if key not in done:
            done.add(key)
            out.append((key, name, league_id, rows, legend))
    return out


def user_pictures(u, cache, cfg, now):
    """[(key, title, fingerprint, draw)] for this user; draw() makes the PNG. Raises if any of
    their teams' data is missing, so a half-empty picture never replaces a good one."""
    import render
    missing = []
    for t in u["teams"]:
        try:
            team_data(t["fotmob"], cache)
        except Exception as e:
            missing.append(f"{t['name']} ({e})")
    if missing:
        raise RuntimeError("no FotMob data for " + ", ".join(missing) + "; keeping the current pictures")
    city = u["tz"].split("/")[-1].replace("_", " ")
    out = [(f"next:{u['chat_id']}", "Coming up", next_sig(u, cache, now), lambda: render.week_image(
        "Coming up", f"Next 7 days · {city} time", week_days(u, cache, cfg, now),
        f"Morning report: kickoffs {u['window_start']}–{u['window_end']}, sent by {u['window_end']}"))]
    mine = {t["fotmob"] for t in u["teams"]}
    for key, name, league_id, rows, legend in user_tables(u, cache):
        out.append((f"table:{u['chat_id']}:{key}", name, table_sig(key, rows),
                    lambda name=name, league_id=league_id, rows=rows, legend=legend:
                    render.table_image(name, league_id, rows, legend, mine)))
    return out


def refresh_images(users, cfg, dry):
    """Redraw every picture whose data changed since it was drawn (or that's missing)."""
    try:
        have = {} if dry else api("/api/images")["images"]
    except Exception as e:  # an older Worker without images: nothing to do
        print(f"warning: couldn't list images: {e}")
        return
    now = datetime.now(timezone.utc)
    cache = {}
    for u in users:
        if not u["teams"]:
            continue
        try:
            pictures = user_pictures(u, cache, cfg, now)
        except Exception as e:
            print(f"  warning: pictures for {u['chat_id']}: {type(e).__name__}: {e}")
            continue
        drawn = 0
        for pos, (key, title, sig, draw) in enumerate(pictures):
            old = have.get(key)
            if not dry and isinstance(old, dict) and old.get("sig") == sig and old.get("pos") == pos:
                continue  # still shows exactly the current data
            png = draw()
            drawn += 1
            if dry:
                Path("preview").mkdir(exist_ok=True)
                path = Path("preview") / (key.replace(":", "-") + ".png")
                path.write_bytes(png)
                print(f"[dry run] picture {key}: {path} ({len(png) // 1024} KB) sig {sig[:60]}")
                continue
            try:
                api("/api/images", {"key": key, "title": title, "pos": pos, "sig": sig,
                                    "png": base64.b64encode(png).decode("ascii")})
            except Exception as e:
                print(f"  warning: couldn't store picture {key}: {e}")
        print(f"pictures -> {u['chat_id']}: {drawn} redrawn, {len(pictures) - drawn} unchanged")


# ----------------------------------------------------------------- main ----
def load_config():
    """Shared settings: aliases, short names, league YouTube channels, all_clips."""
    try:
        cfg = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
    except FileNotFoundError:
        cfg = {}
    cfg.setdefault("all_clips", False)
    return cfg


_touched = set()  # matches whose state changed this run


def load_state():
    """What each chat was sent, per match (kept by the Worker)."""
    since = int((datetime.now(timezone.utc) - timedelta(days=4)).timestamp() * 1000)
    return api(f"/api/state?since={since}")["entries"]


def save_state(state):
    changed = {k: state[k] for k in _touched if k in state}
    if changed:
        api("/api/state", {"entries": changed})


def state_entry(state, c):
    """Per-match state: what each chat got, and uploaded file_ids to reuse."""
    st = state.setdefault(c["key"], {"kickoff": c["kickoff"].isoformat()})
    _touched.add(c["key"])
    st.setdefault("chats", {})
    st.setdefault("files", {})
    return st


def find_matches(users, since, until):
    """Matches of every followed team kicking off between since and until, each
    linked to its FotMob and ESPN ids (either may be missing if that source is down)."""
    teams = {}
    for u in users:
        for t in u["teams"]:
            e = teams.setdefault(t["fotmob"], {**t, "youtube": []})
            e["youtube"] = list(dict.fromkeys(e["youtube"] + list(t.get("youtube") or [])))
            if e.get("espn") is None and t.get("espn") is not None:
                e["espn"] = t["espn"]
    matches, schedules = [], {}
    for fid, team in teams.items():
        lists = []
        for source, fn, field in (("FotMob", fotmob_fixtures, "fotmob"), ("ESPN", espn_fixtures, "espn")):
            if team.get(field) is None:
                continue
            try:
                lists.append(fn(team))
                if source == "FotMob":
                    schedules[fid] = lists[-1]
            except Exception as e:
                print(f"warning: {source} schedule for {team['name']} failed: {e}")
        for fx in [f for lst in lists for f in lst]:
            if not (since <= fx["kickoff"] <= until):
                continue
            ids = {k: fx[k] for k in ("fotmob_id", "espn_id") if fx.get(k)}
            for m in matches:  # same match seen from another source or another team
                if (abs(m["kickoff"] - fx["kickoff"]) <= SAME_MATCH
                        and (fid in m["teams"] or any(m.get(k) == v for k, v in ids.items()))):
                    m.update(ids)
                    m["teams"].add(fid)
                    break
            else:
                matches.append({"kickoff": fx["kickoff"], **ids, "teams": {fid}})
    for m in matches:
        m["key"] = m["kickoff"].strftime("%Y%m%dT%H%M") + "-" + str(m.get("fotmob_id") or f"espn{m.get('espn_id')}")
        m["team_info"] = [teams[f] for f in sorted(m["teams"])]
        m["next"] = {f: next_fixture(schedules[f], m["kickoff"] + timedelta(hours=3))
                     for f in m["teams"] if f in schedules}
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
            import render  # needs Pillow; only imported when used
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
    if sources and looking:
        try:
            videos, expect = sources.videos(m, summary, cfg, force)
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


# -------------------------------------------------------------- digest ----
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
            import render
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
        import render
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


def redact(msg):
    token = os.getenv("TELEGRAM_BOT_TOKEN")
    return msg.replace(token, "***") if token else msg


if sources:
    sources.setup(sys.modules[__name__])


if __name__ == "__main__":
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

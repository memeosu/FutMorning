#!/usr/bin/env python3
"""Morning football report -> Telegram.

For every team in teams.json, finds today's matches that kicked off inside the
morning window (default 01:00-08:00 local time) and, once each one is finished,
sends:
  1. Final score, goal/key-moment timeline, team stats, player ratings
  2. The highlights link (in the same message if it is already on YouTube,
     otherwise as a follow-up on a later run)

Data: API-Football (v3.football.api-sports.io), highlights: YouTube channel RSS.
Env vars: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, API_FOOTBALL_KEY
Optional: CONFIG_FILE (teams.json), STATE_FILE (state.json)
Standard library only, so the workflow needs no pip install.
"""
import argparse
import json
import os
import re
import sys
import unicodedata
import xml.etree.ElementTree as ET
from datetime import date, datetime, time, timedelta, timezone
from html import escape
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

API = "https://v3.football.api-sports.io"
CONFIG_FILE = Path(os.getenv("CONFIG_FILE", "teams.json"))
STATE_FILE = Path(os.getenv("STATE_FILE", "state.json"))

FINISHED = {"FT", "AET", "PEN", "AWD", "WO"}
HIGHLIGHT_WAIT = timedelta(hours=30)  # stop looking for the video after this
TG_LIMIT = 3900  # Telegram's hard limit is 4096 characters per message

# words that carry no identity when matching a team name to a video title
STOP = {"real", "madrid", "fc", "cf", "cd", "ud", "rcd", "sd", "afc", "sc", "ac",
        "club", "de", "deportivo", "the"}
HL_WORDS = {"highlights", "resumen"}
BAD_WORDS = {"femenino", "women", "womens", "castilla", "juvenil", "u19", "u21", "u23",
             "academy", "baloncesto", "basket", "basketball", "preview", "live"}


# ---------------------------------------------------------------- HTTP ----
def http(url, *, params=None, headers=None, body=None):
    if params:
        url = f"{url}?{urlencode(params)}"
    hdrs = {"User-Agent": "football-report-bot/1.0", **(headers or {})}
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        hdrs["Content-Type"] = "application/json"
    try:
        with urlopen(Request(url, data=data, headers=hdrs), timeout=30) as r:
            return r.read().decode("utf-8")
    except HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:200]
        host = url.split("?")[0].split("/bot")[0]  # never include the bot token
        raise RuntimeError(f"HTTP {e.code} from {host}: {detail}") from None


def api_get(path, **params):
    data = json.loads(http(f"{API}/{path}", params=params,
                           headers={"x-apisports-key": os.environ["API_FOOTBALL_KEY"]}))
    if data.get("errors"):
        raise RuntimeError(f"API-Football error on /{path}: {data['errors']}")
    return data["response"]


# ------------------------------------------------------------- helpers ----
def minute(ev):
    t = ev["time"]
    extra = t.get("extra")
    return f"{t['elapsed']}+{extra}'" if extra else f"{t['elapsed']}'"


def fmt_num(v):
    return "-" if v is None else str(v)


def to_float(v):
    try:
        return float(str(v).rstrip("%"))
    except (TypeError, ValueError):
        return None


def kickoff_of(fx):
    return datetime.fromisoformat(fx["fixture"]["date"])


# ------------------------------------------------------------ timeline ----
def build_timeline(events, home_id, home_name, away_name, final_h, final_a):
    """Chronological goals + key moments with running score.

    Shootout kicks are left out (the shootout result is in the header).
    Own-goal team attribution differs between data sources, so try both
    readings and keep the one that reproduces the real final score.
    """
    events = [ev for ev in events if "shootout" not in (ev.get("comments") or "").lower()]

    def run(og_credit_event_team):
        h = a = 0
        lines = []
        for ev in events:
            typ, det = ev.get("type"), ev.get("detail") or ""
            team = ev.get("team") or {}
            name = (ev.get("player") or {}).get("name") or "?"
            when = minute(ev)
            if typ == "Goal" and det == "Missed Penalty":
                lines.append(f"❌ {when} Penalty missed: {escape(name)} ({escape(team.get('name', ''))})")
            elif typ == "Goal":
                home_side = team.get("id") == home_id
                if det == "Own Goal" and not og_credit_event_team:
                    home_side = not home_side
                if home_side:
                    h += 1
                else:
                    a += 1
                tag = " (pen)" if det == "Penalty" else " (OG)" if det == "Own Goal" else ""
                assist = (ev.get("assist") or {}).get("name")
                extra = f", assist {escape(assist)}" if assist else ""
                scoring_team = home_name if home_side else away_name
                lines.append(
                    f"⚽ {when} <b>{escape(name)}</b>{tag}{extra} · {escape(scoring_team)} · {h}–{a}"
                )
            elif typ == "Card" and ("Red" in det or "Second Yellow" in det):
                lines.append(f"🟥 {when} {escape(name)} ({escape(team.get('name', ''))})")
            elif typ == "Var":
                lines.append(f"📺 {when} VAR: {escape(det)} ({escape(team.get('name', ''))})")
        return h, a, lines

    h, a, lines = run(False)
    if (h, a) != (final_h, final_a):
        h2, a2, lines2 = run(True)
        if (h2, a2) == (final_h, final_a):
            lines = lines2
    return lines


# --------------------------------------------------------------- stats ----
STAT_ROWS = [
    ("Possession", "Ball Possession"),
    ("xG", "expected_goals"),
    ("Total shots", "Total Shots"),
    ("On target", "Shots on Goal"),
    ("Shots in box", "Shots insidebox"),
    ("Blocked", "Blocked Shots"),
    ("Corners", "Corner Kicks"),
    ("Passes", "Total passes"),
    ("Pass accuracy", "Passes %"),
    ("Fouls", "Fouls"),
    ("Offsides", "Offsides"),
    ("Saves", "Goalkeeper Saves"),
    ("Yellow cards", "Yellow Cards"),
    ("Red cards", "Red Cards"),
]


def build_stats_table(stats, home_id):
    by_team = {t["team"]["id"]: {s["type"]: s["value"] for s in t["statistics"]} for t in stats}
    if home_id not in by_team or len(by_team) < 2:
        return ""
    home = by_team[home_id]
    away = next(v for k, v in by_team.items() if k != home_id)
    rows = []
    for label, key in STAT_ROWS:
        hv, av = home.get(key), away.get(key)
        if hv is None and av is None:
            continue
        rows.append(f"{fmt_num(hv):>6} │ {label:^15} │ {fmt_num(av):<6}")
    return "<pre>" + "\n".join(rows) + "</pre>" if rows else ""


# ------------------------------------------------------------- ratings ----
def build_ratings(players_resp, followed_ids, top_other=3):
    """Every rated player for followed teams, top few for the other side."""
    teams, best = [], None
    for team in players_resp:
        rated = []
        for p in team["players"]:
            games = (p.get("statistics") or [{}])[0].get("games") or {}
            r = to_float(games.get("rating"))
            if r is not None:
                rated.append((p["player"]["name"], r))
        rated.sort(key=lambda x: -x[1])
        if rated:
            teams.append((team["team"], rated))
            if best is None or rated[0][1] > best[1]:
                best = rated[0]
    if not teams:
        return ""
    teams.sort(key=lambda t: t[0]["id"] not in followed_ids)  # followed teams first
    out = [f"🏆 Top rated: <b>{escape(best[0])}</b> {best[1]:.1f}"]
    for team, rated in teams:
        full = team["id"] in followed_ids
        shown = rated if full else rated[:top_other]
        label = f"<b>{escape(team['name'])}</b>" + ("" if full else f" (top {top_other})")
        out.append(label + "\n" + " · ".join(f"{escape(n)} {r:.1f}" for n, r in shown))
    return "\n".join(out)


# -------------------------------------------------------------- report ----
def build_report(fx, events, stats, players, followed_ids, tz):
    home, away = fx["teams"]["home"], fx["teams"]["away"]
    gh, ga = fx["goals"]["home"] or 0, fx["goals"]["away"] or 0
    status = fx["fixture"]["status"]["short"]

    ours = [side for side in ("home", "away") if fx["teams"][side]["id"] in followed_ids]
    if len(ours) == 1:  # result from the point of view of the team you follow
        us, them = (gh, ga) if ours[0] == "home" else (ga, gh)
        emoji = "✅" if us > them else "❌" if us < them else "🟰"
    else:
        emoji = "⚽"

    pen = fx["score"].get("penalty") or {}
    suffix = ""
    if status == "AET":
        suffix = " (after extra time)"
    elif status == "PEN" and pen.get("home") is not None:
        suffix = f" (pens {pen['home']}–{pen['away']})"

    kickoff = kickoff_of(fx).astimezone(tz)
    league = fx["league"]
    head = (
        f"{emoji} <b>{escape(home['name'])} {gh}–{ga} {escape(away['name'])}</b>{suffix}\n"
        f"{escape(league['name'])} · {escape(str(league.get('round') or ''))}\n"
        f"{kickoff.strftime('%a %d %b, %H:%M')} ({tz.key.split('/')[-1].replace('_', ' ')} time)"
    )
    parts = [head]

    tl = build_timeline(events, home["id"], home["name"], away["name"], gh, ga)
    if tl:
        parts.append("<b>Timeline</b>\n" + "\n".join(tl))

    table = build_stats_table(stats, home["id"])
    if table:
        parts.append(f"<b>Team stats</b> ({escape(home['name'])} | {escape(away['name'])})\n{table}")

    ratings = build_ratings(players, followed_ids)
    if ratings:
        parts.append("<b>Player ratings</b> (API-Football)\n" + ratings)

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
    """Return (title, url) of the newest highlights video for this match, or None.

    A title must say highlights/resumen, must not be a women's/youth/etc video,
    and must name every team whose name has identifying words (so "Real Madrid"
    alone is never required, but "Getafe" is).
    """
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


def find_highlights(fx, cfg):
    followed = {t["id"]: t for t in cfg["teams"]}
    channels = []
    for side in ("home", "away"):
        channels += followed.get(fx["teams"][side]["id"], {}).get("youtube", [])
    channels += cfg.get("league_channels", {}).get(str(fx["league"]["id"]), [])
    names = [fx["teams"]["home"]["name"], fx["teams"]["away"]["name"]]
    kickoff = kickoff_of(fx).astimezone(timezone.utc)
    for ch in dict.fromkeys(channels):  # de-duplicated, order kept
        try:
            xml = http("https://www.youtube.com/feeds/videos.xml", params={"channel_id": ch})
            found = parse_highlights(xml, names, kickoff, cfg.get("aliases", {}))
        except Exception as e:  # a broken feed should never block the report
            print(f"  warning: YouTube feed {ch} failed: {e}")
            continue
        if found:
            return found
    return None


def highlights_text(found):
    title, url = found
    return f"🎬 <b>Highlights</b>\n{escape(title)}\n{url}"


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


def tg_send(text, dry=False):
    if dry:
        print(text, "\n" + "-" * 40)
        return
    token, chat = os.environ["TELEGRAM_BOT_TOKEN"], os.environ["TELEGRAM_CHAT_ID"]
    for chunk in split_message(text):
        http(f"https://api.telegram.org/bot{token}/sendMessage",
             body={"chat_id": chat, "text": chunk, "parse_mode": "HTML"})


# ----------------------------------------------------------------- main ----
def load_config():
    cfg = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
    cfg.setdefault("timezone", "Asia/Singapore")
    cfg.setdefault("window_start", "01:00")
    cfg.setdefault("window_end", "08:00")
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


def seasons_for(day):
    """API-Football names a season by the year it starts (2026/27 -> 2026).

    From January to June a European season started last year, while
    calendar-year leagues (MLS, J-League...) are in this year's, so try both.
    """
    return [day.year] if day.month >= 7 else [day.year - 1, day.year]


def fixtures_in_window(cfg, day, tz):
    start = time.fromisoformat(cfg["window_start"])
    end = time.fromisoformat(cfg["window_end"])
    found = {}
    for team in cfg["teams"]:
        for season in seasons_for(day):
            for fx in api_get("fixtures", team=team["id"], season=season,
                              date=day.isoformat(), timezone=cfg["timezone"]):
                ko = kickoff_of(fx).astimezone(tz)
                if ko.date() == day and start <= ko.time() < end:
                    found[fx["fixture"]["id"]] = fx  # keyed by id: a derby is reported once
    return sorted(found.values(), key=kickoff_of)


def process(fx, cfg, tz, state, persist, testing, dry):
    followed_ids = {t["id"] for t in cfg["teams"]}
    fid = str(fx["fixture"]["id"])
    label = f"{fx['teams']['home']['name']} v {fx['teams']['away']['name']}"
    status = fx["fixture"]["status"]["short"]
    if status not in FINISHED:
        print(f"{label}: not finished yet ({status})")
        return
    kickoff = kickoff_of(fx).astimezone(timezone.utc)
    st = state.setdefault(fid, {"kickoff": kickoff.isoformat()})
    if st.get("report_sent") and st.get("highlights_sent"):
        print(f"{label}: already done")
        return

    found = None
    if not st.get("highlights_sent") and (testing or datetime.now(timezone.utc) - kickoff <= HIGHLIGHT_WAIT):
        found = find_highlights(fx, cfg)

    if not st.get("report_sent"):
        events = api_get("fixtures/events", fixture=fid)
        stats = api_get("fixtures/statistics", fixture=fid)
        players = api_get("fixtures/players", fixture=fid)
        text = build_report(fx, events, stats, players, followed_ids, tz)
        if found:
            text += "\n\n" + highlights_text(found)
        tg_send(text, dry)
        st["report_sent"] = True
        st["highlights_sent"] = bool(found)
        persist()  # saved right away, so a later failure can't cause a resend
        print(f"{label}: report sent" + (" with highlights" if found else ""))
    elif found:
        tg_send(highlights_text(found), dry)
        st["highlights_sent"] = True
        persist()
        print(f"{label}: highlights sent")
    else:
        print(f"{label}: highlights not up yet")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--fixture", type=int, help="test with one specific fixture id (no state saved)")
    ap.add_argument("--date", help="test with another day, YYYY-MM-DD in your time zone (no state saved)")
    ap.add_argument("--dry-run", action="store_true", help="print instead of sending")
    args = ap.parse_args()
    testing = bool(args.fixture or args.date)

    cfg = load_config()
    tz = ZoneInfo(cfg["timezone"])
    state = {} if testing else load_state()

    def persist():
        if not testing and not args.dry_run:
            save_state(state)

    if args.fixture:
        fixtures = api_get("fixtures", id=args.fixture, timezone=cfg["timezone"])
    else:
        day = date.fromisoformat(args.date) if args.date else datetime.now(tz).date()
        fixtures = fixtures_in_window(cfg, day, tz)
        print(f"{day}: {len(fixtures)} match(es) kicking off "
              f"{cfg['window_start']}-{cfg['window_end']} {cfg['timezone']}")

    errors = []
    for fx in fixtures:
        try:
            process(fx, cfg, tz, state, persist, testing, args.dry_run)
        except Exception as e:  # one bad match shouldn't stop the others
            errors.append(f"fixture {fx['fixture']['id']}: {type(e).__name__}: {e}")
            print(f"ERROR {errors[-1]}", file=sys.stderr)
    persist()
    if errors:
        raise RuntimeError(" | ".join(errors))


def redact(msg):
    for var in ("TELEGRAM_BOT_TOKEN", "API_FOOTBALL_KEY"):
        if os.getenv(var):
            msg = msg.replace(os.environ[var], "***")
    return msg


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        msg = redact(f"{type(e).__name__}: {e}")
        print(f"ERROR: {msg}", file=sys.stderr)
        if "--dry-run" not in sys.argv and os.getenv("TELEGRAM_BOT_TOKEN"):
            try:  # tell the chat, so the bot never fails silently
                tg_send(f"⚠️ Football report failed\n<code>{escape(msg[:500])}</code>")
            except Exception:
                pass
        sys.exit(1)

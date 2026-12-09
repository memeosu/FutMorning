"""Official highlights on YouTube.

Official channels: from settings.json, then the ones saved in the Worker, then
looked up once with the YouTube Data API (if YOUTUBE_API_KEY is set) or learned
from a search hit. Each channel is then read through its free RSS feed."""
import json
import os
import re
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone

from .config import BOT_API
from .net import BROWSER_UA, http
from .store import api
from .util import norm, short_team

# words that carry no identity when matching a team name to a video title
HL_WORDS = {"highlights", "resumen", "ملخص"}  # "ملخص" is Arabic for summary: beIN SPORTS


BAD_WORDS = {"femenino", "women", "womens", "castilla", "juvenil", "u19", "u21", "u23",
             "academy", "baloncesto", "basket", "basketball", "preview", "live"}


def title_words(title):
    """The words of a video title. Arabic glues "and" (و) onto the next word, so a word that
    starts with it is also kept without it: وبرشلونة -> برشلونة."""
    words = set(norm(title).split())
    return words | {w[1:] for w in words if w[0] == "و" and len(w) > 3}


def parse_highlights(xml_text, team_names, kickoff_utc, cfg):
    """Return (title, url) of the newest highlights video for this match in a channel feed, or None."""
    ns = {"a": "http://www.w3.org/2005/Atom", "yt": "http://www.youtube.com/xml/schemas/2015"}
    root = ET.fromstring(xml_text)
    sides = [side_words(n, cfg) for n in team_names]
    for entry in root.findall("a:entry", ns):  # feed is newest-first
        title = entry.findtext("a:title", "", ns)
        vid = entry.findtext("yt:videoId", "", ns)
        published = datetime.fromisoformat(entry.findtext("a:published", "", ns))
        words = title_words(title)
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


_units = {"n": 0}  # YouTube Data API quota used this run (10,000 a day free), shown on the admin page


def yt_api(path, **params):
    # the key goes in a header, so it never shows up in a URL or an error message
    _units["n"] += 100 if path == "search" else 1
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


def save_usage():
    """Tell the Worker how much YouTube quota this run used."""
    if not _units["n"] or not BOT_API:
        return
    try:
        api("/api/usage", {"youtube_units": _units["n"]})
        _units["n"] = 0
    except Exception as e:
        print(f"warning: couldn't save usage: {e}")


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


# "uefa" so that "UEFA Champions League" counts as the Champions League
CHANNEL_NOISE = {"fc", "cf", "afc", "sc", "ac", "official", "ea", "sports", "tv", "uefa"}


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
        words = title_words(title)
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

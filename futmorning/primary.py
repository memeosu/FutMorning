"""Primary source: fixtures and the full match data (score, events, stats, ratings, lineups)."""
import json
import re
from html import escape

from .net import BROWSER_UA, get_json, http
from .util import minute_str, new_match, parse_time, to_float

PRIMARY_API = "https://www.fotmob.com/api/data"


# The # source's data endpoints started refusing requests (HTTP 401) in December 2026.
# Its pages carry the same data in their __NEXT_DATA__ script, so fall back to those.
PRIMARY_WEB = "https://www.fotmob.com"


def primary_page(path):
    page = http(PRIMARY_WEB + path, headers={"User-Agent": BROWSER_UA, "Accept": "text/html"}).decode("utf-8")
    hit = re.search(r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', page, re.S)
    if not hit:
        raise RuntimeError(f"no page data at {PRIMARY_WEB}{path}")
    return json.loads(hit.group(1))["props"]["pageProps"]


def refused(e):
    return isinstance(e, RuntimeError) and any(f"HTTP {c} " in str(e) for c in (401, 403))


def primary_team(fid):
    """The primary source team data (details, fixtures, table...), from the API or the team page."""
    try:
        return get_json(f"{PRIMARY_API}/teams", id=fid)
    except Exception as e:
        if not refused(e):
            raise
    return primary_page(f"/teams/{fid}")["fallback"][f"team-{fid}"]


def primary_match(mid):
    """The primary source match data (general, header, content), from the API or the match page."""
    try:
        return get_json(f"{PRIMARY_API}/matchDetails", matchId=mid)
    except Exception as e:
        if not refused(e):
            raise
    return primary_page(f"/match/{mid}")


PRIMARY_STATS = [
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


def primary_fixtures(team):
    data = primary_team(team["team_id"])
    out = []
    for fx in data["fixtures"]["allFixtures"]["fixtures"]:
        st = fx.get("status") or {}
        if st.get("cancelled") or not st.get("utcTime"):
            continue
        we_home = (fx.get("home") or {}).get("id") == team["team_id"]
        opp = (fx.get("away") if we_home else fx.get("home")) or {}
        out.append({"kickoff": parse_time(st["utcTime"]), "match_id": fx["id"],
                    "finished": bool(st.get("finished")), "team": team["name"],
                    "opponent": opp.get("name", "?"), "opponent_id": opp.get("id"), "we_home": we_home,
                    "competition": (fx.get("tournament") or {}).get("name", "")})
    return out


def next_fixture(fixtures, after):
    """The team's first match starting after `after` (the primary source fixture list)."""
    later = sorted((f for f in fixtures if f["kickoff"] > after and not f["finished"]),
                   key=lambda f: f["kickoff"])
    return later[0] if later else None


def from_primary(d, followed_ids):
    header, general = d["header"], d["general"]
    status = header["status"]
    (home, away) = header["teams"][:2]
    reason = (status.get("reason") or {})
    short, long_ = reason.get("short", ""), reason.get("long", "").lower()
    events = (((d.get("content") or {}).get("matchFacts") or {}).get("events") or {}).get("events") or []

    pens = tuple(reason["penalties"]) if len(reason.get("penalties") or []) == 2 else None
    for e in events:  # where the shootout is in the match events (it's a list of its own on newer pages)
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
    for label, key in PRIMARY_STATS:
        if key in by_key:
            h, a = by_key[key]
            if key == "BallPossesion":
                h, a = f"{h}%", f"{a}%"
            stats.append((label, h, a))

    by_team = {}
    for p in ((d.get("content") or {}).get("playerStats") or {}).values():
        try:
            r = next(s["stat"]["value"] for k, s in p["stats"][0]["stats"].items() if k.lower().endswith(" rating"))
        except (KeyError, IndexError, TypeError, StopIteration, AttributeError):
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
        source="primary",
        finished=bool(status.get("finished")) and not status.get("cancelled"),
        status=status_code, pens=pens,
        kickoff=parse_time(general["matchTimeUTCDate"]),
        home={"name": home["name"], "score": int(home.get("score") or 0), "followed": home["id"] in followed_ids},
        away={"name": away["name"], "score": int(away.get("score") or 0), "followed": away["id"] in followed_ids},
        league=general.get("leagueName", ""), round=f"Round {rnd}" if rnd.isdigit() else rnd,
        timeline=timeline, events=structured, stats=stats, ratings=ratings, motm=motm,
        league_ref=general.get("parentLeagueId") or general.get("leagueId"),
        raw=d,
    )

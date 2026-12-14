"""Backup source: fixtures, and a stats-only report when the primary source fails."""
from html import escape

from .net import get_json
from .util import new_match, parse_time, to_float

BACKUP_API = "https://site.api.espn.com/apis/site/v2/sports/soccer/all"


BACKUP_STATS = [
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


def backup_fixtures(team):
    data = get_json(f"{BACKUP_API}/teams/{team['backup_team_id']}/schedule")
    return [{"kickoff": parse_time(e["date"]), "backup_match_id": e["id"]} for e in data.get("events", [])]


def from_backup(s, followed_ids):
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
    for label, key in BACKUP_STATS:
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
        source="backup", finished=bool(st.get("completed")), status=status_code, pens=pens,
        kickoff=parse_time(comp["date"]),
        home={"name": hname, "score": gh, "followed": hid in followed_ids},
        away={"name": aname, "score": ga, "followed": away["team"]["id"] in followed_ids},
        league=league, timeline=timeline, stats=stats,
    )

"""The tactical breakdown: asked of the match-analyst service (analyst/) over REST.

The bot sends a finished match's stats and events once per side that someone follows,
keeps the answer in the match state (so later runs for the video don't ask again), and
sends it as a text message after the match card. Without ANALYST_URL, or when the
service fails, the report goes out as before, without the breakdown.
"""
import json
import os
from html import escape

from .net import http

ANALYST_URL = os.getenv("ANALYST_URL", "").rstrip("/")
ANALYST_TIMEOUT = 300  # the service allows itself 240 s per analysis (a typical one takes 1-2 min)


def enabled():
    return bool(ANALYST_URL)


def side_ids(m):
    teams = m["raw"]["header"]["teams"]
    return teams[0]["id"], teams[1]["id"]


def focus_of(m, u):
    """The side this user reads the match from: the team they follow (the first in their
    order if they follow both), or None for a neutral breakdown."""
    home, away = side_ids(m)
    order = [t["team_id"] for t in u["teams"]]
    mine = [f for f in (home, away) if f in u["ids"]]
    return min(mine, key=lambda f: order.index(f) if f in order else 99) if mine else None


def _content(m):
    return m["raw"].get("content") or {}


def _stats(m):
    out = {}
    for period, data in (((_content(m).get("stats") or {}).get("Periods")) or {}).items():
        rows, seen = [], set()
        for group in (data or {}).get("stats") or []:
            for s in group.get("stats") or []:
                vals, key = s.get("stats"), s.get("key")
                if not key or key in seen or not isinstance(vals, list) or len(vals) != 2 or None in vals:
                    continue
                seen.add(key)
                rows.append({"key": key, "title": s.get("title") or key, "home": str(vals[0]), "away": str(vals[1])})
        if rows:
            out[period] = rows
    return out


def _shots(m, home_id):
    out = []
    for s in ((_content(m).get("shotmap") or {}).get("shots")) or []:
        if s.get("min") is None or s.get("teamId") is None:
            continue
        out.append({"minute": int(s["min"]) + int(s.get("minAdded") or 0), "side": "home" if s["teamId"] == home_id else "away",
                    "xg": float(s.get("expectedGoals") or 0), "result": s.get("eventType") or "",
                    "player": s.get("playerName") or "", "situation": s.get("situation") or ""})
    return out


def _head_to_head(m):
    out = []
    for g in ((_content(m).get("h2h") or {}).get("matches")) or []:
        score = (g.get("status") or {}).get("scoreStr")
        if not score:
            continue
        out.append({"date": (g.get("time") or {}).get("utcTime") or "", "home": (g.get("home") or {}).get("name", "?"),
                    "away": (g.get("away") or {}).get("name", "?"), "score": score,
                    "competition": (g.get("league") or {}).get("name", "")})
    return out[:10]


def _events(m):
    out = []
    for e in m.get("events") or []:
        detail = {"goal": "own goal" if e.get("og") else "penalty" if e.get("pen") else "",
                  "red": "second yellow" if e.get("second_yellow") else "", "var": e.get("detail", "")}.get(e["kind"], "")
        out.append({"kind": e["kind"], "minute": e["minute"], "side": "home" if e["home"] else "away",
                    "player": e["player"], "detail": detail})
    raw = (((_content(m).get("matchFacts") or {}).get("events") or {}).get("events")) or []
    for e in raw:
        swap = e.get("swap") or []
        if e.get("type") == "Substitution" and len(swap) == 2:
            when = f"{e.get('time')}+{e['overloadTime']}'" if e.get("overloadTime") else f"{e.get('time')}'"
            out.append({"kind": "sub", "minute": when, "side": "home" if e.get("isHome") else "away",
                        "player": swap[0].get("name", "?"), "detail": f"for {swap[1].get('name', '?')}"})
    return out


def match_payload(m, focus, match_id):
    """What the analyst reads: the match's stats and events, from the primary source data."""
    home_id, away_id = side_ids(m)
    lineup = _content(m).get("lineup") or {}
    ratings = {}
    for name, _, rated in m.get("ratings") or []:
        side = "home" if name == m["home"]["name"] else "away"
        ratings[side] = [[n, r] for n, r in rated]
    motm = m.get("motm")
    return {
        "focus_team_id": focus,
        "match": {
            "match_id": str(match_id),
            "league": m.get("league", ""), "round": m.get("round", ""), "kickoff": m["kickoff"].isoformat(),
            "status": m["status"], "pens": list(m["pens"]) if m.get("pens") else None,
            "home": {"id": home_id, "name": m["home"]["name"], "score": m["home"]["score"],
                     "formation": (lineup.get("homeTeam") or {}).get("formation")},
            "away": {"id": away_id, "name": m["away"]["name"], "score": m["away"]["score"],
                     "formation": (lineup.get("awayTeam") or {}).get("formation")},
            "events": _events(m), "stats": _stats(m), "shots": _shots(m, home_id),
            "head_to_head": _head_to_head(m), "ratings": ratings,
            "player_of_match": [motm[0], motm[1]] if motm and motm[0] else None,
        },
    }


def request_analysis(payload):
    headers = {"Content-Type": "application/json", "Authorization": f"Bearer {os.getenv('ANALYST_API_KEY', '')}"}
    return json.loads(http(f"{ANALYST_URL}/v1/analyses", headers=headers,
                           data=json.dumps(payload).encode("utf-8"), timeout=ANALYST_TIMEOUT))


def analysis_text(a):
    """The breakdown as a Telegram message."""
    def esc(s):
        return escape(s, quote=False)  # text, not attributes: apostrophes stay as they are
    points = "\n\n".join(f"▸ {esc(p)}" for p in a["points"])
    return f"🧠 <b>{esc(a['headline'])}</b>\n\n{points}\n\n<i>{esc(a['verdict'])}</i>"


def analyses_for(m, c, st, wanted):
    """{side: message} for each side in `wanted` (team ids, None for neutral), asking the
    service only for those not already in the match state."""
    have = st.setdefault("analysis", {})
    for focus in wanted:
        key = str(focus)
        if key in have:
            continue
        try:
            a = request_analysis(match_payload(m, focus, c.get("match_id") or ""))
        except Exception as e:  # the breakdown never holds up the report
            print(f"  warning: the analyst failed for {c['key']} ({key}): {type(e).__name__}: {e}")
            continue
        have[key] = analysis_text(a)
        print(f"  analysis for {c['key']} ({key}): {a['headline']} [{a.get('tool_calls', '?')} tool calls]")
    return {k: v for k, v in have.items() if k in {str(f) for f in wanted}}

"""The tactical breakdown: asked of the match-analyst service (analyst/) over REST.

The bot sends a finished match's stats and events once per side that someone follows,
keeps the answer in the match state (so later runs for the video don't ask again), and
sends it as a text message once the match card and highlights are out, since an analysis
takes a minute or more. Without ANALYST_URL, or when the service fails, the report goes
out as before, without the breakdown.
"""
import json
import os
import time
from concurrent.futures import ThreadPoolExecutor
from html import escape

from .net import http
from .store import api

ANALYST_URL = os.getenv("ANALYST_URL", "").rstrip("/")
ANALYST_TIMEOUT = 300  # the service allows itself 240 s per analysis (a typical one takes 1-2 min)
BUDGET = 360           # seconds for all of a run's analyses together: the run has 20 minutes
AT_ONCE = 4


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


def request_analysis(payload, timeout=ANALYST_TIMEOUT):
    headers = {"Content-Type": "application/json", "Authorization": f"Bearer {os.getenv('ANALYST_API_KEY', '')}"}
    return json.loads(http(f"{ANALYST_URL}/v1/analyses", headers=headers,
                           data=json.dumps(payload).encode("utf-8"), timeout=timeout))


def analysis_text(a):
    """The breakdown as a Telegram message."""
    def esc(s):
        return escape(s, quote=False)  # text, not attributes: apostrophes stay as they are
    points = "\n\n".join(f"▸ {esc(p)}" for p in a["points"])
    verdict = f"\n\n<i>{esc(a['verdict'])}</i>" if a.get("verdict") else ""
    return f"🧠 <b>{esc(a['headline'])}</b>\n\n{points}{verdict}"


def analyse_matches(jobs, record=True):
    """Fill in the analyses still missing. jobs: [(m, c, st, sides)], sides being team ids
    (None for neutral). Several at a time, within BUDGET; each answer is kept in the match
    state as {side: message}. record: report each one's time and cost to the Worker."""
    todo = [(m, c, st, focus) for m, c, st, sides in jobs for focus in sides
            if str(focus) not in st.setdefault("analysis", {})]
    if not todo:
        return
    deadline = time.monotonic() + BUDGET

    def ask(job):
        m, c, _, focus = job
        left = deadline - time.monotonic()
        if left < 30:
            return TimeoutError("out of time for this run")
        try:
            return request_analysis(match_payload(m, focus, c.get("match_id") or ""), min(left, ANALYST_TIMEOUT))
        except Exception as e:  # the breakdown never holds up the rest
            return e

    with ThreadPoolExecutor(AT_ONCE) as pool:
        answers = list(pool.map(ask, todo))
    for (_, c, st, focus), a in zip(todo, answers):
        if isinstance(a, Exception):
            print(f"  warning: the analyst failed for {c['key']} ({focus}): {type(a).__name__}: {a}")
            continue
        st["analysis"][str(focus)] = analysis_text(a)
        print(f"  analysis for {c['key']} ({focus}): {a['headline']} [{a.get('tool_calls', '?')} tool calls]")
        if record:
            save_metrics(c["key"], focus, a)


def save_metrics(key, focus, a):
    """What the analysis took and cost, for the Worker's status figures."""
    usage, checks = a.get("usage") or {}, a.get("checks") or {}
    try:
        api("/api/analyses", {
            "match_key": key, "focus": str(focus), "model": a.get("model") or "", "seconds": a.get("seconds") or 0,
            **{k: usage.get(k) or 0 for k in ("input_tokens", "cached_tokens", "output_tokens")},
            "cost_usd": usage.get("cost_usd"), "tool_calls": a.get("tool_calls") or 0,
            "revised": bool(checks.get("revised")), "unsupported_first": checks.get("unsupported_first") or 0,
            "dropped": checks.get("dropped") or 0})
    except Exception as e:  # an older Worker, most likely
        print(f"  warning: analysis figures not saved: {e}")

"""Match history: every finished match's score, goals and team stats, kept by the Worker.

Each run saves the matches it builds; `python bot.py --backfill` adds the season so far.
The line under each report (context.py), the Worker's MCP tools and its delivery-time figures read them."""
import re
import time
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from .primary import from_primary, primary_fixtures, primary_match
from .store import api
from .telegram import redact

BATCH = 20             # matches per request to the Worker
BACKFILL_LIMIT = 60    # matches per --backfill run
GAP_LIMIT = 20         # matches a normal run adds for teams with some missing
BACKFILL_PAUSE = 1.0   # seconds between match pages

# the source writes its half-time and full-time clocks in Central European time, wherever the match is
SOURCE_ZONE = ZoneInfo("Europe/Oslo")

# our name -> the primary source's key; "424 (90%)" gives the count, and the percent where it's wanted
NUMBERS = {
    "xg": "expected_goals", "xg_open_play": "expected_goals_open_play", "xg_set_play": "expected_goals_set_play",
    "xg_non_penalty": "expected_goals_non_penalty", "possession": "BallPossesion", "shots": "total_shots",
    "shots_on_target": "ShotsOnTarget", "big_chances": "big_chance", "big_chances_missed": "big_chance_missed_title",
    "touches_box": "touches_opp_box", "passes": "accurate_passes", "corners": "corners", "fouls": "fouls",
    "offsides": "Offsides", "saves": "keeper_saves", "yellows": "yellow_cards", "reds": "red_cards",
    "tackles": "matchstats.headers.tackles", "interceptions": "interceptions", "duels_won": "duel_won",
}


def number(v):
    hit = re.match(r"\s*(\d+(?:\.\d+)?)", str(v)) if v is not None else None
    if not hit:
        return None
    n = float(hit.group(1))
    return int(n) if n.is_integer() else n


def percent(v):
    hit = re.search(r"\((\d+(?:\.\d+)?)%\)", str(v))
    return number(hit.group(1)) if hit else None


def team_stats(raw):
    """(home, away): whole-match numbers, only those the source has."""
    groups = ((((raw.get("content") or {}).get("stats") or {}).get("Periods") or {}).get("All") or {}).get("stats") or []
    found = {}
    for g in groups:
        for s in g.get("stats") or []:
            vals = s.get("stats")
            if s.get("key") and isinstance(vals, list) and len(vals) == 2 and None not in vals:
                found.setdefault(s["key"], vals)
    sides = []
    for i in (0, 1):
        out = {name: number(found[key][i]) for name, key in NUMBERS.items() if key in found}
        if "accurate_passes" in found:
            out["pass_accuracy"] = percent(found["accurate_passes"][i])
        sides.append({k: v for k, v in out.items() if v is not None})
    return tuple(sides)


def finished_at(raw, kickoff):
    """When the match ended, or None if the source doesn't say or the clocks make no sense."""
    halfs = ((raw.get("header") or {}).get("status") or {}).get("halfs") or {}
    try:
        start, end = (datetime.strptime(halfs[k], "%d.%m.%Y %H:%M:%S").replace(tzinfo=SOURCE_ZONE)
                      for k in ("firstHalfStarted", "gameEnded"))
    except (KeyError, TypeError, ValueError):
        return None
    if not timedelta(minutes=-10) <= start - kickoff <= timedelta(hours=3):
        return None
    if not timedelta(minutes=80) <= end - start <= timedelta(hours=4):
        return None
    return end


def ms(t):
    return int(t.timestamp() * 1000) if t else None


def match_record(m, match_id):
    """A finished primary-source match as the Worker stores it."""
    raw = m["raw"]
    motm = m.get("motm")
    sides = {}
    for side, team, stats in zip(("home", "away"), raw["header"]["teams"][:2], team_stats(raw)):
        sides[side] = {"id": team["id"], "name": m[side]["name"], "score": m[side]["score"], "stats": stats}
    return {
        "match_id": str(match_id), "kickoff": ms(m["kickoff"]), "finished_at": ms(finished_at(raw, m["kickoff"])),
        "league_id": m.get("league_ref"), "league": m.get("league") or "", "round": m.get("round") or "",
        "status": m["status"], "pens": list(m["pens"]) if m.get("pens") else None,
        "motm": (motm[0] if motm else None) or None, **sides,
        "goals": [{"minute": e["minute"], "side": "home" if e["home"] else "away", "player": e["player"],
                   "kind": "og" if e.get("og") else "pen" if e.get("pen") else "goal"}
                  for e in m.get("events") or [] if e["kind"] == "goal"],
    }


def store_matches(records):
    for i in range(0, len(records), BATCH):
        api("/api/matches", {"matches": records[i:i + BATCH]})


def save_built(built):
    """Store the matches this run built, each once. Never stops the reports."""
    fresh = [(c, b) for c, _, b in built if b["m"].get("raw") and c.get("match_id") and not b["st"].get("stored")]
    if not fresh:
        return
    try:
        store_matches([match_record(b["m"], c["match_id"]) for c, b in fresh])
    except Exception as e:  # an older Worker has nowhere to put them
        print(f"warning: match history not saved: {type(e).__name__}: {redact(str(e))}")
        return
    for _, b in fresh:
        b["st"]["stored"] = True


def backfill(users, dry, limit=BACKFILL_LIMIT):
    """Store the followed teams' finished matches that aren't stored yet, newest first.
    At most `limit` a run: run it again for the rest. Returns how many were stored."""
    have = set() if dry else set(map(str, api("/api/matches/ids")["ids"]))
    todo = {}
    for tid, team in {t["team_id"]: t for u in users for t in u["teams"] if t.get("team_id") is not None}.items():
        try:
            fixtures = primary_fixtures(team)
        except Exception as e:
            print(f"warning: no fixtures for team {tid}: {e}")
            continue
        for fx in fixtures:
            if fx["finished"] and str(fx["match_id"]) not in have:
                todo[str(fx["match_id"])] = fx["kickoff"]
    ids = sorted(todo, key=todo.get, reverse=True)
    print(f"backfill: {len(ids)} match(es) to add, {min(len(ids), limit)} in this run")
    stored = add_matches(ids[:limit], dry)
    print(f"backfill: {stored} {'found (dry run, nothing stored)' if dry else 'stored'}")
    return stored


def fill_gaps(built, limit=GAP_LIMIT):
    """After the reports: store what's missing of the season of the teams in this run, newest
    first, so someone's new team has its context by its next matches. Never fails the run."""
    try:
        todo = {str(f["match_id"]): f["kickoff"] for c, _, _ in built for fixtures in (c.get("schedule") or {}).values()
                for f in fixtures if f["finished"]}
        if not todo:
            return
        have = set(map(str, api("/api/matches/ids")["ids"]))
        ids = sorted(todo.keys() - have, key=todo.get, reverse=True)
        if ids:
            print(f"match history: {len(ids)} missing, {add_matches(ids[:limit], False)} added")
    except Exception as e:
        print(f"warning: match history not filled: {type(e).__name__}: {redact(str(e))}")


def add_matches(ids, dry):
    """Fetch these matches and store them. Returns how many there were."""
    batch, stored = [], 0

    def flush():
        nonlocal stored
        if batch and not dry:
            store_matches(batch)
        stored += len(batch)
        batch.clear()

    for i, mid in enumerate(ids):
        if i:
            time.sleep(BACKFILL_PAUSE)
        try:
            m = from_primary(primary_match(mid), set())
            if not m["finished"]:
                continue
            batch.append(match_record(m, mid))
        except Exception as e:  # one odd match shouldn't stop the rest
            print(f"  warning: match {mid} skipped: {type(e).__name__}: {e}")
            continue
        if dry:
            r = batch[-1]
            print(f"  [dry run] {mid}: {r['home']['name']} {r['home']['score']}-{r['away']['score']} {r['away']['name']}, "
                  f"{len(r['home']['stats'])} stats, {len(r['goals'])} goals")
        if len(batch) == BATCH:
            flush()
    flush()
    return stored

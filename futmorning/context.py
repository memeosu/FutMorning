"""One line under each report on how the match fits the team's season: runs of results, runs
that ended, clean sheets, and the most or least xG in a while. Plain counting over the stored
matches (history.py); when nothing stands out there's no line.

A claim must hold for every match it covers, so the count goes back only to the first match
that isn't stored. Friendlies don't count, and a shoot-out ends any run of results."""
from html import escape

from .history import match_record
from .store import api
from .telegram import redact

FACTS = 2          # at most, per team
XG_GAMES = 8       # "most xG in N games" needs at least this many
SINCE_DAYS = 330   # the season so far, whenever the league's season starts


def is_friendly(competition):
    return "friendl" in (competition or "").lower()


def past_matches(rows, fixtures, kickoff):
    """(the team's stored matches before this one, newest first, up to the first that's
    missing; whether that reaches back to its first match)."""
    stored, out = {str(r["match_id"]): r for r in rows}, []
    played = [f for f in fixtures if f["finished"] and f["kickoff"] < kickoff and not is_friendly(f["competition"])]
    for f in sorted(played, key=lambda f: f["kickoff"], reverse=True):
        if str(f["match_id"]) not in stored:
            return out, False
        out.append(stored[str(f["match_id"])])
    return out, True


def outcome(r):
    if r["status"] == "PEN":
        return "P"
    return "W" if r["goals_for"] > r["goals_against"] else "L" if r["goals_for"] < r["goals_against"] else "D"


def facts(now, past, complete):
    """What stands out about this match (now) after the ones before it (past, newest first)."""
    def run(ok, rows=past):
        """How many of the latest matches in a row pass; 0 if that can't be known."""
        n = next((i for i, r in enumerate(rows) if not ok(r)), None)
        return n if n is not None else len(rows) if complete else 0

    def results(kinds):
        return run(lambda r: outcome(r) in kinds)

    out, o = [], outcome(now)
    wins, unbeaten, winless = results("W"), results("WD"), results("DL")
    if o == "W":
        venue = run(lambda r: outcome(r) == "W", [r for r in past if r["home"] == now["home"]])
        if unbeaten >= 9 and wins < 4:
            out.append(f"unbeaten in {unbeaten + 1} games")
        elif wins >= 2:
            out.append(f"{wins + 1} wins in a row")
        elif winless >= 3:
            out.append(f"first win in {winless + 1} games")
        elif unbeaten >= 4:
            out.append(f"unbeaten in {unbeaten + 1} games")
        elif venue >= 3:
            out.append(f"{venue + 1} {'home' if now['home'] else 'away'} wins in a row")
    elif o == "L":
        if results("L") >= 1:
            out.append(f"{results('L') + 1} defeats in a row")
        elif unbeaten >= 4:
            out.append(f"first defeat in {unbeaten + 1} games")
        elif winless >= 2:
            out.append(f"no win in {winless + 1} games")
    elif o == "D":
        if wins >= 3:
            out.append(f"a run of {wins} wins ends")
        elif winless >= 2:
            out.append(f"no win in {winless + 1} games")
        elif unbeaten >= 4:
            out.append(f"unbeaten in {unbeaten + 1} games")

    records = []
    for key, what in (("xg", "xG"), ("opponent_xg", "xG allowed")):
        v = now.get(key)
        if v is None:
            continue
        for word, beaten in (("most", lambda x: x < v), ("least", lambda x: x > v)):
            n = 0
            for r in past:  # a match without xG could have been higher: stop there
                if r.get(key) is None or not beaten(r[key]):
                    break
                n += 1
            if n + 1 >= XG_GAMES:
                records.append((n + 1, f"{word} {what} in {n + 1} games ({v:.2f})"))
    out += [text for _, text in sorted(records, key=lambda x: -x[0])[:1]]

    if now["goals_against"] == 0 and (n := run(lambda r: r["goals_against"] == 0)) >= 2:
        out.append(f"{n + 1} clean sheets in a row")
    if now["goals_for"] == 0 and (n := run(lambda r: r["goals_for"] == 0)) >= 1:
        out.append(f"{n + 1} games without scoring")
    return out[:FACTS]


def as_rows(record):
    """A match_record as the Worker's rows, by team id."""
    rows = {}
    for us, them in (("home", "away"), ("away", "home")):
        a, b = record[us], record[them]
        rows[a["id"]] = {"match_id": record["match_id"], "status": record["status"], "home": int(us == "home"),
                         "goals_for": a["score"], "goals_against": b["score"],
                         "xg": a["stats"].get("xg"), "opponent_xg": b["stats"].get("xg")}
    return rows


def add_context(built):
    """Put {team id: line} on each built match, for the teams people follow. Never stops the reports."""
    todo = [(c, b["m"]) for c, _, b in built if b["m"].get("raw") and c.get("match_id") and c.get("schedule")
            and not is_friendly(b["m"].get("league"))]
    ids = sorted({f for c, _ in todo for f in c["schedule"]})
    if not ids:
        return
    try:
        since = int(min(c["kickoff"] for c, _ in todo).timestamp() - SINCE_DAYS * 86400) * 1000
        rows = {}
        for i in range(0, len(ids), 20):
            for r in api(f"/api/matches/teams?ids={','.join(map(str, ids[i:i + 20]))}&since={since}")["matches"]:
                rows.setdefault(r["team_id"], []).append(r)
        for c, m in todo:
            for fid, now in as_rows(match_record(m, c["match_id"])).items():
                if fid in c["schedule"]:
                    past, complete = past_matches(rows.get(fid, []), c["schedule"][fid], c["kickoff"])
                    found = facts(now, past, complete)
                    if found:
                        m.setdefault("context", {})[fid] = " · ".join(found)
    except Exception as e:  # an older Worker, most likely
        print(f"warning: no season context: {type(e).__name__}: {redact(str(e))}")


def context_lines(m):
    """The lines for the teams this reader follows; they're only told whose it is if it's both."""
    if not m.get("context") or not m.get("raw"):
        return []
    sides = [(s, t["id"]) for s, t in zip(("home", "away"), m["raw"]["header"]["teams"]) if m[s]["followed"]]
    lines = [(m.get(f"short_{s}") or m[s]["name"], m["context"][i]) for s, i in sides if i in m["context"]]
    return [f"📈 {escape(name)}: {text}" if len(sides) > 1 else f"📈 {text[0].upper()}{text[1:]}" for name, text in lines]

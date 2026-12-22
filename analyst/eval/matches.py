"""Chooses the eval's matches and fetches them.

    python analyst/eval/matches.py choose   # writes matches.json (match ids and the side to read from)
    python analyst/eval/matches.py          # fetches what matches.json lists into cache/ (not committed)

The matches are the latest finished ones of each team below, one team at a time in turn, so no
league dominates. The first DEV of them are for trying changes on; results come from the rest.
"""
import json
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parents[1])]  # the bot's own code builds the payloads, as in a real run

from futmorning.analysis import match_payload  # noqa: E402
from futmorning.primary import from_primary, primary_fixtures, primary_match  # noqa: E402

MATCHES, CACHE = HERE / "matches.json", HERE / "cache"
TEAMS = {8633: "Real Madrid", 9825: "Arsenal", 9823: "Bayern München", 8636: "Inter", 9847: "Paris Saint-Germain",
         9772: "Benfica", 8593: "Ajax", 8637: "Galatasaray", 8634: "Barcelona", 8650: "Liverpool",
         9789: "Borussia Dortmund", 9885: "Juventus", 9925: "Celtic", 8456: "Manchester City"}
PER_TEAM, TEST, DEV = 7, 64, 8
PAUSE = 1.0  # seconds between requests


def choose():
    lists = []
    for team_id, name in TEAMS.items():
        done = [f for f in primary_fixtures({"team_id": team_id, "name": name}) if f["finished"]]
        lists.append([{"id": str(f["match_id"]), "focus": team_id} for f in sorted(done, key=lambda f: f["kickoff"])[-PER_TEAM:][::-1]])
        time.sleep(PAUSE)
    seen, out = set(), []
    for i in range(PER_TEAM):
        for team in lists:
            if i < len(team) and team[i]["id"] not in seen:
                seen.add(team[i]["id"])
                out.append(team[i])
    out = out[: TEST + DEV]
    for n, row in enumerate(out):
        row["split"] = "dev" if n < DEV else "test"
    MATCHES.write_text("[\n" + ",\n".join(" " + json.dumps(r) for r in out) + "\n]\n", encoding="utf-8")
    print(f"{len(out)} matches in {MATCHES.name}")


def load(split):
    return [(r, CACHE / f"{r['id']}.json") for r in json.loads(MATCHES.read_text(encoding="utf-8")) if r["split"] == split]


def fetch():
    CACHE.mkdir(exist_ok=True)
    for split in ("dev", "test"):
        for row, path in load(split):
            if path.exists():
                continue
            m = from_primary(primary_match(row["id"]), {row["focus"]})
            path.write_text(json.dumps(match_payload(m, row["focus"], row["id"]), ensure_ascii=False), encoding="utf-8")
            print(row["id"], m["home"]["name"], m["home"]["score"], m["away"]["score"], m["away"]["name"], m["league"], flush=True)
            time.sleep(PAUSE)


if __name__ == "__main__":
    choose() if "choose" in sys.argv else fetch()

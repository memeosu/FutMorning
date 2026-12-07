"""Finding the matches of every followed team, across FotMob and ESPN."""
from datetime import timedelta

from .config import SAME_MATCH
from .espn import espn_fixtures
from .fotmob import fotmob_fixtures, next_fixture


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

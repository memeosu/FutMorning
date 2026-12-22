"""The /next and /table pictures.

The Worker can't draw (Cloudflare's free plan allows ~10 ms per request), so
this run draws each person's week and league tables and stores them in the
Worker; /next and /table send them instantly and fall back to text.
Each picture is stored with a fingerprint of the data it shows (the Worker computes the
same one from live primary source data and never sends a picture whose fingerprint differs)."""
import base64
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .primary import primary_team
from .privacy import chat_code
from .schedule import has_window, in_window
from .store import api
from .util import parse_time, short_team, val


def team_data(fid, cache):
    if fid not in cache:
        cache[fid] = primary_team(fid)
    return cache[fid]


def league_tables(data):
    """[(key, name, league_id, rows, legend)] for each table in a primary source team page."""
    out = []
    for entry in data.get("table") or []:
        d = entry.get("data") or {}
        subs = [(d.get("leagueName"), d.get("table"))] if d.get("table") else \
            [(f"{d.get('leagueName')} · {x.get('leagueName')}", x.get("table")) for x in d.get("tables") or []]
        for i, (name, table) in enumerate(subs):
            rows = (table or {}).get("all") or []
            if rows:
                out.append((f"{d.get('leagueId')}" + (f"-{i}" if len(subs) > 1 else ""), name, d.get("leagueId"),
                            rows, d.get("legend") or []))
    return out


def week_days(u, cache, cfg, now):
    tz, seen, rows = u["zone"], set(), []
    for t in u["teams"]:
        try:
            data = team_data(t["team_id"], cache)
        except Exception as e:
            print(f"  warning: the primary source team {t['name']} failed: {e}")
            continue
        for fx in data.get("fixtures", {}).get("allFixtures", {}).get("fixtures", []):
            st = fx.get("status") or {}
            if st.get("finished") or st.get("cancelled") or not st.get("utcTime") or fx["id"] in seen:
                continue
            ko = parse_time(st["utcTime"])
            if not (now - timedelta(hours=2) <= ko <= now + timedelta(days=7)):
                continue
            seen.add(fx["id"])
            tour = fx.get("tournament") or {}
            rows.append({"kickoff": ko, "time": "TBC" if st.get("matchTimeTbd") or st.get("matchDateTbd")
                         else ko.astimezone(tz).strftime("%H:%M"),
                         "home": {"name": short_team(fx["home"]["name"], cfg), "id": fx["home"].get("id")},
                         "away": {"name": short_team(fx["away"]["name"], cfg), "id": fx["away"].get("id")},
                         "league": tour.get("name", ""), "league_id": tour.get("leagueId"),
                         "morning": in_window(u, ko) if has_window(u) else None})
    rows.sort(key=lambda r: r["kickoff"])
    days, today = {}, now.astimezone(tz).date()
    for r in rows[:14]:
        d = r["kickoff"].astimezone(tz).date()
        label = "Today" if d == today else "Tomorrow" if d == today + timedelta(days=1) else d.strftime("%a %d %b")
        days.setdefault(d, {"label": label, "rows": []})["rows"].append(r)
    return list(days.values())


def next_sig(u, cache, now):
    """What /next shows: the user's local date and the next 14 matches of the coming week.
    Must match nextSig() in the Worker."""
    items = {}
    for t in u["teams"]:
        for fx in team_data(t["team_id"], cache).get("fixtures", {}).get("allFixtures", {}).get("fixtures", []):
            st = fx.get("status") or {}
            if st.get("finished") or st.get("cancelled") or not st.get("utcTime"):
                continue
            ko = parse_time(st["utcTime"])
            if now - timedelta(hours=2) <= ko <= now + timedelta(days=7):
                tbc = "?" if st.get("matchTimeTbd") or st.get("matchDateTbd") else ""
                items[str(fx["id"])] = (ko, st["utcTime"] + tbc)
    rows = sorted(items.items(), key=lambda kv: (kv[1][0], kv[0]))[:14]
    return now.astimezone(u["zone"]).strftime("%Y-%m-%d") + "|" + ",".join(f"{i}@{v[1]}" for i, v in rows)


def table_sig(key, rows):
    """What a table picture shows: each club's games and points, in order. Must match tableSig()."""
    return key + "#3|" + ",".join(f"{val(r.get('id'))}:{val(r.get('played'))}:{val(r.get('pts'))}" for r in rows)


COMPETITION_GRACE = timedelta(days=14)  # a competition stays this long after a team's last match in it


def team_tables(data, fid, now):
    """[(key, name, league_id, rows, legend)] this club is in: its first (own) table always,
    then the other competitions only while they're ongoing for it (a match still to play,
    or one played in the last two weeks). Must match teamTables() in the Worker."""
    mine = [x for x in league_tables(data) if any(r.get("id") == fid for r in x[3])]
    fixtures = data.get("fixtures", {}).get("allFixtures", {}).get("fixtures", [])

    def ongoing(league_id):
        for f in fixtures:
            st = f.get("status") or {}
            if str((f.get("tournament") or {}).get("leagueId")) != str(league_id) or st.get("cancelled"):
                continue
            if not st.get("finished") or (st.get("utcTime") and now - parse_time(st["utcTime"]) < COMPETITION_GRACE):
                return True
        return False

    return [x for i, x in enumerate(mine) if i == 0 or ongoing(x[2])]


def user_tables(u, cache):
    """The user's tables: each club's own league first (in team order), then the other competitions."""
    now = datetime.now(timezone.utc)
    found, done, out = [], set(), []
    for t in u["teams"]:
        found.append(team_tables(team_data(t["team_id"], cache), t["team_id"], now))
    for key, name, league_id, rows, legend in [ts[0] for ts in found if ts] + [x for ts in found for x in ts[1:]]:
        if key not in done:
            done.add(key)
            out.append((key, name, league_id, rows, legend))
    return out


def user_pictures(u, cache, cfg, now):
    """[(key, title, fingerprint, draw)] for this user; draw() makes the PNG. Raises if any of
    their teams' data is missing, so a half-empty picture never replaces a good one."""
    from futmorning import render
    missing = []
    for t in u["teams"]:
        try:
            team_data(t["team_id"], cache)
        except Exception as e:
            missing.append(f"{t['name']} ({e})")
    if missing:
        raise RuntimeError("no primary source data for " + ", ".join(missing) + "; keeping the current pictures")
    city = u["tz"].split("/")[-1].replace("_", " ")
    out = [(f"next:{u['chat_id']}", "Coming up", next_sig(u, cache, now), lambda: render.week_image(
        "Coming up", f"Next 7 days · {city} time", week_days(u, cache, cfg, now),
        f"Time window: kickoffs {u['window_start']}–{u['window_end']}, sent by {u['window_end']}" if has_window(u)
        else "Every match: the card and highlights as soon as it's over"))]
    mine = {t["team_id"] for t in u["teams"]}
    for key, name, league_id, rows, legend in user_tables(u, cache):
        out.append((f"table:{u['chat_id']}:{key}", name, table_sig(key, rows),
                    lambda name=name, league_id=league_id, rows=rows, legend=legend:
                    render.table_image(name, league_id, rows, legend, mine)))
    return out


def refresh_images(users, cfg, dry):
    """Redraw every picture whose data changed since it was drawn (or that's missing)."""
    try:
        have = {} if dry else api("/api/images")["images"]
    except Exception as e:  # an older Worker without images: nothing to do
        print(f"warning: couldn't list images: {e}")
        return
    now = datetime.now(timezone.utc)
    cache = {}
    for u in users:
        if not u["teams"]:
            continue
        try:
            pictures = user_pictures(u, cache, cfg, now)
        except Exception as e:
            print(f"  warning: pictures for {u['chat_id']}: {type(e).__name__}: {e}")
            continue
        drawn = 0
        for pos, (key, title, sig, draw) in enumerate(pictures):
            old = have.get(key)
            if not dry and isinstance(old, dict) and old.get("sig") == sig and old.get("pos") == pos:
                continue  # still shows exactly the current data
            png = draw()
            drawn += 1
            if dry:
                Path("preview").mkdir(exist_ok=True)
                path = Path("preview") / (key.replace(u["chat_id"], chat_code(u["chat_id"])).replace(":", "-") + ".png")
                path.write_bytes(png)
                print(f"[dry run] picture {key}: {path} ({len(png) // 1024} KB) sig {sig[:60]}")
                continue
            try:
                api("/api/images", {"key": key, "title": title, "pos": pos, "sig": sig,
                                    "png": base64.b64encode(png).decode("ascii")})
            except Exception as e:
                print(f"  warning: couldn't store picture {key}: {e}")
        print(f"pictures -> {u['chat_id']}: {drawn} redrawn, {len(pictures) - drawn} unchanged")

"""Small, hand-written stand-ins for the primary and backup sources and YouTube data.

Only the fields the bot reads are filled in. They follow the shapes the live
services return, so a test failing here after a code change means the code now
reads the data differently.
"""
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

FIXTURES = Path(__file__).parent / "fixtures"

REAL, BARCA = 8633, 8634


def load(name):
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


def player(pid, name, rating, x, y, shirt, events=(), subs=(), first="", last=""):
    return {"id": pid, "name": name, "firstName": first, "lastName": last, "shirtNumber": shirt,
            "verticalLayout": {"x": x, "y": y},
            "performance": {"rating": rating, "events": [{"type": e} for e in events],
                            "substitutionEvents": list(subs)}}


def lineup_side(team_id, name, offset):
    # a 4-3-3: goalkeeper, four defenders, three midfielders, three forwards
    rows = [(0.0, [0.5]), (0.25, [0.1, 0.37, 0.63, 0.9]), (0.55, [0.2, 0.5, 0.8]), (0.85, [0.15, 0.5, 0.85])]
    starters, n = [], 1
    for y, xs in rows:
        for x in xs:
            starters.append(player(offset + n, f"{name} Player {n}", f"{6 + n % 4}.{n % 10}", x, y, n,
                                   events=["goal"] if n == 10 else ()))
            n += 1
    subs = [player(offset + 50, f"{name} Sub", "6.5", 0.5, 0.5, 20, subs=[{"type": "subIn", "time": 70}])]
    return {"id": team_id, "name": name, "formation": "4-3-3", "rating": 7.0,
            "starters": starters, "subs": subs}


def primary_match(finished=True, pens=None, extra_time=False):
    """Real Madrid 2-1 Barcelona with an own goal, a penalty, a red card and a VAR check."""
    events = [
        {"type": "Goal", "time": 12, "nameStr": "Vinícius Júnior", "isHome": True, "newScore": [1, 0],
         "assistInput": "Jude Bellingham"},
        {"type": "Goal", "time": 45, "overloadTime": 2, "nameStr": "Ronald Araújo", "isHome": True,
         "newScore": [2, 0], "ownGoal": True},
        {"type": "Card", "time": 60, "nameStr": "Gavi", "isHome": False, "card": "Red"},
        {"type": "Card", "time": 70, "nameStr": "Fede Valverde", "isHome": True, "card": "YellowRed"},
        {"type": "VAR", "time": 75, "nameStr": "Lamine Yamal", "isHome": False,
         "VAR": {"decision": {"value": ["Penalty confirmed"]}}},
        {"type": "Goal", "time": 77, "nameStr": "Robert Lewandowski", "isHome": False, "newScore": [2, 1],
         "goalDescription": "Penalty"},
        {"type": "MissedPenalty", "time": 88, "nameStr": "Kylian Mbappé", "isHome": True},
    ]
    if pens:
        events.append({"isPenaltyShootoutEvent": True, "penShootoutScore": list(pens)})
    stats = [{"stats": [
        {"key": "BallPossesion", "stats": [55, 45]},
        {"key": "expected_goals", "stats": ["1.84", "0.92"]},
        {"key": "total_shots", "stats": [14, 9]},
        {"key": "ShotsOnTarget", "stats": [6, 3]},
        {"key": "big_chance", "stats": [3, 1]},
        {"key": "accurate_passes", "stats": ["480 (88%)", "402 (85%)"]},
        {"key": "corners", "stats": [5, 2]},
        {"key": "fouls", "stats": [11, 15]},
        {"key": "yellow_cards", "stats": [2, 4]},
        {"key": "red_cards", "stats": [1, 1]},
    ]}]
    status = {"finished": finished, "cancelled": False,
              "reason": {"short": "AET" if extra_time else "FT", "long": "After extra time" if extra_time else "Full-Time"}}
    return {
        "general": {"matchTimeUTCDate": "2026-11-29T20:00:00.000Z", "leagueName": "LaLiga", "leagueRoundName": "14",
                    "parentLeagueId": 87, "leagueId": 87,
                    "teamColors": {"darkMode": {"home": "#ffffff", "away": "#a50044"}}},
        "header": {"status": status,
                   "teams": [{"id": REAL, "name": "Real Madrid", "score": 2},
                             {"id": BARCA, "name": "Barcelona", "score": 1}]},
        "content": {
            "matchFacts": {"events": {"events": events},
                           "playerOfTheMatch": {"id": 101, "name": {"fullName": "Vinícius Júnior"},
                                                "rating": {"num": "8.9"}, "teamId": REAL}},
            "stats": {"Periods": {"All": {"stats": stats}}},
            "playerStats": {
                "1": {"name": "Vinícius Júnior", "teamId": REAL, "stats": [{"stats": {"Player rating": {"stat": {"value": 8.9}}}}]},
                "2": {"name": "Jude Bellingham", "teamId": REAL, "stats": [{"stats": {"Player rating": {"stat": {"value": 7.6}}}}]},
                "3": {"name": "Lamine Yamal", "teamId": BARCA, "stats": [{"stats": {"Player rating": {"stat": {"value": 7.9}}}}]},
                "4": {"name": "Gavi", "teamId": BARCA, "stats": [{"stats": {"Player rating": {"stat": {"value": 4.8}}}}]},
                "5": {"name": "Pedri", "teamId": BARCA, "stats": [{"stats": {"Player rating": {"stat": {"value": 7.0}}}}]},
                "6": {"name": "Raphinha", "teamId": BARCA, "stats": [{"stats": {"Player rating": {"stat": {"value": 6.4}}}}]},
                "7": {"name": "No rating", "teamId": BARCA, "stats": []},
            },
            "lineup": {"homeTeam": lineup_side(REAL, "Real Madrid", 100),
                       "awayTeam": lineup_side(BARCA, "Barcelona", 200)},
        },
    }


def backup_summary(own_goal_credited_to_scorer_team=False):
    """Real Madrid 2-1 Barcelona as the backup source has it. It credits own goals to either
    team depending on the feed; the bot replays both ways to match the score."""
    og_team = "86" if not own_goal_credited_to_scorer_team else "83"
    return {
        "header": {"league": {"name": "Spanish LALIGA"}, "competitions": [{
            "date": "2026-11-29T20:00Z",
            "status": {"type": {"name": "STATUS_FULL_TIME", "completed": True}},
            "competitors": [
                {"homeAway": "home", "score": "2", "team": {"id": "86", "displayName": "Real Madrid"}},
                {"homeAway": "away", "score": "1", "team": {"id": "83", "displayName": "Barcelona"}},
            ]}]},
        "keyEvents": [
            {"type": {"text": "Goal"}, "scoringPlay": True, "clock": {"displayValue": "12'"}, "team": {"id": "86"},
             "participants": [{"athlete": {"displayName": "Vinícius Júnior"}}, {"athlete": {"displayName": "Jude Bellingham"}}]},
            {"type": {"text": "Own Goal"}, "scoringPlay": True, "clock": {"displayValue": "45'+2'"}, "team": {"id": og_team},
             "participants": [{"athlete": {"displayName": "Ronald Araújo"}}]},
            {"type": {"text": "Red Card"}, "clock": {"displayValue": "60'"}, "team": {"id": "83"},
             "participants": [{"athlete": {"displayName": "Gavi"}}]},
            {"type": {"text": "Penalty - Scored"}, "scoringPlay": True, "clock": {"displayValue": "77'"}, "team": {"id": "83"},
             "participants": [{"athlete": {"displayName": "Robert Lewandowski"}}]},
            {"type": {"text": "Penalty - Missed"}, "clock": {"displayValue": "88'"}, "team": {"id": "86"},
             "participants": [{"athlete": {"displayName": "Kylian Mbappé"}}]},
        ],
        "boxscore": {"teams": [
            {"team": {"id": "86"}, "statistics": [{"name": "possessionPct", "displayValue": "55"},
                                                  {"name": "totalShots", "displayValue": "14"},
                                                  {"name": "accuratePasses", "displayValue": "480"},
                                                  {"name": "passPct", "displayValue": "0.88"}]},
            {"team": {"id": "83"}, "statistics": [{"name": "possessionPct", "displayValue": "45"},
                                                  {"name": "totalShots", "displayValue": "9"},
                                                  {"name": "accuratePasses", "displayValue": "402"},
                                                  {"name": "passPct", "displayValue": "0.85"}]},
        ]},
    }


def youtube_feed(entries):
    """entries: [(title, video_id, published datetime)] newest first, as YouTube sends them."""
    items = "".join(
        f"<entry><yt:videoId>{vid}</yt:videoId><title>{title}</title>"
        f"<published>{published.isoformat()}</published></entry>"
        for title, vid, published in entries)
    return ('<?xml version="1.0" encoding="UTF-8"?>'
            '<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom">'
            f"{items}</feed>")


def youtube_results_page(videos):
    """A YouTube results page. videos: dicts with title, id, owner, owner_id, verified, age, length."""
    renderers = [{"videoRenderer": {
        "videoId": v["id"],
        "title": {"runs": [{"text": v["title"]}]},
        "ownerText": {"runs": [{"text": v["owner"], "navigationEndpoint": {"browseEndpoint": {"browseId": v["owner_id"]}}}]},
        "ownerBadges": [{"metadataBadgeRenderer": {"style": "BADGE_STYLE_TYPE_VERIFIED"}}] if v.get("verified", True) else [],
        "publishedTimeText": {"simpleText": v.get("age", "2 hours ago")},
        "lengthText": {"simpleText": v.get("length", "8:12")},
    }} for v in videos]
    data = {"contents": {"sectionListRenderer": {"contents": [{"itemSectionRenderer": {"contents": renderers}}]}}}
    return f"<html><script>var ytInitialData = {json.dumps(data)};</script></html>"


def at(s):
    return datetime.fromisoformat(s).astimezone(timezone.utc)


def user(chat="1", tz="Asia/Singapore", start="01:00", end="08:00", teams=((REAL, "Real Madrid"),), window_on=False):
    from zoneinfo import ZoneInfo
    ts = [{"name": n, "team_id": f, "backup_team_id": None, "youtube": []} for f, n in teams]
    return {"chat_id": chat, "name": "", "tz": tz, "zone": ZoneInfo(tz), "window_start": start, "window_end": end, "window_on": window_on,
            "teams": ts, "ids": {t["team_id"] for t in ts}}


__all__ = ["FIXTURES", "REAL", "BARCA", "load", "primary_match", "backup_summary", "youtube_feed",
           "youtube_results_page", "at", "user", "timedelta"]

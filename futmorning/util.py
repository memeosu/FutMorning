"""Small helpers: times, numbers, names."""
import re
import unicodedata
from datetime import datetime, timezone


def parse_time(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00")).astimezone(timezone.utc)


def minute_str(elapsed, extra=None):
    return f"{elapsed}+{extra}'" if extra else f"{elapsed}'"


def to_float(v):
    try:
        return float(str(v).rstrip("%"))
    except (TypeError, ValueError):
        return None


def new_match(**kw):
    m = {"finished": False, "status": "FT", "pens": None, "league": "", "round": "",
         "timeline": [], "stats": [], "ratings": [], "motm": None, "fotmob_league": None}
    m.update(kw)
    return m


SHORT_NAMES = {
    "Manchester United": "Man Utd", "Manchester City": "Man City", "Paris Saint-Germain": "PSG",
    "Bayern München": "Bayern", "Tottenham Hotspur": "Spurs", "Borussia Dortmund": "Dortmund",
    "Wolverhampton Wanderers": "Wolves", "Brighton & Hove Albion": "Brighton",
    "Atletico Madrid": "Atlético", "Atlético Madrid": "Atlético", "Internazionale": "Inter",
}


def short_team(name, cfg=None):
    custom = (cfg or {}).get("short_names", {})
    if name in custom or name in SHORT_NAMES:
        return custom.get(name) or SHORT_NAMES[name]
    words = name.split()
    if len(words) > 1 and words[0] == "Deportivo" and len(words[1]) > 3:
        words = words[1:]
    words = [w for w in words if w not in ("FC", "CF", "AFC", "SC", "SSC", "AC", "SD", "UD", "CD", "RCD", "KV")] or words
    return " ".join(words)


ARABIC_FOLD = str.maketrans("أإآى", "اايي")


def norm(s):
    s = unicodedata.normalize("NFKD", s)
    s = "".join(c for c in s if not unicodedata.combining(c))
    s = s.translate(ARABIC_FOLD)  # Arabic channels write club names too: أ إ آ -> ا, ى -> ي
    return re.sub(r"[^a-z0-9\u0621-\u064a ]", " ", s.lower())


def val(v):
    return "" if v is None else str(v)

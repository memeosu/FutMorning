"""Every picture can be drawn from the data (photos and logos replaced by placeholders)."""
import io
from zoneinfo import ZoneInfo

import pytest
from PIL import Image

import bot
from factories import REAL, load, user
from futmorning import render


@pytest.fixture(autouse=True)
def offline(patch):
    patch("fetch_image", lambda url: None)  # no network: every photo falls back to its placeholder


def png_size(data):
    img = Image.open(io.BytesIO(data))
    assert img.format == "PNG"
    return img.size


def test_match_card_and_lineups():
    from factories import primary_match
    raw = primary_match()
    m = bot.from_primary(raw, {REAL})
    m["short_home"], m["short_away"] = "Real Madrid", "Barcelona"
    out = render.render_all(m, raw, ZoneInfo("Asia/Singapore"))
    assert [name for name, _ in out] == ["match.png", "lineups.png"]
    for _, png in out:
        w, h = png_size(png)
        assert w >= 1080 and h > 500


def test_week_and_table_pictures(cfg):
    from datetime import datetime, timezone
    now = datetime(2026, 12, 7, 12, tzinfo=timezone.utc)
    team = load("primary_team_8633.json")
    for u in (user(), user(window_on=True)):
        pics = bot.user_pictures(u, {8633: team}, cfg, now)
        assert [key for key, *_ in pics] == ["next:1", "table:1:87", "table:1:42-0"]
        for _, _, _, draw in pics:
            png_size(draw())


def test_digest_picture():
    groups = [{"league": "LaLiga", "league_id": 87, "rows": [
        {"home": {"name": "Real Madrid", "id": 8633, "score": 2}, "away": {"name": "Barcelona", "id": 8634, "score": 1},
         "color": (255, 255, 255), "result": "W", "note": "04:00", "motm": "Player of the match: Vinícius 8.9"}]}]
    png_size(render.digest_image("Latest results", "Mon 30 Nov · 1 matches", groups))

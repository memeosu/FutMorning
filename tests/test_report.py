"""The text report, captions and Telegram message splitting."""
from zoneinfo import ZoneInfo

import bot
from factories import BARCA, REAL, backup_summary, primary_match

SG = ZoneInfo("Asia/Singapore")


def test_build_report_primary():
    text = bot.build_report(bot.from_primary(primary_match(), {REAL}), SG)
    assert text.startswith("✅ <b>Real Madrid 2–1 Barcelona</b>\nLaLiga · Round 14\nMon 30 Nov, 04:00 (Singapore time)")
    assert "<b>Timeline</b>" in text and "<b>Team stats</b>" in text
    assert "🏆 Player of the match: <b>Vinícius Júnior</b> 8.9" in text
    assert "<b>Barcelona</b> (top 3)" in text  # the other side: top 3 only


def test_build_report_loss_and_backup_note():
    m = bot.from_backup(backup_summary(), {"83"})
    text = bot.build_report(m, SG)
    assert text.startswith("❌")
    assert "no ratings or xG" in text


def test_result_emoji():
    m = bot.from_primary(primary_match(), {REAL})
    assert bot.result_emoji(m) == "✅"
    assert bot.result_emoji(bot.from_primary(primary_match(), {BARCA})) == "❌"
    assert bot.result_emoji(bot.from_primary(primary_match(), {REAL, BARCA})) == "⚽"  # both followed
    level = bot.new_match(status="PEN", pens=(3, 5), home={"name": "A", "score": 1, "followed": True},
                          away={"name": "B", "score": 1, "followed": False})
    assert bot.result_emoji(level) == "❌"  # lost on penalties


def test_report_caption():
    m = bot.from_primary(primary_match(), {REAL})
    cap = bot.report_caption(m, SG)
    first, _, rest = cap.partition("\n")
    assert first == "✅ <b>Real Madrid 2–1 Barcelona</b> · ⭐ Júnior 8.9"
    assert "<blockquote expandable>" in rest
    assert "⚽ 12' Vinícius Júnior, 45+2' Ronald Araújo (OG), 77' Robert Lewandowski (pen)" in rest
    assert "🟥 60' Gavi, 70' Fede Valverde" in rest
    assert len(cap) <= 1000


def test_next_text():
    m = bot.from_primary(primary_match(), {REAL})
    m["next"] = {"kickoff": bot.parse_time("2026-12-02T20:00:00Z"), "we_home": False,
                 "opponent": "Juventus FC", "competition": "Champions League"}
    assert bot.next_text(m, SG) == "📅 Next: Juventus (A) · Thu 03 Dec, 04:00 · Champions League"


def test_short_team():
    assert bot.short_team("Manchester United") == "Man Utd"
    assert bot.short_team("Girona FC") == "Girona"
    assert bot.short_team("Deportivo Alavés") == "Alavés"
    assert bot.short_team("FC") == "FC"
    assert bot.short_team("Girona FC", {"short_names": {"Girona FC": "GIR"}}) == "GIR"


def test_split_message_keeps_blocks():
    pre = "<pre>" + "\n".join("x" * 50 for _ in range(10)) + "</pre>"
    text = "\n\n".join(["a" * 100, pre, "b" * 100])
    chunks = bot.split_message(text, limit=600)
    assert all(len(c) <= 600 for c in chunks)
    assert any(pre in c for c in chunks)  # never cut inside the stats table
    assert "\n\n".join(chunks) == text


def test_split_message_long_block():
    block = "\n".join(f"line {i}" for i in range(300))
    chunks = bot.split_message(block, limit=500)
    assert all(len(c) <= 500 for c in chunks) and "\n".join(chunks) == block

"""bot.py is the entry point and what the private video sources module is handed in
sources.setup(); it must keep every name it had before the code was split up."""
import bot
from factories import load


def test_bot_keeps_every_name():
    missing = [n for n in load("bot_names.json") if not hasattr(bot, n)]
    assert missing == []


FAKE_SOURCES = '''
seen = []
def setup(bot):
    seen.append((bot.http.__name__, bot.parse_time.__name__, bot.TG_VIDEO_LIMIT))
    def find_youtube(m, teams, cfg):
        return None
    find_youtube.patched = True
    bot.find_youtube = find_youtube
'''


def test_video_sources_get_the_bot_module(tmp_path):
    """sources.setup() gets bot.py's module, and a function it replaces there
    is what the bot then calls."""
    import os
    import subprocess
    import sys
    from pathlib import Path
    (tmp_path / "sources.py").write_text(FAKE_SOURCES)
    check = ("import bot, futmorning.delivery as d, futmorning.highlights as h; "
             "print(bot.sources.seen, getattr(d.find_youtube, 'patched', False), getattr(h.find_youtube, 'patched', False))")
    out = subprocess.run([sys.executable, "-c", check], cwd=Path(bot.__file__).parent, capture_output=True, text=True,
                         env={**os.environ, "PYTHONPATH": str(tmp_path)}, check=True).stdout.strip()
    assert out == "[('http', 'parse_time', 51380224)] True True"


def test_entry_point_runs(tmp_path):
    """python bot.py starts, and stops with a clear error without the Worker set up."""
    import os
    import subprocess
    import sys
    from pathlib import Path
    env = {k: v for k, v in os.environ.items() if k not in ("BOT_API_URL", "TELEGRAM_BOT_TOKEN")}
    r = subprocess.run([sys.executable, "bot.py", "--dry-run"], cwd=Path(bot.__file__).parent, capture_output=True,
                       text=True, env=env)
    assert r.returncode == 0  # as before: the error goes to stderr and the owner's chat, and the run ends green
    assert "BOT_API_URL isn't set" in r.stderr

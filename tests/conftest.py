import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT), str(ROOT / "tests")]

import bot  # noqa: E402  (after the path is set)
from futmorning import render  # noqa: E402,F401  (imported lazily by the bot; patched here)


@pytest.fixture
def patch(monkeypatch):
    """Replace a name in bot.py and in every futmorning module that has it, since
    the code calls functions through the module it imported them into."""
    def apply(name, value):
        mods = [bot] + [m for n, m in sorted(sys.modules.items()) if n.startswith("futmorning") and m]
        hit = False
        for m in mods:
            if hasattr(m, name):
                monkeypatch.setattr(m, name, value)
                hit = True
        assert hit, f"nothing called {name} to patch"
    return apply


@pytest.fixture
def cfg():
    return {"all_clips": False, "aliases": {}, "short_names": {}}

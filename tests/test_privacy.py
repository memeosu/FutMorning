"""The run's logs are public: chat ids never show in them, or in the names of dry-run pictures."""
import io

import pytest

from factories import user
from futmorning import pictures, privacy, store
from futmorning.telegram import redact

CHAT = "255000222"


@pytest.fixture(autouse=True)
def known(monkeypatch):
    monkeypatch.setattr(privacy, "_known", set())
    monkeypatch.setattr(privacy, "_key", b"key")


def test_a_code_is_stable_and_depends_on_the_key(monkeypatch):
    code = privacy.chat_code(CHAT)
    assert code == privacy.chat_code(int(CHAT)) != privacy.chat_code("255000223")
    monkeypatch.setattr(privacy, "_key", b"other")
    assert privacy.chat_code(CHAT) != code


def test_known_ids_are_hidden_and_nothing_else(monkeypatch):
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "123:abc")
    privacy.hide_chats([CHAT, "1"])  # "1" would hide half the scores
    code = privacy.chat_code(CHAT)
    assert privacy.hidden(f"-> {CHAT}: 2-1, table:{CHAT}:87") == f"-> {code}: 2-1, table:{code}:87"
    assert privacy.hidden(f"match 9{CHAT}7") == f"match 9{CHAT}7"
    assert redact(f"123:abc refused {CHAT}") == f"*** refused {code}"


def test_the_stream_hides_whatever_is_printed(monkeypatch):
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "123:abc")
    privacy.hide_chats([CHAT])
    out = io.StringIO()
    print("to", CHAT, "with 123:abc", file=privacy.SafeStream(out), flush=True)
    assert out.getvalue() == f"to {privacy.chat_code(CHAT)} with ***\n"


def test_loading_the_users_hides_them(monkeypatch):
    row = {**user(CHAT), "chat_id": int(CHAT)}
    monkeypatch.setattr(store, "api", lambda path: {"users": [row]})
    store.load_users()
    assert CHAT not in privacy.hidden(f"pictures -> {CHAT}")


def test_dry_run_pictures_dont_have_the_id_in_their_name(monkeypatch, tmp_path, cfg):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(pictures, "user_pictures", lambda u, cache, cfg, now: [(f"next:{CHAT}", "Coming up", "sig", lambda: b"png")])
    pictures.refresh_images([user(CHAT)], cfg, True)
    assert [p.name for p in (tmp_path / "preview").iterdir()] == [f"next-{privacy.chat_code(CHAT)}.png"]

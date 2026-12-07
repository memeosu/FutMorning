"""Building a match once and delivering it: uploads shared by file id, nothing sent twice."""
import json

import pytest

import bot
from factories import REAL, at, fotmob_match, user


class FakeTelegram:
    def __init__(self):
        self.calls = []
        self.n = 0

    def __call__(self, method, **kw):
        data = kw.get("data") or b""
        payload = json.loads(data) if kw.get("headers", {}).get("Content-Type") == "application/json" else None
        chat = (payload or {}).get("chat_id")
        if chat is None:  # multipart upload: find the chat id field
            text = data.decode("utf-8", "replace")
            chat = text.split('name="chat_id"\r\n\r\n', 1)[1].split("\r\n", 1)[0]
        self.calls.append((method, str(chat), payload))
        self.n += 1
        msg = {"message_id": self.n, "chat": {"id": chat}, "photo": [{"file_id": f"photo{self.n}"}]}
        return {"ok": True, "result": [msg, {**msg, "message_id": self.n + 100}] if method == "sendMediaGroup" else msg}

    def to(self, chat):
        return [(m, p) for m, c, p in self.calls if c == chat]


@pytest.fixture
def telegram(patch, monkeypatch):
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "123:abc")
    tg = FakeTelegram()
    patch("tg_call", tg)
    patch("fetch_image", lambda url: None)
    patch("fotmob_match", lambda mid: fotmob_match())
    patch("find_youtube", lambda m, teams, cfg: ("Real Madrid 2-1 Barcelona | HIGHLIGHTS", "https://youtu.be/x"))
    return tg


def candidate():
    return {"key": "20261129T2000-4002", "kickoff": at("2026-11-29T20:00:00+00:00"), "fotmob_id": 4002,
            "teams": {REAL}, "team_info": [{"name": "Real Madrid", "fotmob": REAL, "espn": None, "youtube": []}],
            "next": {}}


def test_built_once_uploaded_once_never_resent(telegram, cfg, patch):
    users = [user("1"), user("2"), user("3", tz="Europe/London")]
    state, saves = {}, []
    patch("HIGHLIGHT_WAIT", bot.timedelta(days=36500))  # the fixture match is in the past
    c = candidate()

    bot.process(c, users, cfg, state, persist=lambda: saves.append(1), force=False, dry=False)

    # 1 and 2 see the same card (same zone, same side): one upload, then the photo ids
    first = [m for m, _ in telegram.to("1")]
    assert first == ["sendMediaGroup", "sendMessage"]  # album with card + lineups, then the link
    second = telegram.to("2")
    assert second[0][0] == "sendMediaGroup" and second[0][1]["media"][0]["media"] == "photo1"
    # London has its own kickoff times on the card: drawn and uploaded again
    third = telegram.to("3")
    assert third[0][1] is None  # a multipart upload, not file ids

    st = state[c["key"]]
    for chat in "123":
        assert st["chats"][chat] == {"report": True, "link": True}
    assert saves, "state is saved as it goes"

    before = len(telegram.calls)
    bot.process(c, users, cfg, state, persist=lambda: None, force=False, dry=False)
    assert len(telegram.calls) == before, "a second run sends nothing new"


def test_one_failing_chat_does_not_stop_the_others(telegram, cfg, patch):
    real_call = telegram.__call__

    def flaky(method, **kw):
        data = kw.get("data") or b""
        if b'"chat_id": "666"' in data or b'name="chat_id"\r\n\r\n666\r\n' in data:
            raise RuntimeError("HTTP 403 from https://api.telegram.org: bot was blocked by the user")
        return real_call(method, **kw)
    patch("tg_call", flaky)
    patch("HIGHLIGHT_WAIT", bot.timedelta(days=36500))
    state = {}
    bot.process(candidate(), [user("666"), user("2", tz="Europe/Madrid")], cfg, state, lambda: None, False, False)
    assert state["20261129T2000-4002"]["chats"]["2"]["report"] is True
    assert not state["20261129T2000-4002"]["chats"]["666"].get("report")


def test_unfinished_match_sends_nothing(telegram, cfg, patch):
    patch("fotmob_match", lambda mid: fotmob_match(finished=False))
    state = {}
    bot.process(candidate(), [user()], cfg, state, lambda: None, False, False)
    assert telegram.calls == [] and state == {}

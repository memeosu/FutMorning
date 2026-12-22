"""Building a match once and delivering it: uploads shared by file id, the rest queued, nothing sent twice."""
import json

import pytest

import bot
from factories import REAL, at, primary_match, user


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
    patch("primary_match", lambda mid: primary_match())
    patch("find_youtube", lambda m, teams, cfg: ("Real Madrid 2-1 Barcelona | HIGHLIGHTS", "https://youtu.be/x"))
    return tg


class FakeWorker:
    """The Worker's deliveries API, in memory: the ledger rows and the jobs put on its queue."""

    def __init__(self, queue=True):
        self.rows, self.jobs, self.has_queue = {}, [], queue
        self.analyses, self.old = [], False  # old: a Worker from before /api/analyses

    def __call__(self, path, payload=None):
        if path == "/api/deliveries/claim":
            key = (payload["match"], payload["chat"], payload["kind"], payload["item"])
            if not payload["force"] and self.rows.get(key) in ("sent", "sending", "queued"):
                return {"claimed": False, "status": self.rows[key]}
            self.rows[key] = "sending"
            return {"claimed": True}
        if path == "/api/deliveries/done":
            self.rows[(payload["match"], payload["chat"], payload["kind"], payload["item"])] = "sent" if payload["ok"] else "failed"
            return {"ok": True}
        if path == "/api/deliveries/queue":
            if not self.has_queue:
                raise RuntimeError("HTTP 404 from https://worker: not found")
            self.jobs += payload["jobs"]
            for j in payload["jobs"]:
                for st in j["steps"]:
                    self.rows[(st["match"], j["chat"], st["kind"], st["item"])] = "queued"
            return {"queued": len(payload["jobs"])}
        if path == "/api/analyses":
            if self.old:
                raise RuntimeError("HTTP 404 from https://worker: not found")
            self.analyses.append(payload)
            return {"ok": True}
        raise AssertionError(f"unexpected API call {path}")

    def status(self, chat, kind="report"):
        return self.rows.get((KEY, chat, kind, ""))


@pytest.fixture
def worker(patch):
    w = FakeWorker()
    patch("api", w)
    return w


KEY = "20261129T2000-4002"


def candidate():
    return {"key": KEY, "kickoff": at("2026-11-29T20:00:00+00:00"), "match_id": 4002,
            "teams": {REAL}, "team_info": [{"name": "Real Madrid", "team_id": REAL, "backup_team_id": None, "youtube": []}],
            "next": {}}


def run(users, cfg, state, saves=None, force=False):
    ledger = bot.Ledger.load()
    bot.process(candidate(), users, cfg, state, ledger, lambda: saves is not None and saves.append(1), force, False)
    return ledger


@pytest.fixture
def worker_with_history(worker, patch):
    patch("HIGHLIGHT_WAIT", bot.timedelta(days=36500))  # the fixture match is in the past
    orig = worker.__call__

    def call(path, payload=None):
        if path.startswith("/api/deliveries?since="):
            return {"deliveries": [{"match": k[0], "chat": k[1], "kind": k[2], "item": k[3], "status": v}
                                   for k, v in worker.rows.items()]}
        return orig(path, payload)
    patch("api", call)
    return worker


def test_uploaded_once_then_queued_and_never_resent(telegram, cfg, worker_with_history):
    w = worker_with_history
    users = [user("1"), user("2"), user("3", tz="Europe/London")]
    state, saves = {}, []
    run(users, cfg, state, saves)

    # 1 is the first to see this card: drawn and uploaded from here, then the link
    assert [m for m, _ in telegram.to("1")] == ["sendMediaGroup", "sendMessage"]
    assert telegram.to("1")[0][1] is None  # a multipart upload
    # 2 sees the same card (same zone, same side): no upload, it goes to the Worker's queue
    assert telegram.to("2") == []
    (job,) = [j for j in w.jobs if j["chat"] == "2"]
    assert [s["kind"] for s in job["steps"]] == ["report", "link"]
    album = job["steps"][0]["calls"][0]
    assert album["method"] == "sendMediaGroup" and album["body"]["media"][0]["media"] == "photo1"
    # London has its own kickoff times on the card: drawn and uploaded again, from here
    assert telegram.to("3")[0][1] is None

    assert w.status("1") == w.status("3") == "sent" and w.status("1", "link") == "sent"
    assert w.status("2") == w.status("2", "link") == "queued"
    assert saves, "file ids are saved as they come"

    before, jobs = len(telegram.calls), len(w.jobs)
    run(users, cfg, state)
    assert len(telegram.calls) == before and len(w.jobs) == jobs, "a second run sends nothing new"


def test_without_a_queue_it_sends_by_file_id(telegram, cfg, worker_with_history):
    worker_with_history.has_queue = False
    run([user("1"), user("2")], cfg, {})
    second = telegram.to("2")
    assert second[0][0] == "sendMediaGroup" and second[0][1]["media"][0]["media"] == "photo1"
    assert worker_with_history.status("2") == "sent"


def test_sent_by_another_run_is_not_sent_again(telegram, cfg, worker_with_history):
    ledger = bot.Ledger.load()  # loaded before the other run sent it
    worker_with_history.rows[(KEY, "1", "report", "")] = "sent"
    bot.process(candidate(), [user("1")], cfg, {}, ledger, lambda: None, False, False)
    assert [m for m, _ in telegram.to("1")] == ["sendMessage"]  # just the link


def test_report_request_sends_again(telegram, cfg, worker_with_history):
    run([user("1")], cfg, {})
    n = len(telegram.to("1"))
    run([user("1")], cfg, {}, force=True)  # /report
    assert len(telegram.to("1")) == 2 * n


def test_one_failing_chat_does_not_stop_the_others(telegram, cfg, patch, worker_with_history):
    real_call = telegram.__call__

    def flaky(method, **kw):
        data = kw.get("data") or b""
        if b'"chat_id": "666"' in data or b'name="chat_id"\r\n\r\n666\r\n' in data:
            raise RuntimeError("HTTP 403 from https://api.telegram.org: bot was blocked by the user")
        return real_call(method, **kw)
    patch("tg_call", flaky)
    w = worker_with_history
    run([user("666"), user("2", tz="Europe/Madrid")], cfg, {})
    assert w.status("2") == "sent"
    assert w.status("666") == "failed"  # tried again next run
    assert w.status("666", "link") is None


def test_unfinished_match_sends_nothing(telegram, cfg, patch, worker):
    patch("primary_match", lambda mid: primary_match(finished=False))
    state = {}
    bot.process(candidate(), [user()], cfg, state, bot.Ledger(offline=True), lambda: None, False, False)
    assert telegram.calls == [] and state == {} and worker.rows == {}


def test_an_uploaded_video_is_queued_by_file_id(telegram, cfg, worker_with_history, monkeypatch):
    from futmorning import videosrc
    v = {"url": "https://v/1", "title": "Real Madrid 2-1 Barcelona highlights", "duration": 300}

    class Sources:
        @staticmethod
        def videos(m, summary, cfg, force):
            return [v], False
    monkeypatch.setattr(videosrc, "sources", Sources)
    state = {KEY: {"kickoff": "2026-11-29T20:00:00+00:00", "files": {"https://v/1": "vid1"}}}
    w = worker_with_history
    w.rows[(KEY, "1", "report", "")] = "sent"  # the card went out earlier: only the video is left
    run([user("1")], cfg, state)
    (job,) = w.jobs
    (s,) = job["steps"]
    assert s["kind"] == "video" and s["item"] == "https://v/1"
    assert s["calls"][0]["method"] == "sendVideo" and s["calls"][0]["body"]["video"] == "vid1"
    assert "Highlights" in s["calls"][0]["body"]["caption"]
    assert telegram.calls == []


def test_a_video_that_cant_be_sent_falls_back_to_the_youtube_link(telegram, cfg, patch, worker_with_history, monkeypatch):
    from futmorning import videosrc
    v = {"url": "https://v/1", "title": "Real Madrid 2-1 Barcelona highlights", "duration": 300}

    class Sources:
        @staticmethod
        def videos(m, summary, cfg, force):
            return [v], False
    monkeypatch.setattr(videosrc, "sources", Sources)

    def refused(*a, **kw):
        raise RuntimeError("UEFA video not available here (RESTRICTED)")
    patch("send_video", refused)
    w = worker_with_history
    w.rows[(KEY, "1", "report", "")] = "sent"
    run([user("1")], cfg, {})
    assert w.status("1", "link") == "sent"  # the chat still gets the highlights link
    assert w.rows[(KEY, "1", "video", "https://v/1")] == "failed"  # and the video is tried again next run
    assert any("youtu.be/x" in str(p) for m, p in telegram.to("1"))

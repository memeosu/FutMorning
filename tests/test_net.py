"""A dropped connection is retried for reads, never for sends."""
import http.client

import pytest

from futmorning import net


class Reply:
    def __init__(self, body):
        self.body = body

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def read(self):
        return self.body


def flaky(monkeypatch, fails):
    calls = []

    def fake(req, timeout):
        calls.append(req.get_method())
        if len(calls) <= fails:
            raise http.client.RemoteDisconnected("Remote end closed connection without response")
        return Reply(b"ok")
    monkeypatch.setattr(net, "urlopen", fake)
    monkeypatch.setattr(net.time, "sleep", lambda s: None)
    return calls


def test_a_read_is_tried_again_after_a_dropped_connection(monkeypatch):
    calls = flaky(monkeypatch, 2)
    assert net.http("https://example.com/x") == b"ok"
    assert len(calls) == 3


def test_a_read_gives_up_after_three_tries(monkeypatch):
    calls = flaky(monkeypatch, 5)
    with pytest.raises(http.client.RemoteDisconnected):
        net.http("https://example.com/x")
    assert len(calls) == 3


def test_a_send_is_never_repeated(monkeypatch):
    calls = flaky(monkeypatch, 1)
    with pytest.raises(http.client.RemoteDisconnected):
        net.http("https://api.telegram.org/bot1/sendMessage", data=b"{}")
    assert calls == ["POST"]

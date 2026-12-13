"""HTTP requests, against a small server on this machine: errors that never show the bot token,
query strings, and the cap on how much video is downloaded."""
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from futmorning import net


class Handler(BaseHTTPRequestHandler):
    seen = []

    def do_GET(self):
        Handler.seen.append((self.path, self.headers.get("User-Agent")))
        if self.path.startswith("/fail"):
            self.send_response(500)
            self.end_headers()
            self.wfile.write(b"Internal error " + b"x" * 500)
        elif self.path.startswith("/big"):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"v" * (3 * 1024 * 1024))
        else:
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"ok": true}')

    do_POST = do_GET

    def log_message(self, *args):
        pass


@pytest.fixture(scope="module")
def server():
    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_address[1]}"
    srv.shutdown()


@pytest.fixture(autouse=True)
def clear():
    Handler.seen.clear()


def test_get_json_sends_the_query_and_our_user_agent(server):
    assert net.get_json(f"{server}/teams", id=8633, q="Real Madrid") == {"ok": True}
    assert Handler.seen == [("/teams?id=8633&q=Real+Madrid", net.UA)]


def test_an_http_error_names_the_host_and_never_the_bot_token(server):
    with pytest.raises(RuntimeError) as e:
        net.http(f"{server}/fail/bot123:SECRET/sendMessage")
    msg = str(e.value)
    assert msg.startswith(f"HTTP 500 from {server}/fail: Internal error")
    assert "SECRET" not in msg
    assert len(msg) < 300  # the body is cut short


def test_a_download_is_written_to_the_file(server, tmp_path):
    out = tmp_path / "clip.mp4"
    net.download(f"{server}/big", out)
    assert out.stat().st_size == 3 * 1024 * 1024


def test_a_download_over_the_cap_stops(server, tmp_path):
    with pytest.raises(RuntimeError, match="too large"):
        net.download(f"{server}/big", tmp_path / "clip.mp4", max_bytes=2 * 1024 * 1024)

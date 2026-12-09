"""HTTP requests."""
import json
import time
from http.client import HTTPException
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

UA = "football-report/2.0"


def http(url, *, params=None, headers=None, data=None, timeout=30):
    if params:
        url = f"{url}?{urlencode(params)}"
    hdrs = {"User-Agent": UA, **(headers or {})}
    try:
        return _fetch(Request(url, data=data, headers=hdrs), timeout)
    except HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:200]
        host = url.split("?")[0].split("/bot")[0]  # never include the bot token
        raise RuntimeError(f"HTTP {e.code} from {host}: {detail}") from None


def _fetch(req, timeout, tries=3):
    """A dropped connection or a timeout is tried again, but only for a GET: a POST (a Telegram
    send, a ledger claim) may have gone through before the connection broke, and a retry would repeat it."""
    for attempt in range(tries if req.data is None else 1):
        try:
            with urlopen(req, timeout=timeout) as r:
                return r.read()
        except HTTPError:
            raise  # the server answered: not a dropped connection
        except (HTTPException, URLError, OSError):  # RemoteDisconnected, reset, timed out
            if attempt == tries - 1 or req.data is not None:
                raise
            time.sleep(2 * (attempt + 1))


def get_json(url, **params):
    return json.loads(http(url, params=params))


def download(url, path, max_bytes=400 * 1024 * 1024):
    with urlopen(Request(url, headers={"User-Agent": UA}), timeout=120) as r, open(path, "wb") as f:
        total = 0
        while chunk := r.read(1 << 20):
            total += len(chunk)
            if total > max_bytes:
                raise RuntimeError("video too large to download")
            f.write(chunk)


BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36"

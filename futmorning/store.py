"""The Cloudflare Worker's API (BOT_API_URL + BOT_API_KEY): users, and what was sent per match."""
import json
import os
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from .config import BOT_API
from .net import http
from .privacy import hide_chats


def api(path, payload=None):
    headers = {"Authorization": f"Bearer {os.environ['BOT_API_KEY']}"}
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    return json.loads(http(f"{BOT_API}{path}", headers=headers, data=data))


def load_users():
    users = api("/api/users")["users"]
    hide_chats(u["chat_id"] for u in users)  # before anything about them is printed
    for u in users:
        u["chat_id"] = str(u["chat_id"])
        u["zone"] = ZoneInfo(u["tz"])
        u["window_on"] = bool(u.get("window_on"))
        u["ids"] = {t["team_id"] for t in u["teams"] if t.get("team_id") is not None}
    return users


_touched = set()  # matches whose state changed this run


def load_state():
    """Per match: uploaded file ids and whether a video may still come (kept by the Worker)."""
    since = int((datetime.now(timezone.utc) - timedelta(days=4)).timestamp() * 1000)
    return api(f"/api/state?since={since}")["entries"]


def save_state(state):
    changed = {k: state[k] for k in _touched if k in state}
    if changed:
        api("/api/state", {"entries": changed})


def state_entry(state, c):
    """Per-match state: uploaded file_ids to reuse, and whether a video may still come.
    (What each chat was sent is in the deliveries ledger.)"""
    st = state.setdefault(c["key"], {"kickoff": c["kickoff"].isoformat()})
    _touched.add(c["key"])
    st.pop("chats", None)  # from before the ledger: migration 5 copied it there
    st.setdefault("files", {})
    return st

"""What each chat has been sent, kept by the Worker one row per (match, chat, kind, item),
so a retry or a second run never sends anything twice.

A send is claimed first and marked sent (or failed) after. Something claimed and never
marked (the run died mid-send) is taken as sent: a missing message is better than a double.
Sends that need no upload (the album or video already has Telegram file ids, or plain
text) go to the Worker's delivery queue, which sends them with retries."""
from datetime import datetime, timedelta, timezone

from .store import api

DONE = ("sent", "sending", "queued", "dismissed")  # nothing more to do for these


class Ledger:
    """offline: --date tests and dry runs keep it in memory and never touch the Worker."""

    def __init__(self, rows=(), offline=False):
        self.offline = offline
        self.rows = {(r["match"], r["chat"], r["kind"], r.get("item") or ""): r["status"] for r in rows}

    @classmethod
    def load(cls, days=4):
        since = int((datetime.now(timezone.utc) - timedelta(days=days)).timestamp() * 1000)
        return cls(api(f"/api/deliveries?since={since}")["deliveries"])

    def has(self, match, chat, kind, item=""):
        return self.rows.get((match, str(chat), kind, item)) in DONE

    def videos(self, match, chat):
        return {k[3] for k, s in self.rows.items() if k[:3] == (match, str(chat), "video") and s in DONE}

    def claim(self, match, chat, kind, item="", force=False):
        """True if this run may send it now."""
        key = (match, str(chat), kind, item)
        if not force and self.rows.get(key) in DONE:
            return False
        if not self.offline:
            r = api("/api/deliveries/claim", {"match": match, "chat": str(chat), "kind": kind, "item": item, "force": force})
            if not r.get("claimed"):
                self.rows[key] = r.get("status") or "sent"
                return False
        self.rows[key] = "sending"
        return True

    def done(self, match, chat, kind, item="", ok=True, error=""):
        self.rows[(match, str(chat), kind, item)] = "sent" if ok else "failed"
        if not self.offline:
            api("/api/deliveries/done", {"match": match, "chat": str(chat), "kind": kind, "item": item,
                                         "ok": ok, "error": str(error)[:300]})

    def queue(self, jobs, force=False):
        """Hand jobs ({chat, steps: [{match, kind, item, calls}]}) to the Worker's queue.
        False if it has no queue (an older Worker): then the caller sends them itself."""
        if self.offline or not jobs:
            return False
        try:
            r = api("/api/deliveries/queue", {"jobs": jobs, "force": force})
        except Exception as e:
            print(f"  warning: the delivery queue isn't available, sending directly: {e}")
            return False
        if not r.get("queued"):
            return False
        for j in jobs:
            for s in j["steps"]:
                self.rows[(s["match"], str(j["chat"]), s["kind"], s.get("item") or "")] = "queued"
        return True

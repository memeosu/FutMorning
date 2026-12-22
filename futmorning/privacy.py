"""Keeping chat ids out of what a run prints: the repository is public, so its logs are too.

A chat shows as a short code instead, the same one every run, so its lines can still be
followed. It's keyed with the Worker's API key: a plain hash of an id could be guessed."""
import hashlib
import hmac
import os
import re
import secrets

_key = os.getenv("BOT_API_KEY", "").encode() or secrets.token_bytes(16)
_known = set()


def chat_code(chat):
    return "chat-" + hmac.new(_key, str(chat).encode(), hashlib.sha256).hexdigest()[:8]


def hide_chats(ids):
    """These ids are replaced in everything hidden() sees from now on."""
    # real ids are long; a short one would only turn up by accident ("1" in "2-1")
    _known.update(i for i in map(str, ids) if len(i) >= 5)


def hidden(text):
    for chat in _known:
        if chat in text:
            text = re.sub(rf"(?<!\d){re.escape(chat)}(?!\d)", chat_code(chat), text)
    return text


class SafeStream:
    """stdout or stderr that hides chat ids and the bot token, whoever prints them."""

    def __init__(self, stream):
        self._stream = stream

    def write(self, text):
        token = os.getenv("TELEGRAM_BOT_TOKEN")
        self._stream.write(hidden(text.replace(token, "***") if token else text))
        return len(text)

    def __getattr__(self, name):
        return getattr(self._stream, name)

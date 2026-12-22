"""Sending to Telegram. Every message sent is remembered, so the Worker can clear it later."""
import json
import os
import tempfile
import uuid
from datetime import datetime, timezone
from pathlib import Path

from . import videosrc
from .config import BOT_API, PREVIEW_DIR, TG_LIMIT
from .net import download, http
from .privacy import hidden
from .store import api
from .util import parse_time
from .video import fit_for_telegram, probe


def multipart(fields, files):
    """files: [(field, filename, bytes, content_type)]"""
    boundary = uuid.uuid4().hex
    body = bytearray()
    for k, v in fields.items():
        body += (f"--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n").encode()
    for field, filename, content, content_type in files:
        body += (f"--{boundary}\r\nContent-Disposition: form-data; name=\"{field}\"; "
                 f"filename=\"{filename}\"\r\nContent-Type: {content_type}\r\n\r\n").encode()
        body += content + b"\r\n"
    body += f"--{boundary}--\r\n".encode()
    return bytes(body), f"multipart/form-data; boundary={boundary}"


def photo_ids(result):
    """file_ids of the photos in a sendMediaGroup/sendPhoto result."""
    msgs = result if isinstance(result, list) else [result]
    return [m["photo"][-1]["file_id"] for m in msgs if isinstance(m, dict) and m.get("photo")]


def album_calls(chat, file_ids, caption):
    """The Telegram call that sends already-uploaded photos (by file id) as one album."""
    if len(file_ids) == 1:
        return [{"method": "sendPhoto", "body": {"chat_id": chat, "photo": file_ids[0], "caption": caption, "parse_mode": "HTML"}}]
    media = [{"type": "photo", "media": fid} for fid in file_ids]
    media[0].update(caption=caption, parse_mode="HTML")
    return [{"method": "sendMediaGroup", "body": {"chat_id": chat, "media": media}}]


def text_calls(chat, text):
    return [{"method": "sendMessage", "body": {"chat_id": chat, "text": chunk, "parse_mode": "HTML",
                                              "link_preview_options": {"is_disabled": False}}}
            for chunk in split_message(text)]


def video_calls(chat, file_id, caption):
    return [{"method": "sendVideo", "body": {"chat_id": chat, "video": file_id, "caption": caption,
                                            "parse_mode": "HTML", "supports_streaming": True}}]


def send_calls(calls):
    """Make calls built by album_calls / text_calls / video_calls; returns the last result."""
    resp = None
    for call in calls:
        resp = tg_json(call["method"], **call["body"])
    return resp


def send_album(images, caption, chat, dry, file_ids=None):
    """images: [(filename, png)] -> one Telegram album, caption on the first.
    With file_ids (from an earlier upload of the same images) nothing is uploaded.
    Returns the photos' file_ids, for sending the same album to other chats."""
    if dry:
        PREVIEW_DIR.mkdir(exist_ok=True)
        for filename, png in images:
            (PREVIEW_DIR / filename).write_bytes(png)
            print(f"[dry run] image {PREVIEW_DIR / filename} ({len(png) / 1e3:.0f} KB)")
        print(f"[dry run] album caption for {chat}:\n{caption}\n" + "-" * 40)
        return []
    if file_ids:
        resp = send_calls(album_calls(chat, file_ids, caption))
        return photo_ids(resp["result"]) or file_ids
    media, files = [], []
    for i, (filename, png) in enumerate(images):
        field = f"img{i}"
        item = {"type": "photo", "media": f"attach://{field}"}
        if i == 0:
            item.update(caption=caption, parse_mode="HTML")
        media.append(item)
        files.append((field, filename, png, "image/png"))
    if len(media) == 1:  # albums need 2+ items
        fields = {"chat_id": chat, "caption": caption, "parse_mode": "HTML"}
        body, ctype = multipart(fields, [("photo", files[0][1], files[0][2], "image/png")])
        resp = tg_call("sendPhoto", data=body, headers={"Content-Type": ctype}, timeout=120)
    else:
        fields = {"chat_id": chat, "media": json.dumps(media)}
        body, ctype = multipart(fields, files)
        resp = tg_call("sendMediaGroup", data=body, headers={"Content-Type": ctype}, timeout=120)
    return photo_ids(resp["result"])


def send_video(video, caption, chat, dry, files):
    """Uploads the video once; other chats get it by file_id (instant, no re-upload).
    files: the match's saved file_ids, updated here."""
    fid = files.get(video["url"])
    if fid and not dry:
        send_calls(video_calls(chat, fid, caption))
        return
    with tempfile.TemporaryDirectory() as tmp:
        workdir = Path(tmp)
        src = workdir / "clip.mp4"
        if video.get("fetch") and videosrc.sources:
            videosrc.sources.fetch(video, src)
        else:
            download(video["url"], src)
        print(f"  downloaded {video['title']!r}: {src.stat().st_size / 1e6:.1f} MB")
        path = fit_for_telegram(src, video["duration"], workdir)
        if dry:
            print(f"[dry run] would send video to {chat} ({path.stat().st_size / 1e6:.1f} MB): {caption}\n" + "-" * 40)
            return
        info = probe(path)
        fields = {"chat_id": chat, "caption": caption, "parse_mode": "HTML", "supports_streaming": "true"}
        fields.update({k: v for k, v in info.items() if v})
        if "duration" not in fields and video["duration"]:
            fields["duration"] = video["duration"]
        body, ctype = multipart(fields, [("video", path.name, path.read_bytes(), "video/mp4")])
        res = tg_call("sendVideo", data=body, headers={"Content-Type": ctype}, timeout=300)["result"]
        sent = res.get("video") or res.get("document") or {}
        if sent.get("file_id"):
            files[video["url"]] = sent["file_id"]


def split_message(text, limit=TG_LIMIT):
    """Split on section boundaries (keeps <pre> blocks intact), lines as a fallback."""
    pieces = []
    for block in text.split("\n\n"):
        if len(block) <= limit:
            pieces.append(block)
            continue
        cur = ""
        for line in block.split("\n"):
            if cur and len(cur) + len(line) + 1 > limit:
                pieces.append(cur)
                cur = ""
            cur += ("\n" if cur else "") + line
        pieces.append(cur)
    chunks, cur = [], ""
    for p in pieces:
        if cur and len(cur) + len(p) + 2 > limit:
            chunks.append(cur)
            cur = ""
        cur += ("\n\n" if cur else "") + p
    if cur:
        chunks.append(cur)
    return chunks


_sent_messages = []  # messages sent during this run


def tg_call(method, **kw):
    """Call the Telegram API; remembers the id of any message it sends."""
    resp = json.loads(http(f"https://api.telegram.org/bot{os.environ['TELEGRAM_BOT_TOKEN']}/{method}", **kw))
    result = resp.get("result")
    for msg in result if isinstance(result, list) else [result]:  # albums return a list
        if isinstance(msg, dict) and msg.get("message_id"):
            _sent_messages.append({"id": msg["message_id"], "chat": str((msg.get("chat") or {}).get("id", "")),
                                   "sent": datetime.now(timezone.utc).isoformat(timespec="seconds")})
    return resp


def tg_json(method, **payload):
    return tg_call(method, data=json.dumps(payload).encode("utf-8"),
                   headers={"Content-Type": "application/json"}, timeout=60)


def tg_send(text, chat, dry=False):
    if dry:
        print(f"[to {chat}]", text, "\n" + "-" * 40)
        return
    send_calls(text_calls(chat, text))


def save_messages():
    """Tell the Worker the ids of the messages sent; it deletes them the next day."""
    if _sent_messages and BOT_API:
        items = [{"chat_id": m["chat"], "message_id": m["id"],
                  "t": int(parse_time(m["sent"]).timestamp() * 1000)} for m in _sent_messages if m["chat"]]
        api("/api/messages", {"messages": items})
        _sent_messages.clear()


def redact(msg):
    """msg without the bot token or anyone's chat id."""
    token = os.getenv("TELEGRAM_BOT_TOKEN")
    return hidden(msg.replace(token, "***") if token else msg)

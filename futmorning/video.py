"""Highlights videos: shrinking them under Telegram's 50 MB limit."""
import json
import os
import shutil
import subprocess

from .config import TARGET_VIDEO, TG_VIDEO_LIMIT


def ensure_ffmpeg():
    if shutil.which("ffmpeg"):
        return
    if os.getenv("GITHUB_ACTIONS"):  # runners allow sudo; only installed when a video needs it
        print("  installing ffmpeg...")
        subprocess.run("sudo apt-get update -qq && sudo apt-get install -y -qq ffmpeg",
                       shell=True, check=True, stdout=subprocess.DEVNULL)
    if not shutil.which("ffmpeg"):
        raise RuntimeError("ffmpeg is needed to shrink the video but isn't installed")


def probe(path):
    if not shutil.which("ffprobe"):
        return {}
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                          "stream=width,height:format=duration", "-of", "json", str(path)],
                         capture_output=True, text=True)
    try:
        d = json.loads(out.stdout)
        s = (d.get("streams") or [{}])[0]
        return {"width": s.get("width"), "height": s.get("height"),
                "duration": round(float(d["format"]["duration"]))}
    except (ValueError, KeyError, TypeError):
        return {}


def fit_for_telegram(src, duration, workdir):
    """Return a file under Telegram's 50 MB bot upload limit (shrinks if needed)."""
    if src.stat().st_size <= TG_VIDEO_LIMIT:
        return src
    ensure_ffmpeg()
    duration = duration or probe(src).get("duration") or 120
    kbps = TARGET_VIDEO * 8 / 1000 / duration - 96  # leave room for audio
    for attempt in range(3):
        v = max(250, int(kbps * (0.8 ** attempt)))
        height = 720 if v >= 1200 else 480
        out = workdir / f"small{attempt}.mp4"
        subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error", "-i", str(src),
             "-vf", f"scale=-2:'min({height},ih)'", "-c:v", "libx264", "-preset", "veryfast",
             "-b:v", f"{v}k", "-maxrate", f"{int(v * 1.3)}k", "-bufsize", f"{v * 2}k",
             "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", str(out)],
            check=True)
        print(f"  shrank video to {out.stat().st_size / 1e6:.1f} MB ({v} kbps)")
        if out.stat().st_size <= TG_VIDEO_LIMIT:
            return out
    raise RuntimeError("couldn't get the video under 50 MB")

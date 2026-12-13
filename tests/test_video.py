"""Highlights videos: getting them under Telegram's 50 MB limit, and reading their size and length.

The decision tests replace ffmpeg with a fake that writes a file of a chosen size; the last
tests shrink a real clip with the real ffmpeg, where it's installed (GitHub's runners have it)."""
import json
import shutil
import subprocess
from types import SimpleNamespace

import pytest

from futmorning import video

MB = 1024 * 1024
LIMIT = video.TG_VIDEO_LIMIT  # 49 MB


class FakeFfmpeg:
    """Stands in for subprocess.run: each ffmpeg call writes an output of the next size given."""

    def __init__(self, sizes=(), probe_out=""):
        self.sizes, self.probe_out, self.calls = list(sizes), probe_out, []

    def run(self, cmd, **kw):
        self.calls.append((cmd, kw))
        if isinstance(cmd, str):  # the apt-get install
            return SimpleNamespace(returncode=0, stdout="")
        if cmd[0] == "ffprobe":
            return SimpleNamespace(returncode=0, stdout=self.probe_out)
        out = cmd[-1]
        with open(out, "wb") as f:
            f.truncate(self.sizes.pop(0))
        return SimpleNamespace(returncode=0)

    @property
    def encodes(self):
        """(video kbps, max height, maxrate, bufsize) of each ffmpeg encode."""
        out = []
        for cmd, _ in self.calls:
            if isinstance(cmd, list) and cmd[0] == "ffmpeg":
                arg = lambda k: cmd[cmd.index(k) + 1]  # noqa: E731
                out.append((arg("-b:v"), arg("-vf"), arg("-maxrate"), arg("-bufsize")))
        return out


@pytest.fixture
def tools(monkeypatch):
    """ffmpeg and ffprobe installed (by default) and faked."""
    def setup(sizes=(), probe_out="", installed=("ffmpeg", "ffprobe")):
        fake = FakeFfmpeg(sizes, probe_out)
        fake.installed = set(installed)
        monkeypatch.setattr(video, "subprocess", SimpleNamespace(run=fake.run, DEVNULL=subprocess.DEVNULL))
        monkeypatch.setattr(video, "shutil", SimpleNamespace(which=lambda name: f"/usr/bin/{name}" if name in fake.installed else None))
        return fake
    return setup


def clip(tmp_path, size):
    src = tmp_path / "clip.mp4"
    with open(src, "wb") as f:
        f.truncate(size)
    return src


# --- when and how hard to shrink ------------------------------------------------------------------

def test_a_video_under_the_limit_is_sent_as_it_is(tools, tmp_path):
    fake = tools()
    src = clip(tmp_path, LIMIT)  # exactly at the limit is fine
    assert video.fit_for_telegram(src, 600, tmp_path) == src
    assert fake.calls == []


def test_a_long_video_is_shrunk_to_480p_at_the_bitrate_that_fits(tools, tmp_path):
    fake = tools(sizes=[40 * MB])
    out = video.fit_for_telegram(clip(tmp_path, 80 * MB), 600, tmp_path)
    assert out == tmp_path / "small0.mp4"
    # 44 MB over 10 minutes is 615 kbps, less 96 for the audio
    assert fake.encodes == [("519k", "scale=-2:'min(480,ih)'", "674k", "1038k")]


def test_a_short_video_keeps_720p(tools, tmp_path):
    fake = tools(sizes=[40 * MB])
    video.fit_for_telegram(clip(tmp_path, 80 * MB), 120, tmp_path)
    [(kbps, scale, _, _)] = fake.encodes
    assert kbps == "2979k" and "min(720,ih)" in scale


def test_still_too_big_tries_again_a_fifth_lower(tools, tmp_path):
    fake = tools(sizes=[55 * MB, 51 * MB, 45 * MB])
    out = video.fit_for_telegram(clip(tmp_path, 80 * MB), 600, tmp_path)
    assert out == tmp_path / "small2.mp4"
    assert [e[0] for e in fake.encodes] == ["519k", "415k", "332k"]


def test_three_tries_too_big_gives_up(tools, tmp_path):
    tools(sizes=[55 * MB, 52 * MB, 50 * MB])
    with pytest.raises(RuntimeError, match="couldn't get the video under 50 MB"):
        video.fit_for_telegram(clip(tmp_path, 80 * MB), 600, tmp_path)


def test_a_very_long_video_never_goes_below_250_kbps(tools, tmp_path):
    fake = tools(sizes=[40 * MB])
    video.fit_for_telegram(clip(tmp_path, 80 * MB), 2 * 3600, tmp_path)
    assert fake.encodes[0][0] == "250k"


def test_without_a_duration_the_video_is_measured(tools, tmp_path):
    fake = tools(sizes=[40 * MB], probe_out=json.dumps({"streams": [{"width": 1280, "height": 720}], "format": {"duration": "600.4"}}))
    video.fit_for_telegram(clip(tmp_path, 80 * MB), None, tmp_path)
    assert fake.encodes[0][0] == "519k"  # as for 10 minutes


def test_without_a_duration_or_ffprobe_two_minutes_is_assumed(tools, tmp_path):
    fake = tools(sizes=[40 * MB], installed=("ffmpeg",))
    video.fit_for_telegram(clip(tmp_path, 80 * MB), None, tmp_path)
    assert fake.encodes[0][0] == "2979k"


# --- installing ffmpeg ----------------------------------------------------------------------------

def test_no_ffmpeg_on_a_pc_is_an_error_without_installing_anything(tools, tmp_path, monkeypatch):
    monkeypatch.delenv("GITHUB_ACTIONS", raising=False)
    fake = tools(installed=())
    with pytest.raises(RuntimeError, match="ffmpeg is needed"):
        video.fit_for_telegram(clip(tmp_path, 80 * MB), 600, tmp_path)
    assert fake.calls == []


def test_no_ffmpeg_on_github_installs_it_then_shrinks(tools, tmp_path, monkeypatch):
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    fake = tools(sizes=[40 * MB], installed=())
    real_run = fake.run

    def run(cmd, **kw):
        if isinstance(cmd, str):
            fake.installed.add("ffmpeg")
        return real_run(cmd, **kw)
    monkeypatch.setattr(video.subprocess, "run", run)
    video.fit_for_telegram(clip(tmp_path, 80 * MB), 600, tmp_path)
    install, _ = fake.calls[0]
    assert "apt-get install" in install and "ffmpeg" in install
    assert len(fake.encodes) == 1


def test_a_failed_install_on_github_is_an_error(tools, tmp_path, monkeypatch):
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    tools(installed=())
    with pytest.raises(RuntimeError, match="ffmpeg is needed"):
        video.fit_for_telegram(clip(tmp_path, 80 * MB), 600, tmp_path)


# --- measuring ------------------------------------------------------------------------------------

def test_probe_reads_size_and_rounds_the_length(tools, tmp_path):
    tools(probe_out=json.dumps({"streams": [{"width": 854, "height": 480}], "format": {"duration": "95.6"}}))
    assert video.probe(tmp_path / "x.mp4") == {"width": 854, "height": 480, "duration": 96}


@pytest.mark.parametrize("out", ["", "not json", json.dumps({"streams": []}), json.dumps({"format": {"duration": "N/A"}}),
                                 json.dumps({"streams": [{"width": 1280}], "format": {"duration": None}})])
def test_probe_with_nothing_usable_returns_nothing(tools, tmp_path, out):
    tools(probe_out=out)
    assert video.probe(tmp_path / "x.mp4") == {}


def test_probe_without_ffprobe_returns_nothing(tools, tmp_path):
    fake = tools(installed=("ffmpeg",))
    assert video.probe(tmp_path / "x.mp4") == {}
    assert fake.calls == []


# --- the real ffmpeg ------------------------------------------------------------------------------

needs_ffmpeg = pytest.mark.skipif(not (shutil.which("ffmpeg") and shutil.which("ffprobe")), reason="ffmpeg isn't installed")


@pytest.fixture
def real_clip(tmp_path):
    """Four seconds of 1280x720 test picture and tone, at a high bitrate (about 4 MB)."""
    src = tmp_path / "clip.mp4"
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=25",
                    "-f", "lavfi", "-i", "sine=frequency=440", "-t", "4", "-c:v", "libx264", "-b:v", "8000k",
                    "-c:a", "aac", str(src)], check=True)
    return src


@needs_ffmpeg
def test_probe_measures_a_real_clip(real_clip):
    assert video.probe(real_clip) == {"width": 1280, "height": 720, "duration": 4}


@needs_ffmpeg
def test_a_real_clip_is_shrunk_under_the_limit_and_still_plays(real_clip, tmp_path, monkeypatch):
    # the same arithmetic as for a 50 MB limit, scaled down to 1 MB so the test is quick
    monkeypatch.setattr(video, "TG_VIDEO_LIMIT", 1 * MB)
    monkeypatch.setattr(video, "TARGET_VIDEO", int(0.9 * MB))
    assert real_clip.stat().st_size > video.TG_VIDEO_LIMIT
    out = video.fit_for_telegram(real_clip, None, tmp_path)
    assert out != real_clip and out.stat().st_size <= video.TG_VIDEO_LIMIT
    info = video.probe(out)
    assert info["duration"] == 4 and info["height"] <= 720
    audio = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=codec_name",
                            "-of", "csv=p=0", str(out)], capture_output=True, text=True).stdout.split()
    assert audio == ["aac"]  # the sound is kept

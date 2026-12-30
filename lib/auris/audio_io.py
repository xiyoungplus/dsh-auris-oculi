# -*- coding: utf-8 -*-
"""音频来源解析、ffmpeg 解码与 WAV 读取。

由 lib/prosody.py 按职责拆出的模块；测量/文案逻辑与原实现逐字一致。
"""

import glob
import os
import shutil
import subprocess
import wave
import numpy as np


def find_ffmpeg():
    env = os.environ.get("XIYOUNG_FFMPEG")
    if env and os.path.exists(env):
        return env
    found = shutil.which("ffmpeg")
    if found:
        return found
    for p in (r"C:\ProgramData\chocolatey\bin\ffmpeg.exe", r"C:\ffmpeg\bin\ffmpeg.exe"):
        if os.path.exists(p):
            return p
    return None


def find_ytdlp():
    """找 yt-dlp，查找顺序与 video_watch.which_ytdlp() / JS findYtDlp() 对齐。

    XIYOUNG_YTDLP（去引号）→ PATH → Windows pip 用户安装位置（Roaming/Local）→
    DSH 自带 runtime 的 Scripts → 旧 YTDLP 环境变量兜底。
    """
    env = (os.environ.get("XIYOUNG_YTDLP") or "").strip().strip('"')
    if env and os.path.exists(env):
        return env
    found = shutil.which("yt-dlp")
    if found:
        return found
    for pat in (
        os.path.expanduser("~/AppData/Roaming/Python/Python*/Scripts/yt-dlp.exe"),
        os.path.expanduser("~/AppData/Local/Programs/Python/Python*/Scripts/yt-dlp.exe"),
    ):
        hits = sorted(glob.glob(pat))
        if hits:
            return hits[0]
    home = os.environ.get("DSH_HOME") or os.path.expanduser("~/.dsh")
    cand = os.path.join(home, "dsh-runtimes", "dsh-primary-runtime",
                        "dependencies", "python", "Scripts", "yt-dlp.exe")
    if os.path.exists(cand):
        return cand
    legacy = (os.environ.get("YTDLP") or "").strip().strip('"')
    if legacy and os.path.exists(legacy):
        return legacy
    return None


def looks_remote(source):
    s = str(source or "").strip().lower()
    return s.startswith("http://") or s.startswith("https://")


def fetch_remote(source, outdir, start=None, duration=None):
    """链接先交给 yt-dlp 抓成本地文件。ffmpeg 打不开网页。

    只要音频，不下载视频轨——韵律分析用不上画面，而且快得多。
    带了 start/duration 时用 yt-dlp 的 --download-sections 只抓那一段。
    """
    ytdlp = find_ytdlp()
    if not ytdlp:
        raise SystemExit("这是链接，需要 yt-dlp 才能抓下来；本机没找到 yt-dlp，可以改用本地文件路径")
    pattern = os.path.join(outdir, "source.%(ext)s")
    cmd = [ytdlp, "-f", "ba/b", "--no-playlist", "--no-warnings",
           "-o", pattern, "--print", "after_move:filepath"]
    if start is not None and start > 0:
        end = start + duration if (duration is not None and duration > 0) else None
        section = "*%s-%s" % (start, end) if end is not None else "*%s-inf" % start
        cmd += ["--download-sections", section, "--force-keyframes-at-cuts"]
    cmd.append(source)
    print("[prosody] 抓取链接音频", flush=True)
    res = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if res.returncode != 0:
        detail = (res.stderr or "").strip().splitlines()[-4:]
        raise SystemExit("yt-dlp 抓取失败：" + " ".join(detail))
    produced = [os.path.join(outdir, f) for f in os.listdir(outdir)
                if f.startswith("source.") and not f.endswith(".part")]
    if not produced:
        raise SystemExit("yt-dlp 跑完了但没找到下载的文件")
    return produced[0]


def decode_to_wav(source, outdir, start=None, duration=None):
    """用 ffmpeg 统一解码成 16kHz 单声道 wav，后面所有分析都用它。"""
    ff = find_ffmpeg()
    if not ff:
        raise SystemExit(
            "视频和音频功能需要一个叫 ffmpeg 的小工具，现在还没装。\n"
            "对 DSH 说一句「帮我装 ffmpeg」就行，它会处理好。\n"
            "（完整依赖状态见 toolbox_doctor）"
        )

    # 链接先落地：ffmpeg 只会读文件，读不了网页。
    # 已经抓好的话（--start/--duration 由 yt-dlp 精确切过），这里不再切第二遍。
    seek_start, seek_duration = start, duration
    if looks_remote(source):
        source = fetch_remote(source, outdir, start, duration)
        seek_start, seek_duration = None, None

    target = os.path.join(outdir, "decoded.wav")
    cmd = [ff, "-hide_banner", "-loglevel", "error", "-y"]
    if seek_start is not None and seek_start > 0:
        cmd += ["-ss", str(seek_start)]
    cmd += ["-i", source]
    if seek_duration is not None and seek_duration > 0:
        cmd += ["-t", str(seek_duration)]
    cmd += ["-vn", "-ac", "1", "-ar", "16000", "-acodec", "pcm_s16le", target]
    res = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if res.returncode != 0 or not os.path.exists(target):
        detail = (res.stderr or "").strip().splitlines()[-3:]
        raise SystemExit("ffmpeg 解码失败：" + " ".join(detail))
    return target


def read_wav(path):
    with wave.open(path, "rb") as w:
        sr = w.getframerate()
        ch = w.getnchannels()
        raw = w.readframes(w.getnframes())
    y = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    if ch > 1:
        y = y.reshape(-1, ch).mean(axis=1)
    return y, sr

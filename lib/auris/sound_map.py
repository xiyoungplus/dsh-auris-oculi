# -*- coding: utf-8 -*-
"""声音地图构建与 CSV 输出。

由 lib/prosody.py 按职责拆出的模块；测量/文案逻辑与原实现逐字一致。
"""


from auris.config import _scipy_signal
from auris.transcription import _is_singing_like


def _bin_pitch_jitter(f0, times, lo, hi, hop_s, ref_hz):
    """2 秒格内的轻量音高振荡估计；只用于 singingLike 的粗筛。"""
    import numpy as _np
    if ref_hz <= 0 or hop_s <= 0:
        return None
    m = (times >= lo) & (times < hi)
    vals = _np.asarray(f0[m], dtype=float)
    if len(vals) < 10:
        return None
    valid = ~_np.isnan(vals)
    if int(valid.sum()) < max(8, int(0.8 * len(vals))):
        return None
    try:
        _sp = _scipy_signal()
        if _sp is None:
            return None
        x = _np.arange(len(vals), dtype=float)
        st = 12.0 * _np.log2(vals[valid] / ref_hz)
        yi = _np.interp(x, x[valid], st)
        yi = yi - float(_np.mean(yi))
        fs = 1.0 / float(hop_s)
        lo_hz = 3.0
        hi_hz = min(9.0, fs * 0.45)
        if hi_hz <= lo_hz * 1.2:
            return None
        sos = _sp.butter(2, [lo_hz / (fs / 2), hi_hz / (fs / 2)],
                         btype="band", output="sos")
        f = _sp.sosfiltfilt(sos, yi)
        return round(float(_np.sqrt(_np.mean(f ** 2))), 3)
    except Exception:
        return None


def build_sound_map(y, sr, a, summary, offset_sec=0.0, bin_sec=2.0):
    """整条音频的 2 秒级声音地图（便宜的第一遍，不替代细听）。

    只用已经算好的逐帧 state/f0/pitchOscillation 和原始波形能量，
    不跑转写、声纹、MFCC、变化点。字段故意保持少：响度、有没有人声、
    基频中位数、像不像在唱。
    """
    import numpy as _np

    duration = len(y) / float(sr) if sr else 0.0
    raw_times = a.get("times")
    times = _np.asarray(raw_times if raw_times is not None else [], dtype=float)
    state = a.get("state")
    f0 = a.get("f0")
    if state is None or f0 is None or len(times) == 0:
        return {
            "version": "sound-map-v1",
            "binSec": float(bin_sec),
            "durationSec": round(duration, 2),
            "offsetSec": round(float(offset_sec or 0.0), 2),
            "bins": [],
            "singingRuns": [],
            "note": "声音地图没有可用的逐帧分析，未生成。",
        }

    bins = []
    n_bins = int(_np.ceil(duration / float(bin_sec))) if duration > 0 else 0
    for i in range(n_bins):
        lo = i * float(bin_sec)
        hi = min(duration, lo + float(bin_sec))
        m = (times >= lo) & (times < hi)
        st = state[m]
        f0v = f0[m]
        f0v = f0v[~_np.isnan(f0v)]
        voice_ratio = float(_np.mean(st != "silence")) if len(st) else 0.0
        voiced_ratio = float(_np.mean(st == "voiced")) if len(st) else 0.0
        switches = sum(1 for k in range(1, len(st)) if st[k] != st[k - 1])
        switch_per_sec = switches / max(0.001, hi - lo)
        f0_med = round(float(_np.median(f0v)), 1) if len(f0v) else None
        jitter_med = _bin_pitch_jitter(
            f0, times, lo, hi,
            float(a.get("hop_s") or 0.0),
            float(a.get("ref_hz") or 0.0),
        )

        i0 = max(0, int(round(lo * sr)))
        i1 = min(len(y), int(round(hi * sr)))
        chunk = y[i0:i1]
        if len(chunk):
            rms = float(_np.sqrt(_np.mean(_np.asarray(chunk, dtype=float) ** 2)))
            db_fs = round(float(_np.clip(20.0 * _np.log10(max(rms, 1e-6)), -80.0, 0.0)), 1)
        else:
            db_fs = -80.0

        # 地图版的 singingLike 是粗筛：阈值故意比完整分析保守，
        # 宁可漏掉短促的唱句，也少把连续说话误标成唱歌。
        singing = _is_singing_like(
            voiced_ratio, switch_per_sec, jitter_med, hi - lo,
            min_duration=1.8, voiced_min=0.97, switch_max=0.3, jitter_min=0.55,
        )
        bins.append({
            "start": round(lo + float(offset_sec or 0.0), 2),
            "end": round(hi + float(offset_sec or 0.0), 2),
            "dbFS": db_fs,
            "voiceRatio": round(voice_ratio, 3),
            "hasVoice": bool(voice_ratio >= 0.05),
            "f0Median": f0_med,
            "singingLike": bool(singing),
        })

    runs = []
    cur = None
    for b in bins:
        if b["singingLike"]:
            if cur is None:
                cur = {"start": b["start"], "end": b["end"], "bins": 1}
            else:
                cur["end"] = b["end"]
                cur["bins"] += 1
        elif cur is not None:
            runs.append(cur)
            cur = None
    if cur is not None:
        runs.append(cur)

    # 单个 2 秒格的规则信号在连续说话上会误报；地图只把连续 >=2 格
    # （至少 4 秒）的粗筛结果标成 singingLike。短促唱句可能漏掉，
    # 这符合“便宜第一遍”的定位，完整分析仍由整段 singingLike 负责。
    short = [r for r in runs if r.get("bins", 0) < 2]
    if short:
        for b in bins:
            if any(r["start"] <= b["start"] and b["end"] <= r["end"] for r in short):
                b["singingLike"] = False
        runs = [r for r in runs if r.get("bins", 0) >= 2]

    return {
        "version": "sound-map-v1",
        "binSec": float(bin_sec),
        "analysisHopSec": round(float(a.get("hop_s") or a.get("hop") or 0.0), 3),
        "durationSec": round(duration, 2),
        "offsetSec": round(float(offset_sec or 0.0), 2),
        "bins": bins,
        "singingRuns": runs,
        "note": (
            "2 秒一格。dbFS 是本格 RMS 的 dBFS；voiceRatio 是 VAD 非静音帧占比；"
            "f0Median 只统计有基频的帧；singingLike 是保守规则提示（高浊音、低切换、有微颤，"
            "且至少连续 2 格/4 秒），不是概率。单格只用于定位，不能替代细听或完整分析。"
        ),
    }


def write_sound_map_csv(path, sound_map):
    import csv
    with open(path, "w", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(["start", "end", "dbFS", "voiceRatio", "hasVoice", "f0Median", "singingLike"])
        for b in sound_map.get("bins") or []:
            w.writerow([
                b.get("start"), b.get("end"), b.get("dbFS"), b.get("voiceRatio"),
                b.get("hasVoice"), b.get("f0Median"), b.get("singingLike"),
            ])

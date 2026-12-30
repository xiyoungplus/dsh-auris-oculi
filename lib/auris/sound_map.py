# -*- coding: utf-8 -*-
"""声音地图构建与 CSV 输出。

由 lib/prosody.py 按职责拆出的模块；测量/文案逻辑与原实现逐字一致。
"""


from auris.config import _scipy_signal
from auris.transcription import _is_singing_like


def detect_tonal_events(y, sr, a, min_ratio=0.25, min_level=0.005, min_duration=0.1):
    """找非语音的稳定音调事件（提示音、乐音、纯音）。

    silero 下只看 VAD 判为 silence 的帧，避免把人声谐波当提示音；用频谱
    主峰占比和连续频率稳定性做粗筛。事件只说明“有一个稳定音调”，不判断声源。

    RMS 兜底与 webrtcvad 下 state 可能把纯音/乐音标成 voiced/unvoiced，
    不能再只扫 silence 帧（否则提示音、纯音事件完全漏掉）：RMS 由能量阈值 +
    基频决定；实测 webrtcvad 也会把 880Hz 纯音判成语音。此时扫描全部帧，
    并把单峰能量占比门槛提高到 0.5：实测合成 880Hz 纯音峰值占比约 0.56，
    旁白 24s 最大 0.45、唱歌 188s 最大 0.59 但过线帧频率不稳/持续不足
    0.1 秒，被稳定性规则滤掉（0.5 门槛下两者均 0 个事件）。
    这些事件只是**候选**（VAD 不一定把纯音判成静音）；silero 仍保持原行为
    （只看 silence 帧）。
    """
    import numpy as _np
    import librosa

    state = a.get("state")
    if state is None or len(y) == 0:
        return []
    # 实际 VAD 后端由 analyze() 写入 a["vadBackend"]；缺省/silero 按原行为（只看 silence）。
    _vad_backend = str(a.get("vadBackend") or "").strip().lower()
    _candidate_scan = _vad_backend in ("rms", "webrtcvad")
    _ratio_gate = max(float(min_ratio), 0.5) if _candidate_scan else float(min_ratio)
    hop_s = float(a.get("hop_s") or 0.05)
    hop = max(1, int(round(sr * 0.05)))
    n_fft = 2048
    S = _np.abs(librosa.stft(y, n_fft=n_fft, hop_length=hop))
    freqs = librosa.fft_frequencies(sr=sr, n_fft=n_fft)
    times = librosa.times_like(S[0], sr=sr, hop_length=hop)
    band = (freqs >= 150) & (freqs <= 4000)
    S2 = S[band]
    f2 = freqs[band]
    if S2.size == 0:
        return []

    frames = []
    for i, t in enumerate(times):
        idx = min(len(state) - 1, max(0, int(round(float(t) / hop_s))))
        if not _candidate_scan and state[idx] != "silence":
            continue
        col = S2[:, i]
        k = int(_np.argmax(col))
        total = float(_np.sum(col ** 2))
        if total <= 0:
            continue
        ratio = float(col[k] ** 2) / total
        level = float(_np.sqrt(total / max(1, len(col))))
        if ratio >= _ratio_gate and level >= min_level:
            frames.append((float(t), float(f2[k]), ratio))

    groups = []
    for t, freq, ratio in frames:
        if groups:
            g = groups[-1]
            if abs(freq - g["freq"]) <= max(15.0, 0.02 * g["freq"]) and t - g["last"] <= 0.12:
                g["last"] = t
                g["freqs"].append(freq)
                g["ratios"].append(ratio)
                continue
        groups.append({"first": t, "last": t, "freq": freq, "freqs": [freq], "ratios": [ratio]})

    out = []
    for g in groups:
        dur = g["last"] - g["first"]
        if dur < min_duration:
            continue
        out.append({
            "kind": "tone",
            "start": round(g["first"], 2),
            "end": round(g["last"], 2),
            "freqHz": round(float(_np.median(g["freqs"])), 1),
            "peakRatio": round(float(_np.median(g["ratios"])), 3),
            "note": "稳定频谱峰；可能是提示音、乐音或纯音，不能据此判断声源。",
        })
    return out


def filter_sound_events(events, query):
    """按模型给的轻量条件过滤声音事件；返回 (events, total, truncated)。"""
    events = list(events or [])
    if not isinstance(query, dict):
        query = {}
    kind = str(query.get("kind") or "").strip().lower()
    if kind in ("all", ""):
        kind = ""
    if kind and kind not in ("tone", "quiet"):
        return [], 0, False
    def num(key):
        try:
            v = query.get(key)
            return float(v) if v is not None and v != "" else None
        except (TypeError, ValueError):
            return None
    min_hz, max_hz = num("minHz"), num("maxHz")
    start, end = num("start"), num("end")
    try:
        limit = int(query.get("limit") or 50)
    except (TypeError, ValueError):
        limit = 50
    limit = max(1, min(limit, 200))
    out = []
    for e in events:
        if kind and e.get("kind") != kind:
            continue
        # minHz/maxHz 只作用于 tone（有 freqHz 的事件）；quiet 没有频率，不能被当成 0 误杀。
        if e.get("kind") == "tone" and e.get("freqHz") is not None:
            freq = float(e.get("freqHz"))
            if min_hz is not None and freq < min_hz:
                continue
            if max_hz is not None and freq > max_hz:
                continue
        if start is not None and float(e.get("end") or 0) < start:
            continue
        if end is not None and float(e.get("start") or 0) > end:
            continue
        out.append(e)
    total = len(out)
    return out[:limit], total, total > limit


def detect_quiet_events(a, min_duration=0.3, max_db=-45.0):
    """找连续的低电平/静音段（停顿、环境安静）。不判断原因或声源。"""
    import numpy as _np
    state = a.get("state")
    db = a.get("db")
    times = a.get("times")
    if state is None or db is None or times is None:
        return []
    hop_s = float(a.get("hop_s") or 0.01)
    groups = []
    cur = None
    for i in range(min(len(state), len(db), len(times))):
        if state[i] == "silence" and float(db[i]) <= max_db:
            if cur is None:
                cur = {"first": float(times[i]), "last": float(times[i]), "db": [float(db[i])]}
            else:
                cur["last"] = float(times[i])
                cur["db"].append(float(db[i]))
        elif cur is not None:
            groups.append(cur)
            cur = None
    if cur is not None:
        groups.append(cur)
    out = []
    for g in groups:
        dur = g["last"] - g["first"] + hop_s
        if dur < min_duration:
            continue
        out.append({
            "kind": "quiet",
            "start": round(g["first"], 2),
            "end": round(g["last"] + hop_s, 2),
            "medianDb": round(float(_np.median(g["db"])), 1),
            "note": "低电平/静音段；可能只是停顿或环境安静，不说明原因，也不等于录音质量差。",
        })
    return out


def detect_sound_events(y, sr, a, offset_sec=0.0):
    events = detect_tonal_events(y, sr, a) + detect_quiet_events(a)
    offset = float(offset_sec or 0.0)
    if offset:
        for e in events:
            e["start"] = round(float(e.get("start") or 0.0) + offset, 2)
            e["end"] = round(float(e.get("end") or 0.0) + offset, 2)
    events.sort(key=lambda e: (float(e.get("start") or 0), str(e.get("kind") or "")))
    return events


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


def build_sound_map(y, sr, a, summary, offset_sec=0.0, bin_sec=2.0, vad_backend=None):
    """整条音频的 2 秒级声音地图（便宜的第一遍，不替代细听）。

    只用已经算好的逐帧 state/f0/pitchOscillation 和原始波形能量，
    不跑转写、声纹、MFCC、变化点。字段故意保持少：响度、有没有人声、
    基频中位数、像不像在唱。

    vad_backend == "rms" 时：RMS 只是能量阈值，不是语音 VAD，state 的
    voiced/unvoiced 不代表「有人在说/在唱」。此时 singingLike 规则
    （voicedRatio 高 + switch 低 + jitter）会把连续旁白和唱歌一起误报，
    实测旁白 jitter 0.748 vs 唱歌 0.766，分布重叠，靠调阈值区分不了。
    所以 RMS 下直接停用 singingLike（全部 False、singingRuns=[]），
    并标 singingUnavailable=True + note 说明；安装 webrtcvad-wheels 后恢复。
    默认（None / 非 rms）行为不变。
    """
    import numpy as _np

    _rms_only = str(vad_backend or "").strip().lower() == "rms"
    duration = len(y) / float(sr) if sr else 0.0
    raw_times = a.get("times")
    times = _np.asarray(raw_times if raw_times is not None else [], dtype=float)
    state = a.get("state")
    f0 = a.get("f0")
    if state is None or f0 is None or len(times) == 0:
        out = {
            "version": "sound-map-v1",
            "binSec": float(bin_sec),
            "durationSec": round(duration, 2),
            "offsetSec": round(float(offset_sec or 0.0), 2),
            "bins": [],
            "singingRuns": [],
            "note": "声音地图没有可用的逐帧分析，未生成。",
        }
        if vad_backend is not None:
            out["vadBackend"] = vad_backend
        if _rms_only:
            out["singingUnavailable"] = True
        return out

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
        if _rms_only:
            singing = False
        else:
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

    # RMS 兜底：singingLike 不可靠，整体停用（见函数 docstring）。
    if _rms_only:
        for b in bins:
            b["singingLike"] = False
        runs = []

    note = (
        "2 秒一格。dbFS 是本格 RMS 的 dBFS；voiceRatio 是 VAD 非静音帧占比"
        "（不是语音识别：VAD 为 rms 时只是能量阈值；hasVoice 只表示这一格有非静音帧，"
        "不等于有人在说话）；f0Median 只统计有基频的帧；singingLike 是保守规则提示"
        "（高浊音、低切换、有微颤，且至少连续 2 格/4 秒），不是概率。"
        "单格只用于定位，不能替代细听或完整分析。"
    )
    if _rms_only:
        note += (" 当前 VAD 为 rms 能量阈值兜底，singingLike 不可用"
                 "（连续旁白与唱歌的浊音/切换/jitter 分布重叠，规则无法可靠区分）；"
                 "安装 webrtcvad-wheels 后恢复。")
    out = {
        "version": "sound-map-v1",
        "binSec": float(bin_sec),
        "analysisHopSec": round(float(a.get("hop_s") or a.get("hop") or 0.0), 3),
        "durationSec": round(duration, 2),
        "offsetSec": round(float(offset_sec or 0.0), 2),
        "bins": bins,
        "singingRuns": runs,
        "note": note,
    }
    if vad_backend is not None:
        out["vadBackend"] = vad_backend
    if _rms_only:
        out["singingUnavailable"] = True
    return out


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

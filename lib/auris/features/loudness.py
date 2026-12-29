# -*- coding: utf-8 -*-
"""积分响度、响度包络与语速。

由 lib/prosody.py 按职责拆出的模块；测量/文案逻辑与原实现逐字一致。
"""

import numpy as np


def lufs_integrated(y, sr):
    """积分响度（ITU-R BS.1770-4 / EBU R128），单位 LUFS。

    为什么加（2026-12-02）：项目原来用的 db 是「相对本段峰值的 dB」，
    不是绝对响度，跨录音不可比；而且没有 K-weighting（人耳对低频不敏感），
    低频能量会被高估。行业标准是 LUFS。

    照着 BS.1770-4 实现：
      1. K-weighting 两级滤波（+4dB 高架 @1.5kHz + 38Hz 高通）
      2. 400ms 块、75% 重叠
      3. 绝对门限 -70 LUFS
      4. 相对门限 -10 dB 再筛一次
    只用 scipy，不新增依赖。
    """
    try:
        from scipy import signal as _sig
    except Exception:
        return None
    y = np.asarray(y, dtype=np.float64)
    if len(y) < int(0.4 * sr):
        return None
    x = _kweight(y, sr, _sig)
    block, step = int(0.4 * sr), int(0.1 * sr)
    if len(x) < block:
        return None
    powers = np.array([float(np.mean(x[s:s + block] ** 2))
                       for s in range(0, len(x) - block + 1, step)])
    if len(powers) == 0:
        return None

    def to_lufs(p):
        return -0.691 + 10.0 * np.log10(max(float(p), 1e-12))

    keep = np.array([to_lufs(p) > -70.0 for p in powers])
    if not keep.any():
        return None
    l1 = to_lufs(float(np.mean(powers[keep])))
    keep2 = np.array([to_lufs(p) > (l1 - 10.0) for p in powers]) & keep
    if not keep2.any():
        return None
    return round(float(to_lufs(float(np.mean(powers[keep2])))), 2)


def lufs_range(y, sr):
    """响度动态范围：400ms 块 LUFS 的 P95-P10（LU）。"""
    try:
        from scipy import signal as _sig
    except Exception:
        return None
    y = np.asarray(y, dtype=np.float64)
    if len(y) < int(1.0 * sr):
        return None
    x = _kweight(y, sr, _sig)
    block, step = int(0.4 * sr), int(0.1 * sr)
    vals = []
    for s in range(0, len(x) - block + 1, step):
        p = float(np.mean(x[s:s + block] ** 2))
        if p > 1e-12:
            vals.append(-0.691 + 10.0 * np.log10(p))
    vals = np.array([v for v in vals if v > -70.0])
    if len(vals) < 5:
        return None
    return round(float(np.percentile(vals, 95) - np.percentile(vals, 10)), 2)


def _kweight(y, sr, _sig):
    """BS.1770-4 的 K-weighting 两级滤波。"""
    f0, G, Q = 1681.974450955533, 3.999843853973347, 0.7071752369554196
    K = np.tan(np.pi * f0 / sr)
    Vh = 10.0 ** (G / 20.0)
    Vb = Vh ** 0.4996667741545416
    a0 = 1.0 + K / Q + K * K
    b1 = np.array([(Vh + Vb * K / Q + K * K) / a0,
                   2.0 * (K * K - Vh) / a0,
                   (Vh - Vb * K / Q + K * K) / a0])
    a1 = np.array([1.0, 2.0 * (K * K - 1.0) / a0,
                   (1.0 - K / Q + K * K) / a0])
    f0, Q = 38.13547087602444, 0.5003270373238773
    K = np.tan(np.pi * f0 / sr)
    den = 1.0 + K / Q + K * K
    a2 = np.array([1.0, 2.0 * (K * K - 1.0) / den,
                   (1.0 - K / Q + K * K) / den])
    b2 = np.array([1.0, -2.0, 1.0])
    return _sig.lfilter(b2, a2, _sig.lfilter(b1, a1, y))


def loudness_envelope(db, hop_s=0.01, win_sec=0.5):
    """音强包络的起伏特征——"这句话是一口气平推，还是忽高忽低"。

    为什么加：
        音域回答"音高变化多大"，频谱回答"音色亮不亮"，但两者都不回答
        "音量怎么起伏"。实测里这恰恰是区分语气最直观的一维：
        催促是急促起伏，敷衍是平推，激动是大起大落。

    做法：
        把 dB 曲线按 win_sec 切成小段，算每段的均值和标准差，
        再看这些段均值之间的波动。全部在已有数据上算，不需要重解码。

    返回（都只统计有声段，静音不参与）：
        dbRange      有声段音量的 P90-P10（动态范围，dB）
        dbStd        有声段 dB 的标准差
        dbSwing      段均值之间的标准差（慢变化，反映"整体起伏"）
        dbJitter     段内标准差的均值（快变化，反映"抖动"）
    """
    db = np.asarray(db, dtype=float)
    if len(db) == 0:
        return {}
    # 只留有声段：低于 -60dB 的当静音（和 state 的判据独立，这里保守）
    sounding = db[db > -60.0]
    if len(sounding) < 5:
        return {}
    out = {
        "dbRange": float(np.percentile(sounding, 90) - np.percentile(sounding, 10)),
        "dbStd": float(np.std(sounding)),
    }
    # 按窗口切段算慢/快变化
    win = max(3, int(round(win_sec / max(hop_s, 1e-6))))
    means = []
    stds = []
    for i in range(0, len(db) - win, win):
        seg = db[i:i + win]
        seg = seg[seg > -60.0]
        if len(seg) < max(3, win // 3):
            continue
        means.append(float(np.mean(seg)))
        stds.append(float(np.std(seg)))
    if len(means) >= 3:
        # 新名（2026-12-02）：避免和 Praat 的 jitter/shimmer 混淆。
        # Praat 的 shimmer (local, dB) 是「相邻周期振幅差」，
        # 我们这两个是「窗口间 / 窗口内 dB 标准差」，时间尺度差一个量级。
        # 旧名保留为 alias，不破坏已有报告和下游。
        inter = float(np.std(means))     # 段均值之间的波动（慢变化）
        intra = float(np.mean(stds))     # 段内标准差的均值（快变化）
        out["dbInterSegStd"] = inter
        out["dbIntraSegStd"] = intra
        out["dbSwing"] = inter           # alias，旧名
        out["dbJitter"] = intra          # alias，旧名
    return out


def speaking_rate(segments, duration):
    """语速——每秒多少字。

    需要转写结果（逐句带起止时间）。没有转写就返回空。
    只统计"有实际文字"的句子，纯标点不算。

    为什么加：
        语速是"急不急"最直接的指标。同样一句话，催的时候快，敷衍的时候慢。
        而且它不依赖任何声学模型，纯粹是数出来的，可信度高。

    返回：
        charsPerSec   每秒字符数（中文字符 + 英文单词粗略折算）
        speechDensity 有字时间 / 总时长（"说话占了多少时间"）
        segmentCount  句子数
        avgSegmentSec 平均每句时长
    """
    if not segments or not duration or duration <= 0:
        return {}
    total_chars = 0
    speaking_sec = 0.0
    used = 0
    for sg in segments:
        try:
            a = float(sg.get("start", 0))
            b = float(sg.get("end", 0))
        except Exception:
            continue
        txt = str(sg.get("text") or "")
        # 中文字按字算，英文按 1.5 字/词粗算（避免"hello"算成 5 字）
        cn = sum(1 for ch in txt if "\u4e00" <= ch <= "\u9fff")
        en_words = len([w for w in txt.split() if any(c.isalpha() for c in w)])
        chars = cn + int(en_words * 1.5)
        if chars < 1:
            continue
        total_chars += chars
        speaking_sec += max(0.0, b - a)
        used += 1
    if used < 1 or speaking_sec <= 0:
        return {}
    return {
        "charsPerSec": float(total_chars / speaking_sec),
        "speechDensity": float(min(1.0, speaking_sec / duration)),
        "segmentCount": used,
        "avgSegmentSec": float(speaking_sec / used),
    }

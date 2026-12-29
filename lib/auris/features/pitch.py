# -*- coding: utf-8 -*-
"""基频追踪、平滑与八度/上限修正、共振峰。

由 lib/prosody.py 按职责拆出的模块；测量/文案逻辑与原实现逐字一致。
"""

import numpy as np


def median_smooth(f0, k=5, limit=3.0):
    """对基频做中值平滑：把偏离邻域中位数超过 limit 个半音的孤立点拉回去。"""
    out = f0.copy()
    n = len(f0)
    for i in range(n):
        if np.isnan(f0[i]):
            continue
        lo, hi = max(0, i - k), min(n, i + k + 1)
        seg = f0[lo:hi]
        seg = seg[~np.isnan(seg)]
        if len(seg) < 3:
            continue
        med = float(np.median(seg))
        if med <= 0:
            continue
        if abs(12.0 * np.log2(f0[i] / med)) > limit:
            out[i] = med
    return out


def track_pitch(y, sr, hop, n_fft, fmin, fmax):
    """双路基频追踪：pyin 为主，YIN 兜底。

    单用 pyin 有个实测的坑：某些说话人（CASIA 里的 wangzhe）整段返回 0 个
    有声帧，音频本身却完全正常（峰值 0.49、RMS 0.054）。换任何音域参数都救
    不回来，但 YIN 在同一文件上给出 137.8Hz，与频谱峰 141/148Hz 吻合。
    所以两路都跑，pyin 没帧的地方用 YIN 补。
    """
    import librosa

    f0, _voiced_flag, voiced_prob = librosa.pyin(
        y, fmin=fmin, fmax=fmax, sr=sr,
        frame_length=n_fft, hop_length=hop, fill_na=np.nan,
    )
    f0 = np.asarray(f0, dtype=float)

    # 覆盖率太低就补 YIN。阈值取 0.25：正常语音浊音占比远高于它。
    voiced_ratio = float(np.mean(~np.isnan(f0))) if len(f0) else 0.0
    if voiced_ratio < 0.25:
        try:
            fy = librosa.yin(y, fmin=fmin, fmax=fmax, sr=sr,
                             frame_length=n_fft, hop_length=hop)
            fy = np.asarray(fy, dtype=float)
            fy = np.where((fy >= fmin) & (fy <= fmax), fy, np.nan)
            n = min(len(f0), len(fy))
            merged = f0[:n].copy()
            fill = np.isnan(merged) & ~np.isnan(fy[:n])
            merged[fill] = fy[:n][fill]
            f0 = merged
        except Exception:
            pass
    return f0, voiced_prob


def fix_ceiling(f0, fmax, ratio=0.94, window=12):
    """修掉"贴着上限"的失控段。

    pyin 在噪声/气声段会一路猜成接近 fmax 的值（实测 498.9Hz 卡住 15 帧）。
    这种段不是基频，按邻域里偏低的那部分重建：取邻域内已确认值的 25 分位，
    再折到 fmax 的一半以下，避免把真高音也压掉。
    """
    out = f0.copy()
    n = len(f0)
    ceiling = fmax * ratio
    bad = (~np.isnan(f0)) & (f0 >= ceiling)
    if not bad.any():
        return out
    for i in range(n):
        if not bad[i]:
            continue
        lo, hi = max(0, i - window), min(n, i + window + 1)
        neigh = f0[lo:hi]
        neigh = neigh[(~np.isnan(neigh)) & (neigh < ceiling)]
        if len(neigh) >= 3:
            out[i] = float(np.percentile(neigh, 25))
        else:
            out[i] = np.nan
    return out


def fix_global_octave(f0, hi_hz=260.0, ratio=0.35):
    """整段被抬高一个八度时，把整段降回来。

    成人说话基频极少长期高于 260Hz。若中位已超过它，且"降一个八度"后的
    区间里也有可观数量的帧（说明不是偶然的高音），就判定为整体八度错误。
    """
    voiced = f0[~np.isnan(f0)]
    if len(voiced) < 20:
        return f0
    med = float(np.median(voiced))
    if med <= hi_hz:
        return f0
    lowered = voiced / 2.0
    # 降八度后落在合理人声区间（75-260Hz）的比例
    in_range = np.mean((lowered >= 75.0) & (lowered <= 260.0))
    if in_range >= ratio:
        return f0 / 2.0
    return f0


def fix_octaves(f0, window=9, tol=4.0):
    """八度校正：pyin 偶尔把一帧判成 2x 或 0.5x。

    逐帧看邻域（不含自己）的中位基频，若当前值偏离超过 tol 个半音，
    就在 {f0, 2*f0, 0.5*f0} 里挑最接近邻域中位的那个。
    """
    out = f0.copy()
    n = len(f0)
    for i in range(n):
        if np.isnan(f0[i]) or f0[i] <= 0:
            continue
        lo, hi = max(0, i - window), min(n, i + window + 1)
        neigh = np.concatenate([f0[lo:i], f0[i + 1:hi]])
        neigh = neigh[~np.isnan(neigh)]
        if len(neigh) < 4:
            continue
        ref = float(np.median(neigh))
        if ref <= 0:
            continue
        cands = [f0[i], f0[i] * 2.0, f0[i] * 0.5]
        best = f0[i]
        best_d = abs(12.0 * np.log2(f0[i] / ref))
        for c in cands[1:]:
            d = abs(12.0 * np.log2(c / ref))
            if d < best_d:
                best, best_d = c, d
        if best_d <= tol:
            out[i] = best
    return out


def extract_formants(y, sr, hop_s=0.01, max_formant=5000.0):
    """估计第一、第二共振峰（F1/F2）。**实验性，默认不接入分析流程。**

    想法：共振峰是声道的共振频率，由声道的长短粗细决定，声带和声道不随情绪变，
    所以它应该比基频更像"嗓音指纹"。

    **但实测没过验证**（2026-11-23，CASIA 1200 条 + 真人 3 条）：

    - 同一个人内部，F1 中位从 349 跳到 1736（LPC 把谐波误当共振峰）
    - 同一人不同情绪间 F1 差 251 Hz，不同人同一情绪间差 259 Hz，比值只有 1.03
    - 换成"平均谱包络"法后，F1/F2 常常落在同一个峰的两个局部极大上（391/500、289/305）
    - 真人三条录音（同一人，三种语气）F1 从 511 到 671，变化 31%

    根因不是算法细节：**1-3 秒的短句上，共振峰估计本身就不稳定**。
    要真正做说话人识别，需要长语音 + 专门的 x-vector / i-vector 模型，
    不是在一段短音频上算两个峰能解决的。

    保留这个函数是为了以后能用长音频重测；分析流程默认不调用它。

    方法：LPC（线性预测编码）。对每个浊音帧：
      1. 预加重 + 加窗
      2. 用 Levinson-Durbin 求 LPC 系数
      3. 求 LPC 多项式的根，取虚部换算成频率
      4. 在 90-5000Hz 范围内按顺序取前两个稳定峰作为 F1/F2

    只对浊音帧算（清音/静音没有共振峰结构）。
    返回 (f1, f2, times)，和逐帧曲线等长，非浊音帧为 NaN。
    """
    import librosa

    hop = max(1, int(round(sr * hop_s)))
    n_win = 1024
    order = int(2 + sr / 1000)  # 常见取法：2 + fs/1000

    # 先拿到基频，只在浊音帧上算
    f0, _prob = track_pitch(y, sr, hop, 2048, 75.0, 400.0)
    n_frames = len(f0)
    times = librosa.times_like(f0, sr=sr, hop_length=hop)

    f1 = np.full(n_frames, np.nan)
    f2 = np.full(n_frames, np.nan)
    if n_frames == 0:
        return f1, f2, times

    # 预加重：提升高频，补偿声门波的频谱倾斜
    pre = np.append(y[0], y[1:] - 0.97 * y[:-1])

    for i in range(n_frames):
        if np.isnan(f0[i]):
            continue
        start = i * hop
        frame = pre[start:start + n_win]
        if len(frame) < n_win:
            break
        # 汉明窗 + 轻微去直流
        frame = frame - frame.mean()
        frame = frame * np.hamming(n_win)
        if np.max(np.abs(frame)) < 1e-6:
            continue
        try:
            # LPC 系数
            a = librosa.lpc(frame, order=order)
            # 求根
            roots = np.roots(a)
            # 只保留上半平面（虚部 > 0）
            roots = roots[np.imag(roots) > 0]
            if len(roots) == 0:
                continue
            # 极点频率和带宽：带宽 = -ln|r| * fs / pi
            # 真实共振峰的带宽通常在 50-400Hz；虚假极点带宽很大或很小。
            freqs = np.abs(np.arctan2(np.imag(roots), np.real(roots))) * (sr / (2.0 * np.pi))
            mags = np.abs(roots)
            bandwidths = -np.log(np.clip(mags, 1e-9, 1.0)) * (sr / np.pi)
            keep = (freqs > 90.0) & (freqs < max_formant) & (bandwidths > 30.0) & (bandwidths < 600.0)
            freqs = freqs[keep]
            if len(freqs) < 2:
                continue
            freqs = np.sort(freqs)
            # F1 取最低的真实极点；F2 取比 F1 高至少 250Hz 的下一个
            f1_cand = float(freqs[0])
            higher = freqs[freqs > f1_cand + 250.0]
            if len(higher) == 0:
                continue
            f1[i] = f1_cand
            f2[i] = float(higher[0])
        except Exception:
            continue

    # 平滑：去掉孤立的跳变（LPC 偶尔会选到错误的峰）
    for arr in (f1, f2):
        for i in range(1, len(arr) - 1):
            if np.isnan(arr[i]):
                continue
            neigh = [x for x in (arr[i-1], arr[i+1]) if not np.isnan(x)]
            if len(neigh) == 2:
                med = float(np.median(neigh))
                if med > 0 and abs(12.0 * np.log2(arr[i] / med)) > 6.0:
                    arr[i] = med

    return f1, f2, times

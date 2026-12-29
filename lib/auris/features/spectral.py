# -*- coding: utf-8 -*-
"""频谱特征与 MFCC。

由 lib/prosody.py 按职责拆出的模块；测量/文案逻辑与原实现逐字一致。
"""

import numpy as np


def spectral_features(y, sr, hop, n_fft=2048):
    """逐帧频谱特征——比韵律特征更能区分情绪的那几维。

    为什么加这个：
        现在的 18 个汇总特征全是「音高/能量/浊音」这一类。用 CNEV 的 1,485 条
        情绪发声实测（1-NN 留一法，5 类情绪）：

            插件现有 5 维韵律        57.2%（随机 20.6%）
            openSMILE 62 维声学      81.3%（随机 22.8%）

        差的 24 个百分点主要来自**频谱形状**——同样是"大声说话"，
        愤怒是"尖锐紧绷"（高频多），悲伤是"闷"（高频少）。只看音量和音高
        分不开这两者，看频谱形状可以。

    选这四维的理由（都不用 LPC 求根，鲁棒）：
        centroid  频谱质心       —— 声音的"亮度"，愤怒/恐惧偏高
        rolloff   85% 滚降点     —— 高频能量边界
        flatness  频谱平坦度     —— 噪声性 vs 谐波性，气声/嘶吼会升高
        hnr       谐噪比         —— 嗓音沙哑度，用自相关估计

    ⚠️ 没有用共振峰 F1/F2。代码里 extract_formants 那份注释写得很清楚：
    1-3 秒短句上 LPC 求根不稳定（同一人 F1 从 349 跳到 1736），已实测失败。
    频谱统计比共振峰鲁棒得多，不需要解多项式。

    返回 dict，每个值是逐帧数组（和 f0 等长）。
    """
    import librosa

    n_frames = len(y) // hop + 1
    centroid = np.full(n_frames, np.nan)
    rolloff = np.full(n_frames, np.nan)
    flatness = np.full(n_frames, np.nan)
    hnr = np.full(n_frames, np.nan)
    if n_frames == 0:
        return {"centroid": centroid, "rolloff": rolloff,
                "flatness": flatness, "hnr": hnr}

    # 预加重，和共振峰那边保持一致（提升高频，补偿声门波倾斜）
    pre = np.append(y[0], y[1:] - 0.97 * y[:-1]) if len(y) > 1 else y

    # 样本数不够一个 n_fft（2048 点 = 128ms@16k）时不能做 STFT：
    # librosa 会补零凑够，结果是「测出来的假值」——违背项目
    # 「测不到留 NaN，不编 0」的原则（F4，2026-11-30）。
    # 实测回归语料里有 22/23/26/36 样本的极短片段，
    # 之前会触发 UserWarning 并得到补零后的频谱，这里直接置 NaN。
    if len(pre) < n_fft:
        return {"centroid": centroid, "rolloff": rolloff,
                "flatness": flatness, "hnr": hnr}

    S = np.abs(librosa.stft(pre, n_fft=n_fft, hop_length=hop)) ** 2
    freqs = librosa.fft_frequencies(sr=sr, n_fft=n_fft)
    n = min(n_frames, S.shape[1])

    if n > 0:
        centroid[:n] = librosa.feature.spectral_centroid(
            S=S, sr=sr, freq=freqs)[0][:n]
        rolloff[:n] = librosa.feature.spectral_rolloff(
            S=S, sr=sr, freq=freqs, roll_percent=0.85)[0][:n]
        flatness[:n] = librosa.feature.spectral_flatness(S=S)[0][:n]

    # HNR：用归一化自相关在基频周期处的峰值估计。
    # 浊音帧自相关在周期处有明显峰（HNR 高），气声/噪声帧没有（HNR 低）。
    for i in range(n):
        start = i * hop
        frame = y[start:start + n_fft]
        if len(frame) < n_fft:
            break
        frame = frame - frame.mean()
        e = float(np.dot(frame, frame))
        if e < 1e-10:
            continue
        # FFT 算自相关，比直接卷积快
        nfft2 = 1 << int(np.ceil(np.log2(2 * n_fft - 1)))
        spec = np.fft.rfft(frame, n=nfft2)
        ac = np.fft.irfft(spec * np.conj(spec), n=nfft2)[:n_fft]
        if ac[0] <= 0:
            continue
        ac = ac / ac[0]
        # 在 60-500Hz 对应的滞后范围里找峰
        lo = max(1, int(sr / 500.0))
        hi = min(n_fft - 1, int(sr / 60.0))
        if hi <= lo:
            continue
        peak = float(np.max(ac[lo:hi]))
        peak = min(peak, 0.999999)
        # 换算成 dB：r = HNR/(1+HNR)
        hnr[i] = float(10.0 * np.log10(max(peak, 1e-6) / max(1.0 - peak, 1e-6)))

    return {"centroid": centroid, "rolloff": rolloff,
            "flatness": flatness, "hnr": hnr}


def mfcc_features(y, sr, n_mfcc=13, with_std=False):
    """MFCC 均值（13 维），可选拼上标准差（26 维）。

    实测（144 条 CASIA，标准化欧氏 + 留一最近邻）：
      仅均值 13 维  分人 86.1%  同人平衡 66.1%
      均值+SD 26 维 分人 81.2%  同人平衡 66.9%
    **标准差那部分不稳定，加进去反而拉低分人准确率**，所以默认不要。

    距离度量也很关键：
      余弦           分人 77.1%
      原始欧氏       分人 79.2%
      标准化欧氏     分人 81.2%（26维）/ 86.1%（13维）
    → 必须逐维标准化，MFCC 各维量纲差很多。
    """
    import librosa
    m = librosa.feature.mfcc(y=y, sr=sr, n_mfcc=n_mfcc, n_fft=1024, hop_length=160)
    mean = m.mean(axis=1)
    if not with_std:
        return mean.astype(float)
    return np.concatenate([mean, m.std(axis=1)]).astype(float)


def mfcc_distance(a, b, scale=None):
    """两段 MFCC 的标准化欧氏距离。

    scale 是逐维标准差（批量算出来的）。单次比较时拿不到全局统计，
    传 None 会退化成原始欧氏——那个判别力差一截（79% vs 86%）。
    所以批量场景请先用 batch_mfcc_scale 算好 scale 再传进来。
    """
    if a is None or b is None or len(a) != len(b):
        return None
    x = np.asarray(a, dtype=float)
    y_ = np.asarray(b, dtype=float)
    if scale is not None:
        s = np.asarray(scale, dtype=float)
        s = np.where(s < 1e-9, 1.0, s)
        x = x / s
        y_ = y_ / s
    return round(float(np.sqrt(((x - y_) ** 2).sum())), 4)


def batch_mfcc_scale(features):
    """一批 MFCC 特征的逐维标准差，供 mfcc_distance 标准化用。"""
    X = np.asarray(features, dtype=float)
    if X.ndim != 2 or len(X) < 2:
        return None
    s = X.std(axis=0)
    return [float(v) for v in np.where(s < 1e-9, 1.0, s)]


def mfcc_verdict(distance, scale=None):
    """把 MFCC 距离翻成一句人话。**只在同一录音条件下有意义。**

    实测发现一个严重限制（2026-11-24）：

      同一人同一设备:  24.15 – 45.22
      不同人不同设备:  42.67 – 74.76   ← 和上面重叠
      CASIA 内部:      同人 90.13 / 异人 77.38   ← 同人反而更远！

    原因：MFCC 直接描述频谱包络，对麦克风、降噪、编码敏感。
    跨设备时"录音条件差异"会盖过"说话人差异"。

    所以：
      - 同一批录音（同设备同环境）内比较，MFCC 有参考价值（分人 86%）
      - 跨来源比较，**不可用**——阈值怎么调都会错

    批量场景请用 speaker_embedding（Resemblyzer），它做过信道补偿。
    """
    if distance is None:
        return None
    if scale is not None:
        # 标准化口径（同一批录音内部）
        if distance <= 3.4:
            return "很可能同一个人（MFCC，仅同批录音可信）"
        if distance <= 4.5:
            return "可能是同一个人（MFCC，仅同批录音可信）"
        if distance <= 5.6:
            return "说不准（MFCC，仅同批录音可信）"
        return "很可能不是同一个人（MFCC，仅同批录音可信）"
    # 原始欧氏口径（跨设备时不可靠，只给参考）
    if distance <= 40:
        return "距离很近（MFCC，仅同批录音可信）"
    if distance <= 80:
        return "距离中等（MFCC，跨录音设备时不可信）"
    return "距离较远（MFCC，跨录音设备时不可信）"

# -*- coding: utf-8 -*-
"""单段音频的综合韵律分析（analyze）。

由 lib/prosody.py 按职责拆出的模块；测量/文案逻辑与原实现逐字一致。
"""

import numpy as np

from auris.config import _scipy_signal, cfg_num
from auris.features.loudness import lufs_integrated, lufs_range
from auris.features.pitch import fix_ceiling, fix_global_octave, fix_octaves, median_smooth, track_pitch
from auris.features.spectral import spectral_features
from auris.features.voice_activity import resolve_vad_backend, silero_speech_mask, webrtc_speech_mask


def analyze(y, sr, hop_s=0.01, fmin=75.0, fmax=400.0, fast_pitch=False):
    """返回逐帧的曲线表。帧率由 hop_s 决定（默认 100 帧/秒）。"""
    import librosa

    hop = max(1, int(round(sr * hop_s)))
    n_fft = 2048

    if fast_pitch:
        # 声音地图只需要稳定的基频中位数，不值得跑 pyin 的 Viterbi 解码；
        # YIN 在 20 帧/秒下是毫秒级，2 小时音频也能做便宜的第一遍。
        fy = librosa.yin(y, fmin=fmin, fmax=fmax, sr=sr,
                         frame_length=n_fft, hop_length=hop)
        fy = np.asarray(fy, dtype=float)
        f0 = np.where((fy >= fmin) & (fy <= fmax), fy, np.nan)
        voiced_prob = None
    else:
        f0, voiced_prob = track_pitch(y, sr, hop, n_fft, fmin, fmax)
    times = librosa.times_like(f0, sr=sr, hop_length=hop)

    rms = librosa.feature.rms(y=y, frame_length=n_fft, hop_length=hop)[0]
    rms = np.pad(rms, (0, max(0, len(times) - len(rms))), mode="edge")[: len(times)]
    peak = float(np.max(rms)) if len(rms) else 0.0

    # 整段是数字静音（全 0）时，peak 也是 0。
    # 旧写法 np.maximum(rms,1e-8)/max(peak,1e-8) 在两者都是 1e-8 时比值等于 1，
    # log10(1)=0，于是纯静音被算成"满音量"，再配上 pyin 的无效输出就成了 100% 浊音。
    # 这里显式处理：整段无能量就直接给 -80dB。
    if peak <= 1e-8:
        db = np.full(len(times), -80.0)
    else:
        db = 20.0 * np.log10(np.maximum(rms, 1e-12) / peak)
        db = np.clip(db, -80.0, 0.0)

    # 标准响度（2026-12-02）：上面的 db 是"相对本段峰值"，跨录音不可比。
    # 这里按 ITU-R BS.1770-4 算绝对响度。
    lufs = None
    lufs_rng = None
    try:
        lufs = lufs_integrated(y, sr)
        lufs_rng = lufs_range(y, sr)
    except Exception:
        pass

    # 静音判定（2026-12-02 改）：优先用 VAD，退回能量阈值。
    #
    # 为什么改：能量阈值答的是「有没有声音」，VAD 答的是「是不是人在说话」。
    # 实测纯噪声能量很高 → 能量法判「不静音」，但它显然不是说话。
    # Google Research 2026 实测 Silero 显著优于 WebRTC 和 RMS。
    vad_backend = resolve_vad_backend()
    speech_mask = None
    if vad_backend == "silero":
        speech_mask = silero_speech_mask(y, sr, hop_s)
    elif vad_backend == "webrtcvad":
        speech_mask = webrtc_speech_mask(y, sr, hop_s)
    if speech_mask is not None and len(speech_mask) < len(times):
        speech_mask = np.pad(speech_mask, (0, len(times) - len(speech_mask)),
                             mode="edge")
    elif speech_mask is not None:
        speech_mask = speech_mask[:len(times)]
    if speech_mask is None:
        vad_backend = "rms"

    # 能量阈值（VAD 不可用时的兜底，逻辑和原来完全一致）
    # 取能量分布的 P10 往上 12dB，避免整体音量小的录音全被判成静音。
    if peak <= 1e-8:
        silent_threshold_db = -79.0
    else:
        silent_threshold_db = float(min(-35.0, max(-60.0, np.percentile(db, 10) + 12.0)))

    state = np.full(len(times), "silence", dtype=object)
    for i in range(len(times)):
        if vad_backend != "rms":
            # VAD 说这里没人说话 → silence
            if not speech_mask[i]:
                state[i] = "silence"
            elif not np.isnan(f0[i]):
                state[i] = "voiced"
            else:
                state[i] = "unvoiced"
        else:
            if db[i] <= silent_threshold_db:
                state[i] = "silence"
            elif not np.isnan(f0[i]):
                state[i] = "voiced"
            else:
                state[i] = "unvoiced"

    # pyin 会给出八度错误（跳到 2x 或 0.5x）。先按邻域一致性把整倍跳变拉回来，
    # 再做中值平滑去掉剩下的孤立跳变。置信度只用来剔除极低分的猜测，
    # 不能用高阈值——合成音/有底噪的录音置信度普遍偏低。
    f0 = fix_ceiling(f0, fmax)
    f0 = fix_global_octave(f0)
    f0 = fix_octaves(f0, window=9, tol=4.0)
    # 兜底：落在 fmin 以下的不是基频（fix_octaves 有时会把低音再折半），丢掉。
    f0 = np.where(f0 < fmin, np.nan, f0)
    # 置信度只剔除 pyin 给出的极低分猜测；YIN 补进来的帧本来就没有概率，
    # 用 voiced_prob 全量过滤会把它们又抹掉。
    conf_floor = 0.01
    if voiced_prob is not None:
        prob = np.asarray(voiced_prob, dtype=float)
        if len(prob) == len(f0):
            too_low = (prob < conf_floor) & ~np.isnan(f0)
            # 只清掉"低分且与邻域不一致"的帧，别误伤 YIN 补的整段
            if too_low.any():
                smoothed = median_smooth(f0, 5, limit=2.5)
                f0 = np.where(too_low & (np.abs(12.0 * np.log2(np.where(f0 > 0, f0, 1.0) / np.where(smoothed > 0, smoothed, 1.0))) > 6.0), np.nan, f0)
    f0 = median_smooth(f0, 5, limit=2.5)

    voiced = f0[~np.isnan(f0)]
    ref_hz = float(np.median(voiced)) if len(voiced) else 0.0
    semitone = np.full(len(f0), np.nan)
    if ref_hz > 0:
        m = ~np.isnan(f0)
        semitone[m] = 12.0 * np.log2(f0[m] / ref_hz)

    # 局部参考：按 2 秒窗口各自取中位，用来发现"换腔/换人"。
    # 全片中位在整段同一腔调时没问题，但一段里换了发声位置（或换了人）时，
    # 后半段会被算成"高出十几半音"，而工具不会说这可能是另一个腔。
    local_ref = np.full(len(f0), np.nan)
    if len(times) > 0 and ref_hz > 0:
        win_s = 2.0
        for i in range(len(times)):
            lo_t, hi_t = times[i] - win_s / 2, times[i] + win_s / 2
            m2 = (times >= lo_t) & (times <= hi_t) & ~np.isnan(f0)
            if np.sum(m2) >= 8:
                local_ref[i] = float(np.median(f0[m2]))
    # 局部参考相对全片中位的偏移（半音）：超过 ±4 说明这一段和整段不是一个腔
    drift = np.full(len(f0), np.nan)
    if ref_hz > 0:
        m3 = ~np.isnan(local_ref)
        drift[m3] = 12.0 * np.log2(local_ref[m3] / ref_hz)

    # ------------------------------------------------------------------
    # 音高振荡（旧名 jitter / 微颤）。2026-11-27 重做。
    #
    # 旧实现：0.11 秒窗口里的半音 std。
    #   问题：这个窗口和「语调」是同一个尺度。真人微颤 4-12 Hz，
    #   语调滑动 1-3 Hz，在 0.11 秒（分辨率约 9 Hz）里根本分不开。
    #   实测：真实录音里旧 jitter 前 10% 的帧，80% 落在「窗口内单调滑动」。
    #   它测的不是抖，是「语调在动」。
    #
    # 新实现：3-12 Hz 带通后取 RMS，窗口 0.5 秒。
    #   实测分离比：带通 176× vs 旧做法 27×（六条已知答案的合成音频）。
    #   窗口必须 >= 0.5 秒：频率分辨率 ≈ 1/窗口，短了分不开 2 Hz 和 5 Hz。
    #
    # 四层闸门，任一不过就留 NaN：
    #   1. 本帧 voiced —— 噪声的 f0 是随机的，带通后 RMS 高达 1.31，
    #      比真微颤 0.73 还高。不给这道闸，安静的录音会被判成最抖。
    #   2. 窗口内无 >6 半音阶跃 —— 管跨八度断口（实测残差会到 1.0）。
    #   3. 窗口覆盖率 >= 80% —— 管大片断裂。
    #   4. 过零率 >= 4 Hz —— 管滑音。
    #      滑音是单调下降（过零 0 次），微颤是来回（5 Hz → 8 次/秒）。
    #      实测滑音中位 0.0 Hz，微颤中位 8.0 Hz，完全分开。
    #      但滑音**两端拐弯处**过零会到 10-14 Hz，所以判据用分位数不用峰值。
    # ------------------------------------------------------------------
    OSC_LO, OSC_HI = 3.0, 12.0      # Hz，微颤频带
    OSC_HALF = 25                    # ±25 帧 = 0.5 秒窗
    OSC_MIN_ZC = 4.0                 # 过零率下限（Hz）

    pitch_osc = np.full(len(f0), np.nan)
    pitch_osc_rate = np.full(len(f0), np.nan)
    voiced_mask = ~np.isnan(f0)

    # 闸门 0：整段音域极窄且 f0 贴着搜索下限 → 机械声/纯音。
    #
    # 为什么需要这道闸：f0 追踪在噪声上会被钉在下限附近来回抖
    # （实测 car.wav：2819 个浊音帧只有 14 个不同值，min=75.0 max=84.2），
    # 这个「钉死 + 小抖动」在 3-12 Hz 带通后成了持续振荡，
    # 报出 0.0999 的假微颤。
    #
    # 判据和 _detect_nonverbal 里的 narrow 同源：
    # 音域 < 3 半音 且 贴下限，说明没有真实的音高变化，
    # 此时算振荡没有意义。
    _voiced_vals = f0[voiced_mask]
    _osc_disabled = False
    if len(_voiced_vals) >= 20:
        _range_st = 12.0 * np.log2(
            float(np.max(_voiced_vals)) / max(1e-6, float(np.min(_voiced_vals))))
        try:
            _fmin = cfg_num("XIYOUNG_AUDIO_F0_MIN", 75.0)
        except Exception:
            _fmin = 75.0
        _med = float(np.median(_voiced_vals))
        if _range_st < 3.0 and _med <= _fmin * 1.15:
            _osc_disabled = True
    if fast_pitch:
        # 地图用逐 2 秒格的小窗估计 singing 信号，不在整条音频上逐帧做带通。
        _osc_disabled = True

    # 预先算半音序列（相对全片中位）
    st_seq = np.full(len(f0), np.nan)
    if ref_hz > 0:
        mst = ~np.isnan(f0)
        st_seq[mst] = 12.0 * np.log2(f0[mst] / ref_hz)

    def _bandpass_rms_zc(vals, ts):
        """返回 (rms, zero_cross_rate_hz, dur)。数据不够返回 (nan, 0, 0)。"""
        v = ~np.isnan(vals)
        if v.sum() < 10:
            return np.nan, 0.0, 0.0
        y = vals[v]
        x = ts[v]
        y = y - float(np.mean(y))
        dt = (x[-1] - x[0]) / max(1, len(y) - 1)
        if dt <= 0:
            return np.nan, 0.0, 0.0
        fs = 1.0 / dt
        # 频率分辨率不够就放弃，宁可没值也不要给个假值
        if fs < OSC_HI * 2.5:
            return np.nan, 0.0, 0.0
        try:
            # 2026-12-06：scipy 改成惰性导入（见文件头 _scipy_signal）。
            # 只有真的算振荡时才付这个 1.5 秒的启动开销。
            _sp = _scipy_signal()
            if _sp is None:
                return np.nan, 0.0, 0.0
            sos = _sp.butter(
                2, [OSC_LO / (fs / 2), min(OSC_HI, fs / 2 * 0.95) / (fs / 2)],
                btype="band", output="sos")
            f = _sp.sosfiltfilt(sos, y)
        except Exception:
            return np.nan, 0.0, 0.0
        rms = float(np.sqrt(np.mean(f ** 2)))
        zc = int(np.sum(np.diff(np.sign(f)) != 0))
        dur = float(x[-1] - x[0])
        return rms, (zc / dur if dur > 0 else 0.0), dur

    for i in range(len(f0)):
        if _osc_disabled:
            break                                             # 闸门 0
        if not voiced_mask[i]:
            continue                                          # 闸门 1
        lo, hi = max(0, i - OSC_HALF), min(len(f0), i + OSC_HALF + 1)
        seg = st_seq[lo:hi]
        seg_t = times[lo:hi]
        v = ~np.isnan(seg)
        span = hi - lo
        if span <= 0 or v.sum() < 0.8 * span:
            continue                                          # 闸门 3
        y = seg[v]
        if len(y) < 3:
            continue
        if float(np.max(y) - np.min(y)) > 6.0:
            continue                                          # 闸门 2（阶跃）
        rms, zc_rate, dur = _bandpass_rms_zc(seg, seg_t)
        if np.isnan(rms) or dur <= 0:
            continue
        pitch_osc_rate[i] = zc_rate
        if zc_rate < OSC_MIN_ZC:
            continue                                          # 闸门 4（滑音）
        pitch_osc[i] = rms

    # 频谱特征：情绪分类比韵律特征更有用（见 spectral_features 的注释）
    try:
        spec = spectral_features(y, sr, hop, n_fft)
    except Exception:
        # 算不出来不该让整个分析失败——这四维是增强，不是必需
        empty = np.full(len(times), np.nan)
        spec = {"centroid": empty, "rolloff": empty,
                "flatness": empty, "hnr": empty}

    return {
        "times": times,
        "f0": f0,
        "semitone": semitone,
        "pitchOscillation": pitch_osc,
        "pitchOscillationRate": pitch_osc_rate,
        "db": db,
        "state": state,
        "lufs": lufs,
        "lufsRange": lufs_rng,
        "ref_hz": ref_hz,
        "local_ref": local_ref,
        "drift": drift,
        "hop_s": hop / sr,
        "spectral": spec,
        # 实际使用的 VAD 后端（silero / webrtcvad / rms）。注意：resolve_vad_backend()
        # 说 silero/webrtcvad 可用，但 mask 运行期返回 None 时这里会实际回退成
        # "rms"；调用方必须以这个字段为准，不能自己再解析一次。
        "vadBackend": vad_backend,
    }

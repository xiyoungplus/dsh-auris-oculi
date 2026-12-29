# -*- coding: utf-8 -*-
"""VAD 后端解析与语音掩码。

由 lib/prosody.py 按职责拆出的模块；测量/文案逻辑与原实现逐字一致。
"""

import numpy as np

from auris.config import cfg_str


_VAD_CACHE = {}


def silero_speech_mask(y, sr, hop_s=0.01, min_silence_ms=200):
    """用 Silero VAD 算逐帧「这里是不是人在说话」。失败返回 None。"""
    if "silero" in _VAD_CACHE and _VAD_CACHE["silero"] is None:
        return None
    key = "silero"
    try:
        if key not in _VAD_CACHE:
            from silero_vad import load_silero_vad
            _VAD_CACHE[key] = load_silero_vad(onnx=True)
        model = _VAD_CACHE[key]
    except Exception:
        _VAD_CACHE[key] = None
        return None
    try:
        import torch
        from silero_vad import get_speech_timestamps
        ts = get_speech_timestamps(
            torch.from_numpy(np.asarray(y, dtype=np.float32)), model,
            sampling_rate=sr,
            return_seconds=False,
            min_speech_duration_ms=100,
            min_silence_duration_ms=int(min_silence_ms),
        )
    except Exception:
        return None
    hop = max(1, int(round(sr * hop_s)))
    n = len(y) // hop + 1
    mask = np.zeros(n, dtype=bool)
    for seg in ts:
        a = int(seg["start"]) // hop
        b = int(seg["end"]) // hop
        mask[max(0, a):min(n, b)] = True
    return mask


def webrtc_speech_mask(y, sr, hop_s=0.01):
    """用 webrtcvad 算逐帧语音掩码。失败返回 None。"""
    try:
        import webrtcvad
    except Exception:
        return None
    try:
        vad = webrtcvad.Vad(2)   # 0-3，2 是中等保守
        if sr not in (8000, 16000, 32000, 48000):
            return None
        frame_ms = 20
        n_samples = int(sr * frame_ms / 1000)
        hop = max(1, int(round(sr * hop_s)))
        n = len(y) // hop + 1
        mask = np.zeros(n, dtype=bool)
        y16 = np.clip(np.asarray(y, dtype=np.float32), -1.0, 1.0)
        pcm = (y16 * 32767).astype(np.int16)
        for s in range(0, len(pcm) - n_samples + 1, n_samples):
            chunk = pcm[s:s + n_samples]
            try:
                if vad.is_speech(chunk.tobytes(), sr):
                    a = s // hop
                    b = (s + n_samples) // hop
                    mask[max(0, a):min(n, b)] = True
            except Exception:
                continue
        return mask
    except Exception:
        return None


def resolve_vad_backend():
    """按配置和可用性决定用哪个 VAD。

    auto: silero > webrtcvad > none（none = 退回能量阈值）
    """
    want = (cfg_str("XIYOUNG_AUDIO_VAD_BACKEND", "auto") or "auto").lower()
    if want not in ("auto", "silero", "webrtcvad", "rms"):
        want = "auto"
    if want == "rms":
        return "rms"
    if want == "silero":
        try:
            from silero_vad import load_silero_vad  # noqa: F401
            return "silero"
        except Exception:
            return "rms"
    if want == "webrtcvad":
        try:
            import webrtcvad  # noqa: F401
            return "webrtcvad"
        except Exception:
            return "rms"
    # auto
    try:
        from silero_vad import load_silero_vad  # noqa: F401
        return "silero"
    except Exception:
        pass
    try:
        import webrtcvad  # noqa: F401
        return "webrtcvad"
    except Exception:
        return "rms"

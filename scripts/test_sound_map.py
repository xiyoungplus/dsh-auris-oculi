import sys
import tempfile
from pathlib import Path
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "lib"))
import prosody


def main():
    assert prosody._is_singing_like(0.99, 0.1, 0.2, 2.0)
    assert not prosody._is_singing_like(0.99, 0.1, 0.2, 2.0, voiced_min=0.97, switch_max=0.3, jitter_min=0.55)

    sr = 16000
    y = np.zeros(sr * 4, dtype=np.float32)
    times = np.arange(0.0, 4.0, 0.05)
    f0 = np.full(len(times), 200.0)
    state = np.array(["voiced"] * len(times), dtype=object)
    a = {
        "times": times,
        "f0": f0,
        "state": state,
        "pitchOscillation": np.full(len(times), np.nan),
        "hop_s": 0.05,
        "ref_hz": 200.0,
    }
    sm = prosody.build_sound_map(y, sr, a, {}, bin_sec=2.0)
    assert len(sm["bins"]) == 2
    assert sm["bins"][0]["hasVoice"] is True
    assert sm["bins"][0]["f0Median"] == 200.0
    assert sm["bins"][0]["singingLike"] is False
    # 默认（未传 vad_backend）行为不变：不出现 rms 专属字段。
    assert "singingUnavailable" not in sm
    assert "vadBackend" not in sm

    # RMS 兜底：singingLike 不可用，全部 False、singingRuns=[]，并带说明。
    sm_rms = prosody.build_sound_map(y, sr, a, {}, bin_sec=2.0, vad_backend="rms")
    assert sm_rms["vadBackend"] == "rms"
    assert sm_rms["singingUnavailable"] is True
    assert sm_rms["singingRuns"] == []
    assert all(b["singingLike"] is False for b in sm_rms["bins"])
    assert "rms" in sm_rms["note"] and "singingLike 不可用" in sm_rms["note"]
    assert "webrtcvad-wheels" in sm_rms["note"]
    # 非 rms 的 VAD 仍保留原 singingLike 规则（不出现 singingUnavailable）。
    sm_webrtc = prosody.build_sound_map(y, sr, a, {}, bin_sec=2.0, vad_backend="webrtcvad")
    assert sm_webrtc["vadBackend"] == "webrtcvad"
    assert "singingUnavailable" not in sm_webrtc

    # ---- skip 预检：RMS 不是语音 VAD，只允许近乎全静音时跳过 ----
    from auris.cli import _should_skip_transcription
    # 旁白：silence=0.000，RMS 下 segment 规则会把整段误判 background（speech≈0），不能跳。
    assert _should_skip_transcription("rms", 24.0, 0.0, 0.000, 0.95) is False
    # 唱歌：silence=0.106，同样不能跳。
    assert _should_skip_transcription("rms", 24.0, 0.0, 0.106, 0.9) is False
    # 纯静音（state 几乎全是 silence、几乎无浊音）→ 允许跳过。
    assert _should_skip_transcription("rms", 110.0, 0.0, 1.0, 0.0) is True
    # 有能量但无 f0 的环境音（RMS 下 silence 低）→ 不跳，宁可慢也不丢内容。
    assert _should_skip_transcription("rms", 110.0, 0.0, 0.0, 0.0) is False
    # 短音频不跳（沿用原行为）。
    assert _should_skip_transcription("rms", 8.0, 0.0, 1.0, 0.0) is False
    # 真 VAD（silero/webrtcvad）沿用 speech 占比 < 1% 判据。
    assert _should_skip_transcription("webrtcvad", 110.0, 0.0, 0.0, 0.0) is True
    assert _should_skip_transcription("silero", 24.0, 5.0, 0.0, 0.5) is False
    assert _should_skip_transcription("silero", 24.0, 0.1, 0.0, 0.5) is True

    # ---- hop 传参：cli.py 必须用 a["hop_s"]，不能传 a.get("hop")（永远 None → 回落 0.01）----
    cli_src = (ROOT / "lib" / "auris" / "cli.py").read_text(encoding="utf-8")
    assert 'hop=a.get("hop"),' not in cli_src, "cli.py 仍有 hop=a.get('hop')：长音频时间轴会折半"
    assert cli_src.count('hop=a.get("hop_s") or a.get("hop")') >= 3, cli_src.count('hop=a.get("hop_s")')
    content_src = (ROOT / "lib" / "auris" / "content_class.py").read_text(encoding="utf-8")
    assert 'a.get("hop_s") or a.get("hop")' in content_src
    # --force-transcribe 必须进 argparse，且 skip 预检受它控制。
    assert '"--force-transcribe"' in cli_src
    assert "args.force_transcribe" in cli_src

    # contentClass 防御：预检跳过转写时不能报「正常说话 / trustworthy」。
    from auris.content_class import _classify_content
    cc = _classify_content({"vadBackend": "rms"}, transcript=None, transcript_status="no_speech_detected")
    assert cc["kind"] == "unknown", cc
    assert cc["trustworthy"] is False
    assert "no_speech_detected" not in cc["note"] and "预检" in cc["note"]
    # 有转写文字时仍按原逻辑判 speech。
    cc_ok = _classify_content({"vadBackend": "rms"}, transcript="你好", transcript_status="ok")
    assert cc_ok["kind"] == "speech", cc_ok

    # ---- 实际 VAD 后端回传：resolve 说 silero，但 mask 运行期返回 None 时必须回退 rms ----
    import auris.analysis as _an
    _orig_resolve, _orig_silero = _an.resolve_vad_backend, _an.silero_speech_mask
    try:
        _an.resolve_vad_backend = lambda: "silero"
        _an.silero_speech_mask = lambda *a, **k: None
        _fallback = _an.analyze(np.zeros(sr, dtype=np.float32), sr, hop_s=0.05, fast_pitch=True)
        assert _fallback.get("vadBackend") == "rms", _fallback.get("vadBackend")
    finally:
        _an.resolve_vad_backend, _an.silero_speech_mask = _orig_resolve, _orig_silero

    # cli 必须以 analyze 的实际值覆盖预解析值，且 summary/skip/soundMap 都在其后。
    assert 'vad_backend = a.get("vadBackend") or vad_backend' in cli_src
    assert cli_src.index('vad_backend = a.get("vadBackend")') < cli_src.index('summary["vadBackend"]')
    assert cli_src.index('vad_backend = a.get("vadBackend")') < cli_src.index('build_sound_map(')
    # RMS 下普通模式不调用 detect_singing，并标 singingUnavailable / singingLike=None。
    assert 'summary["singingUnavailable"] = True' in cli_src
    assert 'summary["singingLike"] = None' in cli_src
    assert 'detect_singing(a, summary)' in cli_src
    assert (cli_src.index('if str(vad_backend or "").strip().lower() == "rms":')
            < cli_src.index('_sing = detect_singing(a, summary)'))
    # 句级 singingLike 在 RMS 下也停用（不显示「疑似在唱的句子」）。
    assert '_seg["singingLike"] = False' in cli_src

    with tempfile.TemporaryDirectory() as td:
        p = Path(td) / "sound-map.csv"
        prosody.write_sound_map_csv(p, sm)
        header = p.read_text(encoding="utf-8").splitlines()[0]
        assert header == "start,end,dbFS,voiceRatio,hasVoice,f0Median,singingLike"

    # 稳定音调事件：合成 2 秒，1.0-1.5s 为 880Hz。
    y = np.zeros(sr * 2, dtype=np.float32)
    tt = np.arange(sr) / sr
    y[sr:sr + sr // 2] = (0.35 * np.sin(2 * np.pi * 880 * tt[:sr // 2])).astype(np.float32)
    # RMS 兜底：纯音会被 state 标成 voiced，detect_tonal_events 不能只扫 silence 帧。
    import auris.analysis as _an_tone
    _orig_r, _orig_s = _an_tone.resolve_vad_backend, _an_tone.silero_speech_mask
    _orig_w = _an_tone.webrtc_speech_mask
    try:
        _an_tone.resolve_vad_backend = lambda: "rms"
        a_rms = _an_tone.analyze(y, sr, hop_s=0.05, fast_pitch=True)
        assert a_rms.get("vadBackend") == "rms"
        assert any(s == "voiced" for s in a_rms["state"]), "纯音在 RMS 下应被标成 voiced"
        events_rms = prosody.detect_tonal_events(y, sr, a_rms)
        assert len(events_rms) == 1, events_rms
        assert abs(events_rms[0]["freqHz"] - 880) < 30
        assert events_rms[0]["start"] <= 1.05 and events_rms[0]["end"] >= 1.45
        # webrtcvad 也可能把纯音判成语音（state 里没有 silence 帧）：候选扫描仍要能找到。
        _an_tone.resolve_vad_backend = lambda: "webrtcvad"
        _an_tone.webrtc_speech_mask = lambda *args, **kwargs: np.ones(1000, dtype=bool)
        a_webrtc = _an_tone.analyze(y, sr, hop_s=0.05, fast_pitch=True)
        assert a_webrtc.get("vadBackend") == "webrtcvad"
        assert not any(s == "silence" for s in a_webrtc["state"]), "模拟 webrtcvad 把纯音判成语音"
        events_webrtc = prosody.detect_tonal_events(y, sr, a_webrtc)
        assert len(events_webrtc) == 1, events_webrtc
        assert abs(events_webrtc[0]["freqHz"] - 880) < 30
        # 非 RMS/webrtcvad 行为不变：silero 全判 silence 时仍按 silence 帧找到纯音。
        _an_tone.resolve_vad_backend = lambda: "silero"
        _an_tone.silero_speech_mask = lambda *args, **kwargs: np.zeros(1000, dtype=bool)
        a_sil = _an_tone.analyze(y, sr, hop_s=0.05, fast_pitch=True)
        assert a_sil.get("vadBackend") == "silero"
        events_sil = prosody.detect_tonal_events(y, sr, a_sil)
        assert len(events_sil) == 1, events_sil
    finally:
        _an_tone.resolve_vad_backend, _an_tone.silero_speech_mask = _orig_r, _orig_s
        _an_tone.webrtc_speech_mask = _orig_w
    # 当前环境默认后端下也必须有 tone 事件。
    a = prosody.analyze(y, sr, hop_s=0.05, fast_pitch=True)
    events = prosody.detect_tonal_events(y, sr, a)
    assert len(events) == 1, events
    assert abs(events[0]["freqHz"] - 880) < 30
    assert events[0]["start"] <= 1.05 and events[0]["end"] >= 1.45
    quiet = prosody.detect_quiet_events(a)
    assert any(e["kind"] == "quiet" and e["start"] <= 0.1 and e["end"] >= 0.9 for e in quiet), quiet
    assert any(e["kind"] == "quiet" and e["start"] >= 1.5 for e in quiet), quiet
    fake = [
        {"kind": "tone", "start": 1.0, "end": 1.5, "freqHz": 880},
        {"kind": "tone", "start": 2.0, "end": 2.6, "freqHz": 440},
        {"kind": "tone", "start": 3.0, "end": 3.4, "freqHz": 660},
    ]
    got, total, truncated = prosody.filter_sound_events(fake, {"kind": "tone", "minHz": 600, "maxHz": 950, "limit": 1})
    assert len(got) == 1 and total == 2 and truncated is True, (got, total, truncated)
    got, total, truncated = prosody.filter_sound_events(fake, {"start": 1.8, "end": 2.8})
    assert len(got) == 1 and got[0]["freqHz"] == 440 and total == 1 and truncated is False
    fake_quiet = [{"kind": "quiet", "start": 0.0, "end": 1.0, "medianDb": -80.0}]
    got, total, truncated = prosody.filter_sound_events(fake_quiet, {"kind": "quiet"})
    assert len(got) == 1 and total == 1 and truncated is False
    # quiet 没有 freqHz，minHz/maxHz 只过滤 tone，不能把 quiet 当 0 误杀。
    got, total, truncated = prosody.filter_sound_events(fake_quiet, {"kind": "quiet", "minHz": 700})
    assert len(got) == 1 and total == 1 and truncated is False, (got, total, truncated)
    got, total, truncated = prosody.filter_sound_events(fake_quiet, {"minHz": 700, "maxHz": 900})
    assert len(got) == 1 and got[0]["kind"] == "quiet", (got, total, truncated)
    # 无查询时也套默认 limit 50：长录音事件不能无界进入回执。
    many = [{"kind": "tone", "start": float(i), "end": float(i) + 0.5, "freqHz": 440.0} for i in range(60)]
    got, total, truncated = prosody.filter_sound_events(many, None)
    assert len(got) == 50 and total == 60 and truncated is True, (len(got), total, truncated)
    got, total, truncated = prosody.filter_sound_events(many[:2], None)
    assert len(got) == 2 and total == 2 and truncated is False, (len(got), total, truncated)
    got, total, truncated = prosody.filter_sound_events(many, {})
    assert len(got) == 50 and total == 60 and truncated is True, (len(got), total, truncated)
    got, total, truncated = prosody.filter_sound_events(many, {"limit": 500})
    assert len(got) == 60 and total == 60 and truncated is False, (len(got), total, truncated)
    # detect_sound_events 的事件时间随 offset_sec（--start）偏移。
    shifted = prosody.detect_sound_events(y, sr, a, offset_sec=60)
    tone_shifted = [e for e in shifted if e["kind"] == "tone"]
    assert len(tone_shifted) == 1, shifted
    assert tone_shifted[0]["start"] >= 60, tone_shifted
    assert abs(tone_shifted[0]["start"] - (events[0]["start"] + 60)) < 0.02, (tone_shifted, events)
    assert abs(tone_shifted[0]["end"] - (events[0]["end"] + 60)) < 0.02, (tone_shifted, events)
    assert prosody.detect_sound_events(y, sr, a)[0]["start"] < 10
    print("sound map checks passed")


if __name__ == "__main__":
    main()

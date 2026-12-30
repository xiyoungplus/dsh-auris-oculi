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

    with tempfile.TemporaryDirectory() as td:
        p = Path(td) / "sound-map.csv"
        prosody.write_sound_map_csv(p, sm)
        header = p.read_text(encoding="utf-8").splitlines()[0]
        assert header == "start,end,dbFS,voiceRatio,hasVoice,f0Median,singingLike"

    # 稳定音调事件：合成 2 秒，1.0-1.5s 为 880Hz。
    y = np.zeros(sr * 2, dtype=np.float32)
    tt = np.arange(sr) / sr
    y[sr:sr + sr // 2] = (0.35 * np.sin(2 * np.pi * 880 * tt[:sr // 2])).astype(np.float32)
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

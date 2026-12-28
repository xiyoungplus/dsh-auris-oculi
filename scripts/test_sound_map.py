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
    print("sound map checks passed")


if __name__ == "__main__":
    main()

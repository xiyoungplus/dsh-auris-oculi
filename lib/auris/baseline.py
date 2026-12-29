# -*- coding: utf-8 -*-
"""相对基线的分位数/z 分数与标签基线。

由 lib/prosody.py 按职责拆出的模块；测量/文案逻辑与原实现逐字一致。
"""

import numpy as np


# 各特征的"强度"方向：正数表示值越大越激烈
_STRENGTH_DIR = {
    "f0Median": +1,        # 音高升高
    "semitoneRange": +1,   # 音域变宽
    "pitchOscillationMedian": +1,   # 音高振荡变大
    "pitchOscillationP90": +1,
    "dbMedian": +1,        # 响度变大（dB 是负值，越大越响）
    "voicedRatio": -1,     # 浊音比升高通常意味着更平稳（反向）
    "trendSemitone": 0,    # 走向无固定方向，只作描述
}


def percentile_of(value, ref_values):
    """value 在 ref_values 里的百分位（0-100）。"""
    arr = np.asarray([v for v in ref_values if v is not None and np.isfinite(v)], dtype=float)
    if len(arr) < 5 or value is None or not np.isfinite(value):
        return None
    return round(float(np.mean(arr <= value) * 100), 1)


def zscore_of(value, ref_values):
    """value 相对 ref_values 的 z 分数。"""
    arr = np.asarray([v for v in ref_values if v is not None and np.isfinite(v)], dtype=float)
    if len(arr) < 5 or value is None or not np.isfinite(value):
        return None
    mu = float(arr.mean())
    sd = float(arr.std())
    if sd < 1e-9:
        return None
    return round((value - mu) / sd, 2)


def build_relative(summary, baseline):
    """把 summary 的绝对数字转成相对量。

    baseline 是 {"values": {key: [数值列表]}, "kind": ..., "n": ...}
    返回 {"components": {...}, "intensity": {...}}，算不出来的字段为 None。
    """
    vals = baseline.get("values") or {}
    comps = {}
    for key, direction in _STRENGTH_DIR.items():
        v = summary.get(key)
        if v is None:
            continue
        ref = vals.get(key) or []
        z = zscore_of(v, ref)
        pct = percentile_of(v, ref)
        if z is None and pct is None:
            continue
        comps[key] = {
            "value": round(float(v), 3),
            "z": z,
            "percentile": pct,
            "direction": direction,
        }

    # 不做综合强度分——实测各特征 z 分数符号混乱（angry 的 f0 +1.23 而浊音 -1.21），
    # 加权平均会互相抵消，六个情绪都落到 0.54-0.63，没有区分度。
    # 改成"最突出的偏离"：只报偏离最大的那几项，让人自己判断。
    ranked = sorted(
        [(k, v) for k, v in comps.items() if v["z"] is not None and v["direction"] != 0],
        key=lambda kv: -abs(kv[1]["z"]),
    )
    notable = []
    for k, v in ranked[:3]:
        z = v["z"]
        if abs(z) < 0.8:      # 偏离不足 0.8 个标准差的不值得说
            continue
        notable.append({
            "feature": k,
            "z": z,
            "percentile": v["percentile"],
            "note": _feature_note(k, z),
        })
    intensity = {
        "notable": notable,
        "note": ("最突出的是 " + notable[0]["feature"] if notable else "各特征都接近基线，没有明显偏离"),
    }

    return {
        "baseline": {
            "kind": baseline.get("kind"),
            "n": baseline.get("n"),
            "source": baseline.get("source"),
        },
        "components": comps,
        "intensity": intensity,
    }


_FEATURE_CN = {
    "f0Median": "音高",
    "semitoneRange": "音域",
    "trendSemitone": "走向",
    "pitchOscillationMedian": "音高振荡",
    "pitchOscillationP90": "音高振荡峰值",
    "voicedRatio": "浊音比",
    "dbMedian": "响度",
}


def _feature_note(key, z):
    """把单项 z 分数翻成人话。

    只描述"数值本身"相对基线的高低，不掺"强度方向"——
    否则会出现「浊音比略高于基线（-1.2 个标准差）」这种自相矛盾的话。
    强度方向留给调用方判断，这里只保证数说的话和数一致。
    """
    cn = _FEATURE_CN.get(key, key)
    level = "明显" if abs(z) >= 1.5 else "略"
    if z > 0:
        return "%s%s高于基线（%+.1f 个标准差）" % (cn, level, z)
    return "%s%s低于基线（%+.1f 个标准差）" % (cn, level, z)


def load_baseline_from_labels(label_file):
    """从标注池里取基线。

    标注池每条带 features，直接拿来当参考分布。
    这比"全库中位数"好——如果标注池是按 dataset 分的，
    可以只取同一 dataset 的。
    """
    import json
    try:
        with open(label_file, encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        return None
    items = data if isinstance(data, list) else data.get("labels") or data.get("items") or []
    keys = ["f0Median", "semitoneRange", "trendSemitone", "pitchOscillationMedian",
            "pitchOscillationP90", "voicedRatio", "dbMedian"]
    vals = {k: [] for k in keys}
    n = 0
    for it in items:
        feats = it.get("features") or {}
        if not feats:
            continue
        n += 1
        for k in keys:
            v = feats.get(k)
            if v is not None and np.isfinite(v):
                vals[k].append(float(v))
    if n < 5:
        return None
    return {
        "values": vals,
        "kind": "labeled",
        "n": n,
        "source": label_file,
    }


def baseline_from_batch(records):
    """从批量分析结果算基线。records 是 [{features: {...}}, ...]。"""
    keys = ["f0Median", "semitoneRange", "trendSemitone", "pitchOscillationMedian",
            "pitchOscillationP90", "voicedRatio", "dbMedian"]
    vals = {k: [] for k in keys}
    n = 0
    for r in records:
        feats = r.get("features") or r.get("summary") or {}
        if not feats:
            continue
        n += 1
        for k in keys:
            v = feats.get(k)
            if v is not None and np.isfinite(v):
                vals[k].append(float(v))
    if n < 5:
        return None
    return {"values": vals, "kind": "batch", "n": n}

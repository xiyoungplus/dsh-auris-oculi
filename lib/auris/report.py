# -*- coding: utf-8 -*-
"""高亮、局部基频摘要、JSON 序列化与 Markdown 报告。

由 lib/prosody.py 按职责拆出的模块；测量/文案逻辑与原实现逐字一致。
"""

import math
import numpy as np


# 特征的可解释区间（2026-11-28）。
#
# 需求：「挑偏离本段中位最多的 3-4 个，不是挑绝对值最大的」。
#
# 为什么不能直接比绝对值：f0 是 180，db 是 -6，量纲完全不同，
# 直接排大小没有意义。
#
# 所以给每个特征定义一个「正常范围」，算它偏离范围中点的程度。
# 这个范围是根据语音学常识 + 本项目实测定的，**可能不准**。
# 所以每条亮点都必须带「依据」，让人能反驳。
#
# 格式：(key, 中文名, 参考下限, 参考上限, 单位, 低于区间文案, 高于区间文案, 是否百分比, 小数位)
# 参考区间是启发式，不是诊断阈值；区间内的值只能描述位置，不能写成“语调平/声音偏低”。
HIGHLIGHT_FEATURES = [
    ("f0Median", "基频", 80, 260, "Hz", "低于参考区间", "高于参考区间", False, 0),
    ("semitoneRange", "音域", 6, 16, "半音", "低于参考区间", "高于参考区间", False, 1),
    ("silenceRatio", "停顿", 0.02, 0.30, "", "低于参考区间", "高于参考区间", True, 0),
    ("unvoicedRatio", "气声", 0.05, 0.40, "", "低于参考区间", "高于参考区间", True, 0),
    ("pitchOscillationMedian", "音高振荡", 0.05, 0.40, "半音", "低于参考区间", "高于参考区间", False, 2),
    ("dbRange", "音量起伏", 2, 12, "dB", "低于参考区间", "高于参考区间", False, 1),
    ("charsPerSec", "语速", 2.5, 5.5, "字/秒", "低于参考区间", "高于参考区间", False, 1),
]


def _norm_deviation(value, lo, hi):
    """算 value 偏离 [lo, hi] 中点的程度，归一到 0-1，方向带符号。"""
    if value is None:
        return None
    mid = (lo + hi) / 2.0
    half = max(1e-9, (hi - lo) / 2.0)
    d = (value - mid) / half
    return d


def _local_pitch_summary(summary):
    """Summarize pitchGlides; return None when the field is absent (old cache)."""
    glides = summary.get("pitchGlides")
    if not isinstance(glides, list):
        return None
    valid = []
    for g in glides:
        if not isinstance(g, dict):
            continue
        try:
            raw = float(g.get("semitones"))
        except (TypeError, ValueError):
            continue
        if not math.isfinite(raw):
            continue
        direction = g.get("direction")
        if direction not in ("up", "down"):
            direction = "down" if raw < 0 else "up"
        valid.append({
            "start": g.get("start"),
            "end": g.get("end"),
            "direction": direction,
            "semitones": round(abs(raw), 2),
            "seconds": g.get("seconds"),
        })
    up = sum(1 for g in valid if g["direction"] == "up")
    down = sum(1 for g in valid if g["direction"] == "down")
    max_semi = max((abs(g["semitones"]) for g in valid), default=None)
    return {
        "glideCount": len(valid),
        "upCount": up,
        "downCount": down,
        "maxSemitones": round(max_semi, 2) if max_semi is not None else None,
        "first": valid[0] if valid else None,
        "examples": valid[:4],
    }


def _format_local_pitch(local):
    """Render the local-glide summary without turning it into a judgment."""
    if not isinstance(local, dict):
        return ""
    count = local.get("glideCount")
    if not isinstance(count, int) or isinstance(count, bool):
        return ""
    if count <= 0:
        return "未检测到 ≥3 半音滑移"
    up = local.get("upCount", 0)
    down = local.get("downCount", 0)
    parts = ["局部 %d 次 ≥3 半音滑移" % count, "↑%d/↓%d" % (up, down)]
    max_semi = local.get("maxSemitones")
    if isinstance(max_semi, (int, float)) and not isinstance(max_semi, bool):
        parts.append("最大 %.1f 半音" % float(max_semi))
    first = local.get("first")
    if isinstance(first, dict) and first.get("start") is not None and first.get("end") is not None:
        try:
            parts.append("%.2f–%.2fs %s%.1f" % (
                float(first["start"]), float(first["end"]),
                "↓" if first.get("direction") == "down" else "↑",
                abs(float(first.get("semitones", 0)))))
        except (TypeError, ValueError):
            pass
    return "，".join(parts)


def pick_highlights(summary, max_n=4):
    """从 summary 里挑出最值得看的几个特征。

    2026-11-28 加。使用者反馈「27 个数字一个没看，只看四五个，
    但没人告诉我该看哪几个」。

    挑法：偏离各自参考区间中点最多的（按归一化距离排序）。
    不是挑绝对值最大的——那样 f0 永远排第一，因为它数字大。

    返回 [{"key","name","value","unit","direction","how","why"}]。
    """
    scored = []
    for (key, cn, lo, hi, unit, low_text, high_text,
         is_pct, digits) in HIGHLIGHT_FEATURES:
        v = summary.get(key)
        if not isinstance(v, (int, float)) or isinstance(v, bool):
            continue
        dev = _norm_deviation(v, lo, hi)
        if dev is None:
            continue
        # 百分比特征显示成 47% 而不是 0.47
        if is_pct:
            shown = "%.0f%%" % (float(v) * 100)
            lo_s = "%.0f%%" % (lo * 100)
            hi_s = "%.0f%%" % (hi * 100)
        else:
            shown = "%.*f%s" % (digits, float(v), (" " + unit) if unit else "")
            lo_s = "%g" % lo
            hi_s = "%g" % hi
        if v < lo:
            how = low_text
            position = "below"
        elif v > hi:
            how = high_text
            position = "above"
        else:
            position = "within"
            if abs(dev) < 1e-9:
                how = "位于参考区间中点"
            elif dev < 0:
                how = "位于参考区间内、偏低侧"
            else:
                how = "位于参考区间内、偏高侧"
        entry = {
            "key": key,
            "name": cn,
            "value": round(float(v), 3),
            "shown": shown,
            "unit": unit,
            "deviation": round(abs(dev), 3),
            "direction": "low" if dev < 0 else "high",
            "position": position,
            "how": how,
            # 依据：让人能反驳「为什么说这个值算偏」；参考区间不是诊断阈值
            "why": "参考区间 %s–%s（启发式，不是诊断阈值），实际 %s" % (lo_s, hi_s, shown),
        }
        if key == "semitoneRange":
            local = summary.get("localPitch")
            if isinstance(local, dict):
                entry["localPitch"] = local
        scored.append(entry)
    scored.sort(key=lambda x: -x["deviation"])
    return scored[:max_n]


def format_highlights(summary, max_n=4):
    """把亮点格式成 2-3 行文字。

    需求：「默认输出 2-3 行」「不放像什么」。
    所以只给「哪个特征偏了、偏到哪、依据是什么」。
    不说「这听起来像什么」——那是判断，留给读的人。
    """
    picks = pick_highlights(summary, max_n)
    if not picks:
        return []
    lines = []
    # 第一行：最显著的那个
    for i, p in enumerate(picks):
        val = p.get("shown") or str(p["value"])
        if i == 0:
            lines.append("最显著：%s %s（%s）" % (p["name"], val, p["how"]))
        else:
            lines.append("%s %s（%s）" % (p["name"], val, p["how"]))
        if p.get("localPitch"):
            local_text = _format_local_pitch(p["localPitch"])
            if local_text:
                lines.append("  局部音高：%s" % local_text)
    # 最后一行给依据，让人能核对
    if picks:
        reasons = "；".join("%s：%s" % (p["name"], p["why"]) for p in picks)
        lines.append("依据：" + reasons)
    return lines


def to_jsonable(a):
    def arr(x):
        return [None if (isinstance(v, float) and np.isnan(v)) else round(float(v), 3) for v in x]

    return {
        "hop": round(a["hop_s"], 4),
        "refHz": round(a["ref_hz"], 2),
        "times": arr(a["times"]),
        "f0": arr(a["f0"]),
        "semitone": arr(a["semitone"]),
        "pitchOscillation": arr(a["pitchOscillation"]),
        # 过零率是判据本身，必须输出——藏起来就成黑箱了。
        "pitchOscillationRate": arr(a.get("pitchOscillationRate")),
        "db": arr(a["db"]),
        "state": [str(s) for s in a["state"]],
        "localRef": arr(a.get("local_ref", [])),
        "drift": arr(a.get("drift", [])),
    }


def write_markdown(path, summary, curves, meta):
    L = []
    L.append("# 韵律分析")
    L.append("")
    # 疑似非人声：放在最前面，别让人先看到数字
    if summary.get("suspectedNonSpeech"):
        L.append("> ⚠ **疑似非人声**——下面的数字不可信，不要当声音素材用。")
        L.append(">")
        for r in summary.get("nonSpeechReasons") or []:
            L.append("> - " + r)
        L.append("")
    L.append("- 来源：%s" % meta.get("source", ""))
    L.append("- 时长：%.2f 秒" % summary.get("duration", 0))
    L.append("- 基频参考（说话人自己的中位）：%.1f Hz" % summary.get("ref_hz", 0))
    L.append("")
    # 一句话概览放最前面（2026-11-28）。
    # 使用者说「不看 JSON，只看默认那几行」，所以必须在这儿。
    _hl = summary.get("highlights") or []
    if _hl:
        L.append("## 值得先看的")
        L.append("")
        L.append("> 按偏离参考区间中点的程度排序，不是绝对值最大的；参考区间是启发式，不是诊断阈值。")
        L.append("")
        for _i, _p in enumerate(_hl):
            _v = _p.get("shown") or str(_p.get("value"))
            if _i == 0:
                L.append("- **%s %s** —— %s" % (_p["name"], _v, _p["how"]))
            else:
                L.append("- %s %s —— %s" % (_p["name"], _v, _p["how"]))
            if _p.get("localPitch"):
                _lp = _format_local_pitch(_p["localPitch"])
                if _lp:
                    L.append("    - 局部音高：%s" % _lp)
        L.append("")
        L.append("依据：" + "；".join(
    # 每一条都要给依据（2026-11-28）：之前只给前三个，使用者指出「基频那条没有区间，它就是一句判决」。
            "%s（%s）" % (_p["name"], _p["why"]) for _p in _hl))
        L.append("")

    L.append("## 汇总")
    L.append("")
    L.append("- 浊音 %.0f%% · 清音（气声）%.0f%% · 静音 %.0f%%" % (
        summary.get("voicedRatio", 0) * 100,
        summary.get("unvoicedRatio", 0) * 100,
        summary.get("silenceRatio", 0) * 100,
    ))
    if "f0Median" in summary:
        L.append("- 基频：中位 %.1f Hz，P5–P95 %.1f–%.1f Hz" % (
            summary["f0Median"], summary["f0P5"], summary["f0P95"]))
        L.append("- 音域跨度：%.1f 个半音" % summary.get("semitoneRange", 0))
    # 语速（2026-11-29 加）。
    # 反馈者说「缺转写时语速静默消失」，实际是**从来没有这一行**。
    # 两种情况都要写清，不能让人以为「这段没有语速」。
    _cps = summary.get("charsPerSec")
    if isinstance(_cps, (int, float)) and _cps > 0:
        L.append("- 语速：%.1f 字/秒" % _cps)
    else:
        _ts = summary.get("transcriptStatus")
        if _ts in ("no_model", "decode_fail"):
            L.append("- 语速：需要转写，本次未生成（转写没跑成：%s）" % _ts)
        else:
            L.append("- 语速：需要转写，本次未生成")
    # 走向只依赖音高（summary.trendSemitone），和有没有语速无关。
    # 以前它缩进在上面「没语速」的 else 里，有转写/有语速时这一行就消失了。
    trend = summary.get("trendSemitone", 0)
    if trend > 0.5:
        L.append("- 走向：后半段比前半段高 %.1f 个半音（往上走）" % trend)
    elif trend < -0.5:
        L.append("- 走向：后半段比前半段低 %.1f 个半音（沉下去）" % abs(trend))
    else:
        L.append("- 走向：前后基本持平（%.1f 个半音）" % trend)
    # 2026-11-27：jitterPeaks 已删除。它取 top-3 最大值，而最大值必然落在
    # 「语调滑动最快」处，不可能是真正微颤处——用户实际被它误导过
    # （看到 3.99 以为是「抖得最明显」，去看帧才发现是断口）。
    # 现在改成时段 + 过零率：给现象，不给排名。
    if summary.get("pitchOscillationMedian") is not None:
        L.append("- 音高振荡（3-12 Hz 频段）：中位 %.3f 半音，P90 %.3f 半音" % (
            summary["pitchOscillationMedian"], summary["pitchOscillationP90"]))
        cov = summary.get("pitchOscillationCoverage")
        if cov is not None:
            L.append("  有效帧占浊音帧 %.0f%%（其余被闸门排除：非浊音/阶跃/断裂/滑音）"
                     % (cov * 100))
        spans = summary.get("pitchOscillationSpans") or []
        if spans:
            L.append("  振荡时段：")
            for sp in spans[:6]:
                rate = ("，来回 %.1f 次/秒" % sp["rate"]) if sp.get("rate") else ""
                L.append("    %.2f–%.2fs（%.2fs）峰值 %.3f 半音%s" % (
                    sp["start"], sp["end"], sp["seconds"], sp["peak"], rate))
        else:
            L.append("  没有连续 0.25 秒以上的振荡时段")

    # 滑音：和振荡是两条独立轨道，可以重叠（先滑下去再抖是常见现象）
    glides = summary.get("pitchGlides") or []
    if glides:
        L.append("- 音高滑移（单调移动 ≥3 半音，共 %d 次）：" % len(glides))
        for g in glides[:6]:
            arrow = "↓" if g["direction"] == "down" else "↑"
            L.append("    %.2f–%.2fs  %s%.1f 半音 / %.2f 秒（%.0f 半音/秒，单调性 %.0f%%）" % (
                g["start"], g["end"], arrow, g["semitones"],
                g["seconds"], g.get("ratePerSec") or 0, g["monotonicity"] * 100))
        if len(glides) > 6:
            L.append("    … 仅显示前 6 次，完整见 prosody.json")
    L.append("- 响度：中位 %.1f dB，峰值 %.1f dB" % (
        summary.get("dbMedian", 0), summary.get("dbMax", 0)))
    if summary.get("pitchOscillationFrames") is not None:
        L.append("- 音高振荡只统计过闸门的浊音帧（%d 帧）；"
                 "清音/静音、跨阶跃、断裂、纯滑音段都不给值" % summary["pitchOscillationFrames"])
    L.append("")

    # 换腔警告
    warn = summary.get("registerWarning")
    if warn:
        L.append("> ⚠ " + warn)
        for seg in summary.get("registerShifts") or []:
            L.append("> - %.2fs–%.2fs（%+.1f 半音）" % (seg["start"], seg["end"], seg["semitone"]))
        L.append("")
    runs = summary.get("voicedRuns") or []
    if runs:
        L.append("## 发声块")
        L.append("")
        L.append("| 起 | 止 | 类型 | 中位基频 |")
        L.append("|---|---|---|---|")
        for r in runs:
            kind = "浊音" if r.get("kind") == "voiced" else "清音（气声）"
            hz = ("%.1f Hz" % r["f0Median"]) if r.get("f0Median") else "—"
            L.append("| %.2fs | %.2fs | %s | %s |" % (r["start"], r["end"], kind, hz))
        L.append("")
    kinds = summary.get("segmentsByKind") or []
    if kinds:
        ks = summary.get("segmentSummary") or {}
        L.append("## 人声 / 背景 时间轴")
        L.append("")
        if ks.get("note"):
            L.append("> " + ks["note"])
            L.append("")
        L.append("| 起 | 止 | 类型 | 浊音 | 静音 | 状态切换 | 基频跳变P90 |")
        L.append("|---|---|---|---|---|---|---|")
        label = {"speech": "人声", "background": "背景", "mixed": "交织"}
        for sg in kinds:
            L.append("| %.2fs | %.2fs | %s | %.0f%% | %.0f%% | %.2f 次/秒 | %.2f 半音 |" % (
                sg.get("start", 0), sg.get("end", 0), label.get(sg.get("kind"), sg.get("kind")),
                (sg.get("voiced") or 0) * 100, (sg.get("silence") or 0) * 100,
                sg.get("switchPerSec") or 0, sg.get("jumpP90") or 0))
        L.append("")
        L.append("说明：这只是把整段切成「像人声 / 像背景」的时间区间，**没有**分离出独立音轨。"
                 "真正的源分离需要 demucs 之类的模型，不在本插件依赖范围内。")
        L.append("")
    segs = summary.get("segments") or []
    if segs:
        L.append("## 文本与韵律对照")
        L.append("")
        # 免责说明放在表格之前，避免有人只看表不看注
        if summary.get("transcriptCaveat"):
            L.append("> ⚠️ " + summary["transcriptCaveat"])
            L.append("")
        L.append("| 起 | 止 | 文本 | 基频 | 半音 | 微颤 |")
        L.append("|---|---|---|---|---|---|")
        for s in segs:
            txt = str(s.get("text", "")).replace("|", "\\|").strip()
            L.append("| %.2fs | %.2fs | %s | %s | %s | %s |" % (
                s.get("start", 0), s.get("end", 0), txt,
                ("%.1f Hz" % s["f0Median"]) if s.get("f0Median") else "—",
                ("%+.2f" % s["semitoneMedian"]) if s.get("semitoneMedian") is not None else "—",
                ("%.2f" % s["pitchOscillationMedian"]) if s.get("pitchOscillationMedian") is not None else "—"))
        L.append("")
    L.append("## 曲线")
    L.append("")
    L.append("完整逐帧数据见 prosody.json（%.2f 秒一帧）。" % curves["hop"])
    L.append("")
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(L))

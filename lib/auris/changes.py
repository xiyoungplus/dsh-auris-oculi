# -*- coding: utf-8 -*-
"""变化点、音高振荡/滑音与逐段摘要。

由 lib/prosody.py 按职责拆出的模块；测量/文案逻辑与原实现逐字一致。
"""

import numpy as np

from auris.config import PITCH_JUMP_SEMITONE, REGISTER_MAX_SEMITONE, REGISTER_MIN_SEMITONE, cfg_num
from auris.features.loudness import loudness_envelope


def summarize_segments(segments, hop=None):
    """把区间列表压成一句人话 + 各类型的总时长。"""
    if not segments:
        return None
    total = {"speech": 0.0, "background": 0.0, "mixed": 0.0}
    for sg in segments:
        total[sg["kind"]] = total.get(sg["kind"], 0.0) + max(0.0, sg["end"] - sg["start"])
    parts = []
    if total["speech"] > 0:
        parts.append("人声 %.1f 秒" % total["speech"])
    if total["background"] > 0:
        parts.append("背景 %.1f 秒" % total["background"])
    if total["mixed"] > 0:
        parts.append("交织 %.1f 秒" % total["mixed"])
    return {
        "count": len(segments),
        "seconds": {k: round(v, 2) for k, v in total.items()},
        "note": "、".join(parts) + "（只做时间定位，没有分离出音频轨）",
    }


def detect_changes(a, summary, min_gap=None):
    """把各种变化检测合并成一条时间轴上的变化点。

    检测四类：
      register  发声位置变了（音高整体平移）
      pitch     音高突变（相邻帧跳变）
      loudness  响度突变
      silence   静音开始/结束（换人说话、停顿）

    返回 [{"at": 秒, "kind": 类型, "delta": 数值, "unit": 单位, "note": 中文说明}]，
    按时间排序。min_gap 用来合并挨得太近的同类变化。
    """
    # min_gap 以前是写死的 0.35 形参，配置里的 changes.minGapSec 从来没被读到
    # （而且环境变量名拼成了 XIYOUNG_CHANGES_MINGAP_SEC，差一个下划线）。
    # 现在从这个项目的 cfg_num 取，形参只作为显式覆盖。
    if min_gap is None:
        min_gap = cfg_num("XIYOUNG_CHANGES_MIN_GAP_SEC", 0.35)
    times = a["times"]
    f0 = a["f0"]
    db = a["db"]
    state = a["state"]
    changes = []

    # 1) 换腔：直接用已有的 registerShifts
    for seg in summary.get("registerShifts") or []:
        changes.append({
            "at": round(float(seg.get("start", 0)), 2),
            "kind": "register",
            "delta": round(float(seg.get("semitone", 0)), 1),
            "unit": "半音",
            "note": "发声位置变了（%+.1f 半音），可能是换了语气或换了人"
                    % float(seg.get("semitone", 0)),
        })

    # 2) 音高突变：相邻帧跳变超过阈值
    #    关键：排除八度跳变。实测 7.98 秒对话里 8 处"音高突变"全是整倍数
    #    （203.7→348.9、114.2→228.5、101.9→188.4），那是追踪器选错了周期，
    #    不是人真的变调。真实变调不会恰好差一个八度。
    def is_octave_jump(ratio):
        """判断频率比是不是接近整数倍（0.5/2/3 倍等）。"""
        if ratio <= 0:
            return True
        for mult in (2.0, 0.5, 3.0, 1/3, 4.0, 0.25):
            if abs(12.0 * np.log2(ratio / mult)) < 1.5:   # 1.5 半音容差
                return True
        return False

    #    第二个关键：要求"前后各 3 帧都稳定"。实测剩下的 5 处里，
    #    2.57s 的 101.9→188.4（比率 1.85）是清浊边界上的追踪抖动，
    #    前后帧本身在乱跳，不是人真的变调。真实变调前后是平稳的。
    stable_win = 3
    for i in range(stable_win, len(f0) - stable_win):
        if np.isnan(f0[i]) or np.isnan(f0[i - 1]) or f0[i - 1] <= 0:
            continue
        ratio = f0[i] / f0[i - 1]
        st = 12.0 * np.log2(ratio)
        if abs(st) < PITCH_JUMP_SEMITONE:
            continue
        if is_octave_jump(ratio):
            continue
        # 跳变前的窗口要稳定，跳变后的窗口也要稳定
        before = f0[i - stable_win:i]
        after = f0[i:i + stable_win]
        if np.any(np.isnan(before)) or np.any(np.isnan(after)):
            continue
        def span_semitone(arr):
            if len(arr) < 2 or np.min(arr) <= 0:
                return 999.0
            return float(12.0 * np.log2(np.max(arr) / np.min(arr)))
        if span_semitone(before) > 2.0 or span_semitone(after) > 2.0:
            continue   # 窗口内本身就在乱跳，不算突变
        changes.append({
            "at": round(float(times[i]), 2),
            "kind": "pitch",
            "delta": round(float(st), 1),
            "unit": "半音",
            "note": "音高瞬间%s了 %.1f 个半音" % ("升" if st > 0 else "降", abs(st)),
        })

    # 3) 响度突变：滑窗中位数的变化
    #    关键：只在"窗口内全部有声"时算。静音边界会让响度从 -80dB 跳到 -20dB，
    #    报出 55-75dB 的假突变（实测 7.98 秒对话里误报 4 处）。
    win = max(3, int(0.3 / max(a.get("hop_s", 0.01), 1e-6)))
    # 自适应阈值：配乐环境响度本身就在起伏，固定 12dB 会报出 41 次。
    # 实测嘈杂视频的响度突变幅度中位 14.1 dB，全在阈值边缘。
    # 改成"全片响度标准差 × 2.5"，安静录音约 12dB，配乐环境会自动抬高。
    db_valid = np.asarray([v for v in db if v is not None and np.isfinite(v)], dtype=float)
    db_sd = float(np.std(db_valid)) if len(db_valid) > 20 else 0.0
    loud_floor = cfg_num('XIYOUNG_CHANGES_LOUDNESS_FLOOR_DB', 12.0)
    loud_ceil = cfg_num('XIYOUNG_CHANGES_LOUDNESS_CEIL_DB', 25.0)
    loud_thr = max(loud_floor, min(loud_ceil, db_sd * 2.5))
    if len(db) > win * 2:
        last_loud_at = -999.0
        for i in range(win, len(db) - win, max(1, win // 2)):
            # 前后两个窗口都不能含静音帧
            if np.any(state[i - win:i] == "silence") or np.any(state[i:i + win] == "silence"):
                continue
            before = np.nanmedian(db[i - win:i])
            after = np.nanmedian(db[i:i + win])
            if np.isnan(before) or np.isnan(after):
                continue
            d = float(after - before)
            # 判据分三档，只有第三档值得报：
            #   a) 前后都是浊音，只是音量起伏（开口音 vs 闭口音）-> 正常，不报
            #   b) 清音<->浊音转换 -> 正常语音特征，不报
            #   c) 从"接近静音"跳到"正常"或反过来 -> 这才是真突变
            # 实测 573 秒单人口播：11 次"音量变化"前后浊音占比都在 47%-100%，
            # 全是 (a)，但阈值 25dB 把它们都报出来了。
            before_db = float(np.nanmedian(db[i - win:i]))
            after_db = float(np.nanmedian(db[i:i + win]))
            # 低于 -45dB 视为接近静音（正常语音中位 -8.5dB）
            near_silent_before = before_db <= -45.0
            near_silent_after = after_db <= -45.0
            is_gate = near_silent_before != near_silent_after

            # 同类变化 5 秒内只报一次，避免连续刷屏
            if abs(d) >= loud_thr and (times[i] - last_loud_at) >= 5.0 and is_gate:
                last_loud_at = times[i]
                if near_silent_after:
                    note = "声音突然消失，音量降了 %.1f dB（降到接近静音）" % abs(d)
                else:
                    note = "声音突然出现，音量升了 %.1f dB（之前接近静音）" % abs(d)
                changes.append({
                    "at": round(float(times[i]), 2),
                    "kind": "loudness",
                    "delta": round(d, 1),
                    "unit": "dB",
                    "note": note,
                })

    # 4) 静音边界
    #    关键：只有 >= 0.4 秒的静音才算"停顿"。
    #    实测动画视频里静音段 29 个、中位 0.13 秒——那是句中换气，
    #    不是停顿。全报出来会变成 26 次"停顿"，毫无意义。
    MIN_PAUSE = cfg_num("XIYOUNG_CHANGES_MIN_PAUSE_SEC", 0.4)
    i = 0
    while i < len(state):
        if state[i] == "silence":
            j = i
            while j + 1 < len(state) and state[j + 1] == "silence":
                j += 1
            dur = times[j] - times[i]
            if dur >= MIN_PAUSE:
                changes.append({
                    "at": round(float(times[i]), 2),
                    "kind": "silence",
                    "delta": round(dur, 2),
                    "unit": "秒",
                    # 2026-12-21：去掉“可能换段/换人/换气”的推测；非人声样本
                    # 尤其不该出现“换人”。短停顿只报告静音时长，原因留给人判断。
                    "note": "停顿 %.1f 秒" % dur,
                })
            i = j + 1
        else:
            i += 1

    # 按时间排序 + 合并挨太近的同类
    changes.sort(key=lambda c: c["at"])
    merged = []
    for c in changes:
        if merged:
            last = merged[-1]
            if last["kind"] == c["kind"] and (c["at"] - last["at"]) < min_gap:
                # 保留幅度更大的那个
                if last["delta"] is None or c["delta"] is None or abs(c["delta"]) > abs(last["delta"]):
                    merged[-1] = c
                continue
        merged.append(c)
    return merged


def summarize_changes(changes, duration):
    """给变化点一个概览，避免几百条刷屏。"""
    if not changes:
        return {"count": 0, "note": "整段没有明显变化"}
    by_kind = {}
    for c in changes:
        by_kind[c["kind"]] = by_kind.get(c["kind"], 0) + 1
    names = {"register": "换腔", "pitch": "音高突变", "loudness": "音量变化",
             "stateFlip": "清浊转换", "silence": "停顿"}
    parts = ["%s %d 次" % (names.get(k, k), v) for k, v in sorted(by_kind.items(), key=lambda kv: -kv[1])]
    return {
        "count": len(changes),
        "byKind": by_kind,
        "note": "共 %d 处变化：%s" % (len(changes), "、".join(parts)),
        "density": round(len(changes) / duration, 2) if duration > 0 else None,
    }


def _osc_spans(osc, times, rates, min_sec=0.25, gap_sec=0.15):
    """把连续的振荡帧合成时段。

    2026-11-27 第一版的 bug：用 P75 作阈值，而纯微颤时 osc 分布很平
    （实测 0.495-0.822），阈值卡在中间，高值帧被切成 20 个 1-3 帧的碎片，
    全部小于 min_sec=0.25，结果一条时段都出不来。

    修法两步：
      1. 阈值仍用本段统计（不用跨库常数——设备差异会整体偏移），
         但取「中位 + 半个 P90-中位跨度」这种更宽松的位置
      2. 相邻碎片间隔 < gap_sec 就合并——微颤本来就是连续的，
         中间掉一两帧到阈值下面不代表它停了

    返回 [{start, end, seconds, peak, median, rate, frames}]。
    rate 是过零率中位（判据本身，便于复核「为什么算振荡」）。
    """
    import numpy as _np
    valid = ~_np.isnan(osc)
    if not valid.any():
        return []
    vals = osc[valid]
    med = float(_np.median(vals))
    p90 = float(_np.percentile(vals, 90))
    # 阈值放在中位和 P90 之间。纯微颤时两者都高，跨度小，阈值仍能切出大段；
    # 混合信号时跨度大，阈值偏向高分位，只挑真正突出的部分。
    thr = med + 0.5 * (p90 - med)

    # 先找出所有达标帧，再按 gap 合并
    idx = [i for i in range(len(osc)) if valid[i] and osc[i] >= thr]
    if not idx:
        return []

    groups = []
    cur = [idx[0]]
    for k in idx[1:]:
        if times[k] - times[cur[-1]] <= gap_sec:
            cur.append(k)
        else:
            groups.append(cur)
            cur = [k]
    groups.append(cur)

    spans = []
    for g in groups:
        i, j = g[0], g[-1]
        dur = float(times[j] - times[i]) if j > i else 0.0
        if dur < min_sec:
            continue
        seg = osc[i:j + 1]
        rseg = rates[i:j + 1] if rates is not None else None
        if rseg is not None:
            rseg = rseg[~_np.isnan(rseg)]
        spans.append({
            "start": round(float(times[i]), 2),
            "end": round(float(times[j]), 2),
            "seconds": round(dur, 2),
            "peak": round(float(_np.nanmax(seg)), 3),
            "median": round(float(_np.nanmedian(seg)), 3),
            "rate": round(float(_np.median(rseg)), 1) if rseg is not None and len(rseg) else None,
            "frames": int(j - i + 1),
        })
    return spans


def mark_glide_overlap(spans, glides):
    """给和滑移重叠的振荡时段加标记（2026-11-28）。

    为什么需要：使用者发现真实录音里这两行几乎完全重叠
        音高振荡 2.88–3.35s  峰值 0.639
        音高滑移 2.93–3.1s   ↓3.35 半音 / 0.17 秒

    根因：滑音拐弯处的过零率能到 10-14，高于 5 Hz 微颤的中位 8，
    所以拐弯会被算成振荡。

    实测合成音（0.17s 滑 3.35 半音）：振荡峰值 0.132，
    比真微颤（0.822）低 6 倍——能分开，但会给读的人一个
    「这里有轻微振荡」的错觉。

    做法：不改变数值，只加标记。
    需求原话二选一：「要么不报，要么标注可能来自滑移」。
    选标注，因为不报会丢掉真实信息（滑移段里可能真有微颤）。
    """
    if not spans or not glides:
        return spans
    for sp in spans:
        hits = []
        for g in glides:
            # 时间区间有重叠，或滑移的起止落在振荡时段内
            if not (sp["end"] < g["start"] or sp["start"] > g["end"]):
                hits.append(g)
        if hits:
            sp["note"] = ("这个时段和音高滑移重叠，峰值可能有部分来自滑音拐弯"
                          "（滑音拐弯处过零率高，会被算成振荡）")
            sp["overlapsGlides"] = [
                {"start": g["start"], "end": g["end"],
                 "semitones": g["semitones"], "direction": g["direction"]}
                for g in hits
            ]
    return spans


def _pitch_glides(st, times, f0, min_semitones=3.0, min_sec=0.12,
                   max_sec=1.2, step_sec=0.05):
    """找出单调的大幅音高移动（滑音）。

    2026-11-27 第一版的 bug：用「连续浊音段」作扫描单位，
    但合成音频全程 voiced（2.40 秒），超过 max_sec=2.0 被整个跳过，
    一条都出不来。

    修法：改成**滑窗扫描**——从每个起点往后找，看后面
    min_sec~max_sec 秒内是否单调移动 ≥ min_semitones。
    不再依赖段落边界，也不要求整段都短。

    和振荡是**两条独立轨道**，可以重叠（先滑下去再抖是常见现象）。

    返回 [{start, end, semitones, seconds, direction, monotonicity, ratePerSec}]。
    """
    import numpy as _np
    out = []
    n = len(st)
    if n < 5:
        return out

    valid = ~_np.isnan(st)
    # 预计算有效帧的时间
    vt = times
    step = max(1, int(round(step_sec / max(1e-6, float(times[1] - times[0]) if n > 1 else 0.01))))

    last_end = -1.0
    i = 0
    while i < n - 3:
        if not valid[i]:
            i += 1
            continue
        # 从 i 往后找最长的一段，长度不超过 max_sec
        best = None
        j = i + 2
        while j < n and valid[j]:
            dur = float(vt[j] - vt[i])
            if dur > max_sec:
                break
            if dur >= min_sec:
                seg = st[i:j + 1]
                k = max(1, int(len(seg) * 0.15))
                head = float(_np.median(seg[:k]))
                tail = float(_np.median(seg[-k:]))
                delta = tail - head
                if abs(delta) >= min_semitones:
                    # 单调性用「净位移 / 总路程」，不用「同向帧比例」。
                    # 后者要求逐帧同向，而真实滑音总有微颤叠在上面
                    # （实测 6_先滑后抖 的滑音段同向帧只有 40%，但净降 5.4 半音）。
                    # 净位移比看的是累计效果：
                    #   纯滑音 → ≈1    来回抖 → ≈0
                    d = _np.diff(seg)
                    total_path = float(_np.sum(_np.abs(d)))
                    mono = (abs(delta) / total_path) if total_path > 1e-6 else 0.0
                    if mono >= 0.55:
                        # 记录更长的那个（滑得越远越可能是真滑音）
                        if best is None or abs(delta) > abs(best[3]):
                            best = (i, j, dur, delta, mono)
            j += 1
        if best is not None:
            bi, bj, bdur, bdelta, bmono = best

            # 抦掉两端平坦的部分。滑窗会一直延伸，
            # 把「滑完之后保持不动」也算进区间（实测 0.25 秒滑音报成 1.48 秒）。
            # 做法：从两端各剪掉「几乎不动」的帧（逐帧变化 < 0.05 半音）。
            seg_b = st[bi:bj + 1]
            d_b = _np.diff(seg_b)
            moving = _np.abs(d_b) > 0.05

            if moving.any():
                first = int(_np.argmax(moving))
                last = len(moving) - int(_np.argmax(moving[::-1])) - 1
                # 转换成帧索引（d 比 seg 短 1）
                nbi, nbj = bi + first, bi + last + 1
                nbj = min(nbj, bj)
                if nbj > nbi:
                    new_dur = float(vt[nbj] - vt[nbi])
                    if new_dur >= min_sec * 0.5:
                        bi, bj, bdur = nbi, nbj, new_dur
                        seg2 = st[bi:bj + 1]
                        k2 = max(1, int(len(seg2) * 0.15))
                        bdelta = float(_np.median(seg2[-k2:]) - _np.median(seg2[:k2]))
                        dd = _np.diff(seg2)
                        tp = float(_np.sum(_np.abs(dd)))
                        bmono = (abs(bdelta) / tp) if tp > 1e-6 else 0.0
            # 和上一段重叠就跳过（避免同一个滑音报很多次）。
            # 第一版写成了 `vt[bi] >= last_end - 0.3*bdur`，
            # 初始 last_end=-1.0 时任何起点都满足，结果第一个滑音就被跳过，
            # 然后一路跳过去，一条都出不来。
            overlaps = last_end > 0 and vt[bi] < last_end - 0.05
            if overlaps:
                i = bj + 1 if bj > bi else i + 1
                continue
            last_end = vt[bj]
            out.append({
                "start": round(float(vt[bi]), 2),
                "end": round(float(vt[bj]), 2),
                "semitones": round(float(abs(bdelta)), 2),
                "seconds": round(float(bdur), 2),
                "direction": "down" if bdelta < 0 else "up",
                "monotonicity": round(float(bmono), 2),
                "ratePerSec": round(float(abs(bdelta) / bdur), 1) if bdur > 0 else None,
            })
            i = bj + 1
        else:
            i += 1
    return out


def segment_summary(a, times, min_voiced=0.15):
    """把逐帧结果压成一句话能读的汇总。"""
    f0 = a["f0"]
    st = a["semitone"]
    jt = a["pitchOscillation"]
    db = a["db"]
    state = a["state"]
    voiced = ~np.isnan(f0)

    out = {
        "duration": float(times[-1] + a["hop_s"]) if len(times) else 0.0,
        "ref_hz": a["ref_hz"],
        "voicedRatio": float(np.mean(voiced)) if len(f0) else 0.0,
        "unvoicedRatio": float(np.mean(state == "unvoiced")) if len(state) else 0.0,
        "silenceRatio": float(np.mean(state == "silence")) if len(state) else 0.0,
    }

    if voiced.any():
        v = f0[voiced]
        s = st[~np.isnan(st)]
        out["f0Min"] = float(np.min(v))
        out["f0Max"] = float(np.max(v))
        out["f0Median"] = float(np.median(v))
        out["f0P5"] = float(np.percentile(v, 5))
        out["f0P95"] = float(np.percentile(v, 95))
        out["semitoneRange"] = float(np.percentile(s, 95) - np.percentile(s, 5))
        idx = np.where(voiced)[0]
        half = idx[len(idx) // 2]
        first = st[idx[idx <= half]]
        second = st[idx[idx > half]]
        if len(first) and len(second):
            out["trendSemitone"] = float(np.nanmedian(second) - np.nanmedian(first))
    # 音高振荡统计。2026-11-27 重做：
    #   - 只有过了四层闸门的帧才有值（见 analyze 里的说明）
    #   - jitterPeaks 已删除：它取 top-3 最大值，而最大值必然落在
    #     「语调滑动最快」处，不可能是真正微颤处。用户实际被它误导过。
    #     现在用 pitchOscillationSpans（连续时段）替代，更有用。
    valid_jt = np.where(~np.isnan(jt), jt, np.nan)
    if not np.isnan(valid_jt).all():
        out["pitchOscillationMedian"] = float(np.nanmedian(valid_jt))
        out["pitchOscillationP90"] = float(np.nanpercentile(valid_jt, 90))
        out["pitchOscillationFrames"] = int(np.sum(~np.isnan(valid_jt)))
        out["pitchOscillationCoverage"] = float(
            np.sum(~np.isnan(valid_jt)) / max(1, np.sum(~np.isnan(f0))))

    # 过零率（判据本身，字段保留——藏起来就成黑箱了）
    zc = a.get("pitchOscillationRate")
    if zc is not None:
        vzc = zc[~np.isnan(zc)]
        if len(vzc):
            out["pitchOscillationRateMedian"] = float(np.median(vzc))

    # 振荡时段：阈值以上的连续区间。
    # 阈值用本段自己的 P75，不用跨库常数（换设备会整体偏移）。
    out["pitchOscillationSpans"] = _osc_spans(jt, times, a.get("pitchOscillationRate"))

    # 振荡不可用的原因（比给个 0 有用——0 会被读成「测了，是零」）
    if "pitchOscillationMedian" not in out:
        _rng = out.get("semitoneRange")
        _f0m = out.get("f0Median")
        try:
            _fmin = cfg_num("XIYOUNG_AUDIO_F0_MIN", 75.0)
        except Exception:
            _fmin = 75.0
        if (_rng is not None and _rng < 3.0
                and _f0m is not None and _f0m <= _fmin * 1.15):
            out["pitchOscillationNote"] = (
                "整段音域只有 %.1f 半音且基频贴着搜索下限 %.0fHz，"
                "属于机械声/纯音，基频的细微变化来自追踪抖动而非声带振动，"
                "不给振荡值" % (_rng, _fmin))
            # 关键：机械声时明确标「振荡可忽略」。
            #
            # 不编造一个 0 —— 那是假数值（这段根本没量到微颤）。
            # 但也要让下游拿到「微颤极小」这个证据，
            # 否则音乐判定会少一票（旧版靠 jitterMedian=0.000 判 car.wav 是合成音，
            # 新版给 None 之后这条失效，car 从 nonSpeech 变成 nonverbal）。
            out["pitchOscillationNegligible"] = True
        else:
            out["pitchOscillationNote"] = (
                "没有帧通过闸门（非浊音/跨阶跃/断裂/滑音），"
                "这不代表没有振荡，只代表这段不适合用这个方法量")

    # 滑音：单调的大幅音高移动。和振荡是**两条独立轨道**，可以重叠——
    # 一句话里完全可能先滑下去、滑到底再抖（人激动时就是这样）。
    out["pitchGlides"] = _pitch_glides(st, times, f0)

    # 标注重叠（2026-11-28）：滑音拐弯的过零率高，会被算成振荡。
    # 不改变数值，只加说明——数字给现象，判断留给读的人。
    if out.get("pitchOscillationSpans") and out.get("pitchGlides"):
        out["pitchOscillationSpans"] = mark_glide_overlap(
            out["pitchOscillationSpans"], out["pitchGlides"])
    out["dbMedian"] = float(np.median(db)) if len(db) else 0.0
    out["dbMax"] = float(np.max(db)) if len(db) else 0.0

    # 音强包络：音量怎么起伏（催促是急促起伏、敷衍是平推）
    try:
        out.update(loudness_envelope(db, a.get("hop_s", 0.01)))
    except Exception:
        pass


    # 标准响度（2026-12-02）：LUFS 是跨录音可比的绝对量，
    # 上面的 dbRange/dbSwing/dbJitter 都是相对本段峰值算的，不能横向比。
    if a.get("lufs") is not None:
        out["lufsIntegrated"] = a["lufs"]
    if a.get("lufsRange") is not None:
        out["lufsRange"] = a["lufsRange"]
    # 频谱特征的汇总。只统计"有声"帧（浊音+清音），静音帧的频谱是底噪，
    # 混进来会把质心/滚降拉低——这是实测踩过的坑：静音多的录音全都显得"闷"。
    spec = a.get("spectral") or {}
    sounding = state != "silence"
    for key, label in (("centroid", "spectralCentroid"),
                       ("rolloff", "spectralRolloff"),
                       ("flatness", "spectralFlatness"),
                       ("hnr", "hnrMedian")):
        arr = spec.get(key)
        if arr is None:
            continue
        arr = np.asarray(arr, dtype=float)
        if len(arr) != len(state):
            continue
        vals = arr[sounding]
        vals = vals[~np.isnan(vals)]
        if len(vals) >= 3:
            if key == "flatness":
                # 频谱平坦度量级是 1e-4，直接放进去会被其他维度完全盖住。
                # 取 log10 把它拉到 -4..-1 的可用范围（实测范围 0.0000..0.0195）。
                vals = np.log10(np.maximum(vals, 1e-8))
                out[label] = float(np.median(vals))
                continue
            out[label] = float(np.median(vals))
            if key == "hnr":
                # 谐噪比的分布也有用：气声段落会拉低 P10
                out["hnrP10"] = float(np.percentile(vals, 10))

    # 换腔检测：看局部参考相对全片中位的偏移
    drift = a.get("drift")
    if drift is not None and not np.isnan(drift).all():
        d = drift[~np.isnan(drift)]
        if len(d):
            out["driftMedian"] = float(np.median(d))
            out["driftRange"] = float(np.max(d) - np.min(d))
            # 找出偏移超过 6 半音的连续段，报出时间范围。
            # 阈值从 4 提到 6：实测动画视频里 +1.9 / +1.2 半音也被报成"换腔"，
            # 那不是换人，是同一人语调的自然起伏。6 半音约等于纯四度，
            # 正常语调起伏到不了这个幅度。
            big = np.abs(drift) > 6.0
            if np.any(big):
                segs = []
                i = 0
                n = len(big)
                while i < n:
                    if big[i]:
                        j = i
                        while j + 1 < n and big[j + 1]:
                            j += 1
                        # 人声换腔不会超过一个八度。实测嘈杂视频里报出 +25 半音，
                        # 那是配乐的低频（75Hz，正好等于 fmin）被当成基频，
                        # 不是人真的变了 3 个八度。超过 12 半音的一律不报。
                        seg_median = float(np.median(drift[i:j + 1]))
                        # 第二道关：段内必须有足够多的浊音帧。
                        # 实测动画视频里 30 次"换腔"，前 1.5 秒全是 NaN（无基频），
                        # 那是"从静音/清音进入发声"，不是换了发声位置。
                        seg_f0 = f0[i:j + 1]
                        voiced_in_seg = int(np.sum(~np.isnan(seg_f0)))
                        voiced_ratio_seg = voiced_in_seg / max(1, (j - i + 1))
                        # 段前 1 秒也要有基频，否则是"从无到有"不是"换腔"
                        pre = f0[max(0, i - 100):i]
                        pre_voiced = int(np.sum(~np.isnan(pre)))
                        # 第三道关：用段前/段内的实际 f0 中位再核一次，
                        # 防止 drift 的滑窗平滑把小幅波动放大。
                        actual_diff = None
                        if pre_voiced >= 10 and voiced_in_seg >= 10:
                            pre_med = float(np.nanmedian(pre))
                            seg_med_f0 = float(np.nanmedian(seg_f0))
                            if pre_med > 0 and seg_med_f0 > 0:
                                actual_diff = float(12.0 * np.log2(seg_med_f0 / pre_med))
                        # 第三道关：必须是"跳变"不是"渐变"。
                        # 实测麦克风测评视频 85.98s 报 -4.9 半音，但实际 f0 是
                        #   85.50s 209.7 -> 85.68s 111.7 -> 86.01s 93.4 -> 86.49s 78.1
                        # 同一句话内连续下滑，不是换腔。drift 滑窗把渐变算成了偏移。
                        # 判据：段前后各 0.3 秒的 f0 中位差，要明显大于段内跨度的 1/2。
                        # 第四道关：前后必须"各自稳定"。
                        # 实测麦克风测评视频 11 次换腔，前后 f0 标准差都在 22-59 Hz，
                        # 说明 f0 本身在乱跳，不是"稳定在 A 然后切到 B"。
                        # 真实换腔：前后各 0.5 秒的半音跨度应 < 4（约一个三度）。
                        is_step = True
                        for win_f0 in (pre, f0[j:j + 50]):
                            wv = [v for v in win_f0 if v is not None and not np.isnan(v)]
                            if len(wv) >= 8:
                                span = 12.0 * np.log2(max(wv) / max(min(wv), 1e-6))
                                if span > 5.0:
                                    is_step = False
                                    break
                        tail_f0 = f0[j:j + 30]
                        tail_ok = [v for v in tail_f0 if v is not None and not np.isnan(v)]
                        if len(tail_ok) >= 8 and pre_voiced >= 8:
                            pre_clean = [v for v in pre if v is not None and not np.isnan(v)]
                            if len(pre_clean) >= 8:
                                b_med = float(np.median(pre_clean))
                                a_med = float(np.median(tail_ok))
                                step_st = abs(12.0 * np.log2(a_med / b_med)) if b_med > 0 and a_med > 0 else 0.0
                                # 段内跨度
                                seg_clean = [v for v in seg_f0 if v is not None and not np.isnan(v)]
                                inner_span = 0.0
                                if len(seg_clean) >= 4:
                                    inner_span = float(12.0 * np.log2(max(seg_clean) / max(min(seg_clean), 1e-6)))
                                # 跳变幅度要占总变化的一半以上，否则判为渐变
                                if step_st < 4.0 or (inner_span > 0 and step_st < inner_span * 0.5):
                                    is_step = False

                        if ((times[j] - times[i]) >= 0.5
                                and abs(seg_median) <= REGISTER_MAX_SEMITONE
                                and voiced_ratio_seg >= 0.3
                                and pre_voiced >= 10
                                and actual_diff is not None
                                and REGISTER_MIN_SEMITONE <= abs(actual_diff) <= REGISTER_MAX_SEMITONE
                                and is_step):
                            segs.append({
                                "start": round(float(times[i]), 2),
                                "end": round(float(times[j]), 2),
                                "semitone": round(actual_diff, 1),
                            })
                        i = j + 1
                    else:
                        i += 1
                if segs:
                    out["registerShifts"] = segs
                    out["registerWarning"] = (
                        "有 %d 段偏离全片中位超过 4 个半音，可能是换了发声位置/换了人，"
                        "按全片基准算出来的半音数在这些段里不可比" % len(segs)
                    )

    # 发声块：任何"有声"的连续段（浊音或清音），静音才切断。
    # 这样气声不会被当成停顿吞掉——第一层缺的正是这块。
    runs = []
    i = 0
    n = len(state)
    while i < n:
        if state[i] != "silence":
            j = i
            while j + 1 < n and state[j + 1] != "silence":
                j += 1
            if (times[j] - times[i]) >= min_voiced:
                seg = f0[i:j + 1]
                seg = seg[~np.isnan(seg)]
                chunk = state[i:j + 1]
                voiced_n = int(np.sum(chunk == "voiced"))
                kind = "voiced" if voiced_n > (j - i + 1) * 0.5 else "unvoiced"
                runs.append({
                    "start": round(float(times[i]), 2),
                    "end": round(float(times[j]), 2),
                    "kind": kind,
                    "f0Median": round(float(np.median(seg)), 1) if len(seg) else 0.0,
                })
            i = j + 1
        else:
            i += 1
    out["voicedRuns"] = runs
    # transcript / segments 由 main 填进来（要在转写之后），这里先占位
    out.setdefault("transcript", None)
    out.setdefault("segments", [])
    return out

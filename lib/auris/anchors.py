# -*- coding: utf-8 -*-
"""锚点表构建。

由 lib/prosody.py 按职责拆出的模块；测量/文案逻辑与原实现逐字一致。
"""

import os


def _anchor_kind(lo, hi, kinds):
    """判断一个锚点单元落在哪种声音里（speech / background / mixed）。

    kinds 是 segment_speech_background 的结果。按「时间重叠最长」认：
    一个单元可能跨两段（比如说话结尾接背景），取重叠最多的那个。
    拿不到 kinds 时返回 None——不知道就说不知道，不默认成 speech。
    """
    if not kinds:
        return None
    best = None
    best_overlap = 0.0
    for k in kinds:
        try:
            ks, ke = float(k.get("start") or 0), float(k.get("end") or 0)
        except (TypeError, ValueError):
            continue
        overlap = min(hi, ke) - max(lo, ks)
        if overlap > best_overlap:
            best_overlap = overlap
            best = k.get("kind")
    return best


def build_anchor_table(segments, source, offset_sec=0.0, max_units=2000, kinds=None):
    """从分段生成锚点表（2026-12-05，《坚耳方案》3.2）。

    锚点是耳朵对外的唯一接口：每个声音单元带
      来源、原音频秒区间、原句、单元编号
    生成前就可得——不是生成完再补的解释。

    参数：
      segments    转写分段（含 start/end/text，可能还有声学字段）
      source      原始来源（文件路径 / URL / B站链接）
      offset_sec  用 --start 截取时的起点偏移。补偿后 t_start 才是
                  原音频里的绝对秒——不补偿的话锚点指不回原音频。

    参数 kinds: segment_speech_background() 的结果 [{start, end, kind}]。
                给了就按时间重叠给每个单元标 kind（speech / background / mixed）。
                为什么需要：片头 BGM 也会被转成字，锚点表里和正常说话长得一样，
                调用方没法分辨「这段是人在说话」还是「这段是背景声被误转」。

    返回 [{unit_id, audio_ref, t_start, t_end, text_span, kind,
           merge_of, used_flag, ...声学字段}]
    """
    if not segments:
        return []

    # audio_ref 用来源的文件名（带上一级目录名便于区分同名文件）。
    # 太长会把上下文吃光。Windows 路径是反斜杠，先统一成分隔符再切，
    # 直接 split('/') 对 C:\\... 无效，会导致 80 字符上限形同虚设。
    ref = str(source or '').strip()
    if ref:
        norm = ref.replace('\\\\', '/').replace(os.sep, '/')
        parts = [x for x in norm.split('/') if x]
        if len(parts) >= 2:
            ref = '/'.join(parts[-2:])
        elif parts:
            ref = parts[-1]
        if len(ref) > 80:
            ref = os.path.basename(ref)

    out = []
    for i, seg in enumerate(segments[:max_units]):
        try:
            lo = float(seg.get("start") or 0.0) + float(offset_sec or 0.0)
            hi = float(seg.get("end") or 0.0) + float(offset_sec or 0.0)
        except (TypeError, ValueError):
            continue
        item = {
            "unit_id": "u%d" % (i + 1),
            "audio_ref": ref,
            "t_start": round(lo, 2),
            "t_end": round(hi, 2),
            "text_span": str(seg.get("text") or "").strip(),
            "kind": _anchor_kind(lo, hi, kinds),
            # 并帧合并关系：等编码器层做了才有真值。现在留 None 并说明，
            # 不填假数据——锚点表里留空比填错好。
            "merge_of": None,
            # 生成后回填。插件侧只给位置，谁来回填由调用方决定。
            "used_flag": None,
        }
        # 声学字段原样带上——锚点要能当依据用，不能只有文字
        for k in ("f0Median", "semitoneMedian", "pitchOscillationMedian",
                  "pitchOscillationMax", "dbMedian", "speaker",
                  "speakerConfidence"):
            if k in seg and seg[k] is not None:
                item[k] = seg[k]
        out.append(item)
    return out

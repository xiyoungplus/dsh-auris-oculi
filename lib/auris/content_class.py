# -*- coding: utf-8 -*-
"""内容分类、非语音/背景音与停顿检测。

由 lib/prosody.py 按职责拆出的模块；测量/文案逻辑与原实现逐字一致。
"""

import numpy as np

from auris.config import PUNCT_ONLY, cfg_num
from auris.features.spectral import spectral_features


def _detect_nonverbal(summary, transcript=None, transcript_status=None):
    """判断"是人声，但不是说话"——哭、笑、打哈欠、咳嗽、磨牙、弹舌之类。

    2026-11-29 扩充判据（180 个样本实测）：

        音域分布（证实"双端"）：
          <3  极窄（机械重复）  69 个 / 38%
          3-8                 23 个 / 13%
          8-15 说话区间       11 个 /  6%
          15-18                4 个 /  2%
          >18 极宽（乱跳）     73 个 / 41%

        原判据（wide/narrow）只覆盖 131/180（73%），漏 49 个。
        漏判两个盲区（实测）：
          ① 连续发声：浊音 >0.9，停顿极少（如 7IOA 浊音 0.95）
          ② f0 贴下限 75Hz 但音域 10.6（不满足"窄"，被漏掉）
        加这两条后覆盖 145/180（80.6%）。
        剩 35 个（音域 3-15、浊音不高、f0 正常）确实难区分，不强行判。

    护栏（最重要，不能动）：
        只有"转写确实跑过且没出字"才判非言语。
        有实质文字 → 一定不是非言语。
        没有转写结果（no_model/未跑）→ 什么都不证明，不判。

    返回 (is_nonverbal, note, confidence)
        confidence: high / medium / None
    """
    rng = summary.get("semitoneRange")
    f0 = summary.get("f0Median")
    voiced = summary.get("voicedRatio")
    silence = summary.get("silenceRatio")
    if rng is None or f0 is None:
        return False, None, None
    try:
        fmin = cfg_num("XIYOUNG_AUDIO_F0_MIN", 75.0)
    except Exception:
        fmin = 75.0

    near_floor = f0 <= fmin * 1.15

    # 四类证据 + 置信度
    wide = rng > 18.0                      # 曲线乱跳 → high
    narrow = rng < 3.0 and near_floor      # 机械重复 → high
    continuous = (isinstance(voiced, (int, float)) and voiced > 0.9
                  and isinstance(silence, (int, float)) and silence < 0.35)  # → medium
    floor_mid = (near_floor and 3.0 <= rng <= 18.0)                          # → medium

    if not (wide or narrow or continuous or floor_mid):
        return False, None, None
    confidence = "high" if (wide or narrow) else "medium"

    # ---- 护栏：有实质文字 → 一定不是非言语 ----
    text = str(transcript or "")
    meaningful = "".join(ch for ch in text if ch not in PUNCT_ONLY)
    if len(meaningful) >= 2:
        return False, None, None

    # ---- 护栏：转写必须"确实跑过且没出字" ----
    # 可采信：empty / punct / (ok 但剔除标点后不足 2 字)
    # 不可采信：no_model / decode_fail / skipped / None（没跑，什么都不证明）
    status = str(transcript_status or "")
    trusted_blank = status in ("empty", "punct") or (status == "ok" and len(meaningful) < 2)
    if not trusted_blank:
        return False, None, None

    # ---- 生成说明（每条都说清依据）----
    if narrow:
        why = "音域只有 %.1f 半音（说话通常 8-15），音高几乎不动，更像磨牙/牙齿打颤" % rng
    elif wide:
        why = "音域 %.1f 半音（说话通常 8-15），基频曲线在乱跳" % rng
    elif continuous:
        why = ("浊音比例 %.0f%%、停顿只占 %.0f%%，几乎连续发声不换气，不像说话"
               % (voiced * 100, silence * 100))
    else:  # floor_mid
        why = ("基频 %.0fHz 贴着搜索下限 %.0fHz，音域 %.1f 半音——"
               "音高低但不算窄，也可能是非言语" % (f0, fmin, rng))

    extra = ""
    if near_floor and not narrow:
        extra = "，且基频贴着搜索下限"

    note = (why + extra + "；转写跑过但没出字。"
            "这是身体发声，不是说话——哭/笑/打哈欠/咳嗽/磨牙这类，不能当说的话来用")
    return True, note, confidence


def _classify_content(summary, a=None, transcript=None, transcript_status=None):
    """把各种检测结果合成一个明确的结论，解决"字段打架"。

    优先级（高到低）：
      1. nonSpeech  整段不是人声（噪声/纯音）——数字完全不可信
      2. nonverbal  是人声但不是说话（哭/笑/打哈欠/咳嗽）
      3. music      整段是音乐/旋律——不是说话
      4. singing    是人声但是唱——不能当"说话语气"用
      5. mixed      有人声，但也检测到音乐成分（如配乐盖住人声）
      6. speech     正常说话
      0. unknown    声学预检判定没有可转写语音段（transcriptStatus=no_speech_detected）——
                    排在 suspectedNonSpeech 之后，不能报成 speech

    mixed 这一档是为 buried.wav 那种情况准备的：
    musicLike 有分（说明有音乐），但 suspectedNonSpeech 是 false（确实有人声）。
    两个字段都对，只是要说清"有人声"优先于"有音乐"。

    nonverbal 排在 music 之前：它比音乐判据更硬（音域 + 基频下限 + 无文字三重信号），
    而且打哈欠这类声音确实不是音乐，不该被归到 music 里。
    """
    if summary.get("suspectedNonSpeech"):
        return {"kind": "nonSpeech", "trustworthy": False,
                "note": "整段不像人声，下面的数字不可信"}
    # 防御：声学预检明确说「没找到可转写语音段」时，不能回头报「正常说话/trustworthy」。
    # 这在 RMS 兜底、整段近乎全静音时仍会发生（skip 状态与 contentClass 不能互相打架）。
    if transcript_status == "no_speech_detected":
        return {"kind": "unknown", "trustworthy": False,
                "note": ("声学预检未找到可转写语音段（VAD 后端 %s）；"
                         "不能判断为正常说话" % (summary.get("vadBackend") or "未知"))}
    nv, nv_note, nv_conf = _detect_nonverbal(summary, transcript, transcript_status)
    if nv:
        return {"kind": "nonverbal", "trustworthy": False, "note": nv_note, "confidence": nv_conf}
    if summary.get("singingLike"):
        return {"kind": "singing", "trustworthy": True,
                "note": "不能当说话语气用，会污染样本池"}
    music = summary.get("musicLike")
    if isinstance(music, dict) and (music.get("score") or 0) >= 2:
        return {"kind": "music", "trustworthy": True,
                "note": "更像音乐/旋律，不是说话"}
    return {"kind": "speech", "trustworthy": True, "note": "正常说话"}


def _music_diagnose_from(a, summary, voiced, state, f0_span):
    """音乐性评分（内部实现，接受预计算量）。

    三个结构特征，各 1 分：
      a) 音高呈阶梯（集中在少数半音级）
      b) 换气极少（静音 < 3% 但有音高变化）
      c) 音域窄 + 浊音中等（旋律常见区间）

    实测钢琴旋律 24 秒：a) 音高集中在 6 个半音级 +1；
    b) 静音 10%（不满足）；c) 音域 4.0 半音 + voiced 0.72 +1。共 2 分。
    """
    import numpy as _np
    reasons = []
    score = 0
    duration = summary.get("duration") or 0.0
    voiced_ratio = summary.get("voicedRatio") or 0.0

    # 前提：必须有稳定基频。白噪声的 f0 是随机数，量化到半音后也会"集中在少数音级"
    # （实测白噪声 top4 占 62%，和旋律的 73% 接近），但它没有稳定基频。
    # 用相邻帧跳变 P90 区分：旋律 < 0.5 半音，白噪声 2.36 半音。
    if len(voiced) >= 20:
        st_all = 12.0 * _np.log2(voiced / float(_np.median(voiced)))
        step_diffs = _np.abs(_np.diff(st_all))
        jump_p90 = float(_np.percentile(step_diffs, 90)) if len(step_diffs) else 0.0
        if jump_p90 > 1.2:
            # 基频本身在乱跳，不具备"音乐性"判定条件（这段交给噪声判据）
            silence_ratio = float(_np.mean(state == "silence")) if len(state) else 0.0
            return {"score": 0, "reasons": ["基频跳变 P90 %.2f 半音，太剧烈，不按音乐判断" % jump_p90],
                    "silenceRatio": round(silence_ratio, 3), "f0Span": round(f0_span, 1)}

    # a) 音高阶梯性：音乐的音高"停在"少数几个半音级上，说话是连续滑动。
    #    必须满足两个前提，否则真声会被误伤：
    #      1) 音频够长（>= 10 秒）。实测 3 秒短句只有 300 帧，量化到半音后
    #         天然集中（你的「催」top4 占 89%），会误判。
    #      2) 微颤足够小。真人声永远有微颤，乐器/合成音的基频是精确的。
    if len(voiced) >= 20 and duration >= 10.0:
        st_voiced = 12.0 * _np.log2(voiced / float(_np.median(voiced)))
        rounded = _np.round(st_voiced).astype(int)
        vals, counts = _np.unique(rounded, return_counts=True)
        top4 = float(_np.sum(_np.sort(counts)[::-1][:4])) / len(rounded)
        jit = summary.get("pitchOscillationMedian")
        # 只有"音高集中"且"微颤极小"才计分
        if top4 >= 0.55 and jit is not None and jit < 0.05:
            score += 1
            reasons.append("音高有 %.0f%% 集中在 4 个音级上，且微颤极小（阶梯式，旋律特征）"
                           % (top4 * 100))

    # b) 接近零的微颤：真人声永远有微颤，合成音/乐器的基频是"精确"的
    # 2026-11-27 重标：旧阈值 0.02 是给 0.11 秒 std 算的。
    # 新算法（0.5 秒 3-12 Hz 带通 RMS）实测真人微颤 0.35-0.73，
    # 合成音/乐器应该接近 0。阈值抬到 0.08。
    # 微颤极小 → 像合成音/乐器。
    # 两条证据任一条即可：
    #   a) 量到了振荡值，且极小
    #   b) 机械声（音域极窄 + 贴下限），振荡无法量，但可判定为可忽略
    jitter_med = summary.get("pitchOscillationMedian")
    negligible = summary.get("pitchOscillationNegligible") is True
    if negligible:
        score += 1
        reasons.append("整段音域极窄且基频贴下限，振荡可忽略（乐器/机械声特征）")
    elif jitter_med is not None and jitter_med < 0.08:
        score += 1
        reasons.append("音高振荡中位 %.3f 半音（真人声通常 >0.2，这个太精确）" % jitter_med)

    # c) 音高跳变呈"级进"：音乐的音符间常是 1-2 个半音的整数倍跳变。
    #    同样要求微颤极小，否则真人声的语调起伏也会"落在整半音附近"。
    _jit_c = summary.get("pitchOscillationMedian")
    _neg = summary.get("pitchOscillationNegligible") is True
    if len(voiced) >= 20 and (_neg or (_jit_c is not None and _jit_c < 0.08)):
        diffs = _np.abs(_np.diff(12.0 * _np.log2(voiced / float(_np.median(voiced)))))
        big = diffs[diffs >= 1.0]
        if len(big) >= 5:
            # 落在整数半音附近（±0.4）的比例
            near_int = float(_np.mean(_np.abs(big - _np.round(big)) < 0.4))
            if near_int >= 0.6:
                score += 1
                reasons.append("音高跳变有 %.0f%% 落在整半音附近（乐器音阶特征）"
                               % (near_int * 100))

    silence_ratio = float(_np.mean(state == "silence")) if len(state) else 0.0
    return {"score": score, "reasons": reasons,
            "silenceRatio": round(silence_ratio, 3), "f0Span": round(f0_span, 1)}


def detect_singing(a, summary):
    """判断是不是"唱歌"而不是"说话"。

    实测对比（说话 vs 唱歌 vs 音乐）：
      说话  状态切换 1.48-5.34 次/秒，浊音 0.36-0.79
      唱歌  状态切换 0.37 次/秒，  浊音 0.97
      音乐  状态切换 0.00-0.82 次/秒，浊音 0.80-1.00

    唱歌的判据：浊音极高（唱长音不断气 AND 状态切换低），
    但微颤还有（还在用声带，不是乐器）。

    这不做成"非人声"——唱歌确实是人声，只是不该拿它当"说话的语气"标注。
    """
    import numpy as _np
    state = a["state"]
    duration = summary.get("duration") or 0.0
    voiced_ratio = summary.get("voicedRatio") or 0.0
    jitter_med = summary.get("pitchOscillationMedian")

    if duration < 5.0 or len(state) < 100:
        return None

    switches = sum(1 for i in range(1, len(state)) if state[i] != state[i - 1])
    switch_per_sec = switches / duration if duration > 0.05 else 0.0

    # 三个条件：浊音极高 + 状态切换低 + 还有微颤（区别于乐器）
    if (voiced_ratio >= 0.90
            and switch_per_sec < 0.8
            and jitter_med is not None and jitter_med >= 0.15):
        return {
            "voicedRatio": round(voiced_ratio, 3),
            "switchPerSec": round(switch_per_sec, 2),
            "pitchOscillationMedian": round(jitter_med, 3),
            "warning": ("这段可能是在唱歌而不是说话（浊音 %.0f%%、几乎不断句、仍有微颤）。"
                        "拿它当说话的语气样本会污染数据。" % (voiced_ratio * 100)),
        }
    return None


def _music_diagnose(a, summary):
    """音乐性评分（对外包装）。"""
    import numpy as _np
    f0 = a["f0"]
    voiced = f0[~_np.isnan(f0)]
    span = 0.0
    if len(voiced) > 1:
        span = float(12.0 * _np.log2(float(_np.max(voiced)) / max(float(_np.min(voiced)), 1e-6)))
    return _music_diagnose_from(a, summary, voiced, a["state"], span)


def detect_non_speech(a, summary, transcript=None):
    """判断这段音频是不是"根本没有人声"。

    实测的坑：30 秒纯雨声，pyin 报出 151.9Hz、浊音 99%、微颤 1.78，
    看着像一段"沙哑的低语"，其实一个音素都没有。这类假数据比缺数据更麻烦——
    一旦进了样本库，以后拿它当依据还以为那是量出来的。

    人声和噪声的基频曲线有个本质差别：
      - 人声有稳定的发声周期，相邻帧的基频只会缓慢滑动（半音级）；
      - 噪声的"基频"是追踪器在随机猜，相邻帧会大幅乱跳。
    所以看相邻帧跳变的分布，而不是看绝对值。

    返回 (is_non_speech, reasons) —— reasons 是给人看的中文说明列表。
    """
    reasons = []
    f0 = a["f0"]
    state = a["state"]

    voiced = f0[~np.isnan(f0)]
    n_frames = len(f0)
    if n_frames == 0 or len(voiced) < 10:
        return False, []

    # 1) 相邻帧基频跳变
    diffs = []
    for i in range(1, n_frames):
        if not np.isnan(f0[i]) and not np.isnan(f0[i - 1]) and f0[i - 1] > 0:
            diffs.append(abs(12.0 * np.log2(f0[i] / f0[i - 1])))
    if diffs:
        diffs = np.asarray(diffs, dtype=float)
        jump_p90 = float(np.percentile(diffs, 90))
        jump_big = float(np.mean(diffs > 2.0))
    else:
        jump_p90 = 0.0
        jump_big = 0.0

    # 2) 半音曲线的整体离散度
    st = a["semitone"]
    st_valid = st[~np.isnan(st)]
    semitone_sd = float(np.std(st_valid)) if len(st_valid) else 0.0

    # 3) 浊音占比异常高
    voiced_ratio = summary.get("voicedRatio") or 0.0

    # 4) 转写是不是空的/只有标点
    text = (transcript or "").strip()
    meaningful = "".join(ch for ch in text if ch not in "。！？!?；;，,、…—-. \t\n\r")
    has_text = len(meaningful) >= 2

    # 3.5) 状态切换频率：真人说话一定会断（换气、辅音、停顿），
    #      纯音和稳态噪声从头到尾一个状态。实测：真人 1.5-3.6 次/秒，纯音 0。
    switches = 0
    for i in range(1, len(state)):
        if state[i] != state[i - 1]:
            switches += 1
    duration = summary.get("duration") or 0.0
    switch_per_sec = switches / duration if duration > 0.05 else 0.0

    # 4.5) 纯音的另一个特征：基频几乎不动（跨度 < 1 半音）
    f0_span = 0.0
    if len(voiced) > 1:
        f0_span = float(12.0 * np.log2(float(np.max(voiced)) / max(float(np.min(voiced)), 1e-6)))

    # 4.6) 静音占比：机械周期声的判据要用（真人说话一定有换气间隙）
    silence_ratio = float(np.mean(state == "silence")) if len(state) else 0.0

    # 判据：噪声的特征是"跳变剧烈 + 半音离散大 + 几乎全浊音 + 没有转写"
    noisy = (
        (jump_p90 > 1.5 and jump_big > 0.08)
        or (semitone_sd > 4.5)
    )
    high_voiced = voiced_ratio > 0.90

    # 稳态信号（纯音、持续噪声）：整段不切换状态 + 基频几乎不动 + 没有转写
    steady = (
        duration >= 0.5
        and switch_per_sec < 0.3
        and voiced_ratio > 0.85
        and not has_text
    )

    # 机械周期声（2026-12-01 加）：低频机械（引擎、机器）的特征是
    # 高状态切换（机械周期）但零换气间隙 + 基频完全平稳 + 没有转写。
    # 真人说话的高切换一定伴随换气（silence>0.02）和基频移动；
    # car 噪声实测 silence=0、switch 1.59、jumpP90=0，落在
    # steady（要求 switch<0.3）和 noisy（要求 jump>1.5）之间的盲区，
    # 整段被判 speech——方向 3 的拦路 bug。
    mechanical = (
        duration >= 2.0
        and switch_per_sec >= 0.8
        and silence_ratio < 0.02
        and jump_p90 < 0.5
        and voiced_ratio > 0.8
        and not has_text
    )

    # 5) 音乐性检测（新增）。
    #    实测 24 秒钢琴旋律：voiced 0.72、silence 0.10、f0 147Hz、音域 4.0 半音，
    #    转写出一个"呜"。上面 steady 的四条它只踩中"没有真文本"一条，直接放行。
    #    音乐和说话的区别不在 einzel 阈值，在三个结构特征：
    #      a) 音高呈阶梯（离散的半音级），人说话是连续滑动
    #      b) 换气极少（音乐是一口气弹到底）
    #      c) 音域窄但规整（旋律常在 3-7 半音内，说话 8-15 半音）
    _music = _music_diagnose_from(a, summary, voiced, state, f0_span)
    music_score = _music["score"]
    music_reasons = _music["reasons"]

    # 三个特征里中两个以上，且有"疑似音乐"的转写（标点或单个语气词），判为非人声
    looks_like_music = (
        music_score >= 2
        and duration >= 5.0
        and not has_text
    )

    if steady:
        if f0_span < 1.0:
            reasons.append(
                "基频跨度只有 %.2f 半音，整段音高几乎不动（人声通常在 5 个半音以上）" % f0_span
            )
        reasons.append(
            "整段状态切换 %.2f 次/秒（人声通常 1.5-3.6），说明没有换气、没有辅音、没有停顿" % switch_per_sec
        )
        if not has_text:
            reasons.append("语音转写为空或只有标点")
        return True, reasons

    if mechanical:
        reasons.append(
            "状态切换 %.2f 次/秒但没有换气间隙（静音 %.1f%%）、基频跳变 P90 只有 %.2f 半音——"
            "这是机械周期声（引擎/机器）的特征，不是人声" % (
                switch_per_sec, silence_ratio * 100, jump_p90)
        )
        reasons.append("语音转写为空或只有标点")
        return True, reasons

    if noisy and high_voiced and not has_text:
        if jump_p90 > 1.5:
            reasons.append(
                "相邻帧基频跳变 P90 达 %.2f 半音（人声通常 < 0.5），基频曲线在随机漂移" % jump_p90
            )
        if semitone_sd > 4.5:
            reasons.append("半音曲线标准差 %.2f（人声通常 < 3），说明没有稳定的发声基频" % semitone_sd)
        if high_voiced:
            reasons.append("浊音占比 %.0f%%（人声常见 40-70%%），整段都被当成有周期" % (voiced_ratio * 100))
        if not has_text:
            reasons.append("语音转写为空或只有标点")
        return True, reasons

    # 音乐性：三个结构特征中两个以上，且有"疑似音乐"的转写
    if looks_like_music:
        for r in music_reasons:
            reasons.append(r)
        reasons.append("综合判断更像音乐/旋律，不像说话（缺换气、音高呈阶梯）")
        return True, reasons

    return False, reasons


def _text_overlap(segments, s_sec, e_sec, min_voice=0.05):
    """判断某个时间窗内有没有"真的在说话"的转写。

    返回 True 的条件是两件事同时成立：
      1. 有一条转写句子和时间窗有实质重叠（不是擦边）
      2. 该句子剔掉标点后还有字

    只做条件 1 不够：SenseVoice 的时间戳会把句尾拉长，一句话能盖住几秒静音。
    所以调用方还会用 min_voice 再要求这一窗里有声帧——这里只负责文字那一半。
    """
    if not segments:
        return False
    for sg in segments:
        try:
            st = float(sg.get("start", 0))
            en = float(sg.get("end", 0))
        except Exception:
            continue
        overlap = min(en, e_sec) - max(st, s_sec)
        if overlap <= 0:
            continue
        txt = str(sg.get("text") or "")
        if len("".join(ch for ch in txt if ch not in "。！？!?；;，,、…—-. \t\n\r")) >= 1:
            return True
    return False


def segment_speech_background(a, summary, segments=None, hop=None, min_seg=1.0, bridge=0.5, y=None, sr=None):
    """把整段切成 {start, end, kind} 的区间。

    kind:
      speech      有声，且具备人声的结构特征（有换气/辅音/停顿）
      background  静音为主，或稳态信号（雨声、纯音、持续噪声）
      mixed       有声但证据不足，介于两者之间

    ⚠️ 切段依据是"有没有声音"（voiced/unvoiced vs silence），**不是**逐帧 state。
    voiced 和 unvoiced 在真实人声里每 0.26 秒就交替一次（实测 348 秒的样本有 809 个
    连续段，56% 短于 0.3 秒）——那是换气、辅音、停顿造成的，正是"人声"的证据。
    拿 state 直接切段会切出几百个无意义的碎片。正确做法：先按有声/无声切大段，
    再在每个大段内部用状态切换频率等特征判断这一段是什么性质。

    y/sr（2026-12-01 加）：给了就对 background 段逐段算频谱特征，
    并做保守的背景类型分类（见 classify_background）。不给则保持原行为。
    """
    state = a.get("state")
    f0 = a.get("f0")
    if state is None or len(state) == 0:
        return []

    hop = float(hop or a.get("hop_s") or a.get("hop") or 0.01)
    n = len(state)

    # 第一步：只分"有声 / 无声"两类，再切段
    def sounding(i):
        return state[i] != "silence"

    coarse = []  # (start_i, end_i, is_sounding)
    s = 0
    for i in range(1, n + 1):
        if i == n or sounding(i) != sounding(s):
            coarse.append([s, i, sounding(s)])
            s = i

    # 第二步：用 bridge 把靠得很近的"有声"之间的短暂无声接起来
    # （换气 0.2-0.5 秒不该把一句话切成两段）
    bridge_frames = int(bridge / hop)
    merged = []
    for seg in coarse:
        if merged:
            prev = merged[-1]
            gap = seg[0] - prev[1]
            # 前一段有声、当前段无声、且这段无声很短、后面还有有声 → 合并
            if (prev[2] and not seg[2] and gap < bridge_frames):
                merged.append([seg[0], seg[1], seg[2], True])  # 标记"短停顿"
                continue
            if (not prev[2] and seg[2] and len(merged) >= 2
                    and merged[-2][2] and (seg[0] - merged[-2][1]) < bridge_frames):
                # 把中间那段短停顿并进前后
                merged[-1][1] = seg[1]
                merged[-1][2] = True
                continue
        merged.append(seg)

    # 第三步：丢掉过短的段（含被标记为短停顿却没被并掉的）
    min_frames = max(1, int(min_seg / hop))
    cleaned = []
    for seg in merged:
        if (seg[1] - seg[0]) < min_frames:
            if cleaned:
                cleaned[-1][1] = seg[1]
            continue
        cleaned.append(seg)

    def local_stats(s_i, e_i):
        seg_state = state[s_i:e_i]
        voiced = float(np.mean(seg_state == "voiced")) if e_i > s_i else 0.0
        unvoiced = float(np.mean(seg_state == "unvoiced")) if e_i > s_i else 0.0
        silence = float(np.mean(seg_state == "silence")) if e_i > s_i else 0.0
        switches = 0
        for k in range(s_i + 1, e_i):
            if state[k] != state[k - 1]:
                switches += 1
        secs = max((e_i - s_i) * hop, 1e-6)
        jumps = []
        if f0 is not None:
            for k in range(max(s_i, 1), e_i):
                a0, a1 = f0[k - 1], f0[k]
                if not np.isnan(a0) and not np.isnan(a1) and a0 > 0:
                    jumps.append(abs(12.0 * np.log2(a1 / a0)))
        jump_p90 = float(np.percentile(jumps, 90)) if jumps else 0.0
        return {
            "voiced": voiced, "unvoiced": unvoiced, "silence": silence,
            "switch_per_sec": switches / secs,
            "jump_p90": jump_p90,
            "secs": secs,
        }

    def has_text_in(s_sec, e_sec, min_voice=0.05):
        """转写里有句子落在这个时间窗内，且这一窗里真有一点声音。

        ⚠️ min_voice 是必需的：SenseVoice 的时间戳会把最后一句的尾巴拖得很长
        （实测 `27.54–34.08` 一句话盖住了 4 秒纯静音）。光看"有没有字"会把片尾
        静音判成人声。要求这一窗里有超过 5% 的非静音帧，才能算"这里有人在说话"。
        """
        if not segments:
            return False
        return _text_overlap(segments, s_sec, e_sec, min_voice)

    out = []
    for seg in cleaned:
        s_i, e_i = seg[0], seg[1]
        st0 = local_stats(s_i, e_i)
        t0 = s_i * hop
        t1 = e_i * hop
        spoken = has_text_in(t0, t1)
        voice_share = st0["voiced"] + st0["unvoiced"]
        # 有字但这一段其实几乎全是静音 → 那是转写时间戳拖长造成的，不算说话
        if spoken and voice_share < 0.05:
            spoken = False

        # 判断顺序有讲究：
        # 1. 静音占大头 → background，**先于**转写判断。
        #    实测片尾段 silence=0.71~0.80、voiced=0.00，却因为 SenseVoice 的
        #    时间戳把最后一句拖到 34 秒而被判成 speech。阈值用 0.6：
        #    真人说话时静音占比通常远低于这个数（实测语料 silenceRatio 0.02–0.15）。
        # 2. 有转写文字且真有声音 → speech（文字是最硬的证据）
        # 3. 稳态 + 基频乱跳 → background（雨声、噪声、纯音）
        # 4. 有声且状态在切换 → speech（换气/辅音/停顿是人声的结构特征）
        #    但 car 的低频机械也有高切换（引擎周期），区别在：
        #    真人说话的高切换伴随换气 silence 间隙（>0.02），且 f0 会动；
        #    car 是 silence≈0 + f0 几乎不动（jumpP90≈0）。见 4.5。
        # 4.5 高频切换但零静音、基频平稳、且没文字 → 稳态机械，不是说话
        #    （2026-12-01 实测：car 噪声 silence=0、voiced 0.92、switch 1.59、
        #      jumpP90=0，被规则 4 误判成 speech。这是方向 3 的拦路 bug。）
        # 5. 剩下的有声段 → mixed
        if st0["silence"] >= 0.6:
            kind = "background"
        elif spoken:
            kind = "speech"
        elif st0["switch_per_sec"] < 0.3 and st0["jump_p90"] > 1.5:
            kind = "background"
        elif (st0["switch_per_sec"] >= 0.8 and st0["silence"] < 0.02
              and st0["jump_p90"] < 0.5 and voice_share >= 0.8):
            kind = "background"
        elif st0["switch_per_sec"] >= 0.8 and voice_share >= 0.6:
            kind = "speech"
        elif voice_share >= 0.3:
            kind = "mixed"
        else:
            kind = "background"

        out.append({
            "start": round(t0, 2),
            "end": round(t1, 2),
            "kind": kind,
            "voiced": round(st0["voiced"], 3),
            "silence": round(st0["silence"], 3),
            "switchPerSec": round(st0["switch_per_sec"], 2),
            "jumpP90": round(st0["jump_p90"], 2),
        })

    # 一致性收口：整段已经被 detect_non_speech 判成"不是人声"时，
    # 分段不能再宣称这里有 speech——那会自相矛盾，调用方不知道该信哪个。
    # 实测 24 秒的疑似噪声样本：整段 nonSpeech=True，分段却 5/6 段标成 speech。
    # 这种情况下把所有 speech/mixed 降级为 background，并注明原因。
    if summary and summary.get("suspectedNonSpeech"):
        for sg in out:
            if sg["kind"] in ("speech", "mixed"):
                sg["kind"] = "background"
                sg["note"] = "整段已判为疑似非人声，这一段不按人声计"

    # 2026-12-01：对 background 段逐段算频谱 + 保守分类。
    # 探针证据（docs/sound-phase2-probes.md）：
    #   white/car/cafe 用 centroid/rolloff/flatness/hnr 四维，held-out 切片 9/9 全对，
    #   rain 归入宽带噪声（语义正确）。接受阈值：到最近原型距离 / 原型间最小距离 ≤ 1.5。
    if y is not None and sr is not None:
        for sg in out:
            if sg["kind"] != "background":
                continue
            s0 = int(round(sg["start"] * sr))
            s1 = int(round(sg["end"] * sr))
            s1 = min(s1, len(y))
            s0 = max(0, min(s0, s1 - 1))
            if s1 - s0 < int(0.5 * sr):
                continue
            slice_y = np.asarray(y[s0:s1], dtype=np.float32)
            bg = classify_background(slice_y, sr)
            if bg:
                sg["backgroundType"] = bg["type"]
                sg["backgroundNote"] = bg["note"]
                sg["backgroundFeatures"] = bg["features"]

    # 2026-12-01：方向 2——对 speech 段，用段内停顿估计背景声。
    # 探针 7：混合段频谱被说话主导（2375 vs 2377），但静音帧里背景露出来。
    # 只从停顿帧取，附件字段名统一用 pauseBackground*，与纯 background 段区分开：
    #   background*  = 这段本来就是背景
    #   pauseBackground* = 这段在说话，只在停顿处测到的背景
    if y is not None and sr is not None:
        for sg in out:
            if sg["kind"] != "speech":
                continue
            pb = speech_pause_background(
                y, sr, state, sg["start"], sg["end"], hop=hop)
            if not pb:
                sg["pauseBackgroundNote"] = "这段没有说话停顿（或停顿太短），测不到背景"
                continue
            sg["pauseBackgroundType"] = pb["type"]
            sg["pauseBackgroundFeatures"] = pb["features"]
            sg["pauseBackgroundSeconds"] = pb["pauseSeconds"]
            sg["pauseBackgroundCount"] = pb["pauseCount"]
            sg["pauseBackgroundNote"] = pb["note"]

    return out


def classify_background(y, sr):
    """对一段纯背景音频做保守分类。

    探针证据（docs/sound-phase2-probes.md，2026-12-01）：
      white/car/cafe 三类用 centroid/rolloff/flatness/hnr 中位数，
      held-out 10 秒切片 9/9 全对；rain 归入「宽带噪声」（语义正确）。
      接受规则：到最近原型距离 / 原型间最小距离 ≤ 1.5，否则标「未知」。

    诚实性：只给三个语义类 + 未知，不给置信度百分比——
    原型来自 THCHS-30 的三条 30s 噪声，样本量不足以支撑精确概率。
    返回 {"type", "note", "features"} 或 None（段太短/特征算不出）。
    """
    try:
        f = spectral_features(y, sr, int(0.01 * sr), n_fft=2048)
    except Exception:
        return None
    feats = {}
    for k in ("centroid", "rolloff", "flatness", "hnr"):
        v = np.asarray(f.get(k), dtype=float)
        v = v[~np.isnan(v)]
        if len(v) < 3:
            return None
        feats[k] = float(np.median(v))

    # 原型（median of 3×10s slices，探针 6 实测值）
    proto = {
        "宽带噪声": {"centroid": 5625.4, "rolloff": 7398.4, "flatness": 0.0, "hnr": -12.1},
        "低频机械": {"centroid": 66.1, "rolloff": 46.9, "flatness": 0.0, "hnr": 10.1},
        "人声嘈杂": {"centroid": 2726.5, "rolloff": 5320.3, "flatness": 0.0, "hnr": 4.8},
    }
    # 类内距离 p95（探针 5 实测：10 秒切片 vs 自身原型的距离分布）
    # 用 p95 而不是 p50：一个真正的 white 切片可能偶然偏离远一点，但不会超过 p95 太多。
    # 接受线取 3×p95 —— 足够宽以容纳同类新样本，又足够窄以拒绝明显不同的信号。
    # 实测：纯音（1kHz）到 car 原型距离 ~1445，远超 car 的 3×p95（342），会被拒绝。
    in_class_p95 = {
        "宽带噪声": 14.0,
        "低频机械": 114.0,
        "人声嘈杂": 1376.0,
    }

    def d2(a, b):
        return sum((a[k] - b[k]) ** 2 for k in ("centroid", "rolloff", "flatness", "hnr"))

    best = None
    best_d = None
    for name, pr in proto.items():
        d = d2(feats, pr) ** 0.5
        if best_d is None or d < best_d:
            best_d = d
            best = name

    accept = 3.0 * in_class_p95[best]
    if best_d > accept:
        best = "未知"
        note = ("背景特征与已知三类都不像（到「%s」原型距离 %.0f，接受线 %.0f），"
                "只报特征数字" % (best if best != "未知" else "最近类", best_d, accept))
    else:
        note = ("背景像「%s」（到原型距离 %.0f，接受线 %.0f）——"
                "按频谱形状归类，没有把这段声音单独分离出来" % (
                    best, best_d, accept))

    return {
        "type": best,
        "note": note,
        "features": {k: round(v, 1) for k, v in feats.items()},
    }


def classify_background_features(feats):
    """只按特征字典分类（classify_background 的分类规则抽出来复用）。

    feats 需要含 centroid/rolloff/flatness/hnr 四个键。
    返回 {"type", "note"}；判定规则与 classify_background 完全一致，
    避免两处阈值分叉（改一处忘另一处是这类代码最常见的退化）。
    """
    proto = {
        "宽带噪声": {"centroid": 5625.4, "rolloff": 7398.4, "flatness": 0.0, "hnr": -12.1},
        "低频机械": {"centroid": 66.1, "rolloff": 46.9, "flatness": 0.0, "hnr": 10.1},
        "人声嘈杂": {"centroid": 2726.5, "rolloff": 5320.3, "flatness": 0.0, "hnr": 4.8},
    }
    in_class_p95 = {
        "宽带噪声": 14.0,
        "低频机械": 114.0,
        "人声嘈杂": 1376.0,
    }
    best = None
    best_d = None
    for name, pr in proto.items():
        d = sum((feats[k] - pr[k]) ** 2
                for k in ("centroid", "rolloff", "flatness", "hnr")) ** 0.5
        if best_d is None or d < best_d:
            best_d = d
            best = name
    accept = 3.0 * in_class_p95[best]
    if best_d > accept:
        return {"type": "未知",
                "note": "特征与已知三类都不像（到最近类距离 %.0f，接受线 %.0f）" % (best_d, accept)}
    return {"type": best,
            "note": "像「%s」（距离 %.0f，接受线 %.0f）" % (best, best_d, accept)}


def speech_pause_background(y, sr, state, start, end, hop=0.01, min_pause=0.15):
    """说话停顿处能听到的背景声（方向 2）。

    为什么这样做（探针 7，docs/sound-phase2-probes.md）：
      整段混合时频谱被说话主导（mix centroid 2375 ≈ 纯语音 2377），
      背景完全被掩盖、看不到。但在**说话内部的静音帧**里背景会露出来：
      实测 -18dB 汽车噪声混入后，静音帧 centroid 155 / rolloff 125 / hnr 7.6，
      与纯 car（66–112 / 47–63 / 9–10）接近。

    所以这里只从「这一段里被判为 silence 的帧」取频谱，不去动有声帧——
    有声帧就算能算，也是说话和背景的混合，没有解释意义。

    诚实性（这条最重要）：
      · 静音帧太少（< min_pause 秒）→ 返回 None，说「没有可用的停顿」，
        而不是拿有声帧凑一个数。
      · 结果只说明「停顿期间能听到什么」，不代表「说话时背景就是这个」——
        说话时会掩盖一部分低频背景，两者可能不同。note 里写明。
    """
    hop = float(hop or 0.01)
    i0 = max(0, int(round(start / hop)))
    i1 = min(len(state), int(round(end / hop)))
    if i1 - i0 < 3:
        return None

    seg_state = state[i0:i1]
    sil_idx = np.where(seg_state == "silence")[0]
    if len(sil_idx) * hop < min_pause:
        return None

    # 把连续的 silence 帧合并成停顿区间，取每段中间的波形算频谱后取中位数，
    # 避免把停顿边界（半个字）算进来。
    runs = []
    rs = sil_idx[0]
    prev = sil_idx[0]
    for k in sil_idx[1:]:
        if k != prev + 1:
            runs.append((rs, prev))
            rs = k
        prev = k
    runs.append((rs, prev))

    chunks = []
    sr_hop = int(round(hop * sr)) if hop * sr >= 1 else 1
    for (a, b) in runs:
        if (b - a + 1) * hop < min_pause:
            continue
        # 取停顿中间 60%，避开边界
        pad = int((b - a) * 0.2)
        aa, bb = a + pad, b - pad
        if bb - aa < 2:
            continue
        s0 = (i0 + aa) * sr_hop
        s1 = (i0 + bb + 1) * sr_hop
        s1 = min(s1, len(y))
        if s1 - s0 < int(0.08 * sr):
            continue
        chunks.append(np.asarray(y[s0:s1], dtype=np.float32))

    if not chunks:
        return None

    feats = {}
    for k in ("centroid", "rolloff", "flatness", "hnr"):
        vals = []
        for c in chunks:
            try:
                f = spectral_features(c, sr, int(0.01 * sr), n_fft=2048)
            except Exception:
                continue
            v = np.asarray(f.get(k), dtype=float)
            v = v[~np.isnan(v)]
            if len(v):
                vals.append(float(np.median(v)))
        feats[k] = float(np.median(vals)) if vals else None

    if any(v is None for v in feats.values()):
        return None

    pause_sec = len(sil_idx) * hop
    cls = classify_background_features(feats)
    return {
        "type": cls["type"],
        "features": {k: round(v, 1) for k, v in feats.items()},
        "pauseSeconds": round(pause_sec, 2),
        "pauseCount": len(chunks),
        "note": ("停顿期间像「%s」；停顿合计 %.1f 秒（%d 处）。"
                 "说话时的背景会被掩盖一部分，两者可能不同"
                 % (cls["type"], pause_sec, len(chunks))),
    }

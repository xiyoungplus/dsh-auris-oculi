# -*- coding: utf-8 -*-
"""命令行入口（原 prosody.py 的 main）。

由 lib/prosody.py 按职责拆出的模块；测量/文案逻辑与原实现逐字一致。
"""

import argparse
import json
import os

from auris.analysis import analyze
from auris.anchors import build_anchor_table
from auris.audio_io import decode_to_wav, read_wav
from auris.baseline import baseline_from_batch, build_relative, load_baseline_from_labels
from auris.changes import detect_changes, segment_summary, summarize_changes, summarize_segments
from auris.config import cfg_num, cfg_str, install_deps, transcript_postprocess_enabled
from auris.content_class import _classify_content, _music_diagnose, detect_non_speech, detect_singing, segment_speech_background
from auris.features.loudness import speaking_rate
from auris.features.spectral import mfcc_distance, mfcc_features, mfcc_verdict
from auris.features.voice_activity import resolve_vad_backend
from auris.report import _local_pitch_summary, pick_highlights, to_jsonable, write_markdown
from auris.sound_map import build_sound_map, detect_sound_events, filter_sound_events, write_sound_map_csv
from auris.speakers import cosine_similarity, speaker_embedding, speaker_verdict
from auris.transcription import attach_segments, finalize_transcript_output, find_sensevoice_model, has_meaningful_text, label_speakers_by_f0, transcribe, transcribe_backend_used, transcript_caveat


def _should_skip_transcription(vad_backend, duration, speech_sec, silence_ratio, voiced_ratio):
    """声学预检是否足以跳过转写。

    非 RMS VAD（silero / webrtcvad）沿用原判据：speech 占比 < 1%。

    RMS 只是能量阈值，**不是语音 VAD**：连续旁白/唱歌的能量一直在阈值以上，
    state 几乎全是 voiced/unvoiced，`segment_speech_background` 的规则 4.5
    （switch 高、silence≈0、jump 小、voiced 高）会把整段误判成 background，
    于是 speech≈0 → 误跳过；而且判不判 background 还随帧长变化（hop=0.01 时
    jumpP90≈0.4 判 background，hop=0.02 时 jumpP90≈1.0 判 speech）。
    所以 RMS 下只允许「整段几乎全静音」跳过：silenceRatio >= 0.95 且
    voicedRatio < 0.05；其余一律照常转写（宁可慢，不丢内容）。
    """
    if duration <= 10.0:
        return False
    if str(vad_backend or "").strip().lower() == "rms":
        return silence_ratio >= 0.95 and voiced_ratio < 0.05
    return (speech_sec / duration) < 0.01


def main():
    # 2026-11-27：--install-deps 模式。
    # Host 路由不自己判断缺什么（会和我们漂移），而是调这个入口。
    import sys as _sys
    if "--install-deps" in _sys.argv:
        pkgs = None
        if "--packages" in _sys.argv:
            try:
                i = _sys.argv.index("--packages")
                raw = _sys.argv[i + 1] if i + 1 < len(_sys.argv) else ""
                pkgs = [p.strip() for p in raw.split(",") if p.strip()] or None
            except Exception:
                pkgs = None
        ok, msg = install_deps(pkgs)
        print(msg)
        _sys.exit(0 if ok else 1)

    ap = argparse.ArgumentParser()
    ap.add_argument("source")
    ap.add_argument("--outdir", required=True)
    ap.add_argument("--start", type=float, default=None)
    ap.add_argument("--duration", type=float, default=None)
    ap.add_argument("--hop", type=float, default=None,
                    help="分析帧长秒数（默认取配置 XIYOUNG_AUDIO_HOP，回落 0.01）")
    ap.add_argument("--fmin", type=float, default=None,
                    help="基频搜索下限 Hz（默认取配置 XIYOUNG_AUDIO_F0_MIN，回落 75）")
    ap.add_argument("--fmax", type=float, default=None,
                    help="基频搜索上限 Hz（默认取配置 XIYOUNG_AUDIO_F0_MAX，回落 400）")
    ap.add_argument("--json-only", action="store_true")
    ap.add_argument("--no-transcribe", action="store_true",
                    help="跳过语音转文字（默认有模型就转）")
    ap.add_argument("--force-transcribe", action="store_true",
                    help="即使声学预检认为没人声（no_speech_detected）也照常转写")
    ap.add_argument("--no-speaker", action="store_true",
                    help="跳过说话人嵌入（默认装了 resemblyzer 就算）")
    ap.add_argument("--no-mfcc", action="store_true",
                    help="跳过 MFCC 声纹特征")
    ap.add_argument("--sound-map", action="store_true",
                    help="只生成整条音频的 2 秒声音地图：跳过转写、声纹、MFCC，输出 sound-map.csv")
    ap.add_argument("--sound-event-query", default=None,
                    help="可选：JSON 对象，按 kind/minHz/maxHz/start/end/limit 过滤声音事件")
    ap.add_argument("--baseline", default=None,
                    help="基线文件（labels.json 或 batch.json），给了就算相对量")
    ap.add_argument("--compare", default=None,
                    help="给另一个音频路径，比较两者的说话人相似度")
    ap.add_argument("--lang", default=None, help="转写语言（默认取配置 XIYOUNG_AUDIO_LANGUAGE，回落 zh）")
    args = ap.parse_args()
    raw_sound_event_query = args.sound_event_query
    args.sound_event_query = None
    if raw_sound_event_query:
        try:
            parsed_query = json.loads(raw_sound_event_query)
            if isinstance(parsed_query, dict):
                args.sound_event_query = parsed_query
        except Exception as exc:
            raise SystemExit("--sound-event-query 不是合法 JSON：%s" % str(exc)[:120])

    # 参数没给就从配置取（配置来自 Host 注入的环境变量）。
    # 之前 fmin/fmax/lang 的默认值是硬编码常量，所以 XIYOUNG_AUDIO_F0_MIN /
    # _F0_MAX / _LANGUAGE 这三个环境变量注入了却没人读——配置页改了不生效。
    if args.fmin is None:
        args.fmin = cfg_num("XIYOUNG_AUDIO_F0_MIN", 75.0)
    if args.fmax is None:
        args.fmax = cfg_num("XIYOUNG_AUDIO_F0_MAX", 400.0)
    if args.lang is None:
        args.lang = cfg_str("XIYOUNG_AUDIO_LANGUAGE", "zh")
    # 2026-12-06 性能：帧长按需（长音频自动放粗）。
    #
    # 实测（30 秒音频，12 核 CPU）：
    #   10ms 帧长 → 判非言语 40%（60 样本），耗时 35.4s
    #   20ms 帧长 → 判非言语 37%，耗时 14.7s（**2.4x 快**）
    # 代价是 3 个百分点的识别率，短音频不值得付——所以只在长音频上放粗。
    #
    # 优先级：
    #   1. 调用方显式给了 hop（args.hop 非空）→ 用它的，不动
    #   2. 配置里显式设了（XIYOUNG_AUDIO_HOP 不是默认 0.01）→ 用配置
    #   3. 都没给 → 按时长自动：< LONG_AUDIO_SEC 用 0.01，超过用 0.02
    #
    # 为什么阈值取 300 秒：句级锚定在 10ms 分辨率下是 1 帧误差，
    # 20ms 下是 2 帧——短句值得这个精度；长音频几百句已经够用，
    # 省一半时间更划算。
    # 预解析一个兜底值；analyze() 之后会用它实际使用的后端（a["vadBackend"]）覆盖。
    # 注意：resolve_vad_backend() 会尝试 import silero/webrtcvad，缺依赖时返回 "rms"。
    vad_backend = resolve_vad_backend()
    os.makedirs(args.outdir, exist_ok=True)
    print("[prosody] 解码音频", flush=True)
    wav = decode_to_wav(args.source, args.outdir, args.start, args.duration)
    y, sr = read_wav(wav)
    print("[prosody] 时长 %.2f 秒，采样率 %d" % (len(y) / sr, sr), flush=True)

    LONG_AUDIO_SEC = 300.0
    if args.sound_map and args.hop is None:
        args.hop = 0.05                         # 地图模式默认 20 帧/秒，便宜第一遍
    elif args.hop is not None:
        pass                                    # 调用方显式指定，照用
    else:
        _cfg_hop = cfg_num("XIYOUNG_AUDIO_HOP", 0.01)
        dur_est = len(y) / float(sr) if sr else 0.0
        if abs(float(_cfg_hop) - 0.01) > 1e-9:
            args.hop = _cfg_hop                 # 配置里显式改过
        elif dur_est >= LONG_AUDIO_SEC:
            args.hop = 0.02                     # auto 放粗
            print("[prosody] 长音频（%.0f 秒），帧长自动放到 20ms："
                  "长段本来就多，省一半计算时间" % dur_est, flush=True)
        else:
            args.hop = 0.01

    print("[prosody] 追踪基频（帧长 %.0fms）" % (args.hop * 1000), flush=True)
    a = analyze(y, sr, hop_s=args.hop, fmin=args.fmin, fmax=args.fmax,
                fast_pitch=bool(args.sound_map))
    # 以 analyze() 实际使用的后端为准：resolve_vad_backend() 可能在 mask 运行期
    # 返回 None 时被 analyze() 内部回退成 "rms"。这里覆盖预解析值，保证
    # skip 策略、summary、soundMap 三处口径一致。
    vad_backend = a.get("vadBackend") or vad_backend

    if args.sound_map:
        print("[prosody] 全片声音地图（2 秒/格；跳过转写、声纹、MFCC）", flush=True)
        summary = segment_summary(a, a["times"])
        summary["vadBackend"] = vad_backend
        sm = build_sound_map(
            y, sr, a, summary,
            offset_sec=(args.start or 0.0),
            bin_sec=2.0,
            vad_backend=vad_backend,
        )
        all_sound_events = detect_sound_events(y, sr, a, offset_sec=(args.start or 0.0))
        sound_events, sound_events_total, sound_events_truncated = filter_sound_events(
            all_sound_events, args.sound_event_query
        )
        sm["events"] = sound_events
        sm["eventsTotal"] = sound_events_total
        sm["eventsTruncated"] = sound_events_truncated
        sm["soundEventQuery"] = args.sound_event_query
        sm["vadBackend"] = vad_backend
        csv_path = os.path.join(args.outdir, "sound-map.csv")
        sm["csvFile"] = csv_path
        write_sound_map_csv(csv_path, sm)
        summary["soundMap"] = sm
        summary["soundEvents"] = sound_events
        summary["soundEventsTotal"] = sound_events_total
        summary["soundEventsTruncated"] = sound_events_truncated
        summary["soundEventQuery"] = args.sound_event_query
        summary["analysisMode"] = "soundMap"
        summary["transcriptStatus"] = "skipped"
        payload = {
            "source": args.source,
            "decoded": wav,
            "sampleRate": sr,
            "hop": a.get("hop_s"),
            "refHz": a.get("ref_hz"),
            "summary": summary,
            "soundMap": sm,
            "soundEvents": sound_events,
            "soundEventsTotal": sound_events_total,
            "soundEventsTruncated": sound_events_truncated,
            "soundEventQuery": args.sound_event_query,
            "curves": None,
        }
        json_path = os.path.join(args.outdir, "prosody.json")
        with open(json_path, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=1)
        if sm.get("singingUnavailable"):
            print("[prosody] 已写 %s；声音地图 %d 格；singingLike 不可用（VAD=%s）" % (
                json_path, len(sm.get("bins") or []), vad_backend), flush=True)
        else:
            print("[prosody] 已写 %s；声音地图 %d 格，疑似在唱 %d 段" % (
                json_path, len(sm.get("bins") or []), len(sm.get("singingRuns") or [])), flush=True)
        return

    print("[prosody] 汇总", flush=True)
    summary = segment_summary(a, a["times"])
    summary["vadBackend"] = vad_backend
    curves = to_jsonable(a)
    all_sound_events = detect_sound_events(y, sr, a, offset_sec=(args.start or 0.0))
    sound_events, sound_events_total, sound_events_truncated = filter_sound_events(
        all_sound_events, args.sound_event_query
    )
    summary["soundEvents"] = sound_events
    summary["soundEventsTotal"] = sound_events_total
    summary["soundEventsTruncated"] = sound_events_truncated
    summary["soundEventQuery"] = args.sound_event_query

    # 语音转文字：有模型就转，转不了不影响分析结果
    transcript = None
    segments = []
    # transcriptStatus 是这次的关键新增：必须能区分"模型跑了但没出字"
    # 和"这段确实没人说话"。之前两者都是 transcript=None，调用方没法判断。
    transcript_status = "skipped"
    if not args.no_transcribe:
        # 后端由 transcribe() 调度器决定（audio.transcribeBackend）：
        #   auto       有 SenseVoice 就用（快），没有退 Whisper
        #   sensevoice 强制 SenseVoice
        #   whisper    强制 Whisper（最准，但慢）
        # model_info 可能为 None——Whisper 后端不需要它。
        model_info = find_sensevoice_model()
        backend_cfg = str(cfg_str("XIYOUNG_AUDIO_TRANSCRIBE_BACKEND", "auto") or "auto")

        # 2026-12-06 性能：VAD 判定「全程无人声」时跳过转写。
        #
        # 实测（BV1g54y1Q7JJ 菜市场 110 秒，纯环境音）：
        #   VAD：speech 时长 0.0s / 110.1s = 0%，backgroundType「人声嘈杂」
        #   Whisper 仍花 310 秒转出 70 字「周畿 我聽起來沒有位置 旁邊不是玩嗎」
        #   —— 菜市场里没人在说这些，全是幻觉。
        #
        # 验证不误伤（已知有人声的样本）：
        #   演讲 92.2% / 唱歌 41.6% / 段子有内容 → 都远大于 0，不会被跳过
        # 只有纯环境音是 0%。
        #
        # 关掉的方式：XIYOUNG_SKIP_TRANSCRIBE_ON_SILENCE=0
        _skip_on_silence = str(cfg_str("XIYOUNG_SKIP_TRANSCRIBE_ON_SILENCE", "1")).strip() not in ("0", "false", "no")
        if _skip_on_silence and not args.force_transcribe:
            try:
                _pre_segs = segment_speech_background(a, summary, None, hop=a.get("hop_s") or a.get("hop"), y=y, sr=sr)
                _dur = len(y) / float(sr) if sr else 0.0
                _sp = sum(x["end"] - x["start"] for x in _pre_segs if x.get("kind") == "speech")
                # 非 RMS VAD：阈值 1%，留一点余量，避免边界样本被误跳。
                # RMS：只在整段几乎全静音时跳过（见 _should_skip_transcription）。
                if _should_skip_transcription(
                        vad_backend, _dur, _sp,
                        float(summary.get("silenceRatio") or 0.0),
                        float(summary.get("voicedRatio") or 0.0)):
                    transcript_status = "no_speech_detected"
                    print("[prosody] 声学预检未找到可转写语音段（speech %.1f/%.0f 秒；VAD 后端 %s），"
                          "跳过转写；可设 XIYOUNG_SKIP_TRANSCRIBE_ON_SILENCE=0 或传 --force-transcribe 强制转写"
                          % (_sp, _dur, vad_backend), flush=True)
                    model_info = None
            except Exception as exc:
                print("[prosody] 预判人声失败，照常转写：%s" % str(exc)[:80], flush=True)

        # 门禁只看声学预检：没被判「没人声」就交给 transcribe() 调度器。
        # 以前这里还要求 model_info 非空或配置显式等于 whisper，结果
        # backend=auto 且没装 SenseVoice 模型时直接跳过调度器——即使本机
        # 装了 Whisper 也永远不会被尝试，还会误报成「Whisper 未安装」。
        # auto 的回退、sensevoice/whisper 的缺模型诊断都由 _transcribe_dispatch 负责。
        if transcript_status != "no_speech_detected":
            print("[prosody] 语音转文字（配置后端=%s）" % backend_cfg, flush=True)
            transcript, segments, transcript_status = transcribe(
                wav,
                model_info[0] if model_info else None,
                model_info[1] if model_info else None,
                args.lang)
            print("[prosody] 转写实际后端=%s，状态=%s"
                  % (transcribe_backend_used() or "无", transcript_status), flush=True)
            if transcript_status == "ok" and transcript:
                transcript, segments, raw_segments, _pp = finalize_transcript_output(
                    transcript, segments,
                    transcript_postprocess_enabled(), args.lang)
                summary["transcriptPostprocess"] = _pp
                summary["rawTranscriptChars"] = len(_pp["raw"])
                if _pp.get("status") == "degraded":
                    print("[prosody] 转写后处理状态：" + _pp["note"], flush=True)
                segments = attach_segments(segments, a, a["times"])
                if str(vad_backend or "").strip().lower() == "rms":
                    # RMS 下句级 singingLike 同样不可靠（与整段/soundMap 同一口径）：
                    # 不声称任何句子「疑似在唱」。安装 webrtcvad-wheels 后恢复。
                    for _seg in segments:
                        if "singingLike" in _seg:
                            _seg["singingLike"] = False
                # 2026-12-05：句级说话人标注。
                # 使用者要「每句话前面配说话人标识」，而嵌入聚类在这类音频上
                # 只有 60% 正确率。用每句 f0 中位数聚类，实测 94%。
                try:
                    spk = label_speakers_by_f0(segments)
                    if spk.get("separable"):
                        segments = spk["labeled"]
                        summary["speakerLabels"] = spk["speakers"]
                        summary["speakerThreshold"] = spk.get("threshold")
                        # 2026-12-08 修 audit-code #9：threshold 是 spk 的顶层键
                        # （label_speakers_by_f0 里已经给了）。以前这里写
                        # spk.get("threshold") or 0 —— 理论上能取到，但一旦取不到
                        # 就被 %d 抹成 0 Hz，日志「阈值 0 Hz」看不出是真 0 还是没取到。
                        # 现在缺阈值就明说，不拿 0 冒充读数。
                        _thr = spk.get("threshold")
                        print("[prosody] 说话人标注：%d 组（阈值 %s）"
                              % (len(spk["speakers"]),
                                 ("%.0f Hz" % _thr) if _thr else "未给出"),
                              flush=True)
                    else:
                        summary["speakerLabelNote"] = spk.get("note")
                        print("[prosody] 说话人未标注：%s" % (spk.get("note") or "")[:80], flush=True)
                except Exception as exc:
                    summary["speakerLabelNote"] = "说话人标注失败：%s" % str(exc)[:100]
                summary["transcript"] = transcript
                summary["segments"] = segments
                if raw_segments and raw_segments != segments:
                    raw_file = os.path.join(args.outdir, "transcript.raw.json")
                    with open(raw_file, "w", encoding="utf-8") as f:
                        json.dump({"transcript": _pp["raw"], "segments": [
                            {k: v for k, v in s.items() if k in ("start", "end", "text", "speaker", "speakerConfidence")}
                            for s in raw_segments]}, f, ensure_ascii=False, indent=1)
                _pp.pop("raw", None)
                print("[prosody] 转写 %d 字，%d 段" % (len(transcript), len(segments)), flush=True)
            elif transcript_status == "punct":
                print("[prosody] 转写只出了标点/语气词（这段可能没人说话）：%r"
                      % (transcript or "")[:20], flush=True)
                summary["transcript"] = transcript
                summary["transcriptPostprocess"] = {"status": "not_applicable", "note": "转写仅标点或语气词，未做后处理。"}
            elif transcript_status == "empty":
                print("[prosody] 模型跑完了但没出字（这段可能没人说话）", flush=True)
            elif transcript_status == "no_model":
                if backend_cfg.lower() == "sensevoice":
                    print("[prosody] 转写模型不可用（环境问题，不是音频问题）："
                          "配置要求 SenseVoice，但找不到 SenseVoice 模型。"
                          "下载 SenseVoice 模型，或把转写后端改成 auto / whisper。", flush=True)
                elif backend_cfg.lower() == "whisper":
                    print("[prosody] 转写模型不可用（环境问题，不是音频问题）："
                          "配置要求 Whisper，但 Whisper 未安装或无法加载。"
                          "执行 pip install openai-whisper（依赖 torch）后再试。", flush=True)
                else:
                    print("[prosody] 转写模型不可用（环境问题，不是音频问题）："
                          "找不到 SenseVoice 模型，Whisper 也不可用。"
                          "装 SenseVoice 模型或 pip install openai-whisper 都能解决。", flush=True)
            elif transcript_status == "decode_fail":
                print("[prosody] 音频解码失败", flush=True)
    summary["transcriptStatus"] = transcript_status

    # 锚点表（2026-12-05，《坚耳方案》3.2）。
    # 耳朵对外唯一的接口：每个声音单元带来源、原音频秒区间、原句、单元编号。
    # 关键是**生成前就可得**——事后再补的只是解释，不是依据。
    # --start 截取时，segments 里的 start/end 是相对片段起点的，
    # 必须叠加 args.start 才是原音频的绝对秒，否则锚点指不回原音频。
    #
    # 2026-12-05 加 kind：实测片头 BGM 也会被转成字（「短的發布會」两句），
    # 在锚点表里和正常说话长得一样；观众集体喊「是」的 23 个单位也一样。
    # 为给每个单元标声音类型，这里先算一次 speech/background 分段。
    # （后面 segment_speech_background 还会再算一次，但那是同一份数据，
    #   先保证锚点表是对的；等确认有用再合并两处计算。）
    _anchor_kinds = None
    try:
        _anchor_kinds = segment_speech_background(a, summary, segments,
                                                  hop=a.get("hop_s") or a.get("hop"), y=y, sr=sr)
    except Exception as exc:
        print("[prosody] 锚点的声音类型算不出来（不影响锚点本身）：%s" % str(exc)[:100], flush=True)

    try:
        anchors = build_anchor_table(segments, args.source,
                                     offset_sec=(args.start or 0.0),
                                     kinds=_anchor_kinds)
        if anchors:
            summary["anchors"] = anchors
            # 同时落一份独立文件，供别的进程/工具直接取，不必解析 prosody.json
            ap = os.path.join(args.outdir, "anchors.json")
            with open(ap, "w", encoding="utf-8") as f:
                json.dump(anchors, f, ensure_ascii=False, indent=1)
            print("[prosody] 锚点表 %d 个单元（首个：%s @%.1fs）" % (
                len(anchors), anchors[0]["unit_id"], anchors[0]["t_start"]),
                flush=True)
        else:
            print("[prosody] 没有可锚定的声音单元（没转出字）", flush=True)
    except Exception as exc:
        print("[prosody] 锚点表生成失败（不影响分析）：%s" % str(exc)[:120], flush=True)


    # 语速：需要转写的逐句时间。没有转写就没有这一项（不猜）。
    try:
        sr_stats = speaking_rate(segments, summary.get("duration") or 0.0)
        if sr_stats:
            summary.update(sr_stats)
    except Exception:
        pass

    # 疑似非人声检测：噪声会被当成"沙哑低语"，数字看着很正经但全是假的。
    is_non_speech, reasons = detect_non_speech(a, summary, transcript)
    # 音乐性评分单独暴露，即使没判成非人声也能看到
    try:
        _m = _music_diagnose(a, summary)
        if _m["score"] >= 2:
            summary["musicLike"] = _m
    except Exception:
        pass
    # 唱歌检测：是人声，但不该当"说话语气"用。
    # RMS 兜底时 voicedRatio/switch/jitter 无法可靠区分连续旁白与唱歌
    # （实测 jitter 0.748 vs 0.766，分布重叠），与 soundMap 保持同一口径：
    # 不给 singingLike（None），标 singingUnavailable，避免声称"疑似在唱"。
    if str(vad_backend or "").strip().lower() == "rms":
        summary["singingUnavailable"] = True
        summary["singingLike"] = None
        summary["singingNote"] = ("当前 VAD 为 rms 能量阈值兜底，singingLike 不可用；"
                                  "安装 webrtcvad-wheels 后恢复。")
    else:
        try:
            _sing = detect_singing(a, summary)
            if _sing:
                summary["singingLike"] = _sing
                print("[prosody] 提示：" + _sing["warning"], flush=True)
        except Exception:
            pass

    if is_non_speech:
        summary["suspectedNonSpeech"] = True
        summary["nonSpeechReasons"] = reasons
        summary["nonSpeechWarning"] = (
            '这段可能是噪声而不是人声：上面的基频/音域/微颤是按「有周期」算出来的，'
            '但曲线在随机漂移，数字不可信。不要当成声音素材导入样本库。'
        )
        print("[prosody] 警告：疑似非人声（" + "；".join(reasons) + "）", flush=True)
    else:
        summary["suspectedNonSpeech"] = False

    # 统一裁决：音乐性和"疑似非人声"可能同时有分，调用方不该自己猜谁算数。
    # 实测 buried.wav（人声被音乐盖住）：musicLike.score=2 但 suspectedNonSpeech=false，
    # 两个字段指方向相反——那是对的（里面确实有人声），但接口上要讲清优先级。
    #
    # 位置很重要：必须放在 suspectedNonSpeech 赋值**之后**。
    # 之前放在前面，白噪声读到的还是旧的 False，contentClass 报成了 speech。
    # 转写的免责说明：只有真的出字时才带（没字的时候说「可能错」没意义）
    if transcript and has_meaningful_text(transcript):
        summary["transcriptCaveat"] = transcript_caveat()

    # 一句话概览（2026-11-28）。
    # 使用者反馈：「那 27 个数字我一个没看，只看 summary 里四五个。
    # 没人告诉我该看哪几个」。
    # 挑「偏离参考区间中点最多」的 3-4 个，不挑绝对值最大的——
    # 那样 f0 永远排第一，只因为它数字大。
    summary["localPitch"] = _local_pitch_summary(summary)
    summary["highlights"] = pick_highlights(summary, 4)

    summary["contentClass"] = _classify_content(summary, transcript=transcript, transcript_status=transcript_status)
    if segments and (summary.get("contentClass") or {}).get("kind") == "singing":
        # 整段已判成唱时，句级也补上提示；逐句规则仍负责混合片里只标局部。
        for _seg in segments:
            _seg["singingLike"] = True

    # 背景音 / 人声 的时间定位。
    # 交接书原话是"能识别但无法分离"——分离要源分离模型，这里不装新依赖；
    # 但"哪几秒是人声、哪几秒是背景"用已有的逐帧 state 就能答，这是能落地的部分。
    try:
        segs = segment_speech_background(a, summary, segments, hop=a.get("hop_s") or a.get("hop"), y=y, sr=sr)
        summary["segmentsByKind"] = segs
        summary["segmentSummary"] = summarize_segments(segs)
        if segs:
            print("[prosody] 时间轴定位 %d 段，%s" % (len(segs), summary["segmentSummary"]["note"]), flush=True)
    except Exception as e:
        summary["segmentsByKind"] = []
        summary["segmentSummary"] = None
        print("[prosody] 背景音定位失败：%s" % str(e)[:120], flush=True)

    # MFCC 声纹特征（13 维均值）：比韵律强一截，但不如嵌入模型
    mfcc = None
    if not args.no_mfcc:
        print("[prosody] MFCC 特征", flush=True)
        try:
            mfcc = [round(float(v), 4) for v in mfcc_features(y, sr)]
            print("[prosody] MFCC %d 维" % len(mfcc), flush=True)
        except Exception as e:
            print("[prosody] MFCC 失败：%s" % str(e)[:100], flush=True)

    # 说话人嵌入：给一段音频算 256 维向量，用于比较"是不是同一个人"
    speaker = None
    speaker_error = None
    if not args.no_speaker:
        print("[prosody] 说话人嵌入", flush=True)
        speaker, speaker_error = speaker_embedding(y, sr)
        if speaker:
            print("[prosody] 嵌入 %d 维" % len(speaker), flush=True)
        else:
            print("[prosody] 跳过：%s" % speaker_error, flush=True)

    # 变化点：把"这里变了没有"做成可验证的输出
    changes = detect_changes(a, summary)
    change_summary = summarize_changes(changes, summary.get("duration") or 0)
    if changes:
        print("[prosody] 变化点 %d 处：%s" % (len(changes), change_summary["note"]), flush=True)

    # 相对基线：把绝对数字换成"跟谁比、偏了多少"
    relative = None
    if args.baseline:
        print("[prosody] 计算相对基线", flush=True)
        base = load_baseline_from_labels(args.baseline)
        if base is None:
            try:
                import json as _json
                with open(args.baseline, encoding="utf-8") as _f:
                    _d = _json.load(_f)
                base = baseline_from_batch(_d.get("records") or [])
            except Exception:
                base = None
        if base:
            relative = build_relative(summary, base)
            it = relative.get("intensity")
            if it:
                print("[prosody] %s" % it.get("note", ""), flush=True)
                for n in (it.get("notable") or [])[:3]:
                    print("[prosody]   - %s" % n.get("note", ""), flush=True)
        else:
            print("[prosody] 基线不足（少于 5 条），跳过", flush=True)

    payload = {
        "source": args.source,
        "decoded": wav,
        "sampleRate": sr,
        "hop": curves["hop"],
        "refHz": curves["refHz"],
        "summary": summary,
        "soundEvents": sound_events,
        "soundEventsTotal": sound_events_total,
        "soundEventsTruncated": sound_events_truncated,
        "soundEventQuery": args.sound_event_query,
        "transcript": transcript,
        "segments": segments,
        "transcriptPostprocess": summary.get("transcriptPostprocess"),
        "mfcc": mfcc,
        "changes": changes,
        "changeSummary": change_summary,
        "relative": relative,
        "speaker": speaker,
        "speakerError": speaker_error,
        "curves": curves,
    }
    json_path = os.path.join(args.outdir, "prosody.json")
    with open(json_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=1)
    print("[prosody] 已写 %s" % json_path, flush=True)

    # --compare：和另一段音频比"是不是同一个人"
    # 对比：嵌入和 MFCC 各自独立可用（--no-speaker 时 MFCC 仍能比）
    if args.compare and (speaker or mfcc):
        cmp_dir = os.path.join(args.outdir, "_cmp")
        os.makedirs(cmp_dir, exist_ok=True)
        other_wav = decode_to_wav(args.compare, cmp_dir, None, None)
        oy, osr = read_wav(other_wav)
        cmp_result = {"source": args.compare}

        if speaker:
            other, other_err = speaker_embedding(oy, osr)
            if other:
                sim = cosine_similarity(speaker, other)
                cmp_result["similarity"] = sim
                cmp_result["verdict"] = speaker_verdict(sim)
                print("[prosody] 说话人相似度 %.4f（%s）" % (sim, speaker_verdict(sim)), flush=True)
            else:
                cmp_result["speakerError"] = other_err
                print("[prosody] 嵌入对比失败：%s" % other_err, flush=True)

        if mfcc:
            try:
                other_mfcc = mfcc_features(oy, osr)
                md = mfcc_distance(mfcc, other_mfcc)
                cmp_result["mfccDistance"] = md
                cmp_result["mfccVerdict"] = mfcc_verdict(md)
                print("[prosody] MFCC 距离 %.2f（%s）" % (md, mfcc_verdict(md)), flush=True)
                print("[prosody] 注意：MFCC 对录音设备敏感，跨来源比较不可靠；"
                      "判同人请看上面的说话人相似度", flush=True)
            except Exception as e:
                cmp_result["mfccError"] = str(e)[:120]

        if len(cmp_result) > 1:
            payload["speakerCompare"] = cmp_result
            with open(json_path, "w", encoding="utf-8") as f:
                json.dump(payload, f, ensure_ascii=False, indent=1)

    if not args.json_only:
        md_path = os.path.join(args.outdir, "prosody.md")
        write_markdown(md_path, summary, curves, {"source": args.source})
        print("[prosody] 已写 %s" % md_path, flush=True)

    print("[prosody] done", flush=True)

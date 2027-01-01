#!/usr/bin/env python3
"""P0 转写后处理离线回归；不访问网络，不改用户配置、模型目录或已有任务。"""

from pathlib import Path
from unittest.mock import patch
import json
import os
import sys
import tempfile

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "lib"))
import prosody as P
from auris import transcription as T

checks = 0


def check(ok, label, detail=None):
    global checks
    if not ok:
        raise AssertionError(f"{label}：{detail if detail is not None else ''}")
    checks += 1
    print("  OK  " + label)


def deliberate(ok, label):
    try:
        check(ok, label)
    except AssertionError as exc:
        print("  FAIL  " + str(exc))
        raise SystemExit(1)


with tempfile.TemporaryDirectory(prefix="auris-postprocess-") as temporary:
    directory = Path(temporary)
    sample_path = directory / "raw.json"
    # Test-only fixture of two real Whisper drafts read from original audio.
    # Long file input is optional; the shipped visible fixture isolates raw text.
    raw_rows = [
        ("这一回首间,才忽然发现原来我一生的种种努力,不过是为了周遭的人,对我满意而已。",
         "为了博得他们的参举微笑,我战战力力地将自己逃入所有的模式,所有的自古,隔走到中途。",
         "才发现,我是剩下一副模糊的面目和一条不能回头的路。"),
        ("在一回手间,才忽然发现原来我一生的种种努力,不过是为了周遭的人,对我满意而已。",
         "为了过着他人的称许,为了笑我站站立立地将自己套入所有的模式,所有的自顾各走到中途,才发现我剩下的是一副模糊的面目和一条不能回头的路。"),
        ("也没有啦 那也不算纯练稿了吧", "那就是用正常的去训练那些东西"),
    ]
    if sample_path.exists():
        rows = [json.loads(s) for s in sample_path.read_text(encoding="utf-8-sig").splitlines()]
    else:
        rows = [{"file": str(i), "text": "".join(parts), "segments": [{"start": i * 1.3 + j * 5, "end": i * 1.3 + j * 5 + 4.7, "text": t} for j, t in enumerate(parts)]} for i, parts in enumerate(raw_rows)]

    for row in rows:
        text, segments, raw, status = P.finalize_transcript_output(row["text"], row["segments"], True, "zh")
        # Compare text scalars, allowing punctuation-only substitutions.
        check(status["status"] == "applied", "真实摘要可后处理：" + row["file"], status)
        check(text == "".join(s["text"] for s in segments), "全文与分段同步：" + row["file"])
        check(text.endswith("。") and any(c in text for c in "，。"), "有预测结果而不是单纯拼接：" + row["file"], text)
        check([(s["start"], s["end"]) for s in segments] == [(s["start"], s["end"]) for s in row["segments"]], "不重算时间戳：" + row["file"])
        check("raw" in status and status["raw"] == row["text"], "原文独立留存：" + row["file"])
        if len(row["segments"]) > 1:
            check([s["text"] for s in segments] == [s["text_span"] for s in P.build_anchor_table(segments, row["file"])], "锚点同源：" + row["file"])
        # 只运行后处理出口，不重复做音频计算；核对逐行附加字段稳定保留。
        tagged = [{**s, "sampleField": i} for i, s in enumerate(row["segments"])]
        segments_after = P.finalize_transcript_output(row["text"], tagged, True)[1]
        check(all(s["sampleField"] == i for i, s in enumerate(segments_after)), "声学与其它附加字段随行保留：" + row["file"])
    mixed_draft, mixed_segments = "不好意思 各位 我欺骗了大家很久很久" + "有一件事情我必须得给你们讲清楚了", [{"start": 0.7, "end": 3.88, "text": "不好意思 各位 我欺骗了大家很久很久"}, {"start": 3.88, "end": 7.62, "text": "有一件事情我必须得给你们讲清楚了"}]
    text_draft, rows, _, status = P.finalize_transcript_output(mixed_draft, mixed_segments, True)
    check(status["status"] == "applied" and "".join(s["text"] for s in rows) == text_draft and text_draft.endswith("。") and text_draft.count("，") >= 3, "跨段的自然停顿预测成中文逗号句号，时间不动")

    source = "他也曾說過，後來離開了。"
    check(P.finalize_transcript_output(source, [{"text": source}], True)[0] == "他也曾说过，后来离开了。", "繁简归一与已存在标点保留")
    source = "这个软件很好用吗"
    check(P.finalize_transcript_output(source, [{"text": source}], True)[0] == "这个软件很好用吗？", "中文问句标点")
    source = "源代码里的重構與備份；问：好吗？"
    check(P.finalize_transcript_output(source, [{"text": source}], True)[0] == "源代码里的重构与备份；问：好吗？", "短中英混说；保留中文问号")
    plain = "Hello there, this is a test!"
    check(P.finalize_transcript_output(plain, [{"text": plain}], True)[3]["status"] == "not_applicable", "纯英文原样不改")
    source = "本文不对照"
    seg = [{"text": "另一段", "start": 0, "end": 1}]
    result, segments, raw, status = P.finalize_transcript_output(source, seg, True)
    deliberate(result == source and segments[0] == seg[0] and status["status"] == "degraded", "全文与分段失配时整体降级，逐行保留原转写")
    source, seg = "这个软件很好用吗", [{"text": "这个软件很好用", "start": 0.2, "end": 2.2}]
    result, segments, raw, status = P.finalize_transcript_output(source, seg, True)
    deliberate(result == source and segments[0] == seg[0] and status["status"] == "degraded", "旧分段漏字时整体降级，不把新标点塞入旧段")
    source, seg = "这个软件很好用吗", [{"text": "这个软件很好用吗", "start": 0.2, "end": 2.2}]
    result, segments, raw, status = P.finalize_transcript_output(source, seg, True)
    deliberate(result == "这个软件很好用吗？" and segments[0] == dict(seg[0], text=result) and status["status"] == "applied" and (segments[0]["start"], segments[0]["end"]) == (0.2, 2.2), "有效草稿成功补问号、保留时间段")

    # Missing dependencies include errors on import, not only import success.
    # prosody is now a facade; the function reads _postprocess_punct from its
    # defining module, so patch the implementation, not the re-export.
    with patch.object(T, "_postprocess_punct", side_effect=ImportError("sim")):
        result, segments, _, status = P.finalize_transcript_output(source, [{"text": source}], True)
    deliberate(status["status"] == "degraded" and result == source and segments[0]["text"] == source and "ImportError" in status["error"], "缺模型或组件：保留原转写、标注错误类别与降级状态，不声称已处理")

    raw_long = "今天天气很好。" * 80
    result, segments, _, status = P.finalize_transcript_output(raw_long, [{"text": raw_long}], True)
    check(status["status"] == "applied" and "".join(s["text"] for s in segments) == result, "较长已有标点正文可同步回填")

    source = "这个软件很好用吗"
    raw_with_time = "今天天气很好。"
    result, segments, _, status = P.finalize_transcript_output(raw_with_time, [{"text": raw_with_time, "start": 3.25, "end": 7.75}], True)
    deliberate(status["status"] == "applied" and result.endswith("。") and segments[0]["start"] == 3.25 and segments[0]["end"] == 7.75, "成功路径独立于时间戳")

    # Temporarily remove only postprocessing model mocking; preserve imported libraries.
    for opt, expected in ((False, "disabled"), (True, "applied")):
        off = os.environ.get("XIYOUNG_AUDIO_POSTPROCESS")
        os.environ["XIYOUNG_AUDIO_POSTPROCESS"] = str(int(opt))
        try:
            segments_text = raw_rows[2]
            result, segments, raw, status = P.finalize_transcript_output("".join(segments_text), [{"text": segments_text[0], "start": 0, "end": 1}, {"text": segments_text[1], "start": 1, "end": 2}], opt)
        finally:
            if off is None:
                os.environ.pop("XIYOUNG_AUDIO_POSTPROCESS", None)
            else:
                os.environ["XIYOUNG_AUDIO_POSTPROCESS"] = off
        deliberate(status["status"] == expected and "".join(s["text"] for s in segments) == result, "关闭开关贯通：" + expected)
        if not opt:
            if not any(c in "".join(segments_text) for c in "，。！？"):
                check(not any(c in result for c in "，。！？"), "关闭后不做语言补标点")
            check(all((s["start"], s["end"]) == (i, i + 1) for i, s in enumerate(segments)), "关闭后不重算时间")
            check(segments[0]["text"] == raw_rows[2][0], "关闭后仅动段尾停顿，保留原有正文及词内标点")

    # No time-recalculation APIs in postprocess. Core signals must stay intact.
    measured = {"f0Median": 102.1, "semitoneMedian": 0.21, "pitchOscillationMedian": 0.12, "dbMedian": -12.4}
    _, rows, _, status = P.finalize_transcript_output(source, [{"text": source, **measured}], True)
    deliberate(status["status"] == "applied" and all(rows[0][k] == v for k, v in measured.items()), "后处理只换文字，不改测量字段")

print(f"OK: {checks} postprocess regression checks")

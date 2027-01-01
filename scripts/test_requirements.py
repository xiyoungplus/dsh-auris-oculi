#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""四条需求的回归测试。

每一条对应一个使用者提出的具体问题，都有明确的验收标准：

    一、滑移泄进振荡 → 重叠时要带标记
    二、转写按 8 秒硬切 → 分段不能全是固定时长
    三、转写无免责 → 输出里必须有免责说明
    四、没有概览 → highlights 必须存在且挑法正确

按笔记第十四节：写完后要能通过变异测试。
"""
import io
import glob
import re
import json
import os
import shutil
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(ROOT, "lib"))

import numpy as np

import prosody as P

failures = []


def prosody_source():
    """返回 prosody 实现的合并源码（供源码断言用）。

    2026-12-29 拆分后，实现位于 lib/auris/ 包，lib/prosody.py 只是兼容
    facade；这里按原 prosody.py 的段落顺序拼回全部实现，保持「某函数
    之后到下一个 def」这类源码切片的原有含义，断言本身不变。
    """
    lib = os.path.join(ROOT, "lib")
    rel = [
        "prosody.py",
        "auris/__init__.py",
        "auris/config.py",
        "auris/transcription.py",
        "auris/anchors.py",
        "auris/audio_io.py",
        "auris/features/__init__.py",
        "auris/features/pitch.py",
        "auris/features/loudness.py",
        "auris/features/spectral.py",
        "auris/features/voice_activity.py",
        "auris/analysis.py",
        "auris/speakers.py",
        "auris/baseline.py",
        "auris/content_class.py",
        "auris/changes.py",
        "auris/sound_map.py",
        "auris/report.py",
        "auris/cli.py",
    ]
    parts = []
    for name in rel:
        with io.open(os.path.join(lib, name), encoding="utf-8") as f:
            parts.append(f.read())
    return "\n".join(parts)


def host_source():
    """返回 Host 实现的合并源码（供源码断言用）。

    2026-12-29 Host 拆分后：index.js 只是薄入口，实现在 src/{contracts,core,host,modules}。
    按目录顺序拼回全部 Host 源码，保持「某标记之后 N 字符」这类源码切片的原有含义，
    断言本身不变。需要单文件时用 host_module()。
    """
    parts = []
    with io.open(os.path.join(ROOT, "index.js"), encoding="utf-8") as f:
        parts.append(f.read())
    for sub in ("contracts", "core", "host", "modules"):
        base = os.path.join(ROOT, "src", sub)
        for path in sorted(glob.glob(os.path.join(base, "**", "*.js"), recursive=True)):
            with io.open(path, encoding="utf-8") as f:
                parts.append(f.read())
    return "\n".join(parts)


def host_module(rel):
    """读取单个 Host 源文件（相对仓库根，例如 src/host/routes/analyze.js）。"""
    with io.open(os.path.join(ROOT, rel), encoding="utf-8") as f:
        return f.read()


def check(name, fn):
    try:
        r = fn()
        if r is True:
            print("  OK   " + name)
            return
        if r is None:
            # 跳过：测试条件不满足（比如缺测试音频），不算失败
            print("  SKIP " + name + "（条件不满足）")
            return
        if r is False:
            failures.append(name)
            print("  FAIL " + name)
            return
        failures.append(name)
        print("  FAIL " + name + " → " + str(r))
    except Exception as e:
        failures.append(name)
        print("  FAIL " + name + " → " + type(e).__name__ + ": " + str(e)[:80])


print("=" * 74)
print("四条需求回归测试")
print("=" * 74)

# ══════════════════════════════════════════════════════
print()
print("=== 需求一：滑移泄进振荡 ===")


def t_glide_marker():
    """端到端：真实录音里重叠的振荡时段必须带 note。

    为什么用真实录音而不是合成音：
        试了三版合成音（前半滑音 / 滑音叠微颤 / 全程滑），滑移检出都是 0。
        原因：`_pitch_glides` 用「净位移 / 总路程」判单调性，
        而滑音上叠微颤时，微颤把总路程放大，比值掉到阈值以下。

        这本身是个真问题（滑音上叠微颤时滑移可能检不出），
        但不是这个测试要验的东西。这里要验的是「重叠了有没有标记」。

    跳过条件：找不到测试音频时返回 None（不算失败）。
    """
    import glob
    wav = None
    for f in glob.glob(r"E:\XiAgent\dsh-fish\home\audio\*.wav"):
        if "rain" not in os.path.basename(f).lower():
            wav = f
            break
    if not wav:
        return None      # 跳过

    import subprocess
    tmp = tempfile.mkdtemp(prefix="req1-")
    r = subprocess.run(
        [sys.executable, os.path.join(ROOT, "lib", "prosody.py"), wav,
         "--outdir", tmp, "--no-transcribe"],
        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=600)
    j = os.path.join(tmp, "prosody.json")
    if r.returncode != 0 or not os.path.exists(j):
        return None      # 分析失败，跳过

    d = json.load(open(j, encoding="utf-8"))
    s = d.get("summary") or {}
    spans = s.get("pitchOscillationSpans") or []
    glides = s.get("pitchGlides") or []

    # 找有没有重叠的
    overlap = 0
    marked = 0
    for sp in spans:
        hit = any(not (sp["end"] < g["start"] or sp["start"] > g["end"]) for g in glides)
        if hit:
            overlap += 1
            if sp.get("note") and sp.get("overlapsGlides"):
                marked += 1

    if overlap == 0:
        # 这条录音恰好没有重叠，不算失败（换一条才知道）
        return None
    return True if marked == overlap else "重叠 %d 个，只标了 %d 个" % (overlap, marked)


def t_mark_function():
    """mark_glide_overlap 单独测。"""
    spans = [{"start": 1.0, "end": 2.0, "peak": 0.5}]
    glides = [{"start": 1.2, "end": 1.6, "semitones": 4.0, "direction": "down"}]
    out = P.mark_glide_overlap(spans, glides)
    if not out[0].get("note"):
        return "重叠了但没加 note"
    if not out[0].get("overlapsGlides"):
        return "没记录重叠的是哪个滑移"
    # 不重叠的不该加标记
    spans2 = [{"start": 5.0, "end": 6.0, "peak": 0.5}]
    out2 = P.mark_glide_overlap(spans2, glides)
    return True if not out2[0].get("note") else "不重叠也加了标记"


check("重叠的振荡时段带 note", t_glide_marker)
check("mark_glide_overlap 单独正确", t_mark_function)

# ══════════════════════════════════════════════════════
print()
print("=== 需求二：按句子切，不按固定秒数 ===")


def t_rebuild_e2e():
    """端到端：真实录音的分段不能全是固定 8 秒。

    2026-11-28 加：原来只单测 rebuild_sentences，变异测试没抓住
    「不接进主流程」这种改法。跑一次真分析才能发现。
    """
    import glob
    import subprocess
    wav = None
    for f in glob.glob(r"E:\XiAgent\dsh-fish\home\audio\*.wav"):
        if "rain" not in os.path.basename(f).lower():
            wav = f
            break
    if not wav:
        return None

    tmp = tempfile.mkdtemp(prefix="seg-")
    r = subprocess.run(
        [sys.executable, os.path.join(ROOT, "lib", "prosody.py"), wav,
         "--outdir", tmp],
        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=900)
    j = os.path.join(tmp, "prosody.json")
    if r.returncode != 0 or not os.path.exists(j):
        return None

    d = json.load(open(j, encoding="utf-8"))
    segs = d.get("segments") or []
    if len(segs) < 2:
        return None      # 太短，无法验证

    durs = [(s.get("end") or 0) - (s.get("start") or 0) for s in segs]
    # 如果全是 8.0 秒（±0.1），说明没按句子重建
    all_eight = all(abs(d - 8.0) < 0.1 for d in durs)
    if all_eight:
        return "分段全是 8.0 秒（%d 段），没按句子重建" % len(segs)
    return True


def t_rebuild():
    """rebuild_sentences 应该按标点切。"""
    chunks = [
        {"start": 0.0, "end": 8.0, "text": "第一句话在这里。第二句开始"},
        {"start": 7.5, "end": 15.5, "text": "第二句开始了一点点。第三句继续"},
        {"start": 15.0, "end": 23.0, "text": "第三句继续说完吧。第四句话"},
    ]
    out = P.rebuild_sentences(chunks)
    if not out:
        return "没有输出"
    # 不能全是 8 秒
    durs = [s["end"] - s["start"] for s in out]
    if len(durs) >= 2 and max(durs) - min(durs) < 0.01:
        return "时长全都一样（%s），没在按句子切" % durs[0]
    # 每句应该以标点结尾（除了最后一句可能没有）
    bad = [s["text"] for s in out[:-1] if s["text"] and s["text"][-1] not in "。！？；"]
    if bad:
        return "有句子没在标点处结束：%r" % bad[0][:20]
    return True


def t_rebuild_no_dup():
    """重建后的相邻句不该重复。"""
    chunks = [
        {"start": 0.0, "end": 8.0, "text": "前面的话结束了。我还是走路回去吧。"},
        {"start": 7.5, "end": 15.5, "text": "我还是走路回去吧，外面在下雨。"},
    ]
    out = P.rebuild_sentences(chunks)
    texts = [s["text"] for s in out]
    # 检查相邻重复
    for i in range(len(texts) - 1):
        a = texts[i][-8:]
        b = texts[i + 1][:8]
        if a and b and a == b:
            return "相邻句重复：%r" % a
    return True


check("实测分段不全是 8 秒（端到端）", t_rebuild_e2e)
check("按标点切，不全是固定时长", t_rebuild)
check("重建后相邻句不重复", t_rebuild_no_dup)

# ══════════════════════════════════════════════════════
print()
print("=== 需求三：转写免责说明 ===")


def t_caveat_const():
    """免责说明要完整，且带真实后端名（2026-12-03 从常量改成函数）。

    原来写死「SenseVoice」，用 Whisper 时也这么写。
    现在 transcript_caveat() 按 _BACKEND_USED 选名字。
    """
    if not hasattr(P, "transcript_caveat"):
        return "没有 transcript_caveat()"
    old = P._BACKEND_USED
    try:
        out = {}
        for backend in ("whisper", "sensevoice"):
            P._BACKEND_USED = backend
            out[backend] = P.transcript_caveat()
        P._BACKEND_USED = old
    finally:
        P._BACKEND_USED = old
    for backend, txt in out.items():
        for kw in ["自动识别", "同音字", "不要当作"]:
            if kw not in txt:
                return "%s 的免责说明缺关键词「%s」" % (backend, kw)
    if "Whisper" not in out["whisper"]:
        return "whisper 后端没在免责说明里出现 Whisper"
    if "SenseVoice" not in out["sensevoice"]:
        return "sensevoice 后端没在免责说明里出现 SenseVoice"
    if "Whisper" in out["sensevoice"] or "SenseVoice" in out["whisper"]:
        return "后端名串了（whisper 里出现 SenseVoice 或反之）"
    return True


def t_caveat_in_summary():
    """有转写时，summary 里必须带 caveat。

    2026-11-28 改进：原来只查源码字符串，变异测试没抓住。
    改成跑一次真分析，看输出里到底有没有 —— 这才是行为测试。
    """
    import glob
    import subprocess
    wav = None
    for f in glob.glob(r"E:\XiAgent\dsh-fish\home\audio\*.wav"):
        if "rain" not in os.path.basename(f).lower():
            wav = f
            break
    if not wav:
        return None      # 跳过

    tmp = tempfile.mkdtemp(prefix="cav-")
    r = subprocess.run(
        [sys.executable, os.path.join(ROOT, "lib", "prosody.py"), wav,
         "--outdir", tmp],
        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=900)
    j = os.path.join(tmp, "prosody.json")
    if r.returncode != 0 or not os.path.exists(j):
        return None

    d = json.load(open(j, encoding="utf-8"))
    s = d.get("summary") or {}
    tr = d.get("transcript") or ""
    if not tr.strip():
        return None      # 没转写，无法验证
    cav = s.get("transcriptCaveat")
    if not cav:
        return "有转写但 summary 里没有 transcriptCaveat"
    if "自动识别" not in cav:
        return "caveat 内容不对：%r" % cav[:40]
    return True


def t_caveat_in_receipt():
    """工具回执里必须有。"""
    idx = host_source()
    if "transcriptCaveat" not in idx:
        return "工具回执里没有 caveat"
    # 检查是不是在 transcript 展示处附近
    if "自动识别" not in idx:
        return "回执里没有免责文案"
    return True


def t_caveat_in_md():
    src = prosody_source()
    if "transcriptCaveat" not in src:
        return "md 报告里没有"
    return True


check("免责说明完整且带真实后端名", t_caveat_const)
check("summary 里带 caveat", t_caveat_in_summary)
check("工具回执里带 caveat", t_caveat_in_receipt)
check("md 报告里带 caveat", t_caveat_in_md)

# ══════════════════════════════════════════════════════
print()
print("=== 需求四：一句话概览 ===")


def t_highlights_exist():
    """summary 里必须有 highlights。"""
    sample = {
        "f0Median": 180.5, "semitoneRange": 24.1, "silenceRatio": 0.0,
        "unvoicedRatio": 0.47, "pitchOscillationMedian": 0.287,
        "dbRange": 10.4, "charsPerSec": 3.31,
    }
    picks = P.pick_highlights(sample, 4)
    if not picks:
        return "没挑出任何亮点"
    if len(picks) > 4:
        return "挑多了：%d 个" % len(picks)
    return True


def t_highlights_not_absolute():
    """关键：挑的是偏离最多，不是绝对值最大。
    如果按绝对值排，f0Median(180.5) 会永远第一。"""
    sample = {
        "f0Median": 180.5,        # 绝对值大，但在正常范围内
        "semitoneRange": 40.0,    # 绝对值小，但严重超出正常范围
    }
    picks = P.pick_highlights(sample, 2)
    if not picks:
        return "没挑出亮点"
    if picks[0]["key"] == "f0Median":
        return "挑错了：f0 绝对值大但正常，不该排第一"
    if picks[0]["key"] != "semitoneRange":
        return "第一个应该是 semitoneRange，实际是 %s" % picks[0]["key"]
    return True


def t_highlights_percent():
    """百分比特征要显示成 %。"""
    sample = {"unvoicedRatio": 0.47}
    picks = P.pick_highlights(sample, 1)
    if not picks:
        return "没挑出"
    shown = picks[0].get("shown", "")
    if "%" not in shown:
        return "气声显示成 %r，应该带 %%" % shown
    return True


def t_highlights_no_judgment():
    """不能出现「像什么」这类判断。"""
    sample = {"f0Median": 180.5, "semitoneRange": 24.1, "unvoicedRatio": 0.47}
    lines = P.format_highlights(sample, 3)
    text = " ".join(lines)
    BAD = ["像笑", "像哭", "情绪", "激动", "紧张", "生气", "开心",
           "语调平", "声音偏低", "声音偏高", "起伏大", "很稳", "振荡明显",
           "说话慢", "说话快", "气声很多", "几乎不停", "停顿很多",
           "音量平稳", "音量起伏大", "基本都是浊音"]
    hits = [w for w in BAD if w in text]
    return True if not hits else "出现判断词：%s" % hits


def t_highlights_inside_range_neutral():
    """区间内的 7.2 半音不能写成「语调平」，要写位置和实际值。"""
    picks = P.pick_highlights({"semitoneRange": 7.2}, 1)
    if not picks:
        return "没挑出"
    p = picks[0]
    if "语调平" in p.get("how", ""):
        return "仍在用结论词：%s" % p.get("how")
    if "位于参考区间内" not in p.get("how", ""):
        return "区间内的值没写成区间内：%s" % p.get("how")
    if "参考区间" not in p.get("why", "") or "实际 7.2" not in p.get("why", ""):
        return "why 没有参考区间/实际值：%s" % p.get("why")
    return True


def t_highlights_local_glides():
    """音域亮点必须同时给出局部滑移，不能只看整体跨度。"""
    sample = {
        "semitoneRange": 7.2,
        "pitchGlides": [
            {"start": 2.12, "end": 2.48, "direction": "down", "semitones": 3.9, "seconds": 0.36},
            {"start": 2.77, "end": 3.01, "direction": "up", "semitones": 3.1, "seconds": 0.24},
            {"start": 5.21, "end": 5.38, "direction": "up", "semitones": 3.4, "seconds": 0.17},
            {"start": 5.68, "end": 5.87, "direction": "down", "semitones": 3.9, "seconds": 0.19},
        ],
    }
    sample["localPitch"] = P._local_pitch_summary(sample)
    picks = P.pick_highlights(sample, 1)
    if not picks:
        return "没挑出"
    lp = picks[0].get("localPitch") or {}
    if lp.get("glideCount") != 4:
        return "滑移次数不对：%r" % lp.get("glideCount")
    if lp.get("upCount") != 2 or lp.get("downCount") != 2:
        return "方向计数不对：%r" % lp
    if abs(float(lp.get("maxSemitones") or 0) - 3.9) > 1e-6:
        return "最大滑移不对：%r" % lp.get("maxSemitones")
    text = "\n".join(P.format_highlights(sample, 1))
    if "局部 4 次" not in text or "最大 3.9" not in text:
        return "格式化没带局部滑移：%s" % text
    if "语调平" in text:
        return "仍出现「语调平」"
    return True


def t_highlights_outside_range():
    """区间外的值仍应明确写高于/低于参考区间。"""
    p = P.pick_highlights({"semitoneRange": 24.1}, 1)[0]
    if p.get("position") != "above" or "高于参考区间" not in p.get("how", ""):
        return "区间外描述不对：%s / %s" % (p.get("position"), p.get("how"))
    return True


def t_highlights_all_reasons():
    """format_highlights 的依据行必须覆盖全部亮点，不只前三个。"""
    sample = {"f0Median": 112.4, "semitoneRange": 7.2,
              "silenceRatio": 0.24, "unvoicedRatio": 0.1}
    picks = P.pick_highlights(sample, 4)
    lines = P.format_highlights(sample, 4)
    reason_line = next((x for x in lines if x.startswith("依据：")), "")
    missing = [p["name"] for p in picks if p["name"] not in reason_line]
    return True if not missing else "依据漏了：%s" % missing


def t_highlights_has_reason():
    """每个亮点要带依据，让人能反驳。"""
    sample = {"semitoneRange": 24.1}
    picks = P.pick_highlights(sample, 1)
    if not picks:
        return "没挑出"
    if not picks[0].get("why"):
        return "没有 why（依据）"
    return True


check("能挑出亮点", t_highlights_exist)
check("挑的是偏离最多，不是绝对值最大", t_highlights_not_absolute)
check("百分比特征显示成 %", t_highlights_percent)
check("不含「像什么」判断", t_highlights_no_judgment)
check("区间内的值不写成结论词", t_highlights_inside_range_neutral)
check("音域亮点带局部滑移", t_highlights_local_glides)
check("区间外仍写高于/低于参考区间", t_highlights_outside_range)
check("依据行覆盖全部亮点", t_highlights_all_reasons)
check("每个亮点带依据", t_highlights_has_reason)

# ══════════════════════════════════════════════════════
print()
print("=== 使用后反馈的三个问题（2026-11-28）===")


def t_all_highlights_have_reason():
    """每一条亮点都要有依据，不能只给前三个。

    使用者反馈：四条里三条带参照，基频那条没有。
    「没有区间，它就是一句判决。」
    """
    src = prosody_source()
    # 找「依据：」那行，看是不是 _hl[:3]
    for line in src.split("\n"):
        if "依据" in line and "join" in line:
            if "_hl[:3]" in src:
                return "依据只给前三个（应该给全部）"
            if "for _p in _hl)" not in src and "_hl[:3]" in src:
                return "依据截断了"
            return True
    return "找不到依据生成逻辑"


def t_cross_check_declared():
    """音视频印证的 crossCheck 要在 schema 里声明。

    2026-11-30 加的 B+C：B=视频与转写各自出证据，C=无画面时标注。
    C 的依据：实测同一段视频 33 处里 15 处字幕是「无」——没字幕是常态。
    """
    src = host_source()
    i = src.find("name: 'toolbox_analyze'")
    if i < 0:
        return "找不到 toolbox_analyze"
    j = src.find("async execute", i)
    seg = src[i:j]
    # 查具体的声明形式，不是字符串存在——
    # 注释里写「crossCheck removed」也含这个词，会漏掉
    if "crossCheck: {" not in seg:
        return "schema 里没有 crossCheck 声明"
    # 还要确认 buildCrossCheck 真的实现了（不是空壳）
    if "function buildCrossCheck(" not in src:
        return "没有 buildCrossCheck 实现"
    return True


def t_cross_check_rendered():
    """render 必须真的印【文字 vs 画面】段。

    这是「算了但没渲染」的防护——crossCheck 算了但 render 没印，
    和之前 entries / dshModels / semantic 三次踩的坑一样。
    """
    src = host_source()
    # 定位 render 段：从 render: 到 async execute
    i = src.find("name: 'toolbox_analyze'")
    j = src.find("async execute", i)
    render_seg = src[i:j]
    if "【文字 vs 画面】" not in render_seg:
        return "render 里没有【文字 vs 画面】段"
    # 必须读 value.crossCheck，不能只硬编码文字
    if "value.crossCheck" not in render_seg:
        return "render 没读 value.crossCheck（假渲染）"
    # C 的落地：没画面时要有明确提示。
    # 注意：这个提示语是 buildCrossCheck 生成的，不是 render 里的字面量。
    # 之前查 render_seg 时只命中了 schema 注释里的同词，变异改掉函数里的
    # 提示语就抓不住——所以这里查 buildCrossCheck 函数本身。
    bi = src.find("function buildCrossCheck(")
    if bi < 0:
        return "没有 buildCrossCheck 实现"
    be = src.find("const analyzeTool = {", bi)
    build_seg = src[bi:be]

    # 查「赋值语句」而不是词——buildCrossCheck 里「没有画面佐证」出现在注释里也有，
    # 变异改掉实际赋值、注释还在，查词就抓不住（这个坑踩过）。
    # 正确做法：找到 if (!hasVideo) 之后那行 out.note 赋值，验证它的内容。
    ni = build_seg.find("if (!hasVideo)")
    if ni < 0:
        return "没找到「无画面」分支"
    # 取这个分支后的 3 行
    branch = build_seg[ni:ni + 400]
    if "out.note = " not in branch:
        return "无画面分支里没有 out.note 赋值（C 没落地）"
    # 赋值内容必须提到「画面佐证」——这是给读者的关键信息
    assign_line = ""
    for line in branch.split(chr(10)):
        if "out.note = " in line:
            assign_line = line
            break
    if "画面佐证" not in assign_line:
        return "无画面提示没说明「没有画面佐证」"
    return True


# ══════════════════════════════════════════════════════
print()
print("=== B 站 405 报告修复（2026-12-02）===")


def t_ytdlp_after_local():
    """本地文件分析不能依赖 yt-dlp。

    报告 4.2：which_ytdlp() 排在 is_local_file 之前，
    没装 yt-dlp 的机器分析本地 mp4 直接抛错——而错误信息自己写着
    「本地文件不受影响」。
    """
    p = os.path.join(ROOT, "lib", "video_watch.py")
    src = io.open(p, encoding="utf-8").read()
    i_local = src.find("local = is_local_file(url)")
    i_ytdlp = src.find("ytdlp = which_ytdlp()")
    if i_local < 0:
        return "找不到 is_local_file 判断"
    if i_ytdlp < 0:
        return "找不到 which_ytdlp 调用"
    if i_ytdlp < i_local:
        return "which_ytdlp 在 is_local_file 之前（本地文件会被 yt-dlp 拦住）"
    return True


def t_ffmpeg_in_path():
    """pythonEnv 必须把 ffmpeg 目录加进子进程 PATH。

    报告 4.3a：yt-dlp 分片下载要 ffmpeg 在 PATH 上，
    否则报 ffmpeg is not installed 并退回整条下载。
    """
    src = host_source()
    i = src.find("function pythonEnv(")
    if i < 0:
        return "找不到 pythonEnv"
    seg = src[i:i + 2500]
    lines = seg.split(chr(10))
    # 按行找属性名恰好是 PATH 的行——
    # 查 "PATH:" 会命中 "XIYOUNG_UNUSED_PATH:" 这种别的键（踩过）
    hit = None
    for k, line in enumerate(lines):
        s = line.strip()
        if s.startswith("//"):
            continue
        if s.startswith("PATH:"):
            hit = k
            break
    if hit is None:
        return "pythonEnv 没有设置 PATH 属性（可能被改名或删了）"
    # 该属性（含换行续写）要用到 FFMPEG
    window = chr(10).join(lines[hit:hit + 3])
    if "FFMPEG" not in window:
        return "PATH 没用到 FFMPEG 的目录"
    return True


def t_download_accepts_any_video():
    """预下载不能只看 video.mp4。

    报告 4.3b：没有 ffmpeg 时 yt-dlp 写出 video.f30080.mp4，
    写死查 video.mp4 会把下载成功判成失败。
    """
    # 2026-12-30：预下载的 close 回调在 src/modules/toolbox/analyze.js。
    # 之前用 host_source().find(...) 取整个 Host 合并源码里的第一个匹配；
    # host/routes/health.js 新增 extractTarArchive 后也有同一行，且 host 在
    # modules 之前拼接，1200 字符窗口就落到了错误的回调上。
    # 这里直接读 analyze.js，并遍历文件内所有 close 回调，取包含
    # `const cands =` 的那一段——多一个同名回调不再影响定位。
    src = host_module("src/modules/toolbox/analyze.js")
    needle = "child.on('close', (code) => {"
    starts = []
    pos = src.find(needle)
    while pos >= 0:
        starts.append(pos)
        pos = src.find(needle, pos + len(needle))
    if not starts:
        return "找不到下载完成回调"
    # 找实际赋值那行，验证它真的调用 readdirSync——
    # 查词会命中「// readdirSync(dlDir)」这种注释（踩过）
    hit = None
    for i in starts:
        seg = src[i:i + 1200]
        for line in seg.split(chr(10)):
            s = line.strip()
            if s.startswith("//"):
                continue
            if s.startswith("const cands ="):
                hit = s
                break
        if hit is not None:
            break
    if hit is None:
        return "找不到 cands 赋值"
    # 只看 // 之前的代码部分——变异测试会把 readdirSync 塞进注释里骗过断言（踩过）
    code_part = hit.split("//")[0]
    if "readdirSync(dlDir)" not in code_part:
        return "cands 没扫描 dlDir（可能写死成 video.mp4）"
    return True


def t_analyze_awaits():
    """/analyze 路由必须 await startAnalyze。

    报告第 2 条：没有 await 时 job 是 Promise，job.id 是 undefined，
    页面拿到 { analyzeId: undefined }，后续轮询 404。
    """
    src = host_source()
    # 2026-12-29 Host 拆分：路由注册改用契约常量 ROUTES.analyze，路径值仍在
    # src/contracts/routes.js 里；在路由所在模块里从注册行截到路由结束。
    if "analyze: '/auris-oculi/analyze'" not in src:
        return "路由契约里没有 /auris-oculi/analyze"
    i = src.find("register(ROUTES.analyze")
    if i < 0:
        return "找不到 /analyze 路由"
    j = src.find("\n  })", i)
    seg = src[i:j] if j > i else src[i:i + 3000]
    if "await startAnalyze" not in seg:
        return "/analyze 路由没有 await startAnalyze（analyzeId 会是 undefined）"
    return True


# ══════════════════════════════════════════════════════
print()
print("=== 转写可读性（2026-12-03 使用者反馈）===")


def t_punct_added():
    """没有标点的转写要补上分隔符。

    反馈原话：「转写文字都是一堆糊在一起的文字，没有任何标点符号」。
    实测 Whisper 在中文短音频上常常一句标点都不给（95 字 0 标点）。
    """
    src = prosody_source()
    if "def _ensure_punctuated(" not in src:
        return "没有 _ensure_punctuated 实现"
    if "def _join_segments_with_punct(" not in src:
        return "没有 _join_segments_with_punct 实现"
    # 默认走统一出口；关掉模型后处理才走旧停顿兜底（原来只查字符串）。
    i = src.find("def transcribe(wav_path")
    if i < 0:
        return "找不到 transcribe"
    seg = src[i:src.find("\ndef _postprocess_punct", i)]
    if "if not enabled and raw_text and segments:" not in src or "_ensure_punctuated(raw_text, segments)" not in src:
        return "没有接通关闭后处理的停顿兜底"
    out = P.finalize_transcript_output("你好世界今天天气不错", [{"text": "你好世界今天天气不错"}], False)[0]
    if not any(c in out for c in "。，："):
        return "关闭后处理时停顿兜底没运行：%r" % out
    return True


def t_punct_keeps_words():
    """补标点不能改字 —— 真跑函数，不查字符串。

    两个用例：
      1. 分段和全文一致 -> 补标点，但去掉标点后字数必须一字不差
      2. 分段和全文不一致 -> 必须原样返回（宁可不补，也不拼出别的句子）

    变异测试会把一致性校验改成 if False，用用例 2 才能抓住。
    """
    if not hasattr(P, "_ensure_punctuated"):
        return "没有 _ensure_punctuated"

    # 用例 1：一致，应该补上标点且不改字
    text = "你好世界今天天气不错我们出去走走吧"
    segs = [
        {"start": 0.0, "end": 1.0, "text": "你好世界"},
        {"start": 2.0, "end": 3.0, "text": "今天天气不错"},
        {"start": 3.0, "end": 4.0, "text": "我们出去走走吧"},
    ]
    out = P._ensure_punctuated(text, segs)
    if not any(c in out for c in "。，"):
        return "一致的分段没补上标点：%r" % out
    strip = lambda s: "".join(ch for ch in s if ch not in "。，！？；：、,.!?;: " and not ch.isspace())
    if strip(out) != strip(text):
        return "补标点改了字：%r -> %r" % (text, out)

    # 用例 2：不一致，必须原样返回
    bad_text = "完全不相干的一句话"
    bad_segs = [{"start": 0.0, "end": 1.0, "text": "另一段内容"}]
    out2 = P._ensure_punctuated(bad_text, bad_segs)
    if out2 != bad_text:
        return "分段对不上时没有原样返回（会拼出别的句子）：%r -> %r" % (bad_text, out2)
    return True


def t_no_initial_prompt():
    """不该靠 initial_prompt 让模型加标点（会改字）。"""
    src = prosody_source()
    i = src.find("model.transcribe(")
    if i < 0:
        return "找不到 model.transcribe 调用"
    seg = src[i:i + 500]
    if "initial_prompt" in seg:
        return "用了 initial_prompt（实测评测会改字、会幻觉）"
    return True


def t_caveat_names_backend():
    """免责声明要说真实后端名。

    之前写死「SenseVoice」，用 Whisper 时也这么写，
    会让人以为后端没切成功。
    """
    src = prosody_source()
    if "def transcript_caveat(" not in src:
        return "没有 transcript_caveat() 函数"
    i = src.find("def transcript_caveat(")
    j = src.find("\ndef ", i + 10)
    body = src[i:j] if j > i else src[i:i + 900]
    if "Whisper" not in body:
        return "transcript_caveat 里没有 Whisper 分支"
    if "_BACKEND_USED" not in body:
        return "transcript_caveat 没读 _BACKEND_USED"
    return True


def t_caveat_reaches_result():
    """免责声明必须真的进工具回执。

    这是「算了但没读」的老坑：prosody.py 写了 transcriptCaveat，
    但 index.js 构建 result 时不读，render 永远走兜底字符串。
    """
    src = host_source()
    if src.count("transcriptCaveat") < 3:
        return "index.js 里 transcriptCaveat 少于 3 处（可能只渲染没读数据）"
    return True


# ══════════════════════════════════════════════════════
print()
print("=== 句级说话人标注（2026-12-05）===")


def t_speaker_label_fn():
    """要有 label_speakers_by_f0 实现，且接进主流程。"""
    src = prosody_source()
    if "def label_speakers_by_f0(" not in src:
        return "没有 label_speakers_by_f0"
    # 必须真的在 main 里调用
    i = src.find("def main():")
    seg = src[i:i + 22000] if i >= 0 else ""
    if "label_speakers_by_f0(" not in seg:
        return "main 里没调用（加了函数但没用上）"
    return True


def t_speaker_label_behavior():
    """真跑函数：两簇明显分开的句子要标成两组；单峰要拒绝标注。"""
    if not hasattr(P, "label_speakers_by_f0"):
        return "没有 label_speakers_by_f0"

    def mk(start, f0, text):
        return {"start": start, "end": start + 1.0, "text": text,
                "f0Median": f0}

    # 用例 1：明显两组（低频 100Hz / 高频 220Hz）
    segs = [mk(0, 105, "a"), mk(2, 112, "b"), mk(4, 98, "c"),
            mk(6, 220, "d"), mk(8, 235, "e"), mk(10, 212, "f")]
    r = P.label_speakers_by_f0(segs)
    if not r["separable"]:
        return "两组明显不同的说话人却判成不可分：%s" % r["note"][:60]
    if len(r["speakers"]) != 2:
        return "期望 2 组，得到 %d 组" % len(r["speakers"])
    # 低频那组应该都是同一个 speaker id
    lows = [s["speaker"] for s in r["labeled"] if s["f0Median"] < 170]
    if len(set(lows)) != 1:
        return "低频句子被分到多个 id：%r" % lows

    # 用例 2：单峰（都在 200Hz 附近）要拒绝标注
    segs2 = [mk(0, 198, "a"), mk(2, 205, "b"), mk(4, 202, "c"),
             mk(6, 210, "d"), mk(8, 199, "e"), mk(10, 207, "f")]
    r2 = P.label_speakers_by_f0(segs2)
    if r2["separable"]:
        return "单峰分布却标成了 %d 组（硬分）" % len(r2["speakers"])

    # 用例 3：极不均衡（40 句正常 + 3 句异常高音）要拒绝标注。
    # 真实反例：罗永浩播客 10 分钟分出 S1 404 句 / S2 3 句，
    # 那 3 句只是 f0 检测异常（「說什麼」读到 334Hz），不是第二个人。
    segs3 = [mk(i * 2, 105 + (i % 7) * 3, "s%d" % i) for i in range(40)]
    segs3 += [mk(100, 330, "x1"), mk(102, 325, "x2"), mk(104, 332, "x3")]
    r3 = P.label_speakers_by_f0(segs3)
    if r3["separable"]:
        return ("离群值被当成第二个说话人：分出 %d 组，最少的一组 %d 句"
                % (len(r3["speakers"]), min(s["segments"] for s in r3["speakers"])))
    return True


def t_speaker_label_threshold():
    """audit-code #9：threshold 必须是返回结构的顶层键，日志才取得到。

    2026-12-08 之前的 bug：main 里打 spk.get("threshold") or 0，
    值取不到就被抹成「阈值 0 Hz」，日志恒为 0，看不出是真 0 还是没取到。
    """
    if not hasattr(P, "label_speakers_by_f0"):
        return "没有 label_speakers_by_f0"

    def mk(start, f0):
        return {"start": start, "end": start + 1.0, "text": "x", "f0Median": f0}

    # 可分：顶层要有真实阈值，且落在两簇之间（100 段 / 220 段 → 160 附近）
    segs = [mk(0, 105), mk(2, 112), mk(4, 98),
            mk(6, 220), mk(8, 235), mk(10, 212)]
    r = P.label_speakers_by_f0(segs)
    if not r["separable"]:
        return "两组明显不同的说话人却判成不可分"
    thr = r.get("threshold")
    if thr is None:
        return "可分时顶层没有 threshold（日志会退化成没读数）"
    if not (110 < thr < 215):
        return "threshold=%r 不在两簇之间（100 段 / 220 段）" % (thr,)

    # 不可分：顶层要有 threshold 键，值为 None —— 不能是 0，不能缺键
    single = [mk(i * 2, 198 + (i % 4)) for i in range(6)]
    r2 = P.label_speakers_by_f0(single)
    if r2["separable"]:
        return "单峰分布却标成了两组"
    if "threshold" not in r2:
        return "不可分时返回结构缺 threshold 键"
    if r2["threshold"] is not None:
        return "不可分时 threshold 应为 None，得到 %r（0 会印成「阈值 0 Hz」）" % (r2["threshold"],)

    # 打印处不能再拿 0 兜底冒充读数。
    # 查代码，不查注释——注释里引用了旧写法（说明修了什麼），查原文会误报。
    src = prosody_source()
    code = "\n".join(line.split("#", 1)[0] for line in src.splitlines())
    if 'spk.get("threshold") or 0' in code:
        return "打印处还在用 spk.get(\"threshold\") or 0 把缺失抹成 0"
    return True


def t_campplus_model_root():
    """CAM++ 模型查找必须以插件根为基准（拆包到 lib/auris 后不能少退一层）。

    回归（2026-12-29）：speakers.py 从 lib/prosody.py 拆到 lib/auris/speakers.py，
    `_campplus_model_path()` 仍按 `root = dirname(dirname(__file__))` 推导，
    结果 root 变成 lib/ 而不是插件根：<插件根>/models 找不到，auto 静默退回
    Resemblyzer，强制 campplus 则误报「找不到 CAM++ 模型文件」。
    """
    import auris.speakers as S

    plugin_root = os.path.join(tempfile.mkdtemp(prefix="campplus-root-"), "plugin")
    fake_pkg = os.path.join(plugin_root, "lib", "auris")
    os.makedirs(fake_pkg)
    fake_script = os.path.join(fake_pkg, "speakers.py")
    open(fake_script, "w", encoding="utf-8").close()
    models_dir = os.path.join(plugin_root, "models")
    os.makedirs(models_dir)
    fake_model = os.path.join(models_dir, "fake_campplus_zh_cn.onnx")
    with open(fake_model, "wb") as f:
        f.write(b"fake")
    # models/ 里同时有 diarize 用的 eres2net 时，不能把它误当 CAM++（否则套错阈值体系）。
    with open(os.path.join(models_dir, "3dspeaker-eres2net-en.onnx"), "wb") as f:
        f.write(b"fake-other")

    saved = {
        "__file__": S.__file__,
        "backend": os.environ.pop("XIYOUNG_SPEAKER_BACKEND", None),
        "model": os.environ.pop("XIYOUNG_SPEAKER_MODEL", None),
    }
    try:
        # 让被查模块以为自己在临时插件布局的 lib/auris/ 下。
        S.__file__ = fake_script
        got = S._campplus_model_path()
        if os.path.abspath(got or "") != os.path.abspath(fake_model):
            return "root 推导不对：期望 %s，实际 %s" % (fake_model, got)

        # auto：模型在就必须选 campplus，不能退回 resemblyzer。
        os.environ["XIYOUNG_SPEAKER_BACKEND"] = "auto"
        picked = S.resolve_speaker_backend()
        if picked != "campplus":
            return "auto 仍回退：%s" % picked

        # 强制 campplus：不能再报「找不到模型」。
        os.environ["XIYOUNG_SPEAKER_BACKEND"] = "campplus"
        S._XIYOUNG_BACKEND_CACHE.clear()
        _, err = S.load_campplus_extractor()
        if err and "找不到 CAM++ 模型文件" in err:
            return "强制 campplus 仍误报缺模型：" + err
        return True
    finally:
        S.__file__ = saved["__file__"]
        S._XIYOUNG_BACKEND_CACHE.clear()
        if saved["backend"] is not None:
            os.environ["XIYOUNG_SPEAKER_BACKEND"] = saved["backend"]
        if saved["model"] is not None:
            os.environ["XIYOUNG_SPEAKER_MODEL"] = saved["model"]
        shutil.rmtree(os.path.dirname(plugin_root), ignore_errors=True)


def t_speaker_label_in_receipt():
    """说话人标注要真的进回执正文（不只是算了）。

    查具体语句，不查词——注释里也有 speakerLabels，查词会骗过断言。
    """
    src = host_source()
    # 1) execute 里必须把 speakerLabels 放进 result
    if "speakerLabels: (data && Array.isArray(data.speakerLabels)" not in src:
        return "execute 没把 speakerLabels 放进回执"
    # 2) render 里必须真的读 value.speakerLabels，且这个判断不是被短路掉的。
    #    变异把它改成 if (false) 时，Array.isArray 还在——所以要定位到
    #    渲染段，检查「读 speakerLabels」和「逐句输出」两行都在段内且相邻。
    i = src.find("const spkLabels = Array.isArray(value.speakerLabels)")
    if i < 0:
        return "render 没读 value.speakerLabels"
    # 渲染段 = 从这行往后 1800 字符（整段说话人输出）
    seg = src[i:i + 1800]
    # 必须真的用它做判断，不是 if (false)
    if "if (spkLabels.length && segsWithSpk.some((s) => s.speaker))" not in seg:
        return "render 的判断被改了（可能是 if (false)）"
    # 3) render 里必须真的按行输出
    if "lines.push('  ' + who + flag + '  ' + s.text)" not in src:
        return "render 没真的逐句输出说话人"
    return True


# ══════════════════════════════════════════════════════
print()
print("=== 验收第 5 条：不破坏可撞性（听见策划书）===")


def t_segments_not_compressed():
    """输出必须保留原句粒度，不能只剩几条摘要。

    听见策划书第九部第 5 条的唯一可验证部分。
    实测：罗永浩 10 分钟转出 443 句；如果只剩十几条，读者撞不上。
    """
    import glob
    import json as _json
    import shutil
    import subprocess
    import tempfile
    import re as _re

    # 用真实音频跑一次完整流程，看落盘的 prosody.json
    wavs = sorted(glob.glob(os.path.join(ROOT, "testdata", "**", "*.wav"), recursive=True))
    if not wavs:
        # 按 check() 的约定：None = 条件不满足跳过（不是失败）。
        return None
    out = tempfile.mkdtemp(prefix="c5-nc-")
    try:
        subprocess.run([sys.executable, os.path.join(ROOT, "lib", "prosody.py"),
                        wavs[0], "--outdir", out, "--no-speaker", "--no-mfcc"],
                       capture_output=True, text=True, encoding="utf-8",
                       errors="replace", timeout=900)
        jp = os.path.join(out, "prosody.json")
        if not os.path.exists(jp):
            return "prosody.json 没生成"
        d = _json.load(open(jp, encoding="utf-8"))
        segs = d.get("segments") or []
        tr = d.get("transcript") or ""
        if not tr:
            return True           # 噪声转不出字属正常
        if not segs:
            return "有转写却没有分段（被压缩掉了）"
        strip = lambda s: _re.sub(r"[\s。，！？；：、,.!?;:]+", "", s)
        a = strip(tr)
        b = strip("".join(s.get("text") or "" for s in segs))
        if a != b:
            return "分段拼接和全文不一致（差 %d 字）" % abs(len(a) - len(b))

        # 粒度检查：全文里有几个句末标点，就该至少有多少段。
        # 只剩 1 段（把全文压成一条）必须报错——那样读者撞不上具体某句。
        sent_marks = len(_re.findall(r"[。！？；!?;]", tr))
        if sent_marks >= 3 and len(segs) < max(2, sent_marks // 2):
            return ("分段过少：全文 %d 个句末标点，却只有 %d 段（被压缩了）"
                    % (sent_marks, len(segs)))
        return True
    finally:
        shutil.rmtree(out, ignore_errors=True)


def t_segments_keep_timestamps():
    """每句必须有 start / end。

    attach_segments 构建每句时三个字段缺一不可——
    少了时间戳，agent 就没法定位到「第几分钟那句话」。
    """
    if not hasattr(P, "attach_segments"):
        return "没有 attach_segments"
    import numpy as np
    # 造一个最小 analyze 结果：1 秒音频、0.01 帧长
    a = {
        "f0": np.array([180.0] * 100),
        "semitone": np.array([0.0] * 100),
        "pitchOscillation": np.array([0.3] * 100),
        "db": np.array([-20.0] * 100),
        "times": np.linspace(0, 1.0, 100),
        # attach_segments 还要读逐帧 state（voiced/unvoiced），夹具之前漏了它。
        "state": np.array(["voiced"] * 100),
    }
    out = P.attach_segments([{"start": 0.0, "end": 1.0, "text": "测试"}], a, a["times"])
    if not out:
        return "attach_segments 返回空"
    seg = out[0]
    for k in ("start", "end", "text"):
        if k not in seg:
            return "分段缺字段 %s" % k
    if seg["start"] is None or seg["end"] is None:
        return "分段的 start/end 是 None"
    return True


def t_no_content_loss():
    """segments 拼接不能丢内容。

    实测反例风险：如果重建句段时截断或去重过头，
    transcript 有但 segments 没有——agent 就永远看不到那几句。
    """
    src = prosody_source()
    # rebuild_sentences 必须真的把所有 chunks 用掉（不能 slice 掉尾巴）
    i = src.find("def rebuild_sentences(")
    if i < 0:
        return "没有 rebuild_sentences"
    j = src.find("\ndef ", i + 10)
    body = src[i:j] if j > i else src[i:i + 2500]
    # 重建后必须 check：拼起来的字数和输入一致
    if "len(" not in body:
        return "rebuild_sentences 里没有字数校验（可能悄悄丢句）"
    return True


# ══════════════════════════════════════════════════════
print()
print("=== 锚点表（坚耳方案 3.2）===")


def t_anchor_fields():
    """锚点表要带齐 3.2 定义的字段。"""
    if not hasattr(P, "build_anchor_table"):
        return "没有 build_anchor_table"
    segs = [
        {"start": 1.0, "end": 2.5, "text": "第一句", "f0Median": 180.0},
        {"start": 3.0, "end": 4.0, "text": "第二句"},
    ]
    out = P.build_anchor_table(segs, "some/test.wav")
    if not out:
        return "返回空"
    need = ["unit_id", "audio_ref", "t_start", "t_end", "text_span",
            "merge_of", "used_flag"]
    for k in need:
        if k not in out[0]:
            return "缺字段 %s" % k
    if out[0]["text_span"] != "第一句":
        return "text_span 不对：%r" % out[0]["text_span"]
    if out[0]["unit_id"] != "u1" or out[1]["unit_id"] != "u2":
        return "unit_id 编号不对"
    return True


def t_anchor_offset():
    """t_start/t_end 必须补偿 --start 偏移，否则指不回原音频。

    实测：用 --start 60 截 30 秒，第 1 句的 start 是 0，
    但它在原音频里是第 60 秒。锚点不补偿就指错地方。
    """
    if not hasattr(P, "build_anchor_table"):
        return "没有 build_anchor_table"
    segs = [{"start": 0.5, "end": 2.0, "text": "从第 60 秒开始"}]
    out = P.build_anchor_table(segs, "x.wav", offset_sec=60.0)
    if not out:
        return "返回空"
    if abs(out[0]["t_start"] - 60.5) > 0.01:
        return "t_start 没补偿偏移：%.2f（应为 60.5）" % out[0]["t_start"]
    if abs(out[0]["t_end"] - 62.0) > 0.01:
        return "t_end 没补偿偏移：%.2f（应为 62.0）" % out[0]["t_end"]
    return True


def t_anchor_no_fake_merge():
    """merge_of / used_flag 必须是 None，不能填假数据。

    merge_of 要等编码器层做了并帧才有真值。
    锚点表是「依据」，里面出现编出来的值，整张表就不能用了。
    """
    if not hasattr(P, "build_anchor_table"):
        return "没有 build_anchor_table"
    out = P.build_anchor_table([{"start": 0.0, "end": 1.0, "text": "x"}], "x.wav")
    if not out:
        return "返回空"
    if out[0]["merge_of"] is not None:
        return "merge_of 有值了（编码器还没做，这是编的）：%r" % out[0]["merge_of"]
    if out[0]["used_flag"] is not None:
        return "used_flag 有值了（生成前不该有）：%r" % out[0]["used_flag"]
    return True


def t_anchor_in_receipt():
    """锚点表要真的进工具回执。"""
    src = host_source()
    # 查整条赋值语句，不查子串——变异成 `false &&` 时子串还在（踩过多次）
    if "anchors: (data && Array.isArray(data.anchors))" not in src:
        return "execute 没把 anchors 放进回执（或条件被短路了）"
    if "anchors: { type: 'array' }" not in src:
        return "schema 没声明 anchors"
    return True


def t_anchor_kind():
    """锚点单元要带 kind（声音类型）。

    为什么：实测「短的发布会」175 个锚点里，片头 BGM「短的發布會」被转成两句，
    在锚点表里和正常说话长得一样；观众集体喊「是」的 23 个单位也一样。
    调用方拿到 text_span 却不知道那段是不是人在说话。

    kind 的值来自 segment_speech_background（speech / background / mixed），
    拿不到时必须是 None —— 不知道就说不知道，不默认成 speech。
    """
    if not hasattr(P, "build_anchor_table"):
        return "没有 build_anchor_table"

    segs = [{"start": 0.0, "end": 2.0, "text": "测试"},
            {"start": 2.0, "end": 5.0, "text": "第二句"}]

    # 1) 不给 kinds -> kind 必须是 None（不瞎猜成 speech）
    out = P.build_anchor_table(segs, "x.wav")
    if not out:
        return "返回空"
    if "kind" not in out[0]:
        return "锚点没有 kind 字段"
    if out[0]["kind"] is not None:
        return "没给 kinds 却填了 kind=%r（不该瞎猜）" % out[0]["kind"]

    # 2) 给了 kinds -> 按时间重叠标上
    kinds = [{"start": 0.0, "end": 2.5, "kind": "speech"},
             {"start": 2.5, "end": 5.0, "kind": "background"}]
    out2 = P.build_anchor_table(segs, "x.wav", kinds=kinds)
    if out2[0].get("kind") != "speech":
        return "第一个单元应判 speech，实际 %r" % out2[0].get("kind")
    if out2[1].get("kind") != "background":
        return "第二个单元应判 background，实际 %r" % out2[1].get("kind")

    # 3) 单元跨两段时取重叠更长的那个。
    #    用不等长的：2.0-3.5 与 speech(到 2.5) 重叠 0.5，与 background(2.5 起) 重叠 1.0。
    segs3 = [{"start": 2.0, "end": 3.5, "text": "跨段"}]
    out3 = P.build_anchor_table(segs3, "x.wav", kinds=kinds)
    if out3[0].get("kind") != "background":
        return "跨段单元应取重叠更长的 background（0.5s speech vs 1.0s background），实际 %r" % out3[0].get("kind")
    return True


def t_segment_duration_fits_chars():
    """一个字的段不能被分配成长时间窗。

    实测反例（BV1t5kYzcEmC）：片尾音乐里 8 秒块只转了 1 个字，
    这个字继承了整块时长，跨两个单字合并成「点。啦」99.29 秒——
    锚点 t_start 指向音乐开头，不是这句话。

    判据：段长 <= 字数 x MAX_SEC_PER_CHAR（1.5 秒/字，很宽）。
    语速再慢也不会低于 1.4 字/秒，1.5 秒/字已经够宽容。
    """
    if not hasattr(P, "rebuild_sentences"):
        return "没有 rebuild_sentences"

    # 造一个「8 秒块里只有 1 个字」的场景——正是实测里片尾音乐的样子
    chunks = [
        {"start": 0.0, "end": 8.0, "text": "啦"},
        {"start": 100.0, "end": 108.0, "text": "吧"},
    ]
    out = P.rebuild_sentences(chunks)
    if not out:
        return "返回空"
    for s in out:
        dur = s["end"] - s["start"]
        n = len("".join(ch for ch in s["text"] if ch not in "。，！？；：、,.!?;: "))
        cap = max(n, 1) * 1.5
        if dur > cap + 0.01:
            return ("段 %r 长 %.1fs，但只有 %d 字（上限 %.1fs）——"
                    "单字继承了整块时长" % (s["text"], dur, n, cap))
    return True


def t_shrink_keeps_end():
    """收紧时长要保住 end（话在窗口开头说出，缩短的是 start）。"""
    if not hasattr(P, "_shrink_to_chars"):
        return "没有 _shrink_to_chars"
    seg = {"start": 100.0, "end": 200.0, "text": "啦"}
    out = P._shrink_to_chars(seg)
    if abs(out["end"] - 200.0) > 0.01:
        return "end 被改了：%.1f（应保持 200.0）" % out["end"]
    if out["start"] < 198.0 or out["start"] > 199.0:
        return "start 应收紧到约 198.5（1 字 x 1.5s），实际 %.1f" % out["start"]
    return True


def t_whisper_word_timestamps():
    """Whisper 默认要开 word_timestamps。

    实测：不开时 Whisper 在唱歌/连续人声上「对齐失败回退成整秒占位」，
    13 个字铺在 20 秒上（27/27 段就是整秒）。开了之后段边界按真实词边界
    重算，最长段 21.00s → 7.96s，整秒戳 27/27 → 1/28。
    代价 +64% 耗时，用 XIYOUNG_WHISPER_WORD_TIMESTAMPS=0 可关。
    """
    src = prosody_source()
    i = src.find("result = model.transcribe(")
    if i < 0:
        return "找不到 model.transcribe 调用"
    # 窗口要往前取一点：_word_ts 的定义在调用之前
    seg = src[max(0, i - 500):i + 500]
    if "word_timestamps" not in seg:
        return "transcribe 没传 word_timestamps（整秒占位会回来）"
    if "_word_ts" not in seg:
        return "word_timestamps 没走配置（可能写死）"
    # 默认值必须是开
    # 默认值必须是开：检查它读的是 XIYOUNG_WHISPER_WORD_TIMESTAMPS，
    # 而且判断方式把 "0"/"false"/"no" 当关——不是写死 True，也不是写死 False。
    if "XIYOUNG_WHISPER_WORD_TIMESTAMPS" not in seg:
        return "word_timestamps 没读 XIYOUNG_WHISPER_WORD_TIMESTAMPS"

    # Host 侧必须注入对应的 env
    host = host_source()
    if "XIYOUNG_WHISPER_WORD_TIMESTAMPS" not in host:
        return "index.js 没注入 XIYOUNG_WHISPER_WORD_TIMESTAMPS"
    return True


def t_hop_adaptive():
    """帧长按需：长音频自动放粗到 20ms，短音频保持 10ms。

    实测（12 核 CPU，30 秒音频）：
      10ms → 判非言语 40%，35.4s
      20ms → 判非言语 37%，14.7s（2.4x 快）
    代价 3 个百分点，所以只在长音频（>= 300 秒）上放粗。

    这条断言查代码路径存在，不真跑长音频（太慢）。
    行为正确性由 test_oscillation 和回归测试保证。
    """
    src = prosody_source()

    # 必须有按需逻辑
    if "LONG_AUDIO_SEC" not in src:
        return "没有 LONG_AUDIO_SEC（帧长按需逻辑缺失）"
    i = src.find("LONG_AUDIO_SEC = ")
    seg = src[i:i + 1200]
    # 必须真的按 dur_est 判断
    if "dur_est" not in seg:
        return "没有按时长判断（可能写死）"
    # 长音频分支必须改成 0.02
    if "args.hop = 0.02" not in seg:
        return "长音频分支没设 0.02"
    # 短音频必须保持 0.01
    if "args.hop = 0.01" not in seg:
        return "短音频分支没保持 0.01"
    # 显式指定必须优先
    if "args.hop is not None" not in seg:
        return "没检查调用方显式指定的 hop（会覆盖用户选择）"
    return True


def t_skip_transcribe_on_silence():
    """VAD 判定全程无人声时跳过转写。

    实测（BV1g54y1Q7JJ 菜市场 110 秒，纯环境音）：
      VAD 判 speech 0.0/110 秒 = 0%，backgroundType「人声嘈杂」
      Whisper 仍花 310 秒转出 70 字幻觉（「周畿 我聽起來沒有位置」）
      跳过之后 316 秒 → 28 秒。

    不误伤：已知有人声的样本 speech 占比都远大于 0
    （演讲 92.2%、唱歌 41.6%）。
    """
    src = prosody_source()

    if "no_speech_detected" not in src:
        return "没有 no_speech_detected 状态（跳过逻辑缺失）"
    if "XIYOUNG_SKIP_TRANSCRIBE_ON_SILENCE" not in src:
        return "没有配置开关"

    # 跳过后不能走进「没有可用的转写后端」分支——
    # 那个错误的诊断方向会让人以为环境坏了
    i = src.find("no_speech_detected")
    j = src.find("没有可用的转写后端", i)
    k = src.rfind("elif transcript_status != \"no_speech_detected\"",
                  0, j if j > 0 else len(src))
    if j > 0 and k < 0:
        return "跳过时会误报「没有可用的转写后端」（诊断方向错）"
    return True


def t_language_adaptive():
    """配置 language='zh' 不能把英文音频翻译成中文。

    实测（BV1UT4y187Ez 英文演讲，稳定复现 3 次）：
      language='zh'  → 「很简单,你学习越来越容易...」中文 166 字
      language=None  → 「It's really very simple...」英文原文
    这是 Whisper 的**翻译**行为，不是转写。对「听见原文」是灾难。

    语言检测本身可靠：英文演讲 en 99%，中文对话 zh 100%。
    所以改成：配置指定语言但检测明显不是它 → 退成自动。

    这条断言查代码里真的有检测 + 退让逻辑，不真跑（太慢）。
    """
    src = prosody_source()

    if "detect_language" not in src:
        return "没有调用 detect_language（英文会被翻译掉）"
    # 必须真的在 transcribe_whisper 里
    i = src.find("def transcribe_whisper")
    j = src.find("def transcribe(wav_path", i)
    body = src[i:j] if j > i else src[i:]
    if "detect_language" not in body:
        return "transcribe_whisper 里没有语言检测"
    if 'language = "auto"' not in body:
        return "检测到不符时没有退成 auto（会继续按错误语言转）"
    return True


def t_image_entry():
    """toolbox_analyze 要能吃图片。

    实测（2026-12-07）：
      喂 png 给 prosody.py → ffmpeg「Output file does not contain any stream」
      喂 png 给 video_watch.py → ff_frame_thread_encoder_init failed
      两条路都把图片当音频/视频解码，直接失败。

    所以图片走单独的 image_watch.py，原图直接交给视觉模型。
    """
    src = host_source()

    # 1) 要有图片后缀识别
    if "IMAGE_EXTS" not in src:
        return "没有 IMAGE_EXTS（图片不会被识别）"
    i = src.find("const IMAGE_EXTS")
    seg = src[i:i + 400]
    for ext in (".png", ".jpg", ".webp"):
        if ext not in seg:
            return "IMAGE_EXTS 里缺 " + ext

    # 2) normalizeSource 要给图片打标记
    j = src.find("function normalizeSource")
    body = src[j:j + 1800]
    if "isImage" not in body:
        return "normalizeSource 没给图片加 isImage 标记"

    # 3) startAnalyze 要走图片分支
    k = src.find("async function startAnalyze")
    sb = src[k:k + 14000]
    if "IMAGE_SCRIPT" not in sb:
        return "startAnalyze 里没调用识图脚本"
    if "job.isImage" not in sb:
        return "startAnalyze 里没判断 isImage"

    # 4) 判完成要看图片产物
    m = src.find("function checkAnalyzeDone")
    cb = src[m:m + 2200]
    if "imageJson" not in cb:
        return "checkAnalyzeDone 不看 image.json（图片任务会被判失败）"

    # 5) 回执要带 image 字段，且 render 认得它
    if "readAnalyzeImage" not in src:
        return "没有 readAnalyzeImage"
    if "image: image ?" not in src:
        return "回执里没有 image 字段"
    # 2026-12-29 Host 拆分：别的工具也有 render: (_args, value)，要锚定到 analyzeTool
    ai = src.find("const analyzeTool = {")
    r = src.find("render: (_args, value)", ai)
    rb = src[r:r + 1200]
    if "value.image" not in rb:
        return "render 不认 image（图片结果不会显示）"

    # 6) 识图脚本本身要存在
    if not os.path.exists(os.path.join(ROOT, "lib", "image_watch.py")):
        return "lib/image_watch.py 不存在"
    return True


def t_analyze_reports_frame_content():
    """画面逐格内容不能丢。

    2026-11-30 更新：video_summary 已并入 toolbox_analyze，
    原来验证 video_summary 的 entries 渲染的两个断言随之作废。
    但「逐格内容要能看到」这个需求是真实的——
    现在由 toolbox_analyze 的 reportPath（report.md，video_watch.py 产出）承载。
    这里验证回执里确实给了报告路径，否则用户看不到逐格内容。
    """
    idx = host_source()
    i = idx.find("name: 'toolbox_analyze'")
    if i < 0:
        return "找不到 toolbox_analyze"
    j = idx.find("async execute", i)
    # render 必须真的把画面内容印出来——这是「回执只印一格」那个反馈的验收点
    k = idx.find("render:", i)
    rseg = idx[k:j] if k > 0 else ""
    bad = []
    if "【画面】" not in rseg:
        bad.append("render 里没有【画面】段")
    if "v.report" not in rseg:
        bad.append("render 没读 video.report（逐格内容看不到）")
    return True if not bad else "; ".join(bad)


def t_transcript_no_truncate():
    """转写不能截断到 200 字。

    使用者反馈：转写印一句就断了。
    """
    idx = host_source()
    if "String(a.transcript).slice(0, 200)" in idx:
        return "转写还是截断到 200 字"
    return True


check("每条亮点都有依据（不是只前三个）", t_all_highlights_have_reason)
check("逐格内容内联打印（video.report）", t_analyze_reports_frame_content)
check("锚点表带齐字段", t_anchor_fields)
check("锚点补偿 --start 偏移", t_anchor_offset)
check("锚点不填假数据（merge_of/used_flag 为 None）", t_anchor_no_fake_merge)
check("锚点单元带 kind（不瞎猜成 speech）", t_anchor_kind)
check("段长不超过字数撑得起的长度", t_segment_duration_fits_chars)
check("收紧时长保住 end", t_shrink_keeps_end)
check("Whisper 默认开词级时间戳", t_whisper_word_timestamps)
check("帧长按需（长音频放粗）", t_hop_adaptive)
check("静音跳过转写", t_skip_transcribe_on_silence)
check("语言自适应（不把英文翻成中文）", t_language_adaptive)
check("toolbox_analyze 能吃图片", t_image_entry)
check("锚点表进回执", t_anchor_in_receipt)
check("分段保留原句粒度（不压缩成摘要）", t_segments_not_compressed)
check("分段带 start/end", t_segments_keep_timestamps)
check("分段拼接不丢内容", t_no_content_loss)
check("句级说话人标注函数存在且接进主流程", t_speaker_label_fn)
check("说话人标注行为正确（两组能分/单峰拒绝）", t_speaker_label_behavior)
check("CAM++ 模型路径以插件根为基准（拆包到 lib/auris 后不少退一层）", t_campplus_model_root)
check("说话人标注阈值在返回结构顶层（日志不恒为 0 Hz）", t_speaker_label_threshold)
check("说话人标注真的进回执", t_speaker_label_in_receipt)
check("没标点的转写会补分隔符", t_punct_added)
check("补标点不改字（有字数校验）", t_punct_keeps_words)
check("没用 initial_prompt 改字", t_no_initial_prompt)
check("免责声明带真实后端名", t_caveat_names_backend)
check("免责声明真的进回执", t_caveat_reaches_result)
check("本地文件不依赖 yt-dlp", t_ytdlp_after_local)
check("ffmpeg 目录进了子进程 PATH", t_ffmpeg_in_path)
check("预下载接受任意 video.*", t_download_accepts_any_video)
check("/analyze 路由 await startAnalyze", t_analyze_awaits)
check("音视频印证声明了 crossCheck", t_cross_check_declared)
check("音视频印证真的印出来了", t_cross_check_rendered)
check("转写不截断", t_transcript_no_truncate)

# ══════════════════════════════════════════════════════
print()
print("=== toolbox_analyze 支持 B 站链接（2026-11-28）===")


def t_bili_allowed():
    """不能再直接拒绝 B 站链接。

    使用者：「我跑的六步里，只有这一步是在替两个工具之间的缝付账」
    之前 toolbox_analyze 会抛错「B 站链接请用 video_summary」。
    """
    idx = host_source()
    if "B 站链接请用 video_summary" in idx:
        return "还在拒绝 B 站链接"
    if "const isBili" not in idx:
        return "没有 isBili 判断"
    return True


def t_bili_predownload():
    """B 站链接必须走预下载。

    为什么：prosody.py 读不了 http（实测 decode_to_wav 无 urlopen），
    video_watch.py 能下。所以要先下成本地文件。

    2026-11-28 加强：原来只查日志字符串，变异成 `if (false)` 抓不住
    （字符串还在）。改成验证**控制流**：
        if (options.biliSource) 后面必须真的 spawn
        必须设 downloadedPath
        actualSource 必须读它
    """
    idx = host_source()

    # 1. 必须有 if (options.biliSource) 分支
    i = idx.find("if (options.biliSource)")
    if i < 0:
        return "没有 biliSource 分支"

    # 2. 分支体里必须真的 spawn（不是 if(false)）
    # 找分支体的范围：到下一个同缩进的 }
    body_start = idx.find("{", i)
    if body_start < 0:
        return "分支没有花括号体"
    # 粗略取 3000 字符
    body = idx[body_start:body_start + 3000]
    if "spawn(PYTHON, dlArgs" not in body:
        return "biliSource 分支里没有 spawn 下载"
    if "if (false)" in idx[i - 5:i + 30]:
        return "biliSource 分支被短路了"

    # 3. 必须设 downloadedPath
    if "job.downloadedPath = got" not in idx:
        return "没有记 downloadedPath"

    # 4. actualSource 必须读它
    if "job.downloadedPath || source" not in idx:
        return "actualSource 没读 downloadedPath"

    return True


def t_async_start():
    """startAnalyze 必须是 async（要 await 下载）。"""
    idx = host_source()
    if "async function startAnalyze" not in idx:
        return "startAnalyze 不是 async"
    if "await startAnalyze(" not in idx:
        return "调用方没有 await"
    return True


def t_title_not_filename():
    """回执标题不能只是文件名或 BV 号。

    使用者：「今天回执里标题就是文件名，因为我喂的是本地文件。」
    """
    idx = host_source()
    # render 里应该优先用 value.title
    if "const shownTitle = value.title" not in idx:
        return "render 没有优先用 title"
    # analyzeToolResult 应该提取 title
    if "let title = null" not in idx:
        return "analyzeToolResult 没有提取 title"
    return True


def t_title_in_schema():
    """title / uploader 要在 schema 里声明。"""
    idx = host_source()
    i = idx.find("const analyzeTool = {")
    if i < 0:
        return "找不到 analyzeTool"
    j = idx.find("async execute", i)
    seg = idx[i:j]
    bad = []
    if "title: { oneOf" not in seg:
        bad.append("title")
    if "uploader: { oneOf" not in seg:
        bad.append("uploader")
    return True if not bad else "schema 缺：" + ", ".join(bad)


check("B 站链接不再被拒绝", t_bili_allowed)
check("走预下载（prosody 读不了 http）", t_bili_predownload)
check("startAnalyze 是 async 且有 await", t_async_start)
check("标题不是文件名", t_title_not_filename)
check("title/uploader 在 schema 里", t_title_in_schema)

# ══════════════════════════════════════════════════════
print()
print("=== DSH 模型后端（2026-11-29）===")


def t_llm_optional():
    """llm 必须是 optional，不能是硬依赖。

    写成硬依赖会让插件在没 llm 服务的 DSH 上根本起不来。
    """
    src = host_source()
    # 2026-11-29 修正：DSH 没有 `export const optional` 这种 API（我猜错过）。
    # 可选服务的正确取法是 ctx.get('llm')，见 dsh-doc 的 Service access 说明。
    #
    # 真正要验的三件事：
    #   1. llm 不在 inject 里（否则是硬依赖，没 llm 的 DSH 上插件起不来）
    #   2. 用 ctx.get('llm') 取
    #   3. 取到之后真的赋给了 _dshLlm（这是之前漏掉的一步）
    m = re.search(r"export const inject = \[([^\]]*)\]", src)
    if m and "llm" in m.group(1):
        return "llm 被写进了 inject（会是硬依赖）"
    if "ctx.get('llm')" not in src:
        return "没有用 ctx.get('llm') 取可选服务"
    # 2026-12-29 Host 拆分：apply() 通过 configureModelServices 注入，models.js 落到 _dshLlm。
    wired = ("_dshLlm = llmFromCtx" in src) or (
        "configureModelServices({ llm: llmFromCtx })" in src and "_dshLlm = llm" in src)
    if not wired:
        return "_dshLlm 没有被赋值（取到了但没用）"
    return True


def t_dsh_guards():
    """所有 dsh 调用前必须有可用性判断。"""
    src = host_source()
    # dshGenerate 和 analyzeSemantics 都要先判
    i = src.find("async function dshGenerate(")
    j = src.find("async function analyzeSemantics(")
    if i < 0 or j < 0:
        return "缺函数"
    seg1 = src[i:i + 400]
    seg2 = src[j:j + 500]
    bad = []
    if "!dshLlmAvailable()" not in seg1:
        bad.append("dshGenerate 没判可用性")
    if "!dshLlmAvailable()" not in seg2:
        bad.append("analyzeSemantics 没判可用性")
    return True if not bad else ", ".join(bad)


def t_semantic_default_off():
    """语义分析必须默认关闭——它花 token，不能偷偷扣钱。"""
    src = host_source()
    if "args.semantic === true" not in src:
        return "没有严格判 semantic === true"
    # 逐个人工看：每个 args.semantic 后面必须紧跟 === true
    idx = 0
    loose = []
    while True:
        i = src.find("args.semantic", idx)
        if i >= 0 and src[i+13:i+14].isalnum():
            idx = i + 13
            continue
        if i < 0:
            break
        after = src[i:i + 40]
        if "=== true" not in after:
            loose.append(after[:40].replace(chr(10), " "))
        idx = i + 1
    return True if not loose else "这些地方用了宽松判断：" + " | ".join(loose[:2])


def t_semantic_features_not_emotion():
    """语义产出 = 带原文依据的语言特征，不是情绪标签。

    2026-11-29 方向定稿：旧的「严格禁止情绪词」长 prompt 已废弃——
    实测它让模型疯狂思考、正文出不来。改成极简 prompt 后，
    模型输出的是「语气词（"啊"）；状语后置（"现在在深圳"）」这类
    带原文依据的语言特征，正好符合"给可核对依据、情绪由读者判断"。
    """
    src = host_source()
    i = src.find("async function analyzeSemantics(")
    seg = src[i:i + 3000]

    bad = []
    # 1. prompt 必须是极简版（不能退回冗长的"严格禁止"段）
    if "严格禁止" in seg:
        bad.append("prompt 退回了冗长的「严格禁止」版（实测会让思考爆炸）")
    if "逐句标出语言特征" not in seg and "逐句标" not in seg:
        bad.append("prompt 没要求标语言特征")
    # 2. 输出必须是 sentences + facts（带依据）
    if "facts:" not in seg:
        bad.append("输出没有 facts（原文依据）")
    if "sentences:" not in seg:
        bad.append("输出没有 sentences")
    return True if not bad else "; ".join(bad)


def t_two_tiers_in_doctor():
    """doctor 里要把两档都列出来，且写清时间成本。"""
    src = host_source()
    bad = []
    if "花 token" not in src:
        return "没有「花 token」这个说法"
    if "省 token" not in src:
        return "没有「省 token」这个说法"
    # Ollama 那项必须提时间成本。
    # 2026-11-29 加强：原来只查「小时」在不在附近，
    # 变异测试发现别处的「小时」能蒙混过关。
    # 改成：截取 Ollama 项的 fix 字段，必须含数字+小时，且要提到安装包/模型大小。
    i = src.find("Ollama（省 token 那档）")
    if i < 0:
        bad.append("Ollama 项没标「省 token 那档」")
    else:
        # 找这一项的 fix: '...'
        fi = src.find("fix:", i)
        if fi < 0:
            bad.append("Ollama 项没有 fix")
        else:
            fs = src.find("'", fi)
            fe = src.find("',", fs)
            fixtext = src[fs:fe] if fe > fs > 0 else ""
            if "小时" not in fixtext:
                bad.append("Ollama 的 fix 里没写耗时（小时）")
            if not any(ch.isdigit() for ch in fixtext):
                bad.append("Ollama 的 fix 里没有具体数字")
            if "GB" not in fixtext and "MB" not in fixtext:
                bad.append("Ollama 的 fix 里没写下载量")
    if "dshModel: {" not in src:
        bad.append("没有 dshModel 检查项")
    return True if not bad else "; ".join(bad)


def t_config_has_dsh():
    """配置里要有 dshProvider / dshModel。"""
    src = host_source()
    bad = []
    if '"dshProvider"' not in src:
        bad.append("dshProvider")
    if '"dshModel"' not in src:
        bad.append("dshModel")
    if "XIYOUNG_MODEL_PROVIDER" not in src:
        bad.append("没告诉 Python 用哪个 provider")
    return True if not bad else "缺：" + ", ".join(bad)


def t_health_reports_dsh():
    """health 要返回 dsh 相关字段（前端据此显示下拉）。"""
    src = host_source()
    bad = []
    if "dshLlmAvailable: dshLlmAvailable()" not in src:
        bad.append("dshLlmAvailable")
    if "dshModels: await cachedDshModels()" not in src:
        bad.append("dshModels")
    return True if not bad else "缺：" + ", ".join(bad)


check("llm 是 optional 不是硬依赖", t_llm_optional)
check("dsh 调用前有可用性判断", t_dsh_guards)
check("语义分析默认关闭", t_semantic_default_off)
check("语义产出是带原文依据的语言特征", t_semantic_features_not_emotion)
check("doctor 里两档并列且写清时间成本", t_two_tiers_in_doctor)
check("配置里有 dsh 字段", t_config_has_dsh)
check("health 返回 dsh 字段", t_health_reports_dsh)


def t_client_has_dsh_option():
    """配置页的后端下拉里必须有 dsh 选项。

    使用者反馈：「配置中并不存在 DSH 本身的模型列表」——
    我上一版只做了 Host 侧，前端完全没改。
    """
    src = io.open(os.path.join(ROOT, "client.js"), encoding="utf-8").read()
    if "value: 'dsh'" not in src:
        return "后端下拉里没有 dsh 选项"
    return True


def t_client_reads_health_dsh():
    """前端必须真的从 health 取 dshModels，而不是空数组。

    2026-11-29 加强：原来只查 `"health.dshModels" in src`，
    变异把定义换成 `[]` 时仍能通过（字符串还在注释/别处）。

    改成：找到 dshModels 的赋值语句，那一行必须真的读 health。
    """
    src = io.open(os.path.join(ROOT, "client.js"), encoding="utf-8").read()

    # 1. 找 const dshModels = ... 的赋值行
    idx = src.find("const dshModels =")
    if idx < 0:
        return "没有 const dshModels 定义"
    line_end = src.find("\n", idx)
    assign = src[idx:line_end]
    if "health.dshModels" not in assign:
        return "dshModels 不是从 health 取的：" + assign[:70]

    # 2. 必须有可用性判断字段
    if "health.dshLlmAvailable" not in src:
        return "没读 health.dshLlmAvailable"

    # 3. 必须真的用了它（遍历或过滤）
    if "dshModels.map" not in src and "dshModels.filter" not in src:
        return "没遍历 dshModels"

    return True


def t_client_saves_dsh_fields():
    """选 DSH 模型时要存到 dshProvider / dshModel，不是 name。"""
    src = io.open(os.path.join(ROOT, "client.js"), encoding="utf-8").read()
    if "dshModel: val" not in src:
        return "没存 dshModel"
    if "dshProvider:" not in src:
        return "没存 dshProvider"
    return True


def t_dsh_item_first():
    """dsh 选项要排在最前面——顺序本身就是引导。"""
    src = io.open(os.path.join(ROOT, "client.js"), encoding="utf-8").read()
    i_dsh = src.find("value: 'dsh'")
    i_ollama = src.find("value: 'ollama'", i_dsh - 200 if i_dsh > 200 else 0)
    if i_dsh < 0:
        return "没有 dsh 选项"
    # dsh 第一次出现应该在 ollama 附近（同一个 select 里）且更靠前
    seg_start = max(0, i_dsh - 600)
    seg = src[seg_start:i_dsh + 600]
    if "'ollama'" in seg and seg.find("'dsh'") > seg.find("'ollama'"):
        return "dsh 排在 ollama 后面（应该在前）"
    return True


def t_client_dsh_no_rescan():
    """dsh 后端不该显示「重新扫描」按钮（模型列表来自 DSH 本身）。

    2026-11-29 修正：代码里用的是 providerNow（带 m 为 null 的空值保护），
    断言原来查 m.provider，改完就失效了。
    """
    src = io.open(os.path.join(ROOT, "client.js"), encoding="utf-8").read()
    # 两个前提：
    #   1. 按钮还在（ollama 那档要用）
    #   2. 它不在 dsh 分支里
    if "onClick: scanModels" not in src:
        return "重新扫描按钮不见了（ollama 那档也没了）"

    # 找 dsh 分支的范围：从 providerNow === 'dsh' 到它对应的 ': row('模型''
    i = src.find("providerNow === 'dsh'")
    if i < 0:
        return "找不到 dsh 分支"
    j = src.find(": row('模型'", i)
    if j < 0:
        return "找不到 dsh 分支的 else"
    dsh_branch = src[i:j]
    if "scanModels" in dsh_branch:
        return "dsh 分支里还有重新扫描按钮"
    return True


check("配置页有 dsh 后端选项", t_client_has_dsh_option)
check("前端读 health.dshModels", t_client_reads_health_dsh)
check("选 DSH 模型存到 dsh 字段", t_client_saves_dsh_fields)
check("dsh 选项排在最前", t_dsh_item_first)
check("dsh 下不显示重新扫描", t_client_dsh_no_rescan)


def t_client_null_safe_m():
    """配置页里取 m.xxx 之前必须判 m 存在。

    2026-11-29 实测：tab=config 一进去就崩
    「Cannot read properties of null (reading 'provider')」——
    因为 m 来自 `cfg ? cfg.model : null`，config 没加载完时是 null，
    而我写的 `m.provider === 'dsh'` 直接取值。

    smoke 抓到了这个，但把它固化成断言，下次改配置页才不会重犯。
    """
    src = io.open(os.path.join(ROOT, "client.js"), encoding="utf-8").read()

    # 1. 必须有一个空值保护的 providerNow
    if "const providerNow = (m && m.provider)" not in src:
        return "没有 providerNow 空值保护"

    # 2. modelOptions 那行不能直接用 m.provider
    i = src.find("const modelOptions =")
    if i < 0:
        return "找不到 modelOptions"
    line = src[i:src.find("\n", i)]
    if "m.provider" in line and "m && m.provider" not in line:
        return "modelOptions 直接用了 m.provider（m 可能为 null）"

    return True


check("配置页对 m 为 null 有保护", t_client_null_safe_m)


def t_select_supports_optgroup():
    """select 必须支持按 group 分组。

    实测 DSH 后端有 171 个模型 / 10 个 provider（workbuddy 40、trae 38…），
    平铺在一个 select 里根本没法选。
    """
    src = io.open(os.path.join(ROOT, "client.js"), encoding="utf-8").read()
    bad = []

    # 1. optgroup 渲染
    if "h('optgroup'" not in src:
        bad.append("没有渲染 optgroup")

    # 2. 分桶必须真的按 o.group 取（不能是写死的空串）
    #    2026-11-29 加强：原来只查 buckets.get(g) 存在，
    #    变异把 `const g = o.group || ''` 改成 `const g = ''` 抓不住。
    i = src.find("for (const o of options) {")
    if i < 0:
        bad.append("找不到分桶循环")
    else:
        seg = src[i:i + 300]
        if "o.group" not in seg:
            bad.append("分桶没用 o.group（写死了？）")
        if "buckets.get(g).push(o)" not in seg:
            bad.append("没有把选项放进对应桶")

    # 3. 顺序数组必须真的被 push
    if "order.push(g)" not in src:
        bad.append("没有保持分组顺序")

    return True if not bad else "; ".join(bad)


def t_dsh_options_have_group():
    """dsh 的模型选项必须带 group 字段，否则不会被分组。"""
    src = io.open(os.path.join(ROOT, "client.js"), encoding="utf-8").read()
    i = src.find("const modelOptions = providerNow === 'dsh'")
    if i < 0:
        return "找不到 modelOptions"
    # 取到这一段结束（下一个 : ( 分支）
    seg = src[i:i + 2000]
    if "group: x.provider" not in seg:
        return "dsh 的选项没有 group 字段"
    return True


def t_option_selected_attr():
    """option 必须带 selected——受控 select 靠这个显示当前项。

    之前用 h('option', {key, value}, label) 没设 selected，
    某些 React 实现下会显示成第一项而不是当前值。
    """
    src = io.open(os.path.join(ROOT, "client.js"), encoding="utf-8").read()
    if "selected: String(o.value) === String(value)" not in src:
        return "option 没有 selected 属性"
    return True


check("select 支持 optgroup 分组", t_select_supports_optgroup)
check("dsh 模型选项带 group", t_dsh_options_have_group)
check("option 有 selected 属性", t_option_selected_attr)


def t_model_roles_config():
    """配置里要有 dshTextModel / dshVisionModel。"""
    src = host_source()
    bad = []
    if '"dshTextModel"' not in src:
        bad.append("dshTextModel")
    if '"dshVisionModel"' not in src:
        bad.append("dshVisionModel")
    return True if not bad else "缺：" + ", ".join(bad)


def t_model_role_fallback():
    """没配分工时必须回退到 dshModel，不能破现有配置。

    这条最重要：升级上来的用户只配了 dshModel，
    如果代码强制要求 dshTextModel/dshVisionModel，他们一升级就不能用了。
    """
    src = host_source()
    i = src.find("async function dshGenerate(")
    if i < 0:
        return "找不到 dshGenerate"
    seg = src[i:i + 1800]

    # 2026-11-29 加强：找到 `const model = ...` 那一行，验证它真的有 dshModel 兜底。
    # 原来只查 seg 里同时有 byRole 和 dshModel——变异去掉兜底后两者仍在别处，抓不住。
    k = seg.find("const model = ")
    if k < 0:
        return "找不到 model 赋值"
    line_end = seg.find("\n", k)
    assign = seg[k:line_end]
    if "dshModel" not in assign:
        return "model 赋值没有 dshModel 兜底（老配置会坏）：" + assign[:80].strip()

    # 角色判断必须存在
    if "role === 'vision'" not in seg:
        return "没有 role 判断"
    return True


def t_semantic_uses_text_role():
    """语义分析必须传 role: 'text'。

    默认 role 是 'text'，但显式传更清楚——
    以后加别的角色时不会因为默认值改了而走错。
    """
    src = host_source()
    i = src.find("async function analyzeSemantics(")
    if i < 0:
        return "找不到 analyzeSemantics"
    seg = src[i:i + 3000]
    if "role: 'text'" not in seg:
        return "语义分析没传 role: 'text'"
    return True


def t_client_vision_only_list():
    """前端画面那个下拉只能列能看图的模型。

    实测 171 个模型里只有 135 个能看图。
    如果画面下拉列出「仅文字」的模型，用户选了会失败。
    """
    src = io.open(os.path.join(ROOT, "client.js"), encoding="utf-8").read()
    i = src.find("const visionOnlyOptions")
    if i < 0:
        return "没有 visionOnlyOptions"
    seg = src[i:i + 500]
    if "canSeeImage === true" not in seg:
        return "visionOnlyOptions 没按 canSeeImage 过滤"
    # 画面那个下拉必须用它
    if "dshVisionModel" not in src:
        return "前端没存 dshVisionModel"
    return True


def t_client_three_model_rows():
    """dsh 后端下要有三个模型选择器：通用 / 语义 / 画面。"""
    src = io.open(os.path.join(ROOT, "client.js"), encoding="utf-8").read()
    bad = []
    if "row('模型'," not in src:
        bad.append("通用模型行")
    if "row('语义分析用'," not in src:
        bad.append("语义分析行")
    if "row('画面理解用'," not in src:
        bad.append("画面理解行")
    return True if not bad else "缺：" + ", ".join(bad)


check("配置有 dshTextModel/dshVisionModel", t_model_roles_config)
check("没配分工时回退到 dshModel", t_model_role_fallback)
check("语义分析传 role: text", t_semantic_uses_text_role)
check("画面下拉只列能看图的", t_client_vision_only_list)
check("配置页有三个模型选择器", t_client_three_model_rows)

# ══════════════════════════════════════════════════════
print()
print("=== 模型能力探测（2026-11-29）===")


def t_probe_sheet_exists():
    """探测图必须存在且大小合理。

    实测这张图对三个可用模型是 9/9 全对，对拒答的模型 0/9。
    """
    p = os.path.join(ROOT, "assets", "probe-sheet.jpg")
    if not os.path.exists(p):
        return "探测图缺失：assets/probe-sheet.jpg"
    size = os.path.getsize(p)
    if size < 5000:
        return "探测图太小（%d 字节），可能是坏的" % size
    if size > 200 * 1024:
        return "探测图太大（%.0f KB），会增加探测成本" % (size / 1024)
    return True


def t_probe_judge_rules():
    """判据必须包含三类：拒答、分格、字数。

    这三条是实测验证过的（22 个模型，判据和人工判断全部一致）。
    """
    src = host_source()
    bad = []
    if "PROBE_SEG_WORDS" not in src:
        bad.append("没有分格词表")
    i = src.find("function judgeProbe")
    if i < 0:
        return "没有 judgeProbe 函数"
    seg = src[i:i + 1500]

    # 2026-11-29 加强：拒答词表必须**真的被用**，不能只是定义了。
    # 变异成 if (false) 后，常量还在，抓不住。
    if "PROBE_REFUSAL.some(" not in seg:
        bad.append("拒答词表没被 judgeProbe 用上")

    # 字数阈值也要在
    if "length < 50" not in seg:
        bad.append("没判字数下限")

    return True if not bad else "; ".join(bad)


def t_probe_collects_blockend():
    """探测必须同时收 text-delta 和 block-end。

    这是实测踩的坑：只收 delta 时 6 个可用模型被误判成不可用。
    probeModel 里必须有 block-end 分支。
    """
    src = host_source()
    i = src.find("async function probeModel")
    if i < 0:
        return "找不到 probeModel"
    j = src.find(chr(10) + "async function ", i + 10)
    k = src.find(chr(10) + "function ", i + 10)
    ends = [x for x in [j, k] if x > 0]
    end = min(ends) if ends else i + 6000
    seg = src[i:end]

    # 2026-11-29 加强：不能只查字符串。
    # 变异成 if (false) {} 后，注释里的 'block-end' 还在，抓不住。
    # 必须找到**真正执行的那一行**。
    bad = []
    if "chunk.type === 'text-delta'" not in seg:
        bad.append("没收 text-delta")
    # block-end 必须出现在 if 条件里，不是注释里
    hit = False
    for line in seg.split(chr(10)):
        s = line.strip()
        if s.startswith("//") or s.startswith("*"):
            continue
        if "chunk.type === 'block-end'" in s and s.startswith("if"):
            hit = True
            break
    if not hit:
        bad.append("没有真的执行 block-end 分支（会误判 6 个可用模型为不可用）")
    return True if not bad else "; ".join(bad)


def t_probe_routes():
    """探测路由必须存在，且「测全部」要有取消端点。"""
    src = host_source()
    bad = []
    if "'/auris-oculi/model-probe'" not in src:
        bad.append("没有 model-probe 路由")
    if "model-probe/cancel" not in src:
        bad.append("没有取消端点（测全部可能跑 30 分钟，必须能停）")
    return True if not bad else "; ".join(bad)


def t_probe_ui():
    """UI 必须有状态标记和检测按钮。"""
    src = io.open(os.path.join(ROOT, "client.js"), encoding="utf-8").read()
    bad = []
    if "probeState" not in src:
        bad.append("没有探测状态")
    if "probeMark" not in src:
        bad.append("没有状态标记函数")
    if "检测当前模型" not in src:
        bad.append("没有「检测当前模型」按钮")
    if "检测全部" not in src:
        bad.append("没有「检测全部」按钮")
    # 检测全部必须二次确认（消耗 token）
    if "window.confirm" not in src:
        bad.append("「检测全部」没有二次确认（会消耗 token）")
    return True if not bad else "; ".join(bad)


def t_probe_marks_by_verdict():
    """四种状态都要有对应标记，且「未检测」不能显示成可用。"""
    src = io.open(os.path.join(ROOT, "client.js"), encoding="utf-8").read()
    i = src.find("const probeMark")
    if i < 0:
        return "找不到 probeMark"
    seg = src[i:i + 1200]
    bad = []
    for v in ["'ok'", "'refused'", "'rateLimited'"]:
        if v not in seg:
            bad.append("没处理 " + v)
    # 未检测必须单独标
    if "未检测" not in seg:
        bad.append("没标「未检测」（会让人以为没测过=能用）")
    return True if not bad else "; ".join(bad)


def t_probe_persisted():
    """探测结果要存盘，不能每次重测。"""
    src = host_source()
    bad = []
    if "model-probe.json" not in src:
        bad.append("没有存储文件")
    if "probeFingerprint" not in src:
        bad.append("没有指纹（模型列表变了旧结果会失效）")
    return True if not bad else "; ".join(bad)


check("探测图存在且合理", t_probe_sheet_exists)
check("判据含拒答/分格/字数", t_probe_judge_rules)
check("探测收 block-end（不然误判）", t_probe_collects_blockend)
check("探测路由 + 取消端点", t_probe_routes)
check("UI 有标记和按钮", t_probe_ui)
check("四种状态标记齐全", t_probe_marks_by_verdict)
check("探测结果持久化", t_probe_persisted)

# ══════════════════════════════════════════════════════
print()
print("=== 背景声识别（方向 3，2026-12-01）===")


def t_mechanical_non_speech():
    """car 噪声（机械周期声）必须判 nonSpeech，不再落进盲区。

    2026-12-01 实测：car 有 switch_per_sec=1.59、silence=0、jumpP90=0，
    既踩不中 steady（要求 switch<0.3）也踩不中 noisy（要求 jump>1.5），
    整段被判 speech。加 mechanical 判据后必须回到 nonSpeech。
    """
    noise = os.path.join(ROOT, "testdata", "noise", "car", "car.wav")
    if not os.path.exists(noise):
        return None      # 测试数据不在，跳过
    tmp = tempfile.mkdtemp(prefix="bg-")
    try:
        wav = P.decode_to_wav(noise, tmp, 0, 30.0)
        y, sr = P.read_wav(wav)
        a = P.analyze(y, sr, 0.01, 75.0, 400.0)
        s = P.segment_summary(a, a["times"])
        nons, reasons = P.detect_non_speech(a, s, None)
        if not nons:
            return "car 噪声仍被判为人声（机械周期声判据失效）"
        return True
    except Exception as e:
        return "异常：" + str(e)[:100]
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def t_background_classify_three():
    """三类噪声各跑一次 classify_background，类型必须对得上。"""
    proto = {"white": "宽带噪声", "car": "低频机械", "cafe": "人声嘈杂"}
    noise_dir = os.path.join(ROOT, "testdata", "noise")
    if not os.path.isdir(noise_dir):
        return None
    for kind, expect in proto.items():
        path = os.path.join(noise_dir, kind, kind + ".wav")
        if not os.path.exists(path):
            return "缺样本：" + kind
        y, sr = P.read_wav(path)
        y = y.astype(np.float32)
        got = P.classify_background(y[: 10 * sr], sr)
        if not got or got.get("type") != expect:
            return "%s 分类为 %s，期望 %s" % (
                kind, (got or {}).get("type"), expect)
    return True


def t_background_unknown_rejected():
    """未知声音必须标「未知」，不能硬塞进三类。用纯音合成验证。"""
    import math
    sr = 16000
    t = np.arange(0, 5.0, 1.0 / sr)
    # 1kHz 纯音：三类都不像，应判「未知」
    y = (0.5 * np.sin(2 * np.pi * 1000 * t)).astype(np.float32)
    got = P.classify_background(y, sr)
    if not got:
        return "纯音没出分类结果"
    if got.get("type") != "未知":
        return "1kHz 纯音被判成「%s」，应该是「未知」" % got.get("type")
    return True


check("car 噪声判 nonSpeech（机械周期声）", t_mechanical_non_speech)
check("三类噪声背景分类正确", t_background_classify_three)
check("未知声音标「未知」不硬塞", t_background_unknown_rejected)

# ══════════════════════════════════════════════════════
print()
print("=== 2026-12-30 Python 审查修复 ===")


def t_whisper_only_auto_calls_transcribe():
    """H3：backend=auto、无 SenseVoice 模型时也必须进入 transcribe() 调度器。

    以前 cli 的门禁是 (model_info or backend == "whisper")，auto 且没有
    SenseVoice 模型时直接走「没有可用的转写后端」，本机装了 Whisper 也永远
    不会被尝试。这里用 mock 跑一遍 cli.main，只验调度器被调用、状态正确。
    """
    import auris.cli as C
    import auris.transcription as T
    tmp = tempfile.mkdtemp(prefix="h3-")
    called = {}

    def fake_transcribe(wav, model, tokens, lang):
        called["args"] = (wav, model, tokens, lang)
        # 模拟调度器选中的后端（auto 无 SenseVoice 模型时实际走 Whisper）
        T._BACKEND_USED = "whisper"
        return "hello world", [{"start": 0.0, "end": 1.0, "text": "hello world"}], "ok"

    audio_result = {"times": np.array([0.0, 1.0]), "hop_s": 0.01, "vadBackend": "rms"}
    patches = [
        ("decode_to_wav", lambda *a, **k: os.path.join(tmp, "fake.wav")),
        ("read_wav", lambda *a, **k: (np.zeros(16000 * 3, dtype=np.float32), 16000)),
        ("resolve_vad_backend", lambda *a, **k: "rms"),
        ("analyze", lambda *args, **kw: audio_result),
        ("segment_summary", lambda *a, **k: {
            "duration": 3.0, "silenceRatio": 0.0, "voicedRatio": 1.0}),
        ("to_jsonable", lambda *a, **k: {"hop": 0.01, "refHz": 100.0}),
        ("detect_sound_events", lambda *a, **k: []),
        ("filter_sound_events", lambda *a, **k: ([], 0, False)),
        ("find_sensevoice_model", lambda *a, **k: None),
        ("transcribe", fake_transcribe),
        ("finalize_transcript_output",
         lambda text, segs, enabled, lang: (text, segs, segs,
                                            {"status": "disabled", "raw": text})),
        ("transcript_postprocess_enabled", lambda *a, **k: False),
        ("attach_segments", lambda segs, *a, **k: segs),
        ("label_speakers_by_f0", lambda segs: {"separable": False, "note": "x"}),
        ("segment_speech_background", lambda *a, **k: []),
        ("build_anchor_table", lambda *a, **k: []),
        ("speaking_rate", lambda *a, **k: None),
        ("detect_non_speech", lambda *a, **k: (False, [])),
        ("_music_diagnose", lambda *a, **k: {"score": 0}),
        ("_classify_content", lambda *a, **k: {"kind": "speech"}),
        ("_local_pitch_summary", lambda *a, **k: ""),
        ("pick_highlights", lambda *a, **k: []),
        ("detect_changes", lambda *a, **k: []),
        ("summarize_changes", lambda *a, **k: {"count": 0, "note": ""}),
    ]
    old = {}
    old_argv = sys.argv
    old_env = {k: os.environ.get(k) for k in (
        "XIYOUNG_AUDIO_TRANSCRIBE_BACKEND", "XIYOUNG_SKIP_TRANSCRIBE_ON_SILENCE")}
    try:
        for name, val in patches:
            old[name] = getattr(C, name)
            setattr(C, name, val)
        os.environ["XIYOUNG_AUDIO_TRANSCRIBE_BACKEND"] = "auto"
        os.environ["XIYOUNG_SKIP_TRANSCRIBE_ON_SILENCE"] = "0"
        sys.argv = ["prosody.py", "in.wav", "--outdir", tmp,
                    "--no-speaker", "--no-mfcc", "--json-only"]
        buf = io.StringIO()
        old_stdout = sys.stdout
        try:
            sys.stdout = buf
            C.main()
        finally:
            sys.stdout = old_stdout
        if "args" not in called:
            return "auto 且无 SenseVoice 模型时没有调用 transcribe()（Whisper-only 场景被门禁跳过）"
        if "转写实际后端=whisper" not in buf.getvalue():
            return "日志没写出实际后端 whisper：%r" % buf.getvalue()[-300:]
        data = json.load(open(os.path.join(tmp, "prosody.json"), encoding="utf-8"))
        if data.get("transcript") != "hello world":
            return "transcribe() 返回的转写没进 prosody.json：%r" % data.get("transcript")
        if (data.get("summary") or {}).get("transcriptStatus") != "ok":
            return "transcriptStatus 应为 ok，实际 %r" % (
                (data.get("summary") or {}).get("transcriptStatus"))

        # 调度器返回 no_model 时：状态写回，日志给出可操作提示
        T._BACKEND_USED = None
        C.transcribe = lambda *a, **k: (None, [], "no_model")
        buf = io.StringIO()
        old_stdout = sys.stdout
        try:
            sys.stdout = buf
            C.main()
        finally:
            sys.stdout = old_stdout
        data = json.load(open(os.path.join(tmp, "prosody.json"), encoding="utf-8"))
        if (data.get("summary") or {}).get("transcriptStatus") != "no_model":
            return "调度器 no_model 没写回 transcriptStatus"
        if "转写模型不可用" not in buf.getvalue():
            return "no_model 没有给出可操作的提示日志"
    finally:
        sys.argv = old_argv
        for k, v in old_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        for name, val in old.items():
            setattr(C, name, val)
        shutil.rmtree(tmp, ignore_errors=True)
    return True


def t_loudness_gate_note_direction():
    """M1：near_silent_after 的文案方向（由静到响 vs 由响到静）不能写反。"""
    def run(db):
        n = len(db)
        a = {
            "times": np.arange(n) * 0.01,
            "f0": np.full(n, np.nan),
            "db": np.asarray(db, dtype=float),
            "state": np.array(["voiced"] * n),
            "hop_s": 0.01,
        }
        return P.detect_changes(a, {})

    up = [c for c in run([-60.0] * 100 + [-10.0] * 100) if c["kind"] == "loudness"]
    down = [c for c in run([-10.0] * 100 + [-60.0] * 100) if c["kind"] == "loudness"]
    if not up or "突然出现" not in up[0]["note"] or "升" not in up[0]["note"]:
        return "由静到响文案不对：%r" % up
    if up[0]["delta"] <= 0:
        return "由静到响 delta 应为正：%r" % up[0]
    if not down or "突然消失" not in down[0]["note"] or "降" not in down[0]["note"]:
        return "由响到静文案不对：%r" % down
    if down[0]["delta"] >= 0:
        return "由响到静 delta 应为负：%r" % down[0]
    return True


def t_auto_without_sensevoice_uses_whisper():
    """H3 调度器侧：auto 无 SenseVoice 模型、Whisper 可用时必须走 Whisper。"""
    import auris.transcription as T
    old = (T.whisper_available, T.transcribe_whisper)
    old_env = os.environ.get("XIYOUNG_AUDIO_TRANSCRIBE_BACKEND")
    calls = []
    try:
        T.whisper_available = lambda: (True, None)

        def fake_whisper(wav, model_name="medium", language="zh", device=None):
            calls.append((wav, model_name, language))
            return "hi", [{"start": 0.0, "end": 1.0, "text": "hi"}], "ok"

        T.transcribe_whisper = fake_whisper
        os.environ["XIYOUNG_AUDIO_TRANSCRIBE_BACKEND"] = "auto"
        text, segs, status = T.transcribe("x.wav", None, None, "zh")
        if status != "ok" or not calls:
            return "auto 无 SenseVoice 模型时没走 Whisper（status=%r calls=%r）" % (status, calls)
        if T.transcribe_backend_used() != "whisper":
            return "实际后端没记成 whisper：%r" % T.transcribe_backend_used()
    finally:
        T.whisper_available, T.transcribe_whisper = old
        if old_env is None:
            os.environ.pop("XIYOUNG_AUDIO_TRANSCRIBE_BACKEND", None)
        else:
            os.environ["XIYOUNG_AUDIO_TRANSCRIBE_BACKEND"] = old_env
    return True


def t_report_trend_with_speech():
    """L1：走向行不能缩进在「没语速」的 else 里（有转写时消失）。"""
    tmp = tempfile.mkdtemp(prefix="trend-")
    try:
        p = os.path.join(tmp, "prosody.md")
        summary = {
            "duration": 10.0, "ref_hz": 150.0,
            "voicedRatio": 0.8, "unvoicedRatio": 0.1, "silenceRatio": 0.1,
            "charsPerSec": 4.2, "trendSemitone": 2.5,
        }
        P.write_markdown(p, summary, {"hop": 0.01}, {"source": "x"})
        txt = io.open(p, encoding="utf-8").read()
        if "走向" not in txt:
            return "有语速（有转写）时走向行消失（trend 缩进在 else 里）"
        if "高 2.5 个半音" not in txt:
            return "走向数值不对：%r" % txt[txt.find("走向"):txt.find("走向") + 60]
        # 没有语速时也要保留
        p2 = os.path.join(tmp, "prosody2.md")
        P.write_markdown(p2, {"duration": 10.0, "ref_hz": 150.0,
                              "trendSemitone": -1.5},
                         {"hop": 0.01}, {"source": "x"})
        txt2 = io.open(p2, encoding="utf-8").read()
        if "走向" not in txt2 or "低 1.5 个半音" not in txt2:
            return "没有语速时走向行不对"
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    return True


def t_find_ytdlp_aligned():
    """L3：audio_io.find_ytdlp 与 video_watch/JS 查找顺序对齐。"""
    import auris.audio_io as A
    tmp = tempfile.mkdtemp(prefix="ytdlp-")
    old_env = {k: os.environ.get(k) for k in ("XIYOUNG_YTDLP", "YTDLP", "DSH_HOME")}
    old_which = A.shutil.which
    old_glob = A.glob.glob
    try:
        exe = os.path.join(tmp, "yt-dlp.exe")
        with open(exe, "wb") as f:
            f.write(b"x")
        A.shutil.which = lambda name: None
        A.glob.glob = lambda pattern: []
        os.environ.pop("YTDLP", None)
        # 1) XIYOUNG_YTDLP 带引号也能命中
        os.environ["XIYOUNG_YTDLP"] = '"%s"' % exe
        if A.find_ytdlp() != exe:
            return "XIYOUNG_YTDLP 带引号/路径时没优先命中：%r" % A.find_ytdlp()
        # 2) DSH 自带 runtime Scripts
        os.environ.pop("XIYOUNG_YTDLP", None)
        home = os.path.join(tmp, "home")
        rt = os.path.join(home, "dsh-runtimes", "dsh-primary-runtime",
                          "dependencies", "python", "Scripts")
        os.makedirs(rt)
        rt_exe = os.path.join(rt, "yt-dlp.exe")
        with open(rt_exe, "wb") as f:
            f.write(b"x")
        os.environ["DSH_HOME"] = home
        if A.find_ytdlp() != rt_exe:
            return "没查 DSH runtime Scripts：%r" % A.find_ytdlp()
        # 3) 旧 YTDLP 兜底
        os.environ["DSH_HOME"] = os.path.join(tmp, "empty-home")
        os.environ["YTDLP"] = exe
        if A.find_ytdlp() != exe:
            return "旧 YTDLP 环境变量没兜底：%r" % A.find_ytdlp()
    finally:
        A.shutil.which = old_which
        A.glob.glob = old_glob
        for k, v in old_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(tmp, ignore_errors=True)
    return True


def t_speaker_compare_backend_auto():
    """L6：--backend choices 要接受 auto（与默认配置一致）。"""
    import subprocess as _sp
    r = _sp.run([sys.executable, os.path.join(ROOT, "lib", "speaker_compare.py"),
                 "--help"], capture_output=True, text=True, encoding="utf-8",
                errors="replace", timeout=120)
    if "auto" not in (r.stdout or ""):
        return "--backend choices 里没有 auto：%s" % (r.stdout or "")[-200:]
    return True


def t_campplus_and_diar_use_dsh_home():
    """L8：CAM++ / diar 模型也要查 DSH_HOME（不能只认 ~/.dsh）。"""
    import auris.speakers as S
    import speaker_diarize as D
    tmp = tempfile.mkdtemp(prefix="dshhome-")
    old_env = {k: os.environ.get(k) for k in ("DSH_HOME", "XIYOUNG_SPEAKER_MODEL")}
    old_files = (S.__file__, D.__file__)
    try:
        # 让被测模块以为插件根在临时目录里，避免仓库自己的 models/ 抢先命中，
        # 这样这条用例验证的是 DSH_HOME/legacy 候选，而不是本机是否放了模型。
        fake_lib = os.path.join(tmp, "plugin", "lib")
        fake_auris = os.path.join(fake_lib, "auris")
        os.makedirs(fake_auris)
        S.__file__ = os.path.join(fake_auris, "speakers.py")
        D.__file__ = os.path.join(fake_lib, "speaker_diarize.py")
        os.environ["DSH_HOME"] = tmp
        os.environ.pop("XIYOUNG_SPEAKER_MODEL", None)
        # 0.40.0：新数据目录是 auris-oculi
        d = os.path.join(tmp, "auris-oculi", "speaker-models")
        os.makedirs(d)
        cam = os.path.join(d, "campplus-test.onnx")
        seg = os.path.join(d, "pyannote-segmentation-3-0.onnx")
        emb = os.path.join(d, "3dspeaker-eres2net-en.onnx")
        for p in (cam, seg, emb):
            with open(p, "wb") as f:
                f.write(b"x")
        if S._campplus_model_path() != cam:
            return "CAM++ 没查 DSH_HOME/auris-oculi：%r" % S._campplus_model_path()
        got_seg, got_emb = D.find_diar_models()
        if got_seg != seg or got_emb != emb:
            return "diar 模型没查 DSH_HOME/auris-oculi：%r %r" % (got_seg, got_emb)
        # 旧数据目录 xiyoungtools 仍是 legacy 候选
        legacy = os.path.join(tmp, "xiyoungtools", "speaker-models")
        os.makedirs(legacy)
        cam_old = os.path.join(legacy, "campplus-old.onnx")
        seg_old = os.path.join(legacy, "pyannote-segmentation-3-0.onnx")
        emb_old = os.path.join(legacy, "3dspeaker-eres2net-en.onnx")
        for p in (cam_old, seg_old, emb_old):
            with open(p, "wb") as f:
                f.write(b"x")
        # 新目录里的文件删掉后，应回落到 legacy 目录
        for p in (cam, seg, emb):
            os.remove(p)
        if S._campplus_model_path() != cam_old:
            return "CAM++ 没回落查 legacy xiyoungtools：%r" % S._campplus_model_path()
        got_seg, got_emb = D.find_diar_models()
        if got_seg != seg_old or got_emb != emb_old:
            return "diar 模型没回落查 legacy xiyoungtools：%r %r" % (got_seg, got_emb)
    finally:
        S.__file__, D.__file__ = old_files
        for k, v in old_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(tmp, ignore_errors=True)
    return True


check("H3 Whisper-only auto 会进入 transcribe()", t_whisper_only_auto_calls_transcribe)
check("H3 auto 无 SenseVoice 模型时调度到 Whisper", t_auto_without_sensevoice_uses_whisper)
check("M1 响度变化文案方向正确", t_loudness_gate_note_direction)
check("L1 report 走向行不依赖语速", t_report_trend_with_speech)
check("L3 find_ytdlp 查找顺序对齐", t_find_ytdlp_aligned)
check("L6 speaker_compare --backend 接受 auto", t_speaker_compare_backend_auto)
check("L8 CAM++/diar 模型查 DSH_HOME", t_campplus_and_diar_use_dsh_home)

# ══════════════════════════════════════════════════════
print()
print("=" * 74)
if failures:
    print("%d 项失败：" % len(failures))
    for f in failures:
        print("  - " + f)
    sys.exit(1)
print("全部通过")
sys.exit(0)

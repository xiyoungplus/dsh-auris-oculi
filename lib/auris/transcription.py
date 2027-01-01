# -*- coding: utf-8 -*-
"""本机 SenseVoice/Whisper 转写、标点后处理与句段重建。

由 lib/prosody.py 按职责拆出的模块；测量/文案逻辑与原实现逐字一致。
"""

import os
import unicodedata as u
import numpy as np

from auris.config import PUNCT_ONLY, cfg_num, cfg_str


def _sensevoice_dirs():
    """SenseVoice 模型候选目录（与 src/core/health.js 的 probeSenseVoiceModel 对齐）。

    2026-12-30（B4）：之前只查 ~/.dsh/speech-to-text/...；用户手动把模型
    解压到数据目录下的 speech-to-text/... 时 doctor 认不出。
    0.40.0 命名迁移：数据目录改为 ~/.dsh/auris-oculi，旧的 xiyoungtools 保留兼容。
    现在 JS 探测与 Python 实际转写都查这几处（XIYOUNG_SENSEVOICE_DIR 仍由
    find_sensevoice_model() 排在最前）：
      1. DSH_HOME/speech-to-text/...
      2. DSH_HOME/auris-oculi/speech-to-text/...（0.40.0 起的数据目录）
      3. DSH_HOME/xiyoungtools/speech-to-text/...（旧数据目录，兼容一个版本）
      4. ~/.dsh/speech-to-text/...（旧位置兜底，DSH_HOME 被改过也兼容）
    """
    home = os.path.expanduser("~")
    dsh = os.environ.get("DSH_HOME") or os.path.join(home, ".dsh")
    dirs = [
        os.path.join(dsh, "speech-to-text", "sensevoice", "models", "sensevoice-onnx"),
        os.path.join(dsh, "auris-oculi", "speech-to-text", "sensevoice", "models", "sensevoice-onnx"),
        os.path.join(dsh, "xiyoungtools", "speech-to-text", "sensevoice", "models", "sensevoice-onnx"),
    ]
    legacy = os.path.join(home, ".dsh", "speech-to-text", "sensevoice", "models", "sensevoice-onnx")
    if legacy not in dirs:
        dirs.append(legacy)
    return dirs


SENSEVOICE_DIRS = _sensevoice_dirs()


def find_sensevoice_model():
    """找本机已下载的 SenseVoice 模型。没有就返回 None（转写是可选的）。"""
    env = os.environ.get("XIYOUNG_SENSEVOICE_DIR")
    dirs = ([env] if env else []) + SENSEVOICE_DIRS
    for d in dirs:
        if not d:
            continue
        model = os.path.join(d, "model.int8.onnx")
        tokens = os.path.join(d, "tokens.txt")
        if os.path.exists(model) and os.path.exists(tokens):
            return model, tokens
    return None


def has_meaningful_text(t):
    """判断一段转写是不是"真的有人说话"。

    只看标点、空白、单个语气词都算没内容。
    实测纯音乐会被 SenseVoice 转成一个句号或"呜"，那不是语音。
    """
    if not t:
        return False
    core = "".join(ch for ch in str(t) if ch not in PUNCT_ONLY)
    if len(core) <= 1 and core in "呜哦啊嗯呃呀额":
        return False
    return len(core) >= 2


# 转写的免责说明（2026-11-28 加）。
#
# 为什么必须固定带：使用者反馈「我分不出哪句是听错的、哪句是真的，
# 而且我写东西的时候会直接引用转写」。
# 实测 SenseVoice 的 result 不给置信度（ys_log_probs 长度 0，greedy_search 不解码概率），
# 所以退而求其次：明确告诉读的人「这是自动识别的，可能错」。
# 实际用过的转写后端，由转写调度器写入。
# 免责声明要说出真实后端名——之前写死「SenseVoice」，
# 用 Whisper 时也这么写，会让人以为后端没切成功（2026-12-03 修）。
_BACKEND_USED = None


def transcribe_backend_used():
    """最近一次 transcribe() 调度实际选中的后端名（sensevoice / whisper / None）。

    给 CLI 日志用：以前 CLI 按「有没有 SenseVoice 模型 + 配置」自己猜实际后端，
    和调度器的决定可能不一致（auto 无模型时其实会走 Whisper）。现在以调度器
    写入的值为准。
    """
    return _BACKEND_USED


def transcript_caveat():
    """转写的免责说明。带真实后端名。"""
    used = _BACKEND_USED
    if used == "whisper":
        name = "Whisper"
    elif used == "sensevoice":
        name = "SenseVoice"
    else:
        name = ""
    head = "转写为自动识别（%s），同音字、人名、专有名词可能错。" % name if name \
        else "转写为自动识别，同音字、人名、专有名词可能错。"
    return head + "不要当作可直接引用的原文——引用前请核对原始音频。"


# 一个字最多能"撑"多少秒（2026-12-06 加）。
#
# 实测（BV1t5kYzcEmC 新闻联播 305.77 秒）：
#   144.31 秒起 VAD 判为背景（silence=1.0，voices=0.0），末尾 161 秒是片尾音乐。
#   8 秒块里 12 块转出空串，只有 2 块各吐出 1 个字（"吧"、"啦"）。
#   重建句子时，这个"啦"继承了整块 8.00 秒 → 两个单字段拼成
#   「点。啦」并且 start=148.21 / end=247.50，**99.29 秒**。
#   锚点表里它成了 t_start=148.21 的单元，指向的是音乐起点，不是这句话。
#
# 语速再慢也不会低于约 1.4 字/秒（本项目实测慢速口播约 2 字/秒），
# 所以一个字给 1.5 秒已经很宽。超过这个长度的时间不是这个字发出的，
# 不能算进它的区间——宁可让区间变短、留白，也不给一个假的长区间。
MAX_SEC_PER_CHAR = cfg_num("XIYOUNG_SEG_MAX_SEC_PER_CHAR", 1.5)


# 两个短句间隔超过这么多秒就**不合并**（2026-12-06 加）。
# 短句合并本来是为了不让「嗯。」「好的。」各自独立成一个 0.3 秒的单元，
# 但这个合并会跨过大段静音/音乐：实测「点」在 148.21 秒、「啦」在 247.50 秒，
# 合成一个 99.29 秒的单元。间隔超过这个值说明中间根本没在说这句话，
# 合一就是在造一个指向空白的区间。默认 3 秒（比正常句间停顿 0.45 秒宽很多，
# 不会影响正常连说的短句合并）。
MERGE_MAX_GAP_SEC = cfg_num("XIYOUNG_SEG_MERGE_MAX_GAP_SEC", 3.0)


def _shrink_to_chars(seg):
    """把一段的时长收回到它的字数撑得起的长度（超出部分不归它）。

    end 保留（话在窗口开头说出、后面是静音/音乐），
    缩短的是 start —— 起点往后挪到「end 往前数 N 个字该用的时间」。
    返回新的 seg（不改原对象）。
    """
    try:
        st = float(seg.get("start") or 0.0)
        en = float(seg.get("end") or st)
    except (TypeError, ValueError):
        return seg
    n = len("".join(ch for ch in str(seg.get("text") or "") if ch not in PUNCT_ONLY))
    if n <= 0:
        return seg
    cap = n * MAX_SEC_PER_CHAR
    if en - st <= cap:
        return seg
    out = dict(seg)
    out["start"] = round(max(st, en - cap), 2)
    return out


def rebuild_sentences(chunks, min_sec=0.8, max_sec=12.0, gap_sec=0.45):
    """把「按时间块切出来的」转写，重建成「按句子边界」的。

    2026-11-28 加。使用者反馈：
        「prosody.md 的文本对照表，每行 8 秒。一句话被切在两行里；
          一行里可能有两个人在说话；和别的东西对照时对不上是哪一句。」

    问题不在转写（8 秒块是为了质量，实测 28 秒块只出 1.17 字/秒），
    而在**把块边界直接当成了句子边界**。

    chunks: [{"start":, "end":, "text":}, ...]
            相邻块可能重叠（重叠区已去重，但时间会重叠）

    做法：
        1. 按标点切（。！？；）
        2. 无标点时按长度强制切（超过 max_sec）
        3. 太短的片段（< min_sec）和相邻合并

    返回 [{"start":, "end":, "text":}]，时间是估算的（按字数比例分配），
    因为块内没有逐字对齐。
    """
    if not chunks:
        return []

    # ---------------------------------------------------------------- 摊平
    # 先把所有块拼成一个字符流，每个字记它的估算时间
    pieces = []
    for c in chunks:
        txt = str(c.get("text") or "")
        st = float(c.get("start") or 0)
        en = float(c.get("end") or st)
        if not txt:
            continue
        n = len(txt)
        # 2026-12-06：别让几个字摊满一整块。
        # 实测（BV1t5kYzcEmC 片尾音乐）：8 秒块里只有 1 个字时，
        # 原来这里 dur=8.00，这个字就被登记成"占满 8 秒"，
        # 后面跨 100 秒音乐的两个单字合并成「点。啦」99.29 秒。
        # 一个字最多占 MAX_SEC_PER_CHAR 秒，多出来的时间是静音/音乐，
        # 不是这个字发出的——时间轴要按"字"而不是按"块"走，
        # 否则字的位置会被推到块开头，和真实发音点差得离谱。
        dur = max(0.01, min(en - st, n * MAX_SEC_PER_CHAR))
        for i, ch in enumerate(txt):
            # 按字数均匀分配时间（没有逐字对齐，这是估算）
            pieces.append((st + dur * i / n, ch))

    if not pieces:
        return []

    # ---------------------------------------------------------------- 切句
    SENT_END = "。！？；!?;"
    PAUSE = "，、,:："

    sentences = []
    buf = []
    buf_start = None

    def flush(end_t):
        nonlocal buf, buf_start
        if not buf:
            return
        text = "".join(ch for _, ch in buf).strip()
        if text:
            sentences.append({
                "start": round(buf_start if buf_start is not None else buf[0][0], 2),
                "end": round(end_t, 2),
                "text": text,
            })
        buf = []
        buf_start = None

    prev_t = None
    for tm, ch in pieces:
        if buf_start is None:
            buf_start = tm
        buf.append((tm, ch))

        # 句末标点 → 切
        if ch in SENT_END:
            flush(tm)
            prev_t = tm
            continue

        # 停顿超过阈值 → 切（这是「换人说话」的常见信号）
        if prev_t is not None and tm - prev_t > gap_sec:
            # 2026-12-05 修：原来 flush 后写 buf = [(tm, ch)]，
            # 但 ch 在循环开头已经 append 进 buf 过一次，
            # 这次赋值等于把 ch 算两遍——实测 10 字输入变成 11 字
            # （「第一句内容第二句内容」→「第一句内容第第二句内容」）。
            # 正确做法：flush 前先把当前字从 buf 里摘出来。
            buf.pop()                 # 把刚 append 的 ch 摘掉
            flush(prev_t)             # flush 真正的上一句
            buf = [(tm, ch)]          # 当前字单独开一句
            buf_start = tm

        # 超长强制切（在逗号处优先）
        elif buf and (tm - buf_start) > max_sec:
            if ch in PAUSE:
                flush(tm)
                prev_t = tm
                continue
            # 找不到标点就在当前位置切
            flush(tm)
            prev_t = tm
            continue

        prev_t = tm

    # 收尾
    if buf:
        flush(pieces[-1][0])

    # 2026-11-28：句子级去重。
    # 块间去重修好后可能还有残留（标点/语气词差异），这里兜一道。
    # 做法：如果某句的开头在上一句里已经出现过，砍掉重复部分。
    import re as _re3
    _p3 = _re3.compile(r"[。！？，、；：\s]")
    if len(sentences) >= 2:
        deduped = [sentences[0]]
        for s in sentences[1:]:
            prev = deduped[-1]
            pc = _p3.sub("", prev["text"])
            sc = _p3.sub("", s["text"])
            # 找最长公共后缀-前缀
            cut = 0
            for k in range(min(len(pc), len(sc), 15), 3, -1):
                if pc.endswith(sc[:k]):
                    cut = k
                    break
            if cut:
                cnt = 0
                real = 0
                for oi, och in enumerate(s["text"]):
                    if not _p3.match(och):
                        if cnt == cut:
                            real = oi
                            break
                        cnt += 1
                    real = oi + 1
                s["text"] = s["text"][real:]
                s["start"] = prev["end"]
                if not _p3.sub("", s["text"]):
                    continue
            deduped.append(s)
        sentences = deduped

    # ---------------------------------------------------------------- 合并太短的
    merged = []
    for s in sentences:
        if merged:
            last = merged[-1]
            too_short = (s["end"] - s["start"]) < min_sec
            last_short = (last["end"] - last["start"]) < min_sec
            # 相邻两句都很短，或本句太短 → 合并
            if too_short or last_short:
                # 2026-12-06：两句之间隔着一大段空白（静音/音乐）时，合并出的
                # 区间不能把这段空白算进去——否则「点」在 148 秒、「啦」在 247 秒
                # 会拼成一个 99 秒的单元，t_start 指向的是音乐，不是这句话。
                # 间隔太大就**不合并**：宁可多留一个短单元，也不造一个假区间。
                if (s["start"] - last["end"]) > MERGE_MAX_GAP_SEC:
                    merged.append(dict(s))
                    continue
                last["text"] += s["text"]
                last["end"] = s["end"]
                continue
        merged.append(dict(s))
    # 2026-12-06：合并会再一次把时长累加回来（两个单字跨 100 秒音乐凑成
    # 「点。啦」99.29 秒就是这样来的），所以收紧必须放在合并**之后**。
    return [_shrink_to_chars(s) for s in merged]


_WHISPER_CACHE = {}


def whisper_available():
    """Whisper 是否可用。返回 (ok, 原因)。"""
    try:
        import whisper  # noqa: F401
    except ImportError:
        return False, "没装 openai-whisper（pip install openai-whisper）"
    try:
        import torch  # noqa: F401
    except ImportError:
        return False, "没装 torch（openai-whisper 依赖它）"
    return True, None


def transcribe_whisper(wav_path, model_name="medium", language="zh", device=None):
    """Whisper 后端。返回 (全文, 分段列表, 状态)。

    状态语义与 SenseVoice 后端一致：ok / empty / punct / no_model / decode_fail。
    这样调用方不需要关心用的是哪个后端。
    """
    ok, why = whisper_available()
    if not ok:
        print("[prosody] Whisper 不可用：%s" % why, flush=True)
        return None, [], "no_model"

    try:
        import whisper
    except ImportError:
        return None, [], "no_model"

    # 设备：默认自动。有 CUDA 用 CUDA，否则 CPU。
    # 发布项目不能假设用户有 GPU，所以必须能降级。
    if device is None:
        device = os.environ.get("XIYOUNG_WHISPER_DEVICE", "").strip() or "auto"
    if device == "auto":
        try:
            import torch
            device = "cuda" if torch.cuda.is_available() else "cpu"
        except Exception:
            device = "cpu"

    key = "%s|%s" % (model_name, device)
    model = _WHISPER_CACHE.get(key)
    if model is None:
        print("[prosody] 加载 Whisper %s（%s）..." % (model_name, device), flush=True)
        try:
            model = whisper.load_model(model_name, device=device)
        except Exception as e:
            print("[prosody] Whisper 模型加载失败：%s" % str(e)[:200], flush=True)
            return None, [], "no_model"
        _WHISPER_CACHE[key] = model

    # 2026-12-06 修：配置 language="zh" 会把英文音频**强行翻译成中文**。
    #
    # 实测（BV1UT4y187Ez 英文演讲，稳定复现 3 次）：
    #   language="zh"   → 「很简单,你学习越来越容易...」中文 166 字
    #   language=None   → 「It's really very simple...」英文原文（正确）
    # 这是 Whisper 的翻译行为，不是转写。对「听见原文」这个目标来说是灾难。
    #
    # 语言检测本身可靠（实测）：英文演讲 en 99%，中文对话 zh 100%。
    # 所以这里看一眼：配置指定了某种语言，但检测明显不是它 → 退成自动。
    # 默认仍是 zh（面向中文用户），只是不再硬套。
    if language and str(language) != "auto":
        try:
            import torch  # noqa: F401
            _audio = whisper.load_audio(wav_path)
            # 只用前 30 秒判语言，够用且快
            _seg = _audio[:int(30 * whisper.audio.SAMPLE_RATE)]
            _mel = whisper.log_mel_spectrogram(
                _seg, n_mels=model.dims.n_mels, device=device)
            _, _probs = model.detect_language(_mel)
            _want = str(language)
            _conf = float(_probs.get(_want, 0.0))
            if _conf < 0.5:
                _best = max(_probs.items(), key=lambda x: x[1])
                print("[prosody] 语言检测：%s %.0f%%（配置是 %s）——"
                      "按检测结果转写，避免把内容翻译掉"
                      % (_best[0], _best[1] * 100, _want), flush=True)
                language = "auto"
        except Exception as _exc:
            print("[prosody] 语言检测失败，按配置 %s 转：%s"
                  % (language, str(_exc)[:60]), flush=True)

    try:
        # 2026-12-06：开 word_timestamps。
        #
        # 实测（BV1DL4y1B7p7 翻唱 174 秒，Whisper medium，CPU）：
        #   默认      27 段，最长 21.00 秒，**27/27 段的时间戳是整秒**
        #   words=True 28 段，最长  7.96 秒，整秒戳只剩 1/28
        # 代价：106 秒 → 174 秒（+64%）。
        #
        # 为什么整秒戳是问题：Whisper 在唱歌/连续人声上会「对齐失败后回退成
        # 整数占位」，于是 13 个字铺在 20 秒上，中间 7 秒伴奏被算进这句的区间。
        # 开了 words 之后段边界按真实词边界重算（20.00→20.12、90.00→98.00），
        # 幻想的 21 秒段被拆开。
        #
        # 边界（不许过度宣传）：它只修**段边界**，不修**段内切句**——
        # 词级时间本身也是均匀铺开的猜测（实测 4 个字的起点完全相同）。
        # 想按词隙切句反而更糟（16 段/最长 27 秒），因为歌词是连唱的。
        #
        # 关掉的方式：XIYOUNG_WHISPER_WORD_TIMESTAMPS=0
        _word_ts = str(cfg_str("XIYOUNG_WHISPER_WORD_TIMESTAMPS", "1")).strip() not in ("0", "false", "no")
        result = model.transcribe(
            wav_path,
            language=None if str(language) == "auto" else str(language),
            verbose=False,
            word_timestamps=_word_ts,
        )
    except Exception as e:
        print("[prosody] Whisper 转写失败：%s" % str(e)[:200], flush=True)
        return None, [], "decode_fail"

    segments = []
    for seg in result.get("segments") or []:
        txt = str(seg.get("text") or "").strip()
        if not txt:
            continue
        segments.append({
            "start": round(float(seg.get("start") or 0.0), 2),
            "end": round(float(seg.get("end") or 0.0), 2),
            "text": txt,
        })

    text = str(result.get("text") or "").strip()
    if not segments and not text:
        return None, [], "empty"

    # 状态判定与 SenseVoice 后端保持一致
    raw = text or "".join(s["text"] for s in segments)
    if has_meaningful_text(raw):
        status = "ok"
    elif raw.strip():
        status = "punct"
    else:
        status = "empty"
    return (text or raw), segments, status


_TXT_PUNCT = "。，！？；：、,.!?;:"


_ZERO_WIDTH = dict.fromkeys(map(ord, "\N{ZERO WIDTH SPACE}\N{ZERO WIDTH NON-JOINER}\N{ZERO WIDTH JOINER}\N{WORD JOINER}\N{ZERO WIDTH NO-BREAK SPACE}"))


_CJK_RE = None


_POSTPROCESS_PUNCT = None


def _is_cjk(text):
    """文本里有没有中日韩汉字（决定用全角还是半角标点）。"""
    global _CJK_RE
    if _CJK_RE is None:
        import re as _re
        _CJK_RE = _re.compile(r"[\u4e00-\u9fff]")
    return bool(_CJK_RE.search(text or ""))


def _join_segments_with_punct(segments, long_gap=1.0):
    """把分段拼成带标点的全文。只加分隔符，不改字。

    2026-12-03 使用者反馈：转写「是一堆糊在一起的文字，没有任何标点」。
    实测 Whisper 在中文短音频上常常一句标点都不给（95 字 0 标点）。

    为什么按停顿插、而不是让模型加 prompt：见模块注释里的实测对比——
    initial_prompt 能出标点但会改字（刘承浩 → 刘成浩、多出「哈哈哈哈」）。
    """
    parts = []
    for i, s in enumerate(segments or []):
        txt = (s.get("text") or "").strip()
        if not txt:
            continue
        parts.append(txt)
        if i + 1 >= len(segments):
            break
        if txt[-1] in _TXT_PUNCT:
            continue                      # 模型自己给了标点，不重复加
        try:
            gap = float(segments[i + 1].get("start") or 0) - float(s.get("end") or 0)
        except (TypeError, ValueError):
            gap = 0.0
        cjk = _is_cjk(txt)
        if gap >= long_gap:
            parts.append("。" if cjk else ". ")
        else:
            parts.append("，" if cjk else ", ")
    out = "".join(parts).strip()
    if out and out[-1] not in _TXT_PUNCT:
        out += "。" if _is_cjk(out[:-1] or out) else "."
    return out


def _ensure_punctuated(text, segments, long_gap=1.0):
    """全文几乎没有标点时，用分段 + 停顿补上。

    不动已经有标点的文本（SenseVoice 的 use_itn=True 会正常出标点）。
    判定用「平均每个标点覆盖多少字」：> 25 字才补，
    避免只缺一两个标点也重拼一遍。
    """
    if not text:
        return text
    n = sum(1 for c in text if c in _TXT_PUNCT)
    if n > 0 and len(text) / float(n) <= 25.0:
        return text              # 标点够密，原样返回
    if not segments:
        return text              # 没分段可依，不瞎猜
    joined = _join_segments_with_punct(segments, long_gap=long_gap)
    if not joined:
        return text
    # 加标点不该改变字数（去掉标点后必须完全一致），不一致就放弃——
    # 说明 text 和 segments 不是同一份内容，宁可保留原样。
    strip_p = lambda x: "".join(ch for ch in x if ch not in _TXT_PUNCT and not ch.isspace())
    if strip_p(joined) != strip_p(text):
        print("[prosody] 分段和全文对不上，跳过自动标点", flush=True)
        return text
    return joined


def transcribe(wav_path, model=None, tokens=None, language="zh"):
    """转写调度器。按 audio.transcribeBackend 选后端。

    auto（默认）：有 SenseVoice 就用（快），没有才用 Whisper。
    sensevoice   ：强制 SenseVoice，缺了报 no_model（不静默换后端）。
    whisper      ：强制 Whisper，缺了报 no_model。

    返回值契约不变：(全文, 分段列表, 状态)，两个后端语义一致。
    """
    text, segments, status = _transcribe_dispatch(wav_path, model, tokens, language)
    # 两条后端共用调度出口，后处理在 main 一次应用，避免同标点层层叠加。
    return text, segments, status


def _postprocess_punct():
    """按需加载独立标点模型，不拉网络、不改模型目录或阈值。"""
    global _POSTPROCESS_PUNCT
    if _POSTPROCESS_PUNCT is not None:
        return _POSTPROCESS_PUNCT
    import sherpa_onnx
    dirs = [os.environ.get("XIYOUNG_PUNCTUATION_DIR") or ""]
    # 显式路径优先，但缺失时仍查用户目录（doctor 与推理走同一顺序）。
    # 0.40.0 起数据目录是 auris-oculi；旧 xiyoungtools 目录仍兜底（兼容一个版本）。
    dsh_home = os.environ.get("DSH_HOME") or os.path.expanduser("~/.dsh")
    dirs.append(os.path.join(dsh_home, "auris-oculi", "models", "punct-ct-transformer"))
    dirs.append(os.path.join(dsh_home, "xiyoungtools", "models", "punct-ct-transformer"))
    for directory in dirs:
        model = os.path.join(directory, "model.onnx")
        if not os.path.isfile(model):
            continue
        if not os.path.isfile(os.path.join(directory, "tokens.json")):
            raise FileNotFoundError("CT-Transformer 缺少 tokens.json")
        config = sherpa_onnx.OfflinePunctuationConfig(model=sherpa_onnx.OfflinePunctuationModelConfig(
            ct_transformer=model, num_threads=min(4, os.cpu_count() or 1)))
        _POSTPROCESS_PUNCT = sherpa_onnx.OfflinePunctuation(config)
        return _POSTPROCESS_PUNCT
    raise FileNotFoundError("未找到 CT-Transformer 模型（model.onnx/tokens.json）")


def _postprocess_text(text, language="zh"):
    """繁简归一 + 本地标点预测；不纠正同音字，不把半角识别逗号升格为模型句读。"""
    import re
    import unicodedata
    target = str(language or "auto").lower()
    if target != "auto" and not target.startswith(("zh", "yue")):
        return text, None
    if not any("\u3400" <= ch <= "\u9fff" or "\uf900" <= ch <= "\ufaff" for ch in text):
        return text, None
    from zhconv import convert
    normalized = convert(unicodedata.normalize("NFC", text).translate(_ZERO_WIDTH).strip(), "zh-cn")
    # Whisper 在中文中给逗号常常只是分段排版，不是句读判断。
    # 每条原分段都会带入，模型只处理“原文没有标点”的内容；原始保留以便对比。
    source_punct = []
    chunks = []
    for piece in re.split(r"(?<=[。！？!?；;\n])", normalized):
        fixed = re.search(r"[，。！？!?；;：:、\n]", piece)
        if fixed and not piece.lstrip("- \t0123456789").startswith(fixed.group(0)):
            source_punct.append(piece)
            chunks.append(None)
        else:
            chunks.append(piece)
    url_word = re.compile(r"[A-Za-z0-9_]+(?:[-'][A-Za-z0-9_]+)*(?:\.(?:com|org|cn|net|io|json))?", re.I)
    reserved = []
    def protect(m):
        token = "东" + "".join(chr(0xE500 + int(ch)) for ch in f"{len(reserved):04x}") + "东"
        reserved.append(m.group(0))
        return token
    model = None
    predicted = []
    for piece in chunks:
        if piece is None:
            predicted.append(source_punct.pop(0))
            continue
        protected = url_word.sub(protect, piece)
        if len(protected) > 160:
            # 上下文以原文的句读/空白为界；一段无标点的超长正文硬切会猜错句读，
            # 这属于模型应用范围限制，返回降级，不假装每处都预测成功。
            if len(re.findall(r"[\u4e00-\u9fff]", protected)) > 120:
                raise ValueError("无标点中文片段超过模型安全长度")
            for part in re.split(r"(?<=[，。！？!?；;、\s])", protected):
                if not part.strip():
                    predicted.append(part); continue
                if any("\u3400" <= ch <= "\u9fff" for ch in part):
                    model = model or _postprocess_punct(); predicted.append(model.add_punctuation(part))
                else:
                    predicted.append(part)
        elif any("\u3400" <= ch <= "\u9fff" for ch in protected):
            model = model or _postprocess_punct(); predicted.append(model.add_punctuation(protected))
        else:
            predicted.append(protected)
    result = "".join(predicted)
    for idx, original in enumerate(reserved):
        token = "东" + "".join(chr(0xE500 + int(ch)) for ch in f"{idx:04x}") + "东"
        result = result.replace(token, original)
    # 已检测到标点的原段落不送模型；新预测区段的叠标清理，保留问号/感叹号。
    result = re.sub(r"[。，；：、]{2,}", lambda m: "。" if "。" in m.group(0) else m.group(0)[-1], result)
    result = re.sub(r"(?<=[。！？!?；：、])，+|[，]+(?=[。！？；：、])", "", result)
    result = result.translate(str.maketrans({",": "，", "!": "！", "?": "？", ";": "；", ":": "："}))
    if result.endswith(("，","；","：","、")):
        result = result[:-1] + "。"
    elif result and result[-1] not in "。！？!?…":
        result += "。"
    if not has_meaningful_text(result):
        return text, None
    return result, "applied"


def postprocess_transcript(text, segments, enabled, language="zh"):
    """统一出口：只归一文字，回填分段和后续锚点；不挪时间、不改声学值。"""
    raw_text = text
    info = {"status": "disabled" if not enabled else "not_applicable", "sourceChars": len(raw_text or ""), "raw": raw_text}
    if not enabled and raw_text and segments:
        text = _ensure_punctuated(raw_text, segments) or raw_text
        rows = [dict(s) for s in segments]
        if text != raw_text and all("text" in s for s in rows):
            # 只分配旧文本已存在的标点和末尾停顿，不重算任何时间。
            cursor = 0
            for s in rows:
                original = s["text"]
                core = "".join(c for c in original if c not in _TXT_PUNCT and not c.isspace())
                if core and text[cursor:cursor + len(core)] == core:
                    end = cursor + len(core)
                    end += 1 if text[end:end + 1] in _TXT_PUNCT else 0
                    s["text"] = text[cursor:end].strip()
                    cursor = end
                else:
                    return raw_text, segments, dict(info, note="已关闭标点模型和繁简归一；全文与分段不匹配，保留原转写。")
        info["modelApplied"] = False
        info["note"] = "已关闭标点模型和繁简归一：只尝试了停顿断句。" if text != raw_text else "已关闭标点模型和繁简归一，保留原文。"
        return text, rows, info
    if info["status"] == "disabled":
        info["note"] = "已关闭标点模型和繁简归一：仅可选的停顿断句，不是语言标点模型。"
        return raw_text, segments, info
    if not raw_text or not has_meaningful_text(raw_text) or not segments:
        info["note"] = "没有可后处理的转写正文，原文保留。" if raw_text else None
        return raw_text, segments, info
    try:
        import re
        predicted, result_status = _postprocess_text(raw_text, language)
        if result_status != "applied":
            return raw_text, segments, info
        def char_slots(value):
            # One cell per Unicode real character; attach only the immediately
            # trailing punctuation and a single Latin word space. Full text vs
            # segmented ASCII punctuation is only compared at this granularity.
            cells = []
            def left_ascii():
                tail = cells[-1][0] + cells[-1][1].rstrip()
                if tail and tail[-1].isascii() and tail[-1].isalnum():
                    return True
                return len(tail) >= 2 and tail[-1] == "." and tail[-2].isascii() and tail[-2].isalnum()
            for ch in value:
                # 词内点可跟在 ASCII 点之后（www.opencc.org），不可只认首段。
                if ch == "." and cells and left_ascii() and not cells[-1][1].rstrip():
                    cells[-1][0] += "."
                    continue
                if ch in _TXT_PUNCT or ch.isspace() or ch in "…—":
                    if cells:
                        cells[-1][1] += ch
                    else:
                        cells.append(["", ch + " "])
                else:
                    cells.append([ch, ""])
            return cells
        original = char_slots(raw_text)
        # 英文词后的单独 ASCII 标点占用原来的标点对象，禁止顺移一组字符。
        ascii_marks = re.compile(r"(?<=[A-Za-z])([,!;:])(?=\s|[A-Za-z])")
        escape_marks = {"!": "\ue000", "?": "\ue001", ";": "\ue002", ":": "\ue003"}
        final = char_slots(ascii_marks.sub(lambda m: escape_marks[m.group(1)], predicted))
        from zhconv import convert as _to_simplified
        def same_glyph(s):
            n = u.normalize("NFKC", _to_simplified(s, "zh-cn"))
            return n.casefold() if n.isascii() else n
        if len(original) != len(final) or any(not a[0] or same_glyph(a[0]) != same_glyph(b[0]) for a, b in zip(original, final)):
            raise ValueError("原文字符与后处理字符槽不一致")
        # 分段的字符用同序非标点槽；分段起止不改标点所有者。
        # 全句里的 ASCII 逗号统一为全角，尤其不把它当模型预测的句读。
        cursor, output = 0, []
        for segment in segments:
            item = dict(segment)
            if "text" not in item:
                output.append(item); continue
            text = ascii_marks.sub(lambda m: escape_marks[m.group(1)], segment.get("text") or "")
            pieces, i, last_at, last_was_latin, was_space = [], 0, -1, False, False
            while i < len(text):
                ch = text[i]
                if ch in _TXT_PUNCT or ch.isspace() or ch in "…—":
                    # Word 内 ASCII 标点向右邻的真实文字收敛到一个可核对的槽。
                    if ch in ",!?;:" and i + 1 < len(text) and text[i + 1].isascii() and text[i + 1].isalnum():
                        while cursor >= 0 and i < len(text) and text[i] in ",!?;:":
                            if cursor < len(final) and final[cursor][0] == escape_marks.get(ch, ch):
                                pieces.append(ch)
                                cursor += 1
                            i += 1
                        continue
                    if ch == "." and i > 0 and text[i-1].isascii() and text[i-1].isalnum() and i + 1 < len(text) and text[i+1].isascii() and text[i+1].isalnum():
                        # A dot that joined a word slot is consumed by the word.
                        # Others would be admitted only when the same slot exists.
                        if cursor > 0 and final[cursor - 1][0] == ".":
                            pieces.append("."); cursor += 1
                            continue
                    i += 1; continue
                # 分词空格不会在下一个真实字符前复制；句读归属本字符。
                if ch.isascii() and ch.isalnum() and i + 1 < len(text) and text[i+1].isascii() and text[i+1].isalnum():
                    j = i + 1
                    while j < len(text) and (text[j].isascii() and text[j].isalnum() or text[j] == "." and j + 1 < len(text) and text[j+1].isascii() and text[j+1].isalnum()): j += 1
                    token = text[i:j]
                    token = token.lower().replace(".", "")
                    limit = j
                else:
                    token, limit = ch, i + 1
                j = limit
                if ch.isascii() and ch.isalpha() and j < len(text) and text[j] in ",!?;:":
                    # 模型可能把词后标点留成独立 Unicode 字符；与前字一起消费。
                    # 句点另走单词内规则，防止吞掉缩写和域名后的句读。
                    marks = text[i + 1:j]
                    token += text[j]; j += 1
                    # 词中若有 ASCII 标点（I'm），整词归同一文字槽。
                    if j < len(text) and text[j].isascii() and text[j].isalnum():
                        token += marks
                        while j < len(text) and (text[j].isascii() and text[j].isalnum() or text[j] in "'-"):
                            token += text[j]; j += 1
                # 一个识别 token 必须落在同样个数的槽上；永不跳槽。
                if not token: break
                sources, targets = [], []
                consumed = 0
                while consumed < len(token):
                    if cursor >= len(original):
                        raise ValueError("分段文字提前结束，无法回填")
                    core = original[cursor][0]
                    if core in ",!?;:":
                        next_g = next((i for i in range(cursor + 1, len(original)) if original[i][0] and original[i][0] not in ",!?;:"), None)
                        if next_g is None:
                            raise ValueError("词尾标点后缺少字符")
                        following = token[consumed:]
                        if not following:
                            raise ValueError("标点后识别器缺少文字")
                        next_core = original[next_g][0]
                        if not following.startswith(next_core.casefold()):
                            # 词尾的半角 ,!? 是原有标点，不是文字；快照差一点
                            # 不能白丢事件，应走降级而不改变输出。
                            raise ValueError("词尾标点不能独立跨越到下一文字")
                        # 标点槽的右侧文字可以是数字（3.14），按字节消费既
                        # 不能误加分，也不能拿上一段声学值填新槽。
                        for offset in range(next_g + 1):
                            sources.append(original[cursor + offset][0])
                            targets.append(final[cursor + offset])
                        cursor = next_g + 1
                        while cursor < len(original) and consumed < len(token) and token[consumed] not in ",!?;:" and original[cursor][0] not in ",!?;:":
                            c = original[cursor][0]
                            if not c:
                                raise ValueError("词内原标点缺失")
                            sources.append(c); targets.append(final[cursor])
                            consumed += len(c) if following.startswith(c) else 1
                            cursor += 1
                        if token[consumed:]:
                            # 同 writer 的分段如果还有方角/全角标点，留给循环本身消费。
                            if original[cursor][0] in ",!?;:":
                                sources.append(original[cursor][0]); targets.append(final[cursor]); cursor += 1
                            else:
                                raise ValueError("词尾标点后分段未收全")
                        continue
                    if not core or same_glyph(core) != same_glyph(token[consumed:consumed + len(core)]):
                        raise ValueError("分段文字与全文不对应：%r %r" % (core, token[consumed:consumed + len(core)]))
                    sources.append(core); targets.append(final[cursor]); consumed += len(core); cursor += 1
                if was_space and last_at >= 0 and last_was_latin and not final[last_at][1].endswith((" ", "\t")):
                    # 原分段中的空格要保留，但只有一个、且不紧随中文标点。
                    if not final[last_at][1].endswith(_TXT_PUNCT):
                        pieces.append(" ")
                pieces.append("".join(c[0] + c[1] for c in targets))
                final[last_at][1] = final[last_at][1].lstrip(" \t")
                # 中英分隔：模型不保证输出空格。保留已给的空格，但不在标点后、
                # 中文相邻或段落边界多插空格。
                was_space, last_was_latin = False, token.isascii()
                k = j
                while k < len(text) and text[k].isspace():
                    was_space = True; k += 1
                last_at = cursor - 1; i = j
                if final[last_at][1].startswith(" ") and not was_space:
                    final[last_at][1] = final[last_at][1].lstrip()
            item["text"] = "".join(pieces).strip()
            output.append(item)
        if cursor != len(original):
            raise ValueError("分段未覆盖全文")
        # 2026-12-30（L11）：这里原先先拼了一次 result 又立刻用下面的结果覆盖
        # （中间那行 replace/translate 是死代码），删掉只保留真正生效的还原步骤。
        # 分段正文里的英文标点先以转义占位符保存，这里还原成原字符。
        result = ascii_marks.sub(lambda m: m.group(1),
                                 "".join(s["text"] for s in output if "text" in s))
        result = result.translate(str.maketrans({"\ue000":"!", "\ue001":"?", "\ue002":";", "\ue003":":"}))
        # 若同一位置由相邻两个段都生成了句读，去重而不改前一个字。
        result = re.sub(r"([。！？；：、])[，；：、]+", r"\1", result)
        result = re.sub(r"。{2,}", "。", result)
        if re.sub(r"[。！？，；]|(?<=[A-Za-z0-9])[.!?](?=\s|$)", "", result) != re.sub(r"[。！？，；]|(?<=[A-Za-z0-9])[.!?](?=\s|$)", "", predicted):
            # 二稿中的逐字引用检查能发现少一个字，即使另一个字在不该有标点的
            # 位置替换了它。禁止用声明成功遮掩看似匹配的片段。
            raise ValueError("标点投影包含无法映射的误差")
        # 拒绝相同字符槽但输出却多字/少字的投影错误，正文与分段的 non-mark 文本必须相同。
        clean = lambda s: re.sub(r"[^\w]", "", s)
        if clean(ascii_marks.sub("x", result)) != clean(ascii_marks.sub("x", predicted)):
            raise ValueError("分段英文词/符号与正文不一致")
        info.update(status="applied", note="已做繁简归一与标点预测；时间戳未重算，标点不保证逐字准确。")
        return result, output, info
    except Exception as exc:
        info.update(status="degraded", error=type(exc).__name__, note="转写后处理降级（" + str(exc)[:120] + "）；保留识别器原转写，不把排版停顿当作语言标点。")
        print("[prosody] " + info["note"], flush=True)
        return raw_text, segments, info


def _transcribe_dispatch(wav_path, model=None, tokens=None, language="zh"):
    backend = str(cfg_str("XIYOUNG_AUDIO_TRANSCRIBE_BACKEND", "auto") or "auto").lower()

    global _BACKEND_USED
    _BACKEND_USED = None

    if backend == "whisper":
        name = cfg_str("XIYOUNG_WHISPER_MODEL", "medium") or "medium"
        _BACKEND_USED = "whisper"
        return transcribe_whisper(wav_path, model_name=name, language=language)

    if backend == "sensevoice":
        if not (model and tokens):
            print("[prosody] 指定了 sensevoice 后端，但没找到模型", flush=True)
            return None, [], "no_model"
        _BACKEND_USED = "sensevoice"
        return transcribe_sensevoice(wav_path, model, tokens, language)

    # auto：SenseVoice 优先（快），没有再退 Whisper
    if model and tokens:
        _BACKEND_USED = "sensevoice"
        return transcribe_sensevoice(wav_path, model, tokens, language)
    ok, why = whisper_available()
    if ok:
        print("[prosody] 没找到 SenseVoice 模型，改用 Whisper", flush=True)
        name = cfg_str("XIYOUNG_WHISPER_MODEL", "medium") or "medium"
        _BACKEND_USED = "whisper"
        return transcribe_whisper(wav_path, model_name=name, language=language)
    print("[prosody] 没有可用的转写后端：%s" % (why or "原因未知"), flush=True)
    return None, [], "no_model"


def transcribe_sensevoice(wav_path, model, tokens, language="zh"):
    """SenseVoice 后端（sherpa-onnx）。快，中文同音字偶尔错。"""
    """用 SenseVoice 转写，返回 (全文, 分段列表, 状态)。

    状态取值：
      ok          模型有输出，且内容有意义
      empty       模型跑了但没出任何字（纯音乐/噪声常见）
      punct       只出了标点或单个语气词（同上）
      no_model    模型不可用 / 导入失败，环境问题
      decode_fail 音频解码失败

    必须区分 empty 和 no_model：前者说明这段真没人说话，
    后者说明环境坏了。调用方靠这个状态判断，不该靠 transcript 是不是 None。
    """
    try:
        import sherpa_onnx
        import wave
        import numpy as np
    except ImportError:
        return None, [], "no_model"

    try:
        rec = sherpa_onnx.OfflineRecognizer.from_sense_voice(
            model=model,
            tokens=tokens,
            num_threads=max(1, min(4, (os.cpu_count() or 4) // 2)),
            use_itn=True,
            debug=False,
            language=language,
        )
    except Exception:
        return None, [], "no_model"

    try:
        with wave.open(wav_path, "rb") as w:
            sr = w.getframerate()
            ch = w.getnchannels()
            raw = w.readframes(w.getnframes())
        y = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
        if ch > 1:
            y = y.reshape(-1, ch).mean(axis=1)
    except Exception:
        return None, [], "decode_fail"

    # 块长实测（单人解说 BV16G1FzPEZf，0-84 秒）：
    #   28 秒块  1.17 字/秒   ← 太粗，模型会"偷懒"只吐几个字
    #   20 秒块  0.82 字/秒   ← 最差
    #   10 秒块  3.74 字/秒
    #    8 秒块  3.75 字/秒   ← 最佳
    #    5-9 秒   3.5-3.6 字/秒
    # 块越小转写越完整，但太小会切断句子。8 秒是平衡点。
    # 重叠从 2 秒降到 0.5 秒——8 秒块重叠 2 秒等于重复 25%，没必要。
    CHUNK_SEC = cfg_num("XIYOUNG_AUDIO_CHUNK_SEC", 8.0)
    OVERLAP_SEC = cfg_num("XIYOUNG_AUDIO_OVERLAP_SEC", 0.5)
    chunk_n = int(CHUNK_SEC * sr)
    hop_n = int((CHUNK_SEC - OVERLAP_SEC) * sr)

    texts = []
    segments = []
    if len(y) <= chunk_n:
        starts = [0]
    else:
        starts = list(range(0, max(1, len(y) - chunk_n + 1), max(1, hop_n)))
        if starts and starts[-1] + chunk_n < len(y):
            tail = len(y) - chunk_n
            # 实测：末尾补块常常和上一块几乎完全重叠（只多出不到 1 秒），
            # 拼进来就是整段重复（"来台乌蒙地插钱刚好送到"重复了一遍）。
            # 只有当尾块能带来 >= 5 秒新内容时才补。
            if tail - starts[-1] >= int(5.0 * sr):
                starts.append(tail)
            else:
                # 补一小段覆盖到结尾：把最后一块的起点往后挪，凑够结尾
                starts[-1] = max(starts[-1], len(y) - chunk_n)

    for ci, st in enumerate(starts):
        chunk = y[st:st + chunk_n]
        if len(chunk) < sr * 0.3:
            continue
        try:
            stream = rec.create_stream()
            stream.accept_waveform(sr, chunk)
            rec.decode_stream(stream)
            result = stream.result
        except Exception:
            continue
        piece = (getattr(result, "text", None) or "").strip()
        if not piece:
            continue
        offset = st / sr
        # 重叠区去重：非首块时，找本块开头和上一块结尾的最长公共重叠
        # 实测动画视频里最后一块整段重复了上一块（"来台乌蒙地插钱刚好送到"），
        # 因为重叠 2 秒在语速快时能覆盖十几个字，原来的 8 字上限不够。
        if texts:
            prev = texts[-1]
            # 1) 本块开头和上块结尾重叠：找最长公共前缀
            max_cut = min(len(piece), len(prev), 20)
            for cut in range(max_cut, 0, -1):
                if prev.endswith(piece[:cut]):
                    piece = piece[cut:]
                    break
        # 2) 本块内部自我重复：8 秒块常出现同一句连说两次，
        #    因为切块点落在音节中间，模型把前后半句各转了一遍。
        #    这段必须放在 if texts 外面——第一块也会自我重复。
        #    注意不能用精确匹配（"…别的" vs "…别的。"只差句号），
        #    改用去标点后比较。
        import re as _re
        _punct = _re.compile(r"[。！？，、；：\s]")
        if len(piece) >= 8:
            pc = _punct.sub("", piece)
            cut_pos = None
            for sublen in range(len(pc) // 2, 3, -1):
                head = pc[:sublen]
                second = pc.find(head, sublen)
                if second > 0:
                    cnt = 0
                    for oi, och in enumerate(piece):
                        if not _punct.match(och):
                            if cnt == second:
                                cut_pos = oi
                                break
                            cnt += 1
                    if cut_pos:
                        piece = piece[:cut_pos]
                    break
        if not piece.strip():
            continue
        texts.append(piece)
        segments.append({"start": round(offset, 2),
                          "end": round(offset + len(chunk) / sr, 2),
                          "text": piece})

    # 全局去重：切块拼接后，末尾常有整段重复（尾块和上一块高度重叠）。
    # 实测："来台乌蒙地插钱刚好送到六七中学欢迎回"在全文里出现了两次。
    # 做法：检查最后一段，如果它的开头在全文靠前的位置已经出现过，砍掉。
    if len(segments) >= 2 and len(segments[-1]["text"]) >= 8:
        tail_text = segments[-1]["text"]
        head_of_tail = tail_text[:12]
        body = "".join(s["text"] for s in segments[:-1])
        pos = body.rfind(head_of_tail)
        if pos >= 0:
            # 尾段的开头在正文里出现过，说明是重复，删掉整段
            segments.pop()
            texts = [s["text"] for s in segments]

    # 纯标点段全部丢掉——比空着更危险的是给一个句号配上韵律数字，
    # 看上去像量过的。实测纯音乐段落返回 {"text": "。", "f0Median": 172.3, ...}。
    #
    # 顺序很重要：必须先用"过滤前"的状态判断，再过滤。
    # 之前写成先过滤再判断，text 已经成空串，("punct" if text else "empty")
    # 永远走 empty——README 列了 5 个状态，实际只能出现 4 个。
    raw_text = "".join(s.get("text") or "" for s in segments)
    if has_meaningful_text(raw_text):
        status = "ok"
    elif raw_text.strip():
        status = "punct"
    else:
        status = "empty"

    clean_segments = [s for s in segments if has_meaningful_text(s.get("text"))]
    dropped = len(segments) - len(clean_segments)
    if dropped:
        print("[prosody] 丢掉 %d 个纯标点/语气词段" % dropped, flush=True)
    segments = clean_segments
    texts = [s["text"] for s in segments]

    text = "".join(texts)
    if len(starts) > 1:
        # 2026-11-28：多块时，按句子边界重建 segments。
        #
        # 为什么：8 秒块是为了转写质量（实测 28 秒块只出 1.17 字/秒），
        # 但块边界不是句子边界。实测 29 秒录音切成 4 块，全是 8.00 秒，
        # 而且段间重叠 0.5 秒——一句话被切两行，段4 还和段3 内容重复。
        #
        # 使用者反馈：「我分不出哪句是谁说的」。
        rebuilt = rebuild_sentences(segments)
        if rebuilt:
            return text, rebuilt, status
        return text, segments, status

    # 单块：沿用 token 级时间戳做更细的分段。
    # 关键：分块循环里已经把"整块"作为一个 segment 存进 segments 了（第 ~195 行），
    # 这里如果直接 append，整句会和细分的子句重复，拼起来就是全文说了两遍。
    # 实测 6 秒 sample：4 段 = 1 个整句 + 3 个细分句。
    # 所以先把整块那条清掉，只用 token 级细分重建。
    block_segments = list(segments)   # 保留一份，细分失败时兜底
    segments = []
    if starts:
        st0 = starts[0]
        chunk = y[st0:st0 + chunk_n]
        try:
            stream = rec.create_stream()
            stream.accept_waveform(sr, chunk)
            rec.decode_stream(stream)
            result = stream.result
        except Exception:
            return text, block_segments, status

    # 注意：这里不能立刻回填 block_segments——下面的 token 细分会往 segments 里 append，
    # 提前回填就等于把整块又放回去，重复照旧。回填留到细分做完之后。

    # sherpa-onnx 给的是 token 级时间戳，聚成句：遇到标点或停顿超过 0.4 秒就断句。
    stamps = getattr(result, "timestamps", None) or []
    toks = getattr(result, "tokens", None) or []
    if stamps and toks and len(stamps) == len(toks):
        buf = []
        start_t = None
        last_t = None
        for tok, ts in zip(toks, stamps):
            piece = str(tok)
            # 跳过 SenseVoice 的标签 token（<|zh|> 之类）
            if piece.startswith("<|"):
                continue
            if start_t is None:
                start_t = float(ts)
            if buf and last_t is not None and (float(ts) - last_t) > 0.4:
                segments.append({"start": round(start_t, 2), "end": round(last_t, 2), "text": "".join(buf)})
                buf = []
                start_t = float(ts)
            buf.append(piece)
            last_t = float(ts)
            if piece in "。！？!?；;，," and len(buf) >= 4:
                segments.append({"start": round(start_t, 2), "end": round(float(ts), 2), "text": "".join(buf)})
                buf = []
                start_t = None
        if buf and start_t is not None and last_t is not None:
            segments.append({"start": round(start_t, 2), "end": round(last_t, 2), "text": "".join(buf)})

    # 去掉纯标点的碎段（SenseVoice 常把句末标点单独吐出来）
    cleaned = []
    for seg in segments:
        t = str(seg.get("text", "")).strip()
        if not t:
            continue
        if all(ch in "。！？!?；;，,、…—-. " for ch in t):
            # 纯标点：并进上一段，不单独成条
            if cleaned:
                cleaned[-1]["text"] = str(cleaned[-1]["text"]).rstrip() + t
                cleaned[-1]["end"] = seg.get("end", cleaned[-1]["end"])
            continue
        cleaned.append(seg)
    final_text = text.strip()
    # 细分一条都没产出（比如整段只有一个字，凑不满断句条件）时，
    # 退回整块那条，不能返回空列表。
    if not cleaned:
        cleaned = block_segments
    # status 用上面基于 raw_text 的判断，不要在这里重算——
    # 重算会因为 cleaned 已过滤而退化。
    # 2026-12-06：token 细分同样会给出「一个字占满整块」的区间，一并收紧。
    return final_text, [_shrink_to_chars(s) for s in cleaned], status


def _is_singing_like(voiced_ratio, switch_per_sec, jitter_med, duration, min_duration=1.0,
                     voiced_min=0.90, switch_max=0.8, jitter_min=0.15):
    """短窗也能用的“像在唱”规则提示。

    沿用 detect_singing 的三个实测信号：高浊音、低状态切换、仍有微颤。
    这里不是概率分类，只用于给句/2 秒格加一个可复核的提示；单格太短，
    不能拿它替代完整细听。
    """
    return bool(
        duration >= min_duration
        and voiced_ratio >= voiced_min
        and switch_per_sec < switch_max
        and jitter_med is not None
        and jitter_med >= jitter_min
    )


def attach_segments(segments, a, times):
    """给每个转写分段补上那段时间的韵律数字，让文本和"抖"对得上。"""
    if not segments:
        return []
    f0 = a["f0"]
    st = a["semitone"]
    jt = a["pitchOscillation"]
    db = a["db"]
    state = a["state"]
    out = []
    for seg in segments:
        lo, hi = seg["start"], seg["end"]
        m = (times >= lo) & (times <= hi)
        item = dict(seg)
        if m.any():
            seg_f0 = f0[m]
            seg_f0 = seg_f0[~np.isnan(seg_f0)]
            item["f0Median"] = round(float(np.median(seg_f0)), 1) if len(seg_f0) else None
            seg_st = st[m]
            seg_st = seg_st[~np.isnan(seg_st)]
            item["semitoneMedian"] = round(float(np.median(seg_st)), 2) if len(seg_st) else None
            seg_jt = jt[m]
            seg_jt = seg_jt[~np.isnan(seg_jt)]
            item["pitchOscillationMedian"] = round(float(np.median(seg_jt)), 3) if len(seg_jt) else None
            item["pitchOscillationMax"] = round(float(np.max(seg_jt)), 3) if len(seg_jt) else None
            item["dbMedian"] = round(float(np.median(db[m])), 1) if m.any() else None
            seg_state = state[m]
            seg_dur = max(0.0, hi - lo)
            if len(seg_state):
                voiced_ratio = float(np.mean(seg_state == "voiced"))
                switches = sum(1 for k in range(1, len(seg_state)) if seg_state[k] != seg_state[k - 1])
                switch_per_sec = switches / max(0.001, seg_dur)
                jitter_med = item.get("pitchOscillationMedian")
                item["voicedRatio"] = round(voiced_ratio, 3)
                item["switchPerSec"] = round(switch_per_sec, 2)
                item["singingLike"] = _is_singing_like(
                    voiced_ratio, switch_per_sec, jitter_med, seg_dur
                )
            else:
                item["singingLike"] = False
        out.append(item)
    return out


def finalize_transcript_output(text, segments, enabled, language="zh"):
    """P0：先归一标点与繁简，再一次性生成所有文字投影。

    原始识别文本只进独立的 transcript.raw.json；不执行情绪/语义分类。
    '.' 的占用规则：前面已有标点、后面是空白时把空格归新句；否则不跨句分配。
    """
    raw_text = text
    raw_segments = [dict(s) for s in segments] if isinstance(segments, list) else []
    result, row_segments, info = postprocess_transcript(raw_text, segments, enabled, language)
    info["raw"] = raw_text
    return result, row_segments, raw_segments, info


def label_speakers_by_f0(segments, min_speakers=2, max_speakers=4):
    """按每句的 f0 中位数聚类，给句子标 S1/S2/...

    2026-12-05 加。使用者要的是「每句话前面配上说话人标识」，
    而嵌入聚类在 16k 手机录音上分不开人（实测严格正确率 60%）。

    f0 是免费的强信号：实测 RAMC 双人对话里女 209~269 Hz、
    男 65~133 Hz，中间一大段空白。用 f0 聚类正确率 94%。

    边界（必须如实说）：只对「基频不同」的说话人有效。
    同性别同音域的两人，f0 分布重叠，分不开——这时不硬分。

    返回 {
      speakers: [{id, f0Median, seconds, segments}],
      labeled: [{...seg, speaker}],
      separable: bool,
      threshold: float | None,  # 分界频率（Hz），只在 separable 时有值
      note: str,
    }
    """
    # 2026-12-08 修：threshold 原先只在 separable 分支里赋给 out["threshold"]，
    # 不可分时这个键根本不存在，调用方 spk.get("threshold") 拿到 None；
    # 现在顶层先声明成 None（「没有阈值」和「阈值 0 Hz」区分得开），
    # 可分时再覆盖。
    out = {"speakers": [], "labeled": [], "separable": False,
           "threshold": None, "note": ""}
    if not segments:
        out["note"] = "没有转写句子，无法标注说话人"
        return out

    # 只用作判断的句子：时长 >= 0.4 秒且有 f0
    usable = []
    for seg in segments:
        fm = seg.get("f0Median")
        dur = float(seg.get("end", 0)) - float(seg.get("start", 0))
        if fm is None or fm <= 0 or dur < 0.4:
            continue
        usable.append((seg, fm, dur))

    if len(usable) < 4:
        out["note"] = ("可用的句子太少（%d 句有基频），不足以判断说话人。"
                       "建议用更长的音频或换转写后端。" % len(usable))
        return out

    f0s = sorted(fm for _, fm, _ in usable)
    lo_all, hi_all = f0s[0], f0s[-1]

    # 可分性判据：f0 跨度够大（>= 4 个半音才算明显不同）
    # 4 半音 ≈ 1.26 倍。实测男女差 1.7~4 倍（9~24 半音）。
    import math as _math
    if lo_all <= 0:
        out["note"] = "基频数据异常，无法标注"
        return out
    semitone_span = 12.0 * _math.log2(hi_all / lo_all)
    if semitone_span < 4.0:
        out["note"] = ("所有句子的基频挤在 %.1f 个半音内（%.0f~%.0f Hz），"
                       "分不出不同的说话人。这可能是单人录音，"
                       "也可能是同性别、音域接近的两人——"
                       "后者这种音频，当前所有后端都分不开（实测嵌入聚类正确率 60%%）。"
                       % (semitone_span, lo_all, hi_all))
        return out

    # 一维聚类：选「两簇最均衡」的间隙，不是「最大的间隙」。
    #
    # 2026-12-05 修的 bug：按最大半音间隙选，会选中 64→66 Hz 这种
    # 低频区的细微跳动（只差 2 Hz，但半音跨度 0.5 看着不小），
    # 结果一侧只剩 2 句，正确率从 94% 掉到 77%。
    # 真实分界在 133~209 Hz（男女之间），那里两侧句子数均衡。
    #
    # 判据：候选间隙的半音跨度 >= 2.5，且两侧各至少 2 句；
    # 在这些候选里取「两侧句子数的几何平均」最大的。
    cands = []
    for i in range(len(f0s) - 1):
        if f0s[i] <= 0:
            continue
        span_st = 12.0 * _math.log2(f0s[i + 1] / f0s[i])
        if span_st < 2.5:
            continue
        left_n = i + 1              # 小于这个间隙的句子数
        right_n = len(f0s) - left_n
        if left_n < 2 or right_n < 2:
            continue
        # 均衡度：两侧句子数的几何平均
        balance = _math.sqrt(left_n * right_n)
        cands.append((balance, span_st, f0s[i], f0s[i + 1]))
    if not cands:
        out["note"] = ("基频分布没有能均衡切开两组的间隙——"
                       "可能是单人录音，或同性别、音域接近的两人。")
        return out
    cands.sort(reverse=True)
    best = cands[0]
    thr = (best[2] + best[3]) / 2.0
    max_span = best[1]

    # 两簇
    cluster_a = [(s, f) for s, f, _ in usable if f < thr]
    cluster_b = [(s, f) for s, f, _ in usable if f >= thr]

    # 2026-12-05：每组必须有实质占比。
    # 真实反例：罗永浩播客 10 分钟分出 S1 404 句 / S2 3 句——
    # 那 3 句只是 f0 检测异常（「說什麼」读到 334Hz），不是第二个人。
    # 两组都至少占 15% 才算真的两个说话人。
    total_usable = len(cluster_a) + len(cluster_b)
    minority = min(len(cluster_a), len(cluster_b))
    if total_usable and minority / float(total_usable) < 0.15:
        out["note"] = ("基频分布的间隙两侧极不均衡（%d 句 vs %d 句）。"
                       "少的那侧更像是若干异常读数，不是第二个说话人。"
                       "这段可能是单人录音，或两个音域接近的说话人。"
                       % (len(cluster_a), len(cluster_b)))
        return out
    if len(cluster_a) < 2 or len(cluster_b) < 2:
        out["note"] = ("间隙两侧的句子不够（%d / %d），"
                       "可能是偶然的单句异常而不是真的两个人。"
                       % (len(cluster_a), len(cluster_b)))
        return out

    # 分配 S 编号：低频是 S1（通常男声），高频是 S2
    # 但要按出现顺序更符合直觉——只要稳定就行，这里用低频=1
    groups = [(cluster_a, 1), (cluster_b, 2)]

    labeled = []
    for seg in segments:
        fm = seg.get("f0Median")
        dur = float(seg.get("end", 0)) - float(seg.get("start", 0))
        item = dict(seg)
        if fm is None or fm <= 0:
            item["speaker"] = None
            item["speakerConfidence"] = "no-f0"
        elif dur < 0.4:
            item["speaker"] = None
            item["speakerConfidence"] = "too-short"
        else:
            item["speaker"] = 1 if fm < thr else 2
            # 置信度：离阈值越远越可信。1 个半音内算 borderline
            dist_st = abs(12.0 * _math.log2(fm / thr)) if fm > 0 else 0
            item["speakerConfidence"] = "borderline" if dist_st < 1.0 else "ok"
        labeled.append(item)

    # 每个说话人的统计
    speakers = []
    for grp, sid in groups:
        vals = [f for _, f in grp]
        secs = sum(float(s.get("end", 0)) - float(s.get("start", 0)) for s, _ in grp)
        speakers.append({
            "id": sid,
            "segments": len(grp),
            "seconds": round(secs, 1),
            "f0Median": round(float(np.median(vals)), 1),
            "f0Range": [round(min(vals), 1), round(max(vals), 1)],
        })

    borderline = sum(1 for s in labeled if s.get("speakerConfidence") == "borderline")
    no_f0 = sum(1 for s in labeled if s.get("speakerConfidence") in ("no-f0", "too-short"))

    out["speakers"] = speakers
    out["labeled"] = labeled
    out["separable"] = True
    out["threshold"] = round(thr, 1)
    out["note"] = (
        "按每句基频中位数分成 %d 组（阈值 %.0f Hz，两簇间隙 %.1f 个半音）。"
        "这个方法能分开「基频不同」的说话人（如男女），"
        "分不开同性别且音域重叠的两人——那种情况所有后端都不行。"
        % (len(groups), thr, max_span)
    )
    if borderline:
        out["note"] += " 有 %d 句基频靠近阈值，标注存疑。" % borderline
    if no_f0:
        out["note"] += " 有 %d 句基频测不到（太短或清音），未标注。" % no_f0
    return out

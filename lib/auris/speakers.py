# -*- coding: utf-8 -*-
"""说话人嵌入后端、相似度与聚类。

由 lib/prosody.py 按职责拆出的模块；测量/文案逻辑与原实现逐字一致。
"""

import os
import numpy as np

from auris.config import cfg_num, cfg_str


_SPEAKER_ENCODER = None


_SPEAKER_ERROR = None


def load_speaker_encoder():
    """懒加载 Resemblyzer。装不上就返回 None（说话人功能可选）。"""
    global _SPEAKER_ENCODER, _SPEAKER_ERROR
    if _SPEAKER_ENCODER is not None or _SPEAKER_ERROR is not None:
        return _SPEAKER_ENCODER
    try:
        # torch >= 2.6 的 torch.load 默认 weights_only=True；Resemblyzer 的
        # pretrained.pt 是旧格式，直接构造 VoiceEncoder 会报错。模型是插件
        # 自己安装的可信本地权重，只在构造期间临时允许 weights_only=False，
        # 随后恢复 torch.load，避免改变同进程其他调用方的默认安全策略。
        import torch
        original_load = torch.load

        def _load_compat(*args, **kwargs):
            kwargs.setdefault("weights_only", False)
            return original_load(*args, **kwargs)

        torch.load = _load_compat
        try:
            from resemblyzer import VoiceEncoder
            _SPEAKER_ENCODER = VoiceEncoder('cpu')
        finally:
            torch.load = original_load
    except Exception as e:
        _SPEAKER_ERROR = str(e)
        _SPEAKER_ENCODER = None
    return _SPEAKER_ENCODER


_SPEAKER_BACKENDS = {}   # 后端名 -> (加载器返回值, 错误)


_XIYOUNG_BACKEND_CACHE = {}


def speaker_backend_choices():
    """可用的后端名，给配置界面和错误提示用。"""
    return ("resemblyzer", "campplus")


def resolve_speaker_backend():
    """决定这次用哪个后端。

    优先级：环境变量（来自配置）> 装了什么就用什么

    XIYOUNG_SPEAKER_BACKEND 可选值：
        auto        默认。优先 campplus（更准），没有再退回 resemblyzer
        resemblyzer 强制用 Resemblyzer
        campplus    强制用 CAM++（需要模型文件，缺失就报错而不是悄悄退回）
    """
    want = (cfg_str("XIYOUNG_SPEAKER_BACKEND", "auto") or "auto").strip().lower()
    if want not in ("auto",) + speaker_backend_choices():
        want = "auto"
    if want != "auto":
        return want
    # auto：CAM++ 模型在就用它，否则 Resemblyzer
    if _campplus_model_path():
        return "campplus"
    return "resemblyzer"


def _campplus_model_path():
    """找 CAM++ 的 onnx 模型。

    查找顺序：
      1. XIYOUNG_SPEAKER_MODEL 明确指定
      2. 数据目录下的 speaker-models/*.onnx
      3. 插件的 models/ 目录

    找不到返回 None —— 调用方据此退回 Resemblyzer，不当成错误。
    """
    explicit = cfg_str("XIYOUNG_SPEAKER_MODEL", "") or ""
    if explicit and os.path.exists(explicit):
        return explicit
    # 这个文件在 lib/auris/ 下，插件根目录要往上退两级（lib/auris → lib → 插件根）。
    # 拆分前脚本在 lib/prosody.py，只退一级就对；拆包后少退一层会让 root 落在 lib/，
    # 于是 <插件根>/models 与 datasets 候选全部下移一层，CAM++ 模型静默找不到、
    # auto 悄悄退回 Resemblyzer。
    here = os.path.dirname(os.path.abspath(__file__))
    root = os.path.dirname(os.path.dirname(here))
    home = os.environ.get("DSH_HOME") or os.path.join(os.path.expanduser("~"), ".dsh")
    candidates = [
        # 插件自己的 models/ 目录（推荐：模型跟着插件走）
        os.path.join(root, "models"),
        # 也兼容脚本还在根目录的情况（比如直接从源码跑）
        os.path.join(here, "models"),
        # 开发时常见的位置：工作区上一级或上两级下的 datasets/speaker-models
        os.path.join(root, "..", "datasets", "speaker-models"),
        os.path.join(root, "..", "..", "datasets", "speaker-models"),
        # 用户数据目录（0.40.0 起 auris-oculi；旧 xiyoungtools 兼容一个版本）
        os.path.join(home, "auris-oculi", "speaker-models"),
        os.path.join(home, "xiyoungtools", "speaker-models"),
    ]
    for d in candidates:
        d = os.path.abspath(d)
        if not os.path.isdir(d):
            continue
        # 只认文件名里带 campplus 的模型。models/ 里还可能有 diarize 用的
        # eres2net（如 3dspeaker-eres2net-en.onnx），不能把 *.onnx 都当 CAM++，
        # 否则会把 eres2net 的嵌入套上 CAM++ 阈值，得到看似正常但错误的结论。
        hits = []
        try:
            for fn in os.listdir(d):
                low = fn.lower()
                if low.endswith(".onnx") and "campplus" in low:
                    hits.append(os.path.join(d, fn))
        except OSError:
            hits = []
        if hits:
            return sorted(hits)[0]
    return None


def load_campplus_extractor():
    """加载 sherpa-onnx 的说话人嵌入提取器。失败返回 (None, 原因)。"""
    global _XIYOUNG_BACKEND_CACHE
    if "campplus" in _XIYOUNG_BACKEND_CACHE:
        return _XIYOUNG_BACKEND_CACHE["campplus"]
    model = _campplus_model_path()
    if not model:
        res = (None, "找不到 CAM++ 模型文件（.onnx）。"
                     "设置 XIYOUNG_SPEAKER_MODEL 指向模型，"
                     "或把它放到插件目录的 models/ 下。")
        _XIYOUNG_BACKEND_CACHE["campplus"] = res
        return res
    try:
        import sherpa_onnx
        cfg = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
            model=model, num_threads=2)
        extractor = sherpa_onnx.SpeakerEmbeddingExtractor(cfg)
        res = (extractor, None)
    except Exception as e:
        res = (None, "CAM++ 加载失败：%s" % str(e)[:160])
    _XIYOUNG_BACKEND_CACHE["campplus"] = res
    return res


def speaker_embedding_ex(y, sr, backend=None):
    """算说话人嵌入，返回 (embedding, backendName, error)。

    和旧的 speaker_embedding 区别：明确返回用的哪个后端。
    不同后端的嵌入维度不同，不能互相比较，所以要记住来源。
    """
    import librosa

    if backend is None:
        backend = resolve_speaker_backend()

    # 至少 0.5 秒，否则模型给不出有意义的向量
    if sr != 16000:
        y = librosa.resample(np.asarray(y, dtype=np.float32),
                             orig_sr=sr, target_sr=16000)
        sr = 16000
    if len(y) < 8000:
        return None, backend, '音频太短（不足 0.5 秒），说话人嵌入不可靠'

    if backend == "campplus":
        extractor, err = load_campplus_extractor()
        if extractor is None:
            return None, backend, err
        # CAM++ 需要 16k 单声道 float32。模型内部归一化，
        # 所以这里不要自己再除以 max，否则会削掉音量信息。
        if y.ndim > 1:
            y = np.mean(y, axis=1)
        stream = extractor.create_stream()
        stream.accept_waveform(16000, np.asarray(y, dtype=np.float32))
        stream.input_finished()
        try:
            if not extractor.is_ready(stream):
                return None, backend, 'CAM++ 没有收到有效音频'
            vec = extractor.compute(stream)
        except Exception as e:
            return None, backend, 'CAM++ 计算失败：%s' % str(e)[:160]
        return [round(float(x), 6) for x in vec], backend, None

    # 默认 Resemblyzer
    enc = load_speaker_encoder()
    if enc is None:
        return None, "resemblyzer", (
            '说话人模型不可用：' + (_SPEAKER_ERROR or '未安装 resemblyzer') +
            '（装法：pip install resemblyzer webrtcvad-wheels）')
    try:
        vec = enc.embed_utterance(np.asarray(y, dtype='float32'))
        return [round(float(x), 6) for x in vec], "resemblyzer", None
    except Exception as e:
        return None, "resemblyzer", '说话人嵌入计算失败：' + str(e)[:200]


def speaker_embedding(y, sr):
    """算一段音频的说话人嵌入。返回 (embedding 或 None, 错误说明)。

    保持这个老签名不变（cluster/diarize 都在用），内部走多后端。
    """
    vec, _backend, err = speaker_embedding_ex(y, sr)
    return vec, err


def cosine_similarity(a, b):
    """两个嵌入的余弦相似度。

    ⚠ 不要用 `if not a` 判断空：a 可能是 numpy 数组，对它取真值会抛
    ValueError("truth value of an array ... is ambiguous")。用 len() 判长度。
    """
    if a is None or b is None:
        return None
    try:
        if len(a) == 0 or len(b) == 0 or len(a) != len(b):
            return None
    except TypeError:
        return None
    import math
    dot = sum(float(x) * float(y) for x, y in zip(a, b))
    na = math.sqrt(sum(float(x) * float(x) for x in a))
    nb = math.sqrt(sum(float(y) * float(y) for y in b))
    if na == 0 or nb == 0:
        return None
    return round(dot / (na * nb), 4)


# 每个后端的判据阈值。**必须分开，不能共用一套。**
#
# 实测来源（2026-11-26，CNEV 24 说话人，每段 4 秒，同人=不同录音拼接）：
#
#   后端         同人区间          异人区间          最优阈值  错误率
#   campplus     0.5022~0.8822    0.1166~0.7239    0.573    6.4%
#   resemblyzer  0.6344~0.9733    0.4072~0.8066    0.717   19.5%
#
# resemblyzer 的异人最高能到 0.81 —— 如果拿 campplus 的 0.573 去判，
# 一半以上的"不同人"会被说成"同一人"。这不是调参能救的，是两个坐标系。
#
# 旧的 0.70/0.65/0.55 是 CASIA 上 resemblyzer 的结果，只对 resemblyzer 有意义。
_SPEAKER_THRESHOLDS = {
    # 强判据（很可能是同一人）/ 弱判据（可能是）/ 下限（以下判断为不同人）
    "campplus":    {"strong": 0.70, "weak": 0.60, "floor": 0.50},
    "resemblyzer": {"strong": 0.78, "weak": 0.70, "floor": 0.62},
}


def speaker_verdict(similarity, backend=None):
    """把相似度翻成一句人话。

    ⚠️ 阈值按后端分开。两个模型的余弦坐标系完全不同：
        campplus     异人 0.12~0.72，同人 0.50~0.88
        resemblyzer  异人 0.41~0.81，同人 0.63~0.97
    拿 resemblyzer 时代的 0.70 去看 campplus 的分数，会把大量同人判成"不像"；
    反过来拿 0.57 去看 resemblyzer，会把一半异人判成"同一人"。
    """
    if similarity is None:
        return None
    if backend is None:
        backend = resolve_speaker_backend()
    th = _SPEAKER_THRESHOLDS.get(backend) or _SPEAKER_THRESHOLDS["resemblyzer"]
    if similarity >= th["strong"]:
        return '很可能是同一个人'
    if similarity >= th["weak"]:
        return '可能是同一个人'
    if similarity >= th["floor"]:
        return '说不准（%s 的中间地带，同人通常 %.2f 以上）' % (backend, th["strong"])
    return '很可能不是同一个人'


def cluster_speakers(embeddings, seed_thr=None, merge_thr=None):
    """把一批嵌入聚类。

    两步：
      1. 种子分组：用较高阈值（默认 0.82）做单链接，把明显相同的先连起来
      2. 质心合并：每组算质心，质心相似度 >= merge_thr（默认 0.75）就合并

    为什么不用单链接一步到底：传递性太强，只要有一对跨人的相似度过阈值，
    整片就并成一组（实测阈值 0.72 时 32 条全并成 1 组）。

    返回 [{"members": [索引], "size": n, "cohesion": 组内平均相似度}]，按大小降序。
    """
    # 阈值默认从配置读，调用方显式给了就用给的
    if seed_thr is None:
        seed_thr = cfg_num("XIYOUNG_SPEAKER_CLUSTER_SEED", 0.82)
    if merge_thr is None:
        merge_thr = cfg_num("XIYOUNG_SPEAKER_CLUSTER_MERGE", 0.75)
    n = len(embeddings)
    if n == 0:
        return []
    X = np.asarray(embeddings, dtype=float)
    norms = np.linalg.norm(X, axis=1, keepdims=True)
    Xn = X / np.where(norms > 0, norms, 1.0)
    S = Xn @ Xn.T

    # 第一步：种子分组
    assigned = [-1] * n
    groups = []
    for i in range(n):
        if assigned[i] >= 0:
            continue
        g = [i]
        assigned[i] = len(groups)
        for j in range(i + 1, n):
            if assigned[j] >= 0:
                continue
            if S[i, j] >= seed_thr:
                g.append(j)
                assigned[j] = len(groups)
        groups.append(g)

    # 第二步：质心合并
    def centroid(g):
        v = Xn[g].mean(axis=0)
        return v / (np.linalg.norm(v) + 1e-9)

    changed = True
    while changed and len(groups) > 1:
        changed = False
        cents = [centroid(g) for g in groups]
        best = None
        for a in range(len(groups)):
            for b in range(a + 1, len(groups)):
                sim = float(cents[a] @ cents[b])
                if sim >= merge_thr and (best is None or sim > best[0]):
                    best = (sim, a, b)
        if best:
            _, a, b = best
            groups[a] = groups[a] + groups[b]
            del groups[b]
            changed = True

    # 算每组的组内平均相似度（凝聚度）
    out = []
    for g in groups:
        if len(g) >= 2:
            vals = [S[i, j] for i in g for j in g if i < j]
            cohesion = round(float(np.mean(vals)), 4)
        else:
            cohesion = None
        out.append({'members': sorted(g), 'size': len(g), 'cohesion': cohesion})

    out.sort(key=lambda x: -x['size'])
    return out

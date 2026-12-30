"""Behavioral tests for the optional pyannote diarization backend.

Uses REAL speech (not synthetic tones -- pyannote's segmentation network
detects speech, so pure tones produce zero segments by design).
"""
import json
import os
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LIB = os.path.join(ROOT, "lib")
PY = sys.executable
ENV = dict(os.environ)
ENV["PYTHONIOENCODING"] = "utf-8"
sys.path.insert(0, LIB)

# real speech with clear pauses: the omnipresent test clip
REAL_SPEECH = r"C:\Users\XiYoung\.dsh\xiyoungtools\clips\20261121120433-9255b22c\stt-test.mp4"


def prepare_real_wav():
    import prosody as P
    ff = P.find_ffmpeg()
    if not ff or not os.path.exists(REAL_SPEECH):
        return None
    out = os.path.join(tempfile.mkdtemp(prefix="rw-"), "speech.wav")
    subprocess.run([ff, "-hide_banner", "-loglevel", "error", "-y",
                    "-i", REAL_SPEECH, "-vn", "-ac", "1", "-ar", "16000",
                    "-acodec", "pcm_s16le", out], check=True)
    return out


def run_backend(backend, wav, extra=()):
    out = tempfile.mkdtemp(prefix="bt-")
    args = [PY, os.path.join(LIB, "speaker_diarize.py"), wav, "--outdir", out]
    if backend:
        args += ["--backend", backend]
    args += list(extra)
    r = subprocess.run(args, capture_output=True, text=True,
                       encoding="utf-8", errors="replace", timeout=1800,
                       env=ENV)
    p = os.path.join(out, "diarization.json")
    payload = None
    if os.path.exists(p):
        payload = json.load(open(p, encoding="utf-8"))
    return r.returncode, payload, (r.stdout + r.stderr)


def main():
    fails = []

    def check(name, fn):
        try:
            r = fn()
            if r is True:
                print("  OK   " + name)
            elif r is None:
                print("  SKIP " + name)
            else:
                fails.append(name)
                print("  FAIL " + name + " -> " + str(r))
        except Exception as e:
            fails.append(name)
            print("  FAIL " + name + " -> %s: %s" % (type(e).__name__, str(e)[:120]))

    def t_default_is_old():
        import speaker_diarize
        got = speaker_diarize.cfg_str("XIYOUNG_SPEAKER_DIARIZE_BACKEND", "resemblyzer")
        return True if got == "resemblyzer" else "default is %r" % got

    def t_bad_backend_rejected():
        wav = prepare_real_wav()
        if not wav:
            return None
        code, payload, txt = run_backend("nonsense", wav)
        if code == 0:
            return "unknown backend accepted (exit 0)"
        return True if "未知后端" in txt else "no clear error: " + txt[-200:]

    def t_pyannote_runs():
        import speaker_diarize as D
        seg, emb = D.find_diar_models()
        if not seg or not emb:
            return None
        wav = prepare_real_wav()
        if not wav:
            return None
        code, payload, txt = run_backend("pyannote", wav, ["--speakers", "1"])
        if code != 0 or not payload:
            return "exit=%d %s" % (code, txt[-300:])
        if payload.get("backend") != "pyannote":
            return "backend field = %r" % payload.get("backend")
        review = payload.get("resultStatus", {})
        if review.get("status") in ("done", "usable") or review.get("genericUsable", False):
            return "旧后端的实验输出被误当已确认分人：%r" % review
        if review.get("status") == "needs_review":
            if review.get("reason") != "raw_candidate" or payload.get("speakerCount") != 1:
                return "固定人数试验的原始候选元数据不匹配"
            if payload.get("speakerConstraint", {}).get("countSource") != "call":
                return "没有记录人数来自调用参数"
            if not payload.get("segments") or any(s.get("speaker") != 0 for s in payload["segments"]):
                return "允许的原始试验候选里编号与输入约束不符"
        elif payload.get("segments"):
            return "未通过候选核对的输出不应返回归属分段"
        return True

    def t_overlap_intervals():
        import speaker_diarize as D
        segs = [
            {"speaker": 0, "start": 0.0, "end": 2.0},
            {"speaker": 1, "start": 1.0, "end": 3.0},
            {"speaker": 0, "start": 2.5, "end": 4.0},
            {"speaker": 1, "start": 1.5, "end": 1.6},
        ]
        got = D.compute_overlaps(segs, min_sec=0.2)
        if not any(o["start"] == 1.0 and o["end"] == 2.0 and o["speakers"] == [0, 1] for o in got):
            return got
        if any(o["start"] == 1.5 and o["end"] == 1.6 for o in got):
            return "重叠短于 min_sec 不应返回: %r" % got
        return True

    def t_anonymous_tracks():
        import speaker_diarize as D
        segs = [
            {"speaker": 0, "start": 0.0, "end": 2.0},
            {"speaker": 1, "start": 1.0, "end": 3.0},
            {"speaker": 0, "start": 2.5, "end": 4.0},
        ]
        got = D.compute_tracks(segs)
        if len(got) != 2:
            return got
        if got[0]["speaker"] != 0 or got[0]["segmentCount"] != 2 or abs(got[0]["totalSec"] - 3.5) > 1e-6:
            return got[0]
        if got[0]["end"] != 4.0 or got[1]["start"] != 1.0:
            return got
        return True

    def t_qa_hints_same_cluster():
        import speaker_diarize as D
        import types
        lines = [
            {"t": 0.0, "text": "这段你听得清吗？", "speaker": 0},   # 行0：疑问（候选组0）
            {"t": 1.0, "text": "对的", "speaker": 0},              # 行1：肯定回答（同簇）
            {"t": 2.0, "text": "明天几点开始？", "speaker": 0},     # 行2：疑问（候选组0）
            {"t": 3.0, "text": "好的", "speaker": 1},              # 行3：肯定回答（跨簇）
        ]
        d = tempfile.mkdtemp(prefix="qa-")
        p = os.path.join(d, "aligned.json")
        with open(p, "w", encoding="utf-8") as f:
            json.dump({"lines": lines}, f, ensure_ascii=False)
        payload = {"resultStatus": {"status": "unverified", "reason": "diarization_unverified"}}
        D.attach_qa_hints(payload, types.SimpleNamespace(aligned=p))
        if "qaError" in payload:
            return "合法 aligned JSON 不应写 qaError: %r" % payload.get("qaError")
        pairs = payload.get("qaPairs") or []
        if not any(x.get("questionId") == 0 and x.get("answerId") == 1 and x.get("sameCluster") is True
                   for x in pairs):
            return "qaPairs 缺少同簇项: %r" % pairs
        conflicts = payload.get("qaConflicts") or []
        if len(conflicts) != 1 or conflicts[0].get("questionId") != 0 or conflicts[0].get("answerId") != 1:
            return "qaConflicts 应只含同簇相邻项: %r" % conflicts
        cross = [x for x in pairs if x.get("sameCluster") is False]
        if not cross or cross[0].get("reason") != "qa_adjacency_cross_cluster":
            return "跨簇项应标 sameCluster=False: %r" % pairs
        hints = payload.get("clusterHints") or {}
        if "0" not in hints or hints["0"].get("mixed") is not True:
            return "clusterHints 缺少候选组 0 的 mixed 提示: %r" % hints
        if hints["0"].get("lineIds") != [0, 1]:
            return "clusterHints lineIds 不对: %r" % hints["0"]
        if "1" in hints:
            return "跨簇不应产生 clusterHints: %r" % hints
        if payload.get("resultStatus") != {"status": "unverified", "reason": "diarization_unverified"}:
            return "attach_qa_hints 不应改 resultStatus"
        # 数组形式（不带 lines 包装）也接受
        p2 = os.path.join(d, "aligned-array.json")
        with open(p2, "w", encoding="utf-8") as f:
            json.dump(lines, f, ensure_ascii=False)
        payload2 = {}
        D.attach_qa_hints(payload2, types.SimpleNamespace(aligned=p2))
        if len(payload2.get("qaConflicts") or []) != 1:
            return "数组形式 aligned JSON 应同样生效: %r" % payload2.get("qaError")
        return True

    def t_qa_hints_bad_json():
        import speaker_diarize as D
        import types
        d = tempfile.mkdtemp(prefix="qa-")
        p = os.path.join(d, "broken.json")
        with open(p, "w", encoding="utf-8") as f:
            f.write("{not json")
        payload = {}
        try:
            D.attach_qa_hints(payload, types.SimpleNamespace(aligned=p))
        except Exception as e:
            return "非法 aligned JSON 不应抛异常: %s: %s" % (type(e).__name__, e)
        if not payload.get("qaError"):
            return "非法 aligned JSON 应写 qaError: %r" % payload
        if "qaPairs" in payload or "qaConflicts" in payload or "clusterHints" in payload:
            return "非法 aligned JSON 不应产生问答候选: %r" % payload
        # 没有 --aligned 时什么都不加
        untouched = {}
        D.attach_qa_hints(untouched, types.SimpleNamespace(aligned=None))
        if untouched != {}:
            return "未给 aligned 时不应改 payload: %r" % untouched
        return True

    def t_resemblyzer_speakers_skips_precheck():
        """M7：resemblyzer 默认后端显式给 --speakers 时应跳过前置判断。"""
        import wave
        import numpy as _np
        import speaker_diarize as D

        d = tempfile.mkdtemp(prefix="m7-")
        wav = os.path.join(d, "in.wav")
        sr = 16000
        t = _np.arange(sr * 6) / float(sr)
        y = (0.1 * _np.sin(2 * _np.pi * 220 * t)).astype(_np.float32)
        with wave.open(wav, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(sr)
            w.writeframes((y * 32767).astype("<i2").tobytes())

        class FakeEnc:
            def embed_utterance(self, chunk):
                return _np.array([1.0, 0.0, 0.0], dtype=_np.float32)

        calls = {"precheck": 0}

        def fake_precheck(*a, **kw):
            calls["precheck"] += 1
            return {"decision": "skip", "basis": "fake skip", "stats": None}

        old = (D.P.load_speaker_encoder, D.to_wav16k, D.P.read_wav,
               D.precheck_separability)
        old_argv = sys.argv
        old_env = os.environ.get("XIYOUNG_SPEAKER_DIARIZE_BACKEND")
        try:
            D.P.load_speaker_encoder = lambda: FakeEnc()
            D.to_wav16k = lambda src, outdir: wav
            D.P.read_wav = lambda path: (y, sr)
            D.precheck_separability = fake_precheck
            os.environ["XIYOUNG_SPEAKER_DIARIZE_BACKEND"] = "resemblyzer"

            out1 = os.path.join(d, "out1")
            sys.argv = ["speaker_diarize.py", wav, "--outdir", out1, "--speakers", "2"]
            D.main()
            if calls["precheck"] != 0:
                return "给了 --speakers 仍跑了前置判断（%d 次）" % calls["precheck"]
            p1 = json.load(open(os.path.join(out1, "diarization.json"), encoding="utf-8"))
            if p1.get("skippedByPrecheck"):
                return "给了 --speakers 仍被前置判断跳过"
            if p1.get("backend") != "resemblyzer":
                return "后端不是 resemblyzer：%r" % p1.get("backend")

            out2 = os.path.join(d, "out2")
            sys.argv = ["speaker_diarize.py", wav, "--outdir", out2]
            D.main()
            if calls["precheck"] != 1:
                return "没给 --speakers 时前置判断应跑一次，实际 %d" % calls["precheck"]
            p2 = json.load(open(os.path.join(out2, "diarization.json"), encoding="utf-8"))
            if not p2.get("skippedByPrecheck"):
                return "前置判断 skip 时没标 skippedByPrecheck"
            txt = " ".join(p2.get("caveats") or [])
            if "speakers" not in txt or "前置判断" not in txt:
                return "skip 提示没说明 speakers 可跳过前置判断：%r" % txt
            return True
        finally:
            sys.argv = old_argv
            (D.P.load_speaker_encoder, D.to_wav16k, D.P.read_wav,
             D.precheck_separability) = old
            if old_env is None:
                os.environ.pop("XIYOUNG_SPEAKER_DIARIZE_BACKEND", None)
            else:
                os.environ["XIYOUNG_SPEAKER_DIARIZE_BACKEND"] = old_env

    def t_publishability_count_source():
        """M8：只有调用方显式给的人数（countSource=call）才可能成为可核验候选。"""
        import speaker_diarize as D
        segs = [{"speaker": 0, "start": 0.0, "end": 1.0},
                {"speaker": 1, "start": 1.0, "end": 2.0}]

        def review(source, kind="exact", value=2):
            constraint = {"backend": "pyannote", "kind": kind, "value": value, "countSource": source}
            return D.publishability("pyannote", "ok", trustworthy=True,
                                    constraint=constraint, segments=segs, duration=2.0)

        for source in ("config", "config_hint", "auto", "unverified"):
            r = review(source)
            if r.get("status") != "unverified" or r.get("trustworthy") is not False:
                return "countSource=%s 应为 unverified/trustworthy=false: %r" % (source, r)
            if r.get("reason") != "diarization_unverified":
                return "countSource=%s 的 reason 不对: %r" % (source, r)
        ok = review("call")
        if ok.get("status") != "needs_review" or ok.get("trustworthy") is not True:
            return "countSource=call + 合法 segments 应为 needs_review: %r" % ok
        if ok.get("reason") != "raw_candidate":
            return "countSource=call 的 reason 应为 raw_candidate: %r" % ok
        bad = D.publishability(
            "pyannote", "ok", trustworthy=True,
            constraint={"backend": "pyannote", "kind": "exact", "value": 2, "countSource": "call"},
            segments=[{"speaker": 2, "start": 0.0, "end": 1.0}], duration=2.0)
        if bad.get("status") != "unverified":
            return "call 但 segments 越界时不应给候选: %r" % bad
        return True

    def t_resolve_count_source():
        """M8：显式 --count-source 优先；直接 CLI --speakers 仍按旧推断视为 call。"""
        import types
        import speaker_diarize as D
        ns = types.SimpleNamespace
        old_env = os.environ.get("XIYOUNG_RESULT_VERIFICATION")
        try:
            os.environ["XIYOUNG_RESULT_VERIFICATION"] = "diarize-v1"
            cases = [
                (ns(speakers=2, count_source="call"), 2, "call"),
                (ns(speakers=2, count_source="config"), 2, "config"),
                (ns(speakers=None, count_source="config_hint"), None, "config_hint"),
                (ns(speakers=None, count_source="auto"), None, "auto"),
                (ns(speakers=2), 2, "call"),
                (ns(speakers=None), 2, "config"),
                (ns(speakers=None), None, "unverified"),
            ]
            for args, num, want in cases:
                got = D.resolve_count_source(args, num)
                if got != want:
                    return "speakers=%r count_source=%r -> %r，应为 %r" % (
                        getattr(args, "speakers", None), getattr(args, "count_source", None), got, want)
            os.environ.pop("XIYOUNG_RESULT_VERIFICATION", None)
            if D.resolve_count_source(ns(speakers=None), 2) != "unverified":
                return "未启用验证协议时配置人数不应标成可核验来源"
            return True
        finally:
            if old_env is None:
                os.environ.pop("XIYOUNG_RESULT_VERIFICATION", None)
            else:
                os.environ["XIYOUNG_RESULT_VERIFICATION"] = old_env

    def t_pyannote_count_source_runs():
        """M8：run_pyannote_backend 使用显式来源；配置人数不能被标成 call。不跑真实模型。"""
        import types
        import numpy as _np
        import speaker_diarize as D

        d = tempfile.mkdtemp(prefix="m8-")
        sr = 16000
        y = _np.zeros(sr * 3, dtype=_np.float32)
        segs = [{"speaker": 0, "start": 0.0, "end": 1.0},
                {"speaker": 1, "start": 1.0, "end": 2.0}]

        def fake_diarize(*a, **kw):
            return ([dict(s) for s in segs], "fake-note")

        env_keys = ["XIYOUNG_RESULT_VERIFICATION", "XIYOUNG_SPEAKER_DIARIZE_SPEAKERS",
                    "XIYOUNG_SPEAKER_DIARIZE_MIN_SPEAKERS", "XIYOUNG_SPEAKER_DIARIZE_MAX_SPEAKERS",
                    "XIYOUNG_SPEAKER_DIARIZE_THRESHOLD", "XIYOUNG_SPEAKER_DIARIZE_THREADS"]
        old_env = {k: os.environ.get(k) for k in env_keys}
        old = (D.to_wav16k, D.P.read_wav, D.diarize_pyannote, D.P.load_speaker_encoder)
        try:
            for k in env_keys:
                os.environ.pop(k, None)
            os.environ["XIYOUNG_RESULT_VERIFICATION"] = "diarize-v1"
            D.to_wav16k = lambda src, outdir: src
            D.P.read_wav = lambda path: (y, sr)
            D.diarize_pyannote = fake_diarize
            D.P.load_speaker_encoder = lambda: None

            def run(tag, **kw):
                out = os.path.join(d, tag)
                os.makedirs(out, exist_ok=True)
                opts = dict(source="fake.wav", outdir=out, speakers=None, count_source=None,
                            min_speakers=None, max_speakers=None, threshold=0.5, aligned=None)
                opts.update(kw)
                D.run_pyannote_backend(types.SimpleNamespace(**opts))
                with open(os.path.join(out, "diarization.json"), encoding="utf-8") as f:
                    return json.load(f)

            p = run("config", speakers=2, count_source="config")
            if p.get("speakerConstraint", {}).get("countSource") != "config":
                return "config 人数被误标为 %r" % p.get("speakerConstraint")
            if p.get("resultStatus", {}).get("status") != "unverified" or p.get("trustworthy") is not False:
                return "config 人数不应给 needs_review: %r" % p.get("resultStatus")
            if p.get("resultStatus", {}).get("reason") == "raw_candidate":
                return "config 人数不应是 raw_candidate"
            if p.get("segments"):
                return "unverified 的 config 人数输出不应保留归属分段"

            p = run("hint", min_speakers=1, max_speakers=3, count_source="config_hint")
            if p.get("speakerConstraint", {}).get("countSource") != "config_hint":
                return "config_hint 来源丢失: %r" % p.get("speakerConstraint")
            if p.get("resultStatus", {}).get("status") != "unverified":
                return "config_hint 应为 unverified: %r" % p.get("resultStatus")

            p = run("auto", count_source="auto")
            if p.get("speakerConstraint", {}).get("countSource") != "auto":
                return "auto 来源丢失: %r" % p.get("speakerConstraint")
            if p.get("resultStatus", {}).get("status") != "unverified":
                return "auto 应为 unverified: %r" % p.get("resultStatus")

            p = run("call", speakers=2, count_source="call")
            if p.get("speakerConstraint", {}).get("countSource") != "call":
                return "call 来源丢失: %r" % p.get("speakerConstraint")
            r = p.get("resultStatus", {})
            if r.get("status") != "needs_review" or r.get("reason") != "raw_candidate" or r.get("trustworthy") is not True:
                return "call + 合法 segments 应保持 needs_review/raw_candidate: %r" % r
            if len(p.get("segments") or []) != 2:
                return "call 候选应保留 segments: %r" % p.get("segments")
            return True
        finally:
            D.to_wav16k, D.P.read_wav, D.diarize_pyannote, D.P.load_speaker_encoder = old
            for k, v in old_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v

    check("默认后端仍是 resemblyzer（老行为不变）", t_default_is_old)
    check("未知后端被拒绝", t_bad_backend_rejected)
    check("pyannote 后端在真实语音上跑通并标 backend", t_pyannote_runs)
    check("重叠区间只列不同匿名候选组且过滤短片段", t_overlap_intervals)
    check("匿名候选组摘要按组聚合且不丢跨度", t_anonymous_tracks)
    check("同簇问答结构冲突只标候选且不改 unverified", t_qa_hints_same_cluster)
    check("非法 aligned JSON 写 qaError 而不抛", t_qa_hints_bad_json)
    check("M7 resemblyzer 显式 speakers 跳过前置判断", t_resemblyzer_speakers_skips_precheck)
    check("M8 publishability：仅 call 人数来源给 needs_review", t_publishability_count_source)
    check("M8 resolve_count_source：显式来源优先且兼容旧推断", t_resolve_count_source)
    check("M8 pyannote：config/config_hint/auto 保持 unverified，call 保持候选", t_pyannote_count_source_runs)

    print()
    if fails:
        print("%d 项失败：" % len(fails))
        for f in fails:
            print("  - " + f)
        return 1
    print("全部通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())

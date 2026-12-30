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

    check("默认后端仍是 resemblyzer（老行为不变）", t_default_is_old)
    check("未知后端被拒绝", t_bad_backend_rejected)
    check("pyannote 后端在真实语音上跑通并标 backend", t_pyannote_runs)
    check("重叠区间只列不同匿名候选组且过滤短片段", t_overlap_intervals)
    check("匿名候选组摘要按组聚合且不丢跨度", t_anonymous_tracks)
    check("同簇问答结构冲突只标候选且不改 unverified", t_qa_hints_same_cluster)
    check("非法 aligned JSON 写 qaError 而不抛", t_qa_hints_bad_json)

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

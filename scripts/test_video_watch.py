#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""video_watch.py 回归测试（B9/B10/B14/B15/B16）。

不调用真实模型/网络：HTTP、生成函数都用 monkeypatch，锁测试用临时目录。
运行：python scripts/test_video_watch.py
"""
import contextlib
import json
import os
import subprocess
import sys
import tempfile
import threading
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "lib"))
import video_watch as V


@contextlib.contextmanager
def env(**kv):
    old = {k: os.environ.get(k) for k in kv}
    try:
        for k, v in kv.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        yield
    finally:
        for k, v in old.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


@contextlib.contextmanager
def attr(obj, name, value):
    old = getattr(obj, name)
    setattr(obj, name, value)
    try:
        yield
    finally:
        setattr(obj, name, old)


def _base_env():
    return {
        "XIYOUNG_MODEL_PROVIDER": None,
        "XIYOUNG_MODEL_HOST": None,
        "XIYOUNG_MODEL_API_KEY": None,
        "XIYOUNG_MODEL_NAME": None,
        "OLLAMA_HOST": None,
        "XIYOUNG_HTTP_USER_AGENT": None,
        "XIYOUNG_VIDEO_ATTEMPTS": None,
        "XIYOUNG_MODEL_GATE_DIR": None,
        "XIYOUNG_YTDLP": None,
        "YTDLP": None,
        "DSH_HOME": None,
    }


# ---------------------------------------------------------------------------
# B4: yt-dlp 查找链（XIYOUNG_YTDLP 优先）
# ---------------------------------------------------------------------------

def test_which_ytdlp_env_priority():
    with tempfile.TemporaryDirectory() as td:
        p1 = os.path.join(td, "x.exe")
        p2 = os.path.join(td, "y.exe")
        p3 = os.path.join(td, "path.exe")
        for p in (p1, p2, p3):
            with open(p, "wb") as f:
                f.write(b"fake")
        with env(**_base_env()):
            with env(XIYOUNG_YTDLP=p1, YTDLP=p2):
                assert V.which_ytdlp() == [p1]
            # XIYOUNG 不存在时，PATH 优先于旧 YTDLP
            with env(XIYOUNG_YTDLP=os.path.join(td, "missing.exe"),
                     YTDLP=p2, DSH_HOME=td):
                with attr(V.shutil, "which",
                          lambda name: p3 if name == "yt-dlp" else None):
                    assert V.which_ytdlp() == [p3]
            # 没 PATH/AppData 时旧 YTDLP 仍可兜底
            with env(XIYOUNG_YTDLP=None, YTDLP=p2, DSH_HOME=td):
                with attr(V.shutil, "which", lambda name: None), \
                        attr(V.glob, "glob", lambda pattern: []):
                    assert V.which_ytdlp() == [p2]


# ---------------------------------------------------------------------------
# B9: openai 的 base 不能被 Ollama 默认 11434 覆盖
# ---------------------------------------------------------------------------

def test_b9_host_provider_aware():
    with env(**_base_env()):
        with env(XIYOUNG_MODEL_PROVIDER="openai",
                 XIYOUNG_MODEL_HOST="http://relay.test:8080",
                 OLLAMA_HOST="http://127.0.0.1:11434"):
            assert V.model_base_url() == "http://relay.test:8080"
            assert V.resolve_base_url(None) == "http://relay.test:8080"
            # 即使误传 Ollama 默认值，openai 也必须忽略
            assert V.resolve_base_url("http://127.0.0.1:11434") == "http://relay.test:8080"
            assert "11434" not in V.resolve_base_url("http://127.0.0.1:11434")

            captured = {}

            def fake_http(url, payload, headers, timeout):
                captured["url"] = url
                return {"choices": [{"message": {"content": "ok"}}]}

            with attr(V, "_http_json", fake_http):
                out = V.generate(host="http://127.0.0.1:11434", model="m",
                                 prompt="p", fmt=None)
            assert out == "ok"
            assert captured["url"] == "http://relay.test:8080/v1/chat/completions", captured
            assert "11434" not in captured["url"]

        with env(XIYOUNG_MODEL_PROVIDER="ollama", XIYOUNG_MODEL_HOST=None,
                 OLLAMA_HOST="http://ollama.lan:11435"):
            assert V.model_base_url() == "http://ollama.lan:11435"
            assert V.resolve_base_url(None) == "http://ollama.lan:11435"
            assert V.resolve_base_url("http://127.0.0.1:11434") == "http://127.0.0.1:11434"

        with env(XIYOUNG_MODEL_PROVIDER="ollama", XIYOUNG_MODEL_HOST=None,
                 OLLAMA_HOST=None):
            assert V.model_base_url() == "http://127.0.0.1:11434"

    # --host 的 CLI 默认值必须是 None，不能再写死 11434
    with open(os.path.join(ROOT, "lib", "video_watch.py"), encoding="utf-8") as f:
        src = f.read()
    assert 'ap.add_argument("--host", default=None' in src


# ---------------------------------------------------------------------------
# B8: provider=dsh 只支持文字，generate() 要给出明确错误（不是「未知后端」）
# ---------------------------------------------------------------------------

def test_b8_dsh_is_text_only():
    with env(**_base_env()):
        with env(XIYOUNG_MODEL_PROVIDER="dsh",
                 XIYOUNG_MODEL_HOST="http://relay.test",
                 XIYOUNG_MODEL_NAME="some-model"):
            called = []

            def fake_http(*a, **kw):
                called.append((a, kw))
                return {}

            with attr(V, "_http_json", fake_http):
                for kwargs in ({"model": "m", "prompt": "p", "fmt": None},
                               {"model": "m", "prompt": "p", "image_b64": "AAAA", "fmt": None}):
                    try:
                        V.generate(**kwargs)
                        raise AssertionError("provider=dsh 不该成功生成")
                    except RuntimeError as e:
                        msg = str(e)
                    assert "DSH" in msg and "文字" in msg, msg
                    assert "ollama" in msg and "openai" in msg, msg
                    assert "未知的模型后端" not in msg, msg
            # 不该发出任何 HTTP 请求
            assert called == [], called


# ---------------------------------------------------------------------------
# B10: POST / GET 都带浏览器 User-Agent，保留 Content-Type / Authorization
# ---------------------------------------------------------------------------

def test_b10_user_agent():
    class FakeResp:
        def __init__(self, body):
            self._body = body

        def read(self):
            return self._body

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    calls = []

    def fake_urlopen(req, timeout=None):
        calls.append(req)
        if "/v1/models" in req.full_url:
            return FakeResp(b'{"data":[{"id":"vision-1"}]}')
        if "/api/tags" in req.full_url:
            return FakeResp(b'{"models":[{"name":"qwen","capabilities":["vision"]}]}')
        return FakeResp(b'{"ok":true}')

    with env(**_base_env()):
        with attr(V.urllib.request, "urlopen", fake_urlopen):
            out = V._http_json(
                "http://relay.test/v1/chat/completions", {"a": 1},
                {"Content-Type": "application/json",
                 "Authorization": "Bearer k"}, 5)
            assert out == {"ok": True}
            req = calls[-1]
            ua = req.get_header("User-agent") or ""
            assert ua.startswith("Mozilla/5.0"), ua
            assert req.get_header("Content-type") == "application/json"
            assert req.get_header("Authorization") == "Bearer k"

            with env(XIYOUNG_MODEL_PROVIDER="openai",
                     XIYOUNG_MODEL_HOST="http://relay.test",
                     XIYOUNG_MODEL_API_KEY="secret"):
                res = V.list_models()
            assert res["ok"] and res["models"][0]["name"] == "vision-1", res
            req = calls[-1]
            assert req.get_method() == "GET"
            assert (req.get_header("User-agent") or "").startswith("Mozilla/5.0")
            assert req.get_header("Authorization") == "Bearer secret"

            with env(XIYOUNG_MODEL_PROVIDER="ollama",
                     XIYOUNG_MODEL_HOST="http://127.0.0.1:11434"):
                res = V.list_models()
            assert res["ok"] and res["models"][0]["vision"] is True, res
            req = calls[-1]
            assert req.full_url.endswith("/api/tags")
            assert (req.get_header("User-agent") or "").startswith("Mozilla/5.0")

        with env(XIYOUNG_HTTP_USER_AGENT="CustomUA/1.0"):
            with attr(V.urllib.request, "urlopen", fake_urlopen):
                V._http_json("http://x.test/", {}, {}, 5)
            assert calls[-1].get_header("User-agent") == "CustomUA/1.0"


# ---------------------------------------------------------------------------
# B14: 推理文本里的 JSON 提取 / 重试预算 / 缺格不算成功
# ---------------------------------------------------------------------------

def test_b14_parse_items():
    one = {"time": "00:00", "scene": "a"}
    two = [{"time": "00:00", "scene": "a"}, {"time": "00:01", "scene": "b"}]
    draft4 = [{"time": "00:0%d" % i, "scene": "draft"} for i in range(4)]
    final1 = [{"time": "00:00", "scene": "final"}]

    assert V.parse_items(json.dumps({"items": two}, ensure_ascii=False)) == two
    assert V.parse_items(json.dumps(two)) == two
    assert V.parse_items(json.dumps(one)) == [one]
    assert V.parse_items(json.dumps({"frames": two})) == two
    # 嵌套包装
    assert V.parse_items(json.dumps({"result": {"items": two}})) == two
    assert V.parse_items(json.dumps({"time": "00:00", "items": two})) == two
    nested = "结果如下：" + json.dumps({"result": {"data": {"frames": two}}})
    assert V.parse_items(nested) == two, V.parse_items(nested)

    # 思考文本 + 杂散花括号 + 草稿示例 + 最终答案
    text = (
        "好的，我先想想 {这不是 JSON}，[也不是]。\n"
        "<think>草稿 {\"items\": [{\"time\":\"99:99\",\"scene\":\"草稿\"}]}</think>\n"
        "最终：{\"items\": " + json.dumps(two) + "}"
    )
    assert V.parse_items(text) == two, V.parse_items(text)

    # 思考草稿里即使有更多格，也不能压过最终答案
    text = "<think>" + json.dumps({"items": draft4}) + "</think>\n" + \
        json.dumps({"items": final1})
    assert V.parse_items(text) == final1, V.parse_items(text)
    text = "Reasoning: " + json.dumps({"items": draft4}) + \
        "\n\nFinal Answer: " + json.dumps({"items": final1})
    assert V.parse_items(text) == final1, V.parse_items(text)
    # 未闭合 <think> 不能把后面的最终答案一起删掉
    text = "<think>草稿 " + json.dumps({"items": draft4}) + "\n" + \
        json.dumps({"items": final1})
    assert V.parse_items(text) == final1, V.parse_items(text)
    text = "<think>草稿 " + json.dumps({"items": draft4}) + \
        "\n最终答案：" + json.dumps({"items": final1})
    assert V.parse_items(text) == final1, V.parse_items(text)
    # 尾部示例不能压过前面的最终答案
    text = json.dumps({"items": two}) + "\n例如：" + json.dumps({"items": draft4})
    assert V.parse_items(text) == two, V.parse_items(text)
    text = json.dumps({"items": two}) + "\n示例：\n```json\n" + \
        json.dumps({"items": draft4}) + "\n```"
    assert V.parse_items(text) == two, V.parse_items(text)
    text = "例如：" + json.dumps({"items": draft4}) + \
        "\n最终答案：" + json.dumps({"items": two})
    assert V.parse_items(text) == two, V.parse_items(text)

    # 代码块包裹
    assert V.parse_items("```json\n" + json.dumps({"items": two}) + "\n```") == two

    # 数组里有坏项：只保留合法 item
    got = V.parse_items(json.dumps({"items": [two[0], {}, {"foo": "bar"}, "x"]}))
    assert got == [two[0]], got

    assert V.parse_items("no json here") == []
    assert V.parse_items('{"foo": 1}') == []
    assert V.parse_items("{broken") == []
    assert V.parse_items(None) == []


def test_b14_attempts_plan():
    assert V.parse_attempts_plan("") == V.DEFAULT_ATTEMPTS_PLAN
    assert V.parse_attempts_plan("bad") == V.DEFAULT_ATTEMPTS_PLAN
    assert V.parse_attempts_plan("3000:0, 4000:0.6") == ((3000, 0.0), (4000, 0.6))
    assert V.parse_attempts_plan("[[500,0],[800,0.5]]") == ((500, 0.0), (800, 0.5))
    assert V.parse_attempts_plan("0:0,4000:0.6") == V.DEFAULT_ATTEMPTS_PLAN
    assert V.parse_attempts_plan("4000:2") == V.DEFAULT_ATTEMPTS_PLAN
    # 默认预算要覆盖推理模型的思考 token
    assert V.DEFAULT_ATTEMPTS_PLAN[0][0] >= 3000
    assert V.DEFAULT_ATTEMPTS_PLAN == ((3000, 0.0), (4000, 0.0), (4000, 0.6), (4000, 0.45))
    with env(XIYOUNG_VIDEO_ATTEMPTS="1234:0, 2345:0.5"):
        assert V.attempts_plan() == ((1234, 0.0), (2345, 0.5))


def test_b14_short_result_not_ok():
    with tempfile.TemporaryDirectory() as td:
        p = os.path.join(td, "sheet.jpg")
        with open(p, "wb") as f:
            # 不缩图时只做 base64，不需要真图
            f.write(b"not-a-real-jpeg")
        m = {
            "frames": [{"time": "00:00"}, {"time": "00:01"},
                       {"time": "00:02"}, {"time": "00:03"}],
            "sheet": 1,
            "range": "00:00-00:03",
        }
        calls = []

        def fake_generate_one(*a, **kw):
            calls.append(kw.get("num_predict"))
            return json.dumps({"items": [{"time": "00:00", "scene": "only one"}]})

        with env(XIYOUNG_VIDEO_ATTEMPTS="100:0,200:0,300:0"):
            with attr(V, "ollama_generate", fake_generate_one), \
                    attr(V.time, "sleep", lambda *_: None):
                e = V.analyze_one_sheet(p, "sheet.jpg", m, None, "m")
        assert e["ok"] is False, e
        assert e["expected"] == 4 and len(e["items"]) == 1, e
        assert e.get("partial") is True, e
        assert e["attempts"] == 3, e  # 少格会重试，但受 plan 限制，不无限
        assert e["raw"] and "only one" in e["raw"]
        assert calls == [100, 200, 300], calls

        full = [{"time": "00:0%d" % i, "scene": "s%d" % i} for i in range(4)]
        calls.clear()

        def fake_generate_full(*a, **kw):
            calls.append(1)
            return json.dumps({"items": full})

        with env(XIYOUNG_VIDEO_ATTEMPTS="100:0,200:0"):
            with attr(V, "ollama_generate", fake_generate_full):
                e2 = V.analyze_one_sheet(p, "sheet.jpg", m, None, "m")
        assert e2["ok"] is True and e2["attempts"] == 1, e2
        assert len(e2["items"]) == 4 and e2["expected"] == 4
        assert e2.get("partial") is False, e2
        assert len(calls) == 1


def test_b14_partial_persisted_with_warning():
    partial_entry = {
        "ok": False, "partial": True, "expected": 4,
        "file": "sheet_001.jpg", "sheet": 1, "range": "00:00-00:03",
        "items": [{"time": "00:00", "scene": "s", "characters": "c",
                   "action": "a", "text": "t"}],
    }
    with tempfile.TemporaryDirectory() as td:
        entries_path = os.path.join(td, "entries.json")
        entries = V.write_entries(entries_path, [partial_entry])
        assert len(entries) == 1 and entries[0].get("partial") is True, entries
        assert entries[0]["scene"] == "s"

        manifest = [{
            "sheet": 1, "file": "sheet_001.jpg", "range": "00:00-00:03",
            "frames": [{"time": "00:00"}, {"time": "00:01"},
                       {"time": "00:02"}, {"time": "00:03"}],
        }]
        with open(os.path.join(td, "sheets_manifest.json"), "w", encoding="utf-8") as f:
            json.dump(manifest, f)

        class Args:
            frames_per_sheet = 4
            model = "m"

        report = V.write_report(
            td, {"title": "T", "uploader": "", "duration": 4},
            [partial_entry], Args(), 1.0)
        txt = open(report, encoding="utf-8").read()
        assert "只识别出 1/4 格" in txt and "部分结果" in txt, txt
        assert "场景：s" in txt


# ---------------------------------------------------------------------------
# B15: summary 不写模型思考草稿
# ---------------------------------------------------------------------------

def test_b15_strip_reasoning():
    assert V.strip_reasoning("普通正文") == "普通正文"
    assert V.strip_reasoning("<think>草稿 {x}</think>\n\n正文摘要") == "正文摘要"
    assert V.strip_reasoning("<thinking>思考</thinking>\n正文") == "正文"
    assert V.strip_reasoning("<think>没闭合的草稿") == ""
    assert V.strip_reasoning("<think>没闭合的草稿\n\n摘要：正文") == "正文"
    assert V.strip_reasoning(
        "<think>草稿\n摘要：仍是草稿\nFinal Answer: 正文") == "正文"
    assert V.strip_reasoning("Reasoning: 我先想想\n\nFinal Answer: 正文答案") == "正文答案"
    assert V.strip_reasoning("思考过程：草稿内容\n\n摘要：最终摘要") == "最终摘要"
    # 正文中出现「思考」不能误删
    s = "这段视频讨论了思考过程的重要性，并给出结论。"
    assert V.strip_reasoning(s) == s


def test_b15_write_summary_strips_think():
    with tempfile.TemporaryDirectory() as td:
        results = [{
            "ok": True, "range": "00:00-00:04",
            "items": [{"time": "00:00", "scene": "s", "characters": "c",
                       "action": "a", "text": "t"}],
        }]

        def fake_generate(*a, **kw):
            return "<think>这是草稿，不该进 summary</think>\n\n这是最终摘要。"

        with attr(V, "ollama_generate", fake_generate):
            p = V.write_summary(td, results, None, "m", video_meta={"title": "T"})
        assert p and os.path.exists(p)
        txt = open(p, encoding="utf-8").read()
        assert "这是最终摘要。" in txt
        assert "这是草稿" not in txt and "<think>" not in txt

    # OpenAI 路线的 content 里带 <think> 也要 strip
    with env(**_base_env()):
        with env(XIYOUNG_MODEL_PROVIDER="openai",
                 XIYOUNG_MODEL_HOST="http://relay.test"):
            def fake_http(*a, **kw):
                return {"choices": [{"message": {
                    "content": "<think>draft</think>\nfinal"}}]}
            with attr(V, "_http_json", fake_http):
                assert V.generate(model="m", prompt="p", fmt=None) == "final"


# ---------------------------------------------------------------------------
# B16: 锁文件按 PID 判存活；死 PID 立即清，活 PID 保留，损坏回退 TTL
# ---------------------------------------------------------------------------

def _dead_pid():
    p = subprocess.Popen([sys.executable, "-c", "pass"])
    p.wait()
    return p.pid


def test_b16_gate_dead_pid_cleared():
    dead = _dead_pid()
    assert V._pid_alive(dead) is False
    assert V._pid_alive(os.getpid()) is True
    with tempfile.TemporaryDirectory() as td:
        with env(XIYOUNG_MODEL_GATE_DIR=td):
            with attr(V, "_GATE_DIR", None):
                slot = os.path.join(td, "slot-0")
                with open(slot, "w", encoding="ascii") as f:
                    f.write("%d-1234-deadbeef" % dead)
                t0 = time.time()
                with V.ModelGate(limit=1, timeout=2.0) as g:
                    assert g.path == slot, g.path
                    assert V._read_lock_pid(slot) == os.getpid()
                    assert g.token and g.token in g.content
                assert time.time() - t0 < 1.5
                assert not os.path.exists(slot)


def test_b16_gate_pid_overflow():
    assert V._pid_alive(10 ** 20) is False
    assert V._pid_alive(-1) is False
    assert V._parse_lock_pid("999999999999999999999-1-token") is None
    assert V._parse_lock_pid("") is None


def test_b16_gate_alive_pid_kept():
    with tempfile.TemporaryDirectory() as td:
        with env(XIYOUNG_MODEL_GATE_DIR=td):
            with attr(V, "_GATE_DIR", None):
                slot = os.path.join(td, "slot-0")
                with open(slot, "w", encoding="ascii") as f:
                    f.write("%d-999" % os.getpid())
                old = time.time() - 10000
                os.utime(slot, (old, old))  # 超过 600s TTL，活 PID 也不能删
                t0 = time.time()
                with V.ModelGate(limit=1, timeout=0.5) as g:
                    assert g.path is None, g.path
                assert time.time() - t0 >= 0.4
                assert os.path.exists(slot)
                assert V._read_lock_pid(slot) == os.getpid()


def test_b16_gate_exit_does_not_delete_replaced_lock():
    with tempfile.TemporaryDirectory() as td:
        with env(XIYOUNG_MODEL_GATE_DIR=td):
            with attr(V, "_GATE_DIR", None):
                slot = os.path.join(td, "slot-0")
                with V.ModelGate(limit=1, timeout=1.0) as g:
                    assert g.path == slot
                    raw = V._read_lock_raw(slot)
                    assert raw == g.content
                    parts = raw.split("-")
                    assert len(parts) >= 3 and parts[2] == g.token, raw
                    # 模拟另一个进程把锁替换成自己的活锁
                    with open(slot, "w", encoding="ascii") as f:
                        f.write("%d-1-othertoken" % os.getpid())
                # 退出不能删掉别人的锁
                assert os.path.exists(slot)
                assert V._read_lock_raw(slot) == "%d-1-othertoken" % os.getpid()


def test_b16_clear_stale_lock_race_restores_new_lock():
    with tempfile.TemporaryDirectory() as td:
        slot = os.path.join(td, "slot-0")
        with open(slot, "w", encoding="ascii") as f:
            f.write("%d-1-oldtoken" % _dead_pid())
        old = time.time() - 1000
        os.utime(slot, (old, old))
        real_replace = V.os.replace
        calls = {"n": 0}

        def racing_replace(src, dst):
            calls["n"] += 1
            if calls["n"] == 1 and src == slot:
                # 模拟检查后、rename 前，另一个进程换成了新的活锁
                with open(slot, "w", encoding="ascii") as f:
                    f.write("%d-2-newtoken" % os.getpid())
            return real_replace(src, dst)

        with attr(V.os, "replace", racing_replace):
            removed = V._clear_stale_lock(slot)
        assert removed is False, removed
        assert os.path.exists(slot)
        assert V._read_lock_raw(slot) == "%d-2-newtoken" % os.getpid()


def test_b16_gate_corrupt_falls_back_to_ttl():
    with tempfile.TemporaryDirectory() as td:
        with env(XIYOUNG_MODEL_GATE_DIR=td):
            with attr(V, "_GATE_DIR", None):
                slot = os.path.join(td, "slot-0")
                with open(slot, "w", encoding="ascii") as f:
                    f.write("garbage")
                # 新锁（损坏文件）按 TTL 保留
                with V.ModelGate(limit=1, timeout=0.4) as g:
                    assert g.path is None
                assert os.path.exists(slot)
                # 超过 TTL 的损坏文件可清
                old = time.time() - 1000
                os.utime(slot, (old, old))
                with V.ModelGate(limit=1, timeout=0.5) as g:
                    assert g.path == slot
                    assert V._read_lock_pid(slot) == os.getpid()
                assert not os.path.exists(slot)
                # 空文件同样按 TTL 兜底
                with open(slot, "w", encoding="ascii") as f:
                    f.write("")
                os.utime(slot, (old, old))
                with V.ModelGate(limit=1, timeout=0.5) as g2:
                    assert g2.path == slot


def test_b16_gate_concurrent_threads_serialized():
    with tempfile.TemporaryDirectory() as td:
        with env(XIYOUNG_MODEL_GATE_DIR=td):
            with attr(V, "_GATE_DIR", None):
                order = []
                started = threading.Event()

                def worker(name, hold, signal=None):
                    with V.ModelGate(limit=1, timeout=2.0) as g:
                        assert g.path is not None, name
                        order.append((name, "in"))
                        if signal is not None:
                            signal.set()
                        time.sleep(hold)
                        order.append((name, "out"))

                t1 = threading.Thread(target=worker, args=("a", 0.3, started))
                t2 = threading.Thread(target=worker, args=("b", 0.1, None))
                t1.start()
                assert started.wait(1.0)
                t2.start()
                t1.join()
                t2.join()
                assert [x[1] for x in order] == ["in", "out", "in", "out"], order


def main():
    tests = [
        test_which_ytdlp_env_priority,
        test_b9_host_provider_aware,
        test_b8_dsh_is_text_only,
        test_b10_user_agent,
        test_b14_parse_items,
        test_b14_attempts_plan,
        test_b14_short_result_not_ok,
        test_b14_partial_persisted_with_warning,
        test_b15_strip_reasoning,
        test_b15_write_summary_strips_think,
        test_b16_gate_dead_pid_cleared,
        test_b16_gate_pid_overflow,
        test_b16_gate_alive_pid_kept,
        test_b16_gate_exit_does_not_delete_replaced_lock,
        test_b16_clear_stale_lock_race_restores_new_lock,
        test_b16_gate_corrupt_falls_back_to_ttl,
        test_b16_gate_concurrent_threads_serialized,
    ]
    failed = 0
    for t in tests:
        try:
            t()
            print("PASS %s" % t.__name__)
        except Exception as e:
            failed += 1
            print("FAIL %s: %r" % (t.__name__, e))
    print("\n%d/%d passed" % (len(tests) - failed, len(tests)))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())

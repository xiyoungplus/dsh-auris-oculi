#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""安装门槛回归（B1）：pip 权限失败自动回退 --user。

不实际执行 pip：用假 subprocess.Popen 驱动 install_deps 的真实代码路径，
断言「首次失败且命中权限特征 → 第二次带 --user」以及成功/普通失败/超时路径不变。

用法（任选其一）：
    python scripts/test_install_deps.py
    PYTHONPATH=lib python scripts/test_install_deps.py
"""
import io
import importlib.util
import os
import shutil
import subprocess
import sys
import tempfile
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)

# 直接按文件加载 config.py，不触发 auris/__init__.py 的核心依赖检查
# （那条检查要求 numpy/librosa 等已安装；本测试只验证安装回退逻辑，
#  应当只用标准库就能跑，bundled python 也行）。
_spec = importlib.util.spec_from_file_location(
    "auris_config_under_test", os.path.join(ROOT, "lib", "auris", "config.py"))
C = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(C)

failures = []


def check(name, fn):
    try:
        r = fn()
        if r is True:
            print("  OK   " + name)
            return
        if r is False:
            failures.append(name)
            print("  FAIL " + name)
            return
        failures.append(name)
        print("  FAIL " + name + " → " + str(r))
    except Exception as e:
        failures.append(name)
        print("  FAIL " + name + " → " + type(e).__name__ + ": " + str(e)[:120])


class FakeProc:
    def __init__(self, code, lines, timeout=False, stdout=None):
        self.returncode = code
        self._lines = list(lines)
        self.stdout = stdout if stdout is not None else io.StringIO(
            "\n".join(self._lines) + ("\n" if self._lines else ""))
        self._timeout = timeout
        self.killed = False

    def wait(self, timeout=None):
        if self._timeout:
            raise subprocess.TimeoutExpired(cmd="pip", timeout=timeout)
        return self.returncode

    def kill(self):
        self.killed = True
        release = getattr(self.stdout, "release", None)
        if callable(release):
            release()


class BlockingStdout:
    """模拟 pip 卡住、stdout 一直不 EOF：读线程阻塞在 __next__。

    旧实现先在主线程把 stdout 读到 EOF 才 proc.wait(timeout)，
    这种进程会让 timeout 永远不生效。
    """

    def __init__(self):
        self._event = threading.Event()
        self.closed = False

    def __iter__(self):
        return self

    def __next__(self):
        self._event.wait(10)
        raise StopIteration

    def release(self):
        self.closed = True
        self._event.set()


def run_with_fakes(procs, pkgs=("demo-pkg",)):
    """用假 Popen 跑一次 install_deps，返回 (ok, msg, cmds, emitted, procs)。"""
    cmds = []
    emitted = []
    queue = list(procs)
    real_popen = subprocess.Popen

    def fake_popen(cmd, **kwargs):
        cmds.append(list(cmd))
        if not queue:
            raise AssertionError("install_deps 调用了比预期更多的 pip")
        return queue.pop(0)

    subprocess.Popen = fake_popen
    try:
        ok, msg = C.install_deps(pkgs=list(pkgs), on_line=emitted.append, timeout=5)
    finally:
        subprocess.Popen = real_popen
    return ok, msg, cmds, emitted, queue


def t_permission_markers():
    true_cases = [
        "ERROR: Could not install packages due to an OSError: [Errno 13] Permission denied: 'C:\\\\Program Files\\\\Python'",
        "ERROR: Could not install packages due to an OSError: [WinError 5] Access is denied: 'C:\\\\x'",
        "error: [WinError 5] 拒绝访问。: 'C:\\\\x'",
        "PermissionError: [Errno 13] Permission denied: '/usr/lib/python3'",
        "OSError: [Errno 30] Read-only file system: '/x'",
        "ERROR: Operation not permitted: '/x'",
    ]
    false_cases = [
        None,
        "",
        "ERROR: No matching distribution found for demo-pkg",
        "ERROR: Could not find a version that satisfies the requirement demo-pkg",
        "ReadTimeoutError: HTTPSConnectionPool(host='pypi.org')",
        "ModuleNotFoundError: No module named 'pip'",
    ]
    bad = [c for c in true_cases if not C.is_permission_error(c)]
    if bad:
        return "漏判权限错误：%r" % bad
    wrong = [c for c in false_cases if C.is_permission_error(c)]
    if wrong:
        return "误判成权限错误：%r" % wrong
    return True


def t_success_path_unchanged():
    ok, msg, cmds, emitted, _ = run_with_fakes([
        FakeProc(0, ["Collecting demo-pkg", "Successfully installed demo-pkg"]),
    ])
    if not ok:
        return "成功路径返回失败：%s" % msg
    if len(cmds) != 1:
        return "成功路径调用了 %d 次 pip（应为 1）" % len(cmds)
    if "--user" in cmds[0]:
        return "成功路径不应带 --user：%r" % cmds[0]
    if cmds[0][:5] != [sys.executable, "-m", "pip", "install", "--no-cache-dir"]:
        return "命令变了：%r" % cmds[0]
    if "demo-pkg" not in cmds[0]:
        return "命令里没有包名：%r" % cmds[0]
    if "装好了" not in msg or "demo-pkg" not in msg:
        return "成功文案不对：%r" % msg
    if "Successfully installed demo-pkg" not in emitted:
        return "on_line 没收到输出：%r" % emitted
    return True


def t_non_permission_failure_no_retry():
    ok, msg, cmds, _, _ = run_with_fakes([
        FakeProc(1, ["ERROR: No matching distribution found for demo-pkg"]),
    ])
    if ok:
        return "失败路径返回成功"
    if len(cmds) != 1:
        return "非权限失败也重试了（%d 次）" % len(cmds)
    if "--user" in cmds[0]:
        return "非权限失败不应带 --user"
    if "安装失败" not in msg or "No matching distribution" not in msg:
        return "失败文案没带输出尾部：%r" % msg
    return True


def t_permission_failure_retries_user():
    ok, msg, cmds, emitted, queue = run_with_fakes([
        FakeProc(1, [
            "ERROR: Could not install packages due to an OSError: [Errno 13] Permission denied: 'C:\\\\Program Files'",
            "Consider using the `--user` option or check the permissions.",
        ]),
        FakeProc(0, ["Successfully installed demo-pkg"]),
    ])
    if not ok:
        return "回退 --user 后成功，却返回失败：%s" % msg
    if len(cmds) != 2:
        return "期望 2 次 pip（全局失败 + --user 重试），实际 %d 次" % len(cmds)
    if "--user" in cmds[0]:
        return "首次不应带 --user（默认路径不能变）：%r" % cmds[0]
    if "--user" not in cmds[1]:
        return "重试没带 --user：%r" % cmds[1]
    if "--no-cache-dir" not in cmds[1] or "demo-pkg" not in cmds[1]:
        return "--user 重试丢了 --no-cache-dir 或包名：%r" % cmds[1]
    if "--user" not in msg:
        return "返回信息没说用了 --user：%r" % msg
    if "装好了" not in msg:
        return "返回信息不像成功：%r" % msg
    if not any("权限不足" in line for line in emitted):
        return "on_line 没收到回退提示：%r" % emitted
    if "Successfully installed demo-pkg" not in emitted:
        return "on_line 没收到重试输出：%r" % emitted
    if queue:
        return "还有假进程没用完"
    return True


def t_permission_failure_twice():
    ok, msg, cmds, _, _ = run_with_fakes([
        FakeProc(1, ["ERROR: [WinError 5] Access is denied: 'C:\\\\x'"]),
        FakeProc(1, ["ERROR: [WinError 5] Access is denied: 'C:\\\\y'"]),
    ])
    if ok:
        return "两次都失败却返回成功"
    if len(cmds) != 2:
        return "期望只重试一次，实际 %d 次" % len(cmds)
    if "已尝试 --user" not in msg:
        return "最终失败没说明已尝试 --user：%r" % msg
    if "退出码 1" not in msg:
        return "最终失败没带退出码：%r" % msg
    if "首次失败摘要" not in msg or "Access is denied" not in msg:
        return "最终失败丢了首次失败摘要：%r" % msg
    if "--user 重试摘要" not in msg:
        return "最终失败没有 --user 重试摘要：%r" % msg
    return True


def t_timeout_no_retry():
    proc = FakeProc(0, [], timeout=True)
    ok, msg, cmds, _, _ = run_with_fakes([proc])
    if ok:
        return "超时却返回成功"
    if len(cmds) != 1:
        return "超时后又重试了（%d 次）" % len(cmds)
    if "安装超时" not in msg:
        return "超时文案不对：%r" % msg
    if not proc.killed:
        return "超时后没 kill 子进程"
    return True


def t_timeout_while_stdout_open():
    """复核补修：stdout 不 EOF（pip 卡住）时 timeout 仍必须生效。"""
    out = BlockingStdout()
    proc = FakeProc(0, [], timeout=True, stdout=out)
    ok, msg, cmds, _, _ = run_with_fakes([proc])
    if ok:
        return "stdout 阻塞时超时却返回成功"
    if len(cmds) != 1:
        return "超时后又重试了（%d 次）" % len(cmds)
    if "安装超时" not in msg:
        return "stdout 阻塞时超时文案不对：%r" % msg
    if not proc.killed:
        return "stdout 阻塞时超时后没 kill 子进程"
    if not out.closed:
        return "kill 后没释放 stdout 读取线程"
    return True


def t_sensevoice_dirs_include_toolbox_home():
    """B4：Python 侧模型查找也要包含 TOOLBOX_HOME（xiyoungtools）候选。

    需要 numpy 等核心依赖才能导入 auris 包；没有依赖时跳过（不算失败）。
    """
    lib = os.path.join(ROOT, "lib")
    if lib not in sys.path:
        sys.path.insert(0, lib)
    try:
        import auris.transcription as T
    except BaseException as e:  # 缺 numpy 时 auris/__init__ 会 SystemExit
        print("  SKIP 模型目录候选（缺核心依赖：%s）" % type(e).__name__)
        return True
    home = os.path.expanduser("~")
    dsh = os.environ.get("DSH_HOME") or os.path.join(home, ".dsh")
    want = os.path.normcase(os.path.normpath(
        os.path.join(dsh, "xiyoungtools", "speech-to-text", "sensevoice", "models", "sensevoice-onnx")))
    got_dirs = [os.path.normcase(os.path.normpath(d)) for d in T.SENSEVOICE_DIRS]
    if want not in got_dirs:
        return "SENSEVOICE_DIRS 缺 xiyoungtools 候选：%r" % (T.SENSEVOICE_DIRS,)
    legacy = os.path.normcase(os.path.normpath(
        os.path.join(home, ".dsh", "speech-to-text", "sensevoice", "models", "sensevoice-onnx")))
    if legacy not in got_dirs:
        return "SENSEVOICE_DIRS 缺 legacy ~/.dsh 候选：%r" % (T.SENSEVOICE_DIRS,)
    # XIYOUNG_SENSEVOICE_DIR 仍最优先
    tmp = tempfile.mkdtemp(prefix="sv-")
    try:
        open(os.path.join(tmp, "model.int8.onnx"), "wb").close()
        open(os.path.join(tmp, "tokens.txt"), "wb").close()
        saved = os.environ.get("XIYOUNG_SENSEVOICE_DIR")
        os.environ["XIYOUNG_SENSEVOICE_DIR"] = tmp
        try:
            found = T.find_sensevoice_model()
        finally:
            if saved is None:
                os.environ.pop("XIYOUNG_SENSEVOICE_DIR", None)
            else:
                os.environ["XIYOUNG_SENSEVOICE_DIR"] = saved
        if not found:
            return "find_sensevoice_model 没找到 XIYOUNG_SENSEVOICE_DIR 里的模型"
        if os.path.normcase(os.path.normpath(found[0])) != os.path.normcase(
                os.path.normpath(os.path.join(tmp, "model.int8.onnx"))):
            return "XIYOUNG_SENSEVOICE_DIR 没排在最前：%r" % (found,)
        return True
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


print("=" * 60)
print("B1 pip 权限失败回退 --user")
print("=" * 60)
check("权限错误识别（Windows/POSIX 特征）", t_permission_markers)
check("成功路径不变（1 次、无 --user、回调正常）", t_success_path_unchanged)
check("非权限失败不重试", t_non_permission_failure_no_retry)
check("权限失败自动重试 --user 并成功", t_permission_failure_retries_user)
check("权限失败重试仍失败（只重试一次）", t_permission_failure_twice)
check("超时不重试且 kill 子进程", t_timeout_no_retry)
check("stdout 不 EOF 时超时仍生效", t_timeout_while_stdout_open)
check("B4 SenseVoice 候选含 TOOLBOX_HOME 且环境变量优先", t_sensevoice_dirs_include_toolbox_home)

print()
if failures:
    print("%d 项失败：" % len(failures))
    for f in failures:
        print("  - " + f)
    sys.exit(1)
print("全部通过")
sys.exit(0)

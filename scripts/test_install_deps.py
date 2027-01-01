#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""安装门槛回归：pip 权限失败回退 --user + 国内镜像多源回退。

不实际执行 pip、不触网：用假 subprocess.Popen 驱动 install_deps 的真实代码
路径，断言：
  - 默认源顺序（腾讯 → 阿里 → 中科大 → 清华 → 官方 PyPI）；
  - 镜像网络失败自动换下一个源，官方兜底；
  - 权限失败先在同一个源上重试 --user；
  - 网络/找不到版本才换源，编译失败等不换源；
  - 全部失败时同时保留首次和最后失败摘要；
  - env XIYOUNG_PIP_INDEX_URL / PIP_INDEX_URL 的优先级；
  - 读线程超时仍然生效。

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

# 本测试不依赖宿主环境里有没有配 pip 镜像：每次跑 install_deps 前都清掉。
ENV_KEYS = ("XIYOUNG_PIP_INDEX_URL", "PIP_INDEX_URL")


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


def run_with_fakes(procs, pkgs=("demo-pkg",), env=None, timeout=5):
    """用假 Popen 跑一次 install_deps，返回 (ok, msg, cmds, emitted, procs)。

    env 用来临时设置 XIYOUNG_PIP_INDEX_URL / PIP_INDEX_URL（其余键清空），
    跑完恢复原值，避免测试受宿主环境污染或污染宿主环境。
    """
    cmds = []
    emitted = []
    queue = list(procs)
    real_popen = subprocess.Popen
    saved = {k: os.environ.get(k) for k in ENV_KEYS}

    def fake_popen(cmd, **kwargs):
        cmds.append(list(cmd))
        if not queue:
            raise AssertionError("install_deps 调用了比预期更多的 pip")
        return queue.pop(0)

    for k in ENV_KEYS:
        os.environ.pop(k, None)
    for k, v in (env or {}).items():
        os.environ[k] = v
    subprocess.Popen = fake_popen
    try:
        ok, msg = C.install_deps(pkgs=list(pkgs), on_line=emitted.append, timeout=timeout)
    finally:
        subprocess.Popen = real_popen
        for k, v in saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
    return ok, msg, cmds, emitted, queue


def sources_with(env=None):
    """在清空/临时设置环境变量后调用 pip_index_sources()，跑完恢复。"""
    saved = {k: os.environ.get(k) for k in ENV_KEYS}
    try:
        for k in ENV_KEYS:
            os.environ.pop(k, None)
        for k, v in (env or {}).items():
            os.environ[k] = v
        return C.pip_index_sources()
    finally:
        for k, v in saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


def index_of(cmd):
    """取命令行里的 --index-url 值，没有返回 None。"""
    return cmd[cmd.index("--index-url") + 1] if "--index-url" in cmd else None


def sources_in(cmds):
    return [index_of(c) for c in cmds]


def t_mirror_list_order():
    want = [
        "https://mirrors.cloud.tencent.com/pypi/simple/",
        "https://mirrors.aliyun.com/pypi/simple/",
        "https://pypi.mirrors.ustc.edu.cn/simple/",
        "https://pypi.tuna.tsinghua.edu.cn/simple/",
    ]
    if list(C.PIP_MIRRORS) != want:
        return "PIP_MIRRORS 顺序不对：%r" % (C.PIP_MIRRORS,)
    if C.OFFICIAL_PYPI_INDEX != "https://pypi.org/simple":
        return "官方兜底地址不对：%r" % (C.OFFICIAL_PYPI_INDEX,)
    if any(not u.startswith("https://") for u in C.PIP_MIRRORS):
        return "镜像里混进了非 HTTPS 地址：%r" % (C.PIP_MIRRORS,)
    if C.PIP_TIMEOUT != 20 or C.PIP_RETRIES != 1:
        return "快速失败参数变了：%r/%r" % (C.PIP_TIMEOUT, C.PIP_RETRIES)
    return True


def t_default_source_order():
    got = sources_with()
    want = list(C.PIP_MIRRORS) + [C.OFFICIAL_PYPI_INDEX]
    if got != want:
        return "默认源顺序不对：%r" % (got,)
    if got[-1] != C.OFFICIAL_PYPI_INDEX:
        return "官方 PyPI 不在最后：%r" % (got,)
    return True


def t_network_markers():
    true_cases = [
        "ERROR: Could not find a version that satisfies the requirement demo-pkg (from versions: none)",
        "ERROR: No matching distribution found for demo-pkg",
        "ReadTimeoutError: HTTPSConnectionPool(host='pypi.org', port=443): Read timed out. (read timeout=15)",
        "ConnectTimeoutError: Connection to pypi.org timed out. (connect timeout=15)",
        "requests.exceptions.ProxyError: HTTPSConnectionPool(host='pypi.org', port=443)",
        "ConnectionResetError: [Errno 104] Connection reset by peer",
        "NewConnectionError: Failed to establish a new connection: [Errno 111] Connection refused",
        "SSLError: [SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed: self-signed certificate",
        "socket.gaierror: [Errno -3] Temporary failure in name resolution",
        "urllib3.exceptions.NameResolutionError: Failed to resolve 'pypi.org'",
        "ERROR: HTTP error 403: Forbidden",
        "ERROR: 429 Too Many Requests",
        "WARNING: Retrying (Retry(total=1)) after connection broken by 'ProxyError(...)': /simple/demo/",
        "ERROR: Could not install packages due to an EnvironmentError: HTTPSConnectionPool ... Max retries exceeded",
        "ERROR: Could not fetch URL https://mirrors.aliyun.com/pypi/simple/demo/: connection error",
    ]
    false_cases = [
        None,
        "",
        # 权限类：绝不能算网络错误（否则会一直换源，不走 --user）。
        "ERROR: Could not install packages due to an OSError: [Errno 13] Permission denied: 'C:\\\\Program Files\\\\Python'",
        "ERROR: [WinError 5] Access is denied: 'C:\\\\x'",
        "error: [WinError 5] 拒绝访问。: 'C:\\\\x'",
        "OSError: [Errno 30] Read-only file system: '/x'",
        "ERROR: Operation not permitted: '/x'",
        # 其他失败：换源也没用，不该算网络错误。
        "ERROR: Failed building wheel for demo-pkg",
        "error: command 'gcc' failed with exit status 1",
        "ModuleNotFoundError: No module named 'pip'",
        "ERROR: No space left on device",
        # 别用裸 "ssl"/"dns" 做特征：包名里会误伤。
        "Collecting pyopenssl",
        "Collecting dnspython",
    ]
    bad = [c for c in true_cases if not C.is_network_error(c)]
    if bad:
        return "漏判网络错误：%r" % bad
    wrong = [c for c in false_cases if C.is_network_error(c)]
    if wrong:
        return "误判成网络错误：%r" % wrong
    # 同一段权限输出不能既算权限又算网络。
    perm = "ERROR: [WinError 5] Access is denied: 'C:\\\\x'"
    if C.is_network_error(perm):
        return "权限错误被当成网络错误：%r" % perm
    return True


def t_success_first_mirror():
    ok, msg, cmds, emitted, _ = run_with_fakes([
        FakeProc(0, ["Collecting demo-pkg", "Successfully installed demo-pkg"]),
    ])
    if not ok:
        return "成功路径返回失败：%s" % msg
    if len(cmds) != 1:
        return "成功路径调用了 %d 次 pip（应为 1）" % len(cmds)
    cmd = cmds[0]
    if cmd[:5] != [sys.executable, "-m", "pip", "install", "--no-cache-dir"]:
        return "命令前缀变了：%r" % cmd
    if "--user" in cmd:
        return "成功路径不应带 --user：%r" % cmd
    if index_of(cmd) != C.PIP_MIRRORS[0]:
        return "首个源不是腾讯镜像：%r" % index_of(cmd)
    if "--timeout" not in cmd or cmd[cmd.index("--timeout") + 1] != "20":
        return "缺 --timeout 20：%r" % cmd
    if "--retries" not in cmd or cmd[cmd.index("--retries") + 1] != "1":
        return "缺 --retries 1：%r" % cmd
    if "--trusted-host" in cmd:
        return "HTTPS 源不应带 --trusted-host：%r" % cmd
    if "demo-pkg" not in cmd:
        return "命令里没有包名：%r" % cmd
    if ("装好了" not in msg or "demo-pkg" not in msg
            or "腾讯" not in msg or C.PIP_MIRRORS[0] not in msg):
        return "成功文案没写明实际用的源：%r" % msg
    if "Successfully installed demo-pkg" not in emitted:
        return "on_line 没收到输出：%r" % emitted
    return True


def t_mirror_failure_falls_back():
    ok, msg, cmds, emitted, queue = run_with_fakes([
        FakeProc(1, [
            "WARNING: Retrying (Retry(total=1)) after connection broken by 'ReadTimeoutError(...)': /simple/demo-pkg/",
            "ERROR: Could not find a version that satisfies the requirement demo-pkg (from versions: none)",
            "ERROR: No matching distribution found for demo-pkg",
        ]),
        FakeProc(0, ["Successfully installed demo-pkg"]),
    ])
    if not ok:
        return "第二个源成功却返回失败：%s" % msg
    if len(cmds) != 2:
        return "期望 2 次 pip（腾讯失败 + 阿里成功），实际 %d 次" % len(cmds)
    if sources_in(cmds) != [C.PIP_MIRRORS[0], C.PIP_MIRRORS[1]]:
        return "回退顺序不对：%r" % (sources_in(cmds),)
    if "--user" in cmds[0] or "--user" in cmds[1]:
        return "网络失败不应走 --user：%r" % cmds
    if "阿里" not in msg or C.PIP_MIRRORS[1] not in msg:
        return "成功文案没写实际用的源：%r" % msg
    if not any("换下一个源" in line for line in emitted):
        return "on_line 没收到换源提示：%r" % emitted
    if queue:
        return "还有假进程没用完"
    return True


def t_official_fallback_succeeds():
    procs = [FakeProc(1, ["ERROR: No matching distribution found for demo-pkg (mirror %d)" % i])
             for i in range(len(C.PIP_MIRRORS))]
    procs.append(FakeProc(0, ["Successfully installed demo-pkg"]))
    ok, msg, cmds, emitted, queue = run_with_fakes(procs)
    if not ok:
        return "官方兜底成功却返回失败：%s" % msg
    want = list(C.PIP_MIRRORS) + [C.OFFICIAL_PYPI_INDEX]
    if sources_in(cmds) != want:
        return "没按镜像→官方顺序尝试：%r" % (sources_in(cmds),)
    if "官方 PyPI" not in msg or C.OFFICIAL_PYPI_INDEX not in msg:
        return "成功文案没写明官方源：%r" % msg
    if queue:
        return "还有假进程没用完"
    return True


def t_permission_failure_retries_user_same_source():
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
    if sources_in(cmds) != [C.PIP_MIRRORS[0], C.PIP_MIRRORS[0]]:
        return "权限重试没留在同一个源：%r" % (sources_in(cmds),)
    if "--no-cache-dir" not in cmds[1] or "demo-pkg" not in cmds[1]:
        return "--user 重试丢了 --no-cache-dir 或包名：%r" % cmds[1]
    if "--user" not in msg or "装好了" not in msg:
        return "返回信息没说用了 --user：%r" % msg
    if "腾讯" not in msg:
        return "返回信息没写源：%r" % msg
    if not any("权限不足" in line for line in emitted):
        return "on_line 没收到回退提示：%r" % emitted
    if "Successfully installed demo-pkg" not in emitted:
        return "on_line 没收到重试输出：%r" % emitted
    if queue:
        return "还有假进程没用完"
    return True


def t_permission_failure_twice():
    ok, msg, cmds, _, queue = run_with_fakes([
        FakeProc(1, ["ERROR: [WinError 5] Access is denied: 'C:\\\\x'"]),
        FakeProc(1, ["ERROR: [WinError 5] Access is denied: 'C:\\\\y'"]),
    ])
    if ok:
        return "两次都失败却返回成功"
    if len(cmds) != 2:
        return "期望只重试一次（同源 --user），实际 %d 次" % len(cmds)
    if sources_in(cmds) != [C.PIP_MIRRORS[0], C.PIP_MIRRORS[0]]:
        return "权限两次失败不应换源：%r" % (sources_in(cmds),)
    if "已尝试 --user" not in msg:
        return "最终失败没说明已尝试 --user：%r" % msg
    if "退出码 1" not in msg:
        return "最终失败没带退出码：%r" % msg
    if "首次失败摘要" not in msg or "Access is denied" not in msg:
        return "最终失败丢了首次失败摘要：%r" % msg
    if "--user 重试摘要" not in msg:
        return "最终失败没有 --user 重试摘要：%r" % msg
    if queue:
        return "还有假进程没用完"
    return True


def t_permission_then_user_network_switches_source():
    ok, msg, cmds, emitted, queue = run_with_fakes([
        FakeProc(1, ["ERROR: [WinError 5] Access is denied: 'C:\\\\x'"]),
        FakeProc(1, ["ERROR: No matching distribution found for demo-pkg"]),
        FakeProc(0, ["Successfully installed demo-pkg"]),
    ])
    if not ok:
        return "换源后成功却返回失败：%s" % msg
    if len(cmds) != 3:
        return "期望 3 次 pip（腾讯 → 腾讯 --user → 阿里），实际 %d 次" % len(cmds)
    if sources_in(cmds) != [C.PIP_MIRRORS[0], C.PIP_MIRRORS[0], C.PIP_MIRRORS[1]]:
        return "换源顺序不对：%r" % (sources_in(cmds),)
    if "--user" not in cmds[1] or "--user" in cmds[2]:
        return "--user 只应出现在同源重试上：%r" % cmds
    if "阿里" not in msg:
        return "成功文案没写最终用的源：%r" % msg
    if not any("换下一个源" in line for line in emitted):
        return "on_line 没收到换源提示：%r" % emitted
    if queue:
        return "还有假进程没用完"
    return True


def t_unknown_failure_no_source_switch():
    ok, msg, cmds, _, queue = run_with_fakes([
        FakeProc(1, ["ERROR: Failed building wheel for demo-pkg",
                     "error: command 'gcc' failed with exit status 1"]),
    ])
    if ok:
        return "失败路径返回成功"
    if len(cmds) != 1:
        return "非权限/非网络失败也换源了（%d 次）" % len(cmds)
    if "--user" in cmds[0]:
        return "非权限失败不应带 --user"
    if "安装失败" not in msg or "Failed building wheel" not in msg:
        return "失败文案没带输出尾部：%r" % msg
    if "腾讯" not in msg:
        return "失败文案没写源：%r" % msg
    if queue:
        return "还有假进程没用完"
    return True


def t_all_sources_fail_message():
    msgs = [
        "ERROR: Read timed out（first-source-marker）",
        "ERROR: HTTP error 403: Forbidden（second-source-marker）",
        "ERROR: No matching distribution found for demo-pkg（third-source-marker）",
        "ERROR: 429 Too Many Requests（fourth-source-marker）",
        "ERROR: Could not find a version that satisfies the requirement demo-pkg（last-source-marker）",
    ]
    procs = [FakeProc(1, [m]) for m in msgs]
    ok, msg, cmds, _, queue = run_with_fakes(procs)
    if ok:
        return "全部源失败却返回成功"
    want = list(C.PIP_MIRRORS) + [C.OFFICIAL_PYPI_INDEX]
    if sources_in(cmds) != want:
        return "全部失败时没按默认顺序试完：%r" % (sources_in(cmds),)
    if len(cmds) != len(want):
        return "期望 %d 次 pip，实际 %d 次" % (len(want), len(cmds))
    if "全部失败" not in msg:
        return "失败文案没说明全部源都失败：%r" % msg
    if "first-source-marker" not in msg:
        return "全部失败时丢了首次失败摘要：%r" % msg
    if "last-source-marker" not in msg:
        return "全部失败时丢了最后失败摘要：%r" % msg
    if "首次失败" not in msg or "最后失败" not in msg:
        return "失败文案缺首次/最后标签：%r" % msg
    if "官方 PyPI" not in msg:
        return "失败文案没列尝试顺序：%r" % msg
    if queue:
        return "还有假进程没用完"
    return True


def t_env_xiyoung_index_url_first():
    custom = "https://pypi.example.com/simple/"
    got = sources_with({"XIYOUNG_PIP_INDEX_URL": custom})
    if got[0] != custom:
        return "XIYOUNG_PIP_INDEX_URL 没排最前：%r" % (got,)
    if got[1:] != list(C.PIP_MIRRORS) + [C.OFFICIAL_PYPI_INDEX]:
        return "自定义源之后没有回退内置镜像/官方：%r" % (got,)
    ok, msg, cmds, _, queue = run_with_fakes([
        FakeProc(0, ["Successfully installed demo-pkg"]),
    ], env={"XIYOUNG_PIP_INDEX_URL": custom})
    if not ok:
        return "自定义源成功却返回失败：%s" % msg
    if index_of(cmds[0]) != custom:
        return "命令没用 XIYOUNG_PIP_INDEX_URL：%r" % cmds[0]
    if "自定义源" not in msg or custom not in msg:
        return "成功文案没写自定义源：%r" % msg
    if queue:
        return "还有假进程没用完"
    return True


def t_env_force_official_dedup():
    got = sources_with({"XIYOUNG_PIP_INDEX_URL": "https://pypi.org/simple/"})
    if got[0] != "https://pypi.org/simple/":
        return "XIYOUNG_PIP_INDEX_URL 强制官方没排最前：%r" % (got,)
    if len(got) != len(C.PIP_MIRRORS) + 1:
        return "官方地址重复了（去重失效）：%r" % (got,)
    official_count = sum(1 for u in got if u.rstrip("/").lower() == C.OFFICIAL_PYPI_INDEX)
    if official_count != 1:
        return "官方地址出现了 %d 次：%r" % (official_count, got)
    if got[-1] != C.PIP_MIRRORS[-1]:
        return "自定义官方源之后应继续回退到内置镜像：%r" % (got,)
    return True


def t_env_pip_index_url_respected():
    pipidx = "https://mirror.corp.example/pypi/simple"
    got = sources_with({"PIP_INDEX_URL": pipidx})
    if got[0] != pipidx:
        return "PIP_INDEX_URL 没排最前：%r" % (got,)
    if got[1:] != list(C.PIP_MIRRORS) + [C.OFFICIAL_PYPI_INDEX]:
        return "PIP_INDEX_URL 之后没有回退内置镜像/官方：%r" % (got,)
    got2 = sources_with({"XIYOUNG_PIP_INDEX_URL": "https://x.example/simple/",
                         "PIP_INDEX_URL": pipidx})
    if got2[:2] != ["https://x.example/simple/", pipidx]:
        return "XIYOUNG_PIP_INDEX_URL 应优先于 PIP_INDEX_URL：%r" % (got2,)
    ok, msg, cmds, _, queue = run_with_fakes([
        FakeProc(0, ["Successfully installed demo-pkg"]),
    ], env={"PIP_INDEX_URL": pipidx})
    if not ok:
        return "PIP_INDEX_URL 源成功却返回失败：%s" % msg
    if index_of(cmds[0]) != pipidx:
        return "命令没用 PIP_INDEX_URL：%r" % cmds[0]
    if "自定义源" not in msg:
        return "成功文案没写自定义源：%r" % msg
    if queue:
        return "还有假进程没用完"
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
    """B4：Python 侧模型查找要包含新数据目录 auris-oculi 与 legacy xiyoungtools 候选。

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
        os.path.join(dsh, "auris-oculi", "speech-to-text", "sensevoice", "models", "sensevoice-onnx")))
    got_dirs = [os.path.normcase(os.path.normpath(d)) for d in T.SENSEVOICE_DIRS]
    if want not in got_dirs:
        return "SENSEVOICE_DIRS 缺 auris-oculi 候选：%r" % (T.SENSEVOICE_DIRS,)
    # 0.40.0：旧数据目录 xiyoungtools 仍要作为 legacy 候选保留
    legacy_home = os.path.normcase(os.path.normpath(
        os.path.join(dsh, "xiyoungtools", "speech-to-text", "sensevoice", "models", "sensevoice-onnx")))
    if legacy_home not in got_dirs:
        return "SENSEVOICE_DIRS 缺 legacy xiyoungtools 候选：%r" % (T.SENSEVOICE_DIRS,)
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


def _run_py_with_shadow(code, extra_env=None):
    """用当前解释器跑一段子进程代码，并稳定模拟「缺 numpy」。

    PYTHONPATH 只给 shadow(numpy.py 必抛 ImportError) + lib，不继承测试
    进程的 venv site-packages；这样 bundled python 和带 numpy 的 venv 下
    结果一致。只跑 import/runpy，不会真的 pip 安装。
    """
    shadow = tempfile.mkdtemp(prefix="auris-shadow-")
    try:
        with open(os.path.join(shadow, "numpy.py"), "w", encoding="utf-8") as f:
            f.write("raise ImportError('simulated missing numpy')\n")
        env = dict(os.environ)
        env["PYTHONPATH"] = shadow + os.pathsep + os.path.join(ROOT, "lib")
        env["PYTHONIOENCODING"] = "utf-8"
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        for key in ("XIYOUNG_SENSEVOICE_DIR", "DSH_HOME"):
            env.pop(key, None)
        if extra_env:
            env.update(extra_env)
        return subprocess.run(
            [sys.executable, "-c", code],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=60, env=env, cwd=ROOT)
    finally:
        shutil.rmtree(shadow, ignore_errors=True)


def t_install_deps_guard_skipped():
    """--install-deps 进程 import auris 不能被核心依赖守卫拦住。

    用户截图：音频分析组件「帮我装」返回 500。根因是缺 librosa/scipy/
    soundfile/numpy 时，安装入口在 import auris 阶段就被 _require_deps()
    SystemExit，pip 根本没机会运行。
    """
    code = (
        "import sys\n"
        "sys.argv = ['prosody.py', '--install-deps']\n"
        "import auris\n"
        "print('AURIS-IMPORT-OK')\n"
    )
    proc = _run_py_with_shadow(code)
    out = (proc.stdout or "") + (proc.stderr or "")
    if proc.returncode != 0:
        return "带 --install-deps 仍失败（rc=%s）：%s" % (proc.returncode, out[-300:])
    if "AURIS-IMPORT-OK" not in (proc.stdout or ""):
        return "没打印成功标记：%s" % out[-300:]
    return True


def t_normal_import_still_guarded():
    """正常 import auris 仍必须触发缺依赖提示并退出（守卫不能一起关掉）。"""
    code = (
        "import sys\n"
        "sys.argv = ['prosody.py']\n"
        "import auris\n"
        "print('SHOULD-NOT-REACH')\n"
    )
    proc = _run_py_with_shadow(code)
    out = (proc.stdout or "") + (proc.stderr or "")
    if proc.returncode == 0:
        return "缺 numpy 时 import auris 没退出（guard 失效）"
    if "SHOULD-NOT-REACH" in (proc.stdout or ""):
        return "guard 失效：继续执行了后续代码"
    if "还缺几个 Python 组件" not in out:
        return "缺依赖提示丢失：%s" % out[-300:]
    if "numpy" not in out:
        return "缺依赖提示没列出 numpy：%s" % out[-300:]
    return True


def t_prosody_install_deps_fast_path():
    """lib/prosody.py 的 --install-deps 快速路径必须在 numpy/auris 重 import 之前。

    用假 install_deps 验证：只解析 --packages、调用安装、退出 0；不真的 pip。
    若快速路径被放回 numpy import 之后，子进程会因 shadow numpy 直接失败。
    """
    prosody = os.path.join(ROOT, "lib", "prosody.py")
    code = (
        "import os, runpy, sys\n"
        "sys.argv = ['prosody.py', '--install-deps', '--packages', 'demo-a, demo-b']\n"
        "import auris.config as C\n"
        "calls = []\n"
        "def fake_install(pkgs=None, on_line=None, timeout=1800):\n"
        "    calls.append(pkgs)\n"
        "    return True, 'FAKE-INSTALL:' + ','.join(pkgs or [])\n"
        "C.install_deps = fake_install\n"
        "rc = None\n"
        "try:\n"
        "    runpy.run_path(os.environ['AURIS_TEST_PROSODY'], run_name='__main__')\n"
        "except SystemExit as e:\n"
        "    rc = e.code\n"
        "print('EXIT', rc)\n"
        "print('CALLS', calls)\n"
        "print('FAKE-OK' if calls == [['demo-a', 'demo-b']] else 'FAKE-BAD')\n"
    )
    proc = _run_py_with_shadow(code, extra_env={"AURIS_TEST_PROSODY": prosody})
    out = (proc.stdout or "") + (proc.stderr or "")
    if proc.returncode != 0:
        return "prosody.py 快速路径失败（可能先 import 了 numpy）：%s" % out[-400:]
    if "FAKE-INSTALL:demo-a,demo-b" not in (proc.stdout or ""):
        return "快速路径没调用 install_deps 或没解析 --packages：%s" % out[-400:]
    if "EXIT 0" not in (proc.stdout or ""):
        return "快速路径没正常退出 0：%s" % out[-400:]
    if "FAKE-OK" not in (proc.stdout or ""):
        return "install_deps 收到的包名不对：%s" % out[-400:]
    return True


print("=" * 60)
print("安装门槛回归：pip 权限回退 --user + 国内镜像多源回退")
print("=" * 60)
check("PIP_MIRRORS 顺序与快速失败参数", t_mirror_list_order)
check("默认源顺序：腾讯→阿里→中科大→清华→官方", t_default_source_order)
check("网络/权限错误识别不串台", t_network_markers)
check("成功路径：首个源成功、无 --user、文案写明源", t_success_first_mirror)
check("镜像网络失败自动换下一个源", t_mirror_failure_falls_back)
check("镜像全失败后官方兜底成功", t_official_fallback_succeeds)
check("权限失败：同源重试 --user 并成功", t_permission_failure_retries_user_same_source)
check("权限失败两次：不换源，保留两次摘要", t_permission_failure_twice)
check("权限后 --user 重试网络失败：换下一个源", t_permission_then_user_network_switches_source)
check("非权限非网络失败（编译）不换源", t_unknown_failure_no_source_switch)
check("全部源失败：保留首次+最后摘要与顺序", t_all_sources_fail_message)
check("env XIYOUNG_PIP_INDEX_URL 排最前", t_env_xiyoung_index_url_first)
check("env XIYOUNG_PIP_INDEX_URL 可强制官方且去重", t_env_force_official_dedup)
check("env PIP_INDEX_URL 被尊重且不覆盖", t_env_pip_index_url_respected)
check("超时不重试且 kill 子进程", t_timeout_no_retry)
check("stdout 不 EOF 时超时仍生效", t_timeout_while_stdout_open)
check("B4 SenseVoice 候选含 TOOLBOX_HOME 且环境变量优先", t_sensevoice_dirs_include_toolbox_home)
check("安装入口：--install-deps 跳过核心依赖守卫", t_install_deps_guard_skipped)
check("正常 import auris 仍触发缺依赖提示/退出", t_normal_import_still_guarded)
check("prosody.py --install-deps 快速路径在 numpy 之前", t_prosody_install_deps_fast_path)

print()
if failures:
    print("%d 项失败：" % len(failures))
    for f in failures:
        print("  - " + f)
    sys.exit(1)
print("全部通过")
sys.exit(0)

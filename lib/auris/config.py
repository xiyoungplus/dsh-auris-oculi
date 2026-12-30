# -*- coding: utf-8 -*-
"""配置读取、核心依赖检查与共享阈值常量。

由 lib/prosody.py 按职责拆出的模块；测量/文案逻辑与原实现逐字一致。
"""

import os


def _env_num(name, default):
    """读数字环境变量，读不到或解析失败就用默认值。"""
    raw = os.environ.get(name)
    if raw is None or str(raw).strip() == "":
        return default
    try:
        v = float(raw)
        return int(v) if float(v).is_integer() and isinstance(default, int) else v
    except (TypeError, ValueError):
        return default


def _env_str(name, default):
    raw = os.environ.get(name)
    return default if raw is None or str(raw).strip() == "" else str(raw).strip()


def transcript_postprocess_enabled():
    return str(cfg_str("XIYOUNG_AUDIO_POSTPROCESS", "true")).strip().lower() not in ("0", "false", "no", "off")


def cfg_num(name, default):
    return _env_num(name, default)


def cfg_str(name, default):
    return _env_str(name, default)


# 我们需要但可能缺的包 → (import 名, pip 名, 中文名, 缺了影响什么)
CORE_DEPS = [
    ("numpy", "numpy", "数值计算", "全部功能"),
    ("scipy", "scipy", "信号处理", "音高振荡测量"),
    ("librosa", "librosa", "音频分析", "韵律分析、批量导入"),
    ("soundfile", "soundfile", "读写音频", "韵律分析、批量导入"),
]


def missing_core_deps():
    """返回缺的包列表（pip 名）。"""
    missing = []
    for mod, pip_name, _cn, _why in CORE_DEPS:
        try:
            __import__(mod)
        except ImportError:
            missing.append(pip_name)
    return missing


# pip 失败输出里的「权限/拒绝访问」特征（小写比较）。
# 覆盖 Windows（Access is denied / WinError 5 / 拒绝访问）和 POSIX
# （Permission denied / Errno 13 / Operation not permitted）以及只读文件系统。
_PERMISSION_ERROR_MARKERS = (
    "permission denied",
    "access is denied",
    "winerror 5",
    "拒绝访问",
    "errno 13",
    "operation not permitted",
    "read-only file system",
)


def is_permission_error(text):
    """判断 pip 失败输出是不是「没有写权限」类错误。

    纯函数，方便单测（不实际跑 pip）。命中时 install_deps 会回退
    `pip install --user`，把包装到用户目录而不是系统/运行时目录。
    """
    if not text:
        return False
    low = str(text).lower()
    return any(marker in low for marker in _PERMISSION_ERROR_MARKERS)


# 国内 pip 镜像（2026-12-30 实测顺序）：腾讯最快最稳；阿里偶发慢；
# 中科大 HEAD 返回 403 但 GET/pip 正常；清华实测 403（可能限流），放末位。
# 全部是 HTTPS，不需要 --trusted-host。
PIP_MIRRORS = (
    "https://mirrors.cloud.tencent.com/pypi/simple/",
    "https://mirrors.aliyun.com/pypi/simple/",
    "https://pypi.mirrors.ustc.edu.cn/simple/",
    "https://pypi.tuna.tsinghua.edu.cn/simple/",
)

# 官方 PyPI：放最后兜底。用户多数没有代理，先试官方往往很慢/直接不通。
OFFICIAL_PYPI_INDEX = "https://pypi.org/simple"

# 单个源上的 pip 网络超时/重试：快速失败，别在坏源上干等。
PIP_TIMEOUT = 20
PIP_RETRIES = 1


# pip 失败输出里的「网络/源不可用」特征（小写比较）。
# 2026-12-30 加：用于多源回退——一个源连不上/超时/限流/找不到版本时换下一个。
# 注意别用过于宽泛的词：比如裸 "ssl" 会误伤 pyopenssl，裸 "dns" 会误伤 dnspython。
_NETWORK_ERROR_MARKERS = (
    # 超时
    "timed out",
    "read timed out",
    "read timeout",
    "connect timeout",
    "connection timeout",
    "socket timeout",
    "timeouterror",
    "readtimeouterror",
    "connecttimeouterror",
    # 连接失败 / 被重置
    "connection reset",
    "connection aborted",
    "connection refused",
    "connection broken",
    "connectionerror",
    "newconnectionerror",
    "remote end closed connection",
    "remotedisconnected",
    "network is unreachable",
    "no route to host",
    "host not found",
    "failed to establish",
    "max retries exceeded",
    "tunnel connection failed",
    # 代理
    "proxyerror",
    "proxy error",
    "proxy connection",
    # 找不到版本 / 包（镜像没同步、被限流时 pip 常报这个）
    "could not find a version",
    "no matching distribution",
    "could not fetch url",
    # DNS / 域名解析
    "name resolution",
    "nameresolutionerror",
    "getaddrinfo failed",
    "name or service not known",
    "nodename nor servname",
    "failed to resolve",
    # SSL / 证书
    "ssl: ",
    "sslerror",
    "ssl error",
    "ssl handshake",
    "ssl certificate",
    "ssleoferror",
    "certificate verify failed",
    "certificate_verify_failed",
    "certificateerror",
    "tlsv1",
    # HTTP 状态：镜像限流 / 拒绝 / 服务端错误
    "403 forbidden",
    "403 client error",
    "http error 403",
    "status code 403",
    "429 too many requests",
    "too many requests",
    "429 client error",
    "http error 429",
    "status code 429",
    "500 internal server error",
    "502 bad gateway",
    "503 service unavailable",
    "http error 500",
    "http error 502",
    "http error 503",
    "bad gateway",
    "service unavailable",
)


def is_network_error(text):
    """判断 pip 失败输出是不是「这个源不通 / 没有这个包」类错误。

    纯函数，方便单测（不实际跑 pip）。命中时 install_deps 会换下一个源
    （国内镜像 → 官方 PyPI）；权限错误不走这里，由 is_permission_error 处理。
    """
    if not text:
        return False
    low = str(text).lower()
    return any(marker in low for marker in _NETWORK_ERROR_MARKERS)


def _pip_source_label(url):
    """给源起个人话名字，只用于提示/报错文案。"""
    u = str(url or "").lower()
    if "tencent" in u or "qq.com" in u:
        return "腾讯云镜像"
    if "aliyun" in u:
        return "阿里云镜像"
    if "ustc" in u:
        return "中科大镜像"
    if "tsinghua" in u or "tuna" in u:
        return "清华镜像"
    if "pypi.org" in u:
        return "官方 PyPI"
    return "自定义源"


def pip_index_sources():
    """返回 install_deps 依次尝试的 pip 源 URL 列表。

    顺序（2026-12-30）：
      1. XIYOUNG_PIP_INDEX_URL：插件专用覆盖，设了就排最前（可用来强制官方/公司内网源）；
      2. PIP_INDEX_URL：pip 自己的标准环境变量，设了就尊重它，排在内置镜像之前，不覆盖；
      3. 内置国内镜像 PIP_MIRRORS（腾讯 → 阿里 → 中科大 → 清华）；
      4. 官方 PyPI 兜底。
    去重（忽略末尾斜杠和大小写差异），空值忽略。
    """
    raw = [os.environ.get("XIYOUNG_PIP_INDEX_URL"),
           os.environ.get("PIP_INDEX_URL")]
    raw.extend(PIP_MIRRORS)
    raw.append(OFFICIAL_PYPI_INDEX)
    out = []
    seen = set()
    for item in raw:
        url = str(item or "").strip()
        if not url:
            continue
        if "://" not in url:
            url = "https://" + url
        key = url.rstrip("/").lower()
        if key in seen:
            continue
        seen.add(key)
        out.append(url)
    return out


def install_deps(pkgs=None, on_line=None, timeout=1800):
    """装 Python 依赖到当前解释器（全局，所有插件共享）。

    2026-11-27 加。设计依据：
      - 装到全局而不加 --target：实测往 DSH 的 Python 装包，
        0 个已有包被改版本、payloadDigest 不变、DSH 一切正常。
        装到插件私有目录会让每个插件各存一份 numpy/scipy（几百 MB 重复）。
      - 不锁版本：实测 numpy 2.3.5 与 2.5.5 在 26-27 个特征上逐位相同，
        锁死版本反而会和其他插件冲突、丢掉修复。
      - 只装缺的，不重复装。

    2026-12-30（B1）：非管理员/系统目录会 `Permission denied`，首次失败且
    输出命中权限特征时自动用 `pip install --user --no-cache-dir` 重试一次，
    返回信息里说明用了 --user。成功路径不变；默认仍先走全局安装。

    2026-12-30（B2）：pip 多源回退。源顺序见 pip_index_sources()
    （XIYOUNG_PIP_INDEX_URL → PIP_INDEX_URL → 腾讯/阿里/中科大/清华 → 官方 PyPI）。
    每个源都带 --timeout 20 --retries 1，坏源快速失败；网络/找不到版本 → 换下一个源；
    权限失败 → 先在同一个源上重试 --user，还不行再决定是否换源。
    timeout 是整次安装（含所有源）的总时限，默认 1800 秒。

    返回 (ok, message)。on_line 是逐行回调（给页面显示进度用）。
    """
    import subprocess as _sp
    import sys as _sys
    import threading as _th
    import time as _time

    todo = list(pkgs) if pkgs else missing_core_deps()
    if not todo:
        return True, "依赖齐全，没有要装的"

    sources = pip_index_sources() or [OFFICIAL_PYPI_INDEX]

    def _emit(line):
        if on_line:
            try:
                on_line(line)
            except Exception:
                pass

    def _run(extra_args, index_url, budget):
        """跑一次 pip；返回 (退出码|None, 输出行, 是否超时, 错误文本|None)。

        2026-12-30 复核补修：原来在 proc.wait(timeout) 之前就把 stdout 读到
        EOF；pip 卡住时永远走不到超时分支。现在用读线程持续消费输出
        （on_line 仍逐行流式回调），主线程只做带超时的 wait。
        2026-12-30（B2）：显式 --index-url；--timeout/--retries 让坏源快速失败；
        budget 是本次等待还剩多少秒（整次安装共用一个总时限）。
        """
        cmd = ([_sys.executable, "-m", "pip", "install"] + list(extra_args)
               + ["--no-cache-dir",
                  "--timeout", str(PIP_TIMEOUT), "--retries", str(PIP_RETRIES)]
               + (["--index-url", index_url] if index_url else [])
               + todo)
        try:
            proc = _sp.Popen(cmd, stdout=_sp.PIPE, stderr=_sp.STDOUT,
                             text=True, encoding="utf-8", errors="replace", bufsize=1)
        except Exception as e:
            return None, [], False, str(e)[:200]
        lines = []

        def _reader():
            try:
                for line in proc.stdout or []:
                    line = line.rstrip("\n")
                    if line:
                        lines.append(line)
                        _emit(line)
            except Exception:
                pass

        reader = _th.Thread(target=_reader, daemon=True)
        reader.start()
        wait_for = None if budget is None else max(0.001, float(budget))
        try:
            proc.wait(timeout=wait_for)
        except _sp.TimeoutExpired:
            try:
                proc.kill()
            except Exception:
                pass
            reader.join(timeout=5)
            return None, list(lines), True, None
        except Exception as e:
            try:
                proc.kill()
            except Exception:
                pass
            reader.join(timeout=5)
            return None, list(lines), False, str(e)[:200]
        reader.join(timeout=5)
        return proc.returncode, list(lines), False, None

    # 整次安装（含所有源、含 --user 重试）共用一个总时限，避免坏源把时间乘几倍。
    deadline = _time.monotonic() + float(timeout) if timeout else None

    def _budget():
        if deadline is None:
            return None
        return deadline - _time.monotonic()

    attempts = []
    budget_exhausted = False

    for i, url in enumerate(sources):
        label = _pip_source_label(url)
        remaining = _budget()
        if remaining is not None and remaining <= 0:
            budget_exhausted = True
            break
        _emit("尝试 pip 源 %d/%d：%s %s" % (i + 1, len(sources), label, url))
        code, lines, timed_out, err = _run([], url, remaining)
        if timed_out:
            return False, "安装超时（超过 %d 秒，源：%s），可能是网络慢" % (int(timeout), url)
        if err is not None:
            return False, "安装出错：%s" % err
        if code == 0:
            return True, "装好了（源：%s %s）：%s" % (label, url, " ".join(todo))
        full_output = "\n".join(lines)
        tail = "\n".join(lines[-8:])
        record = {"url": url, "label": label, "code": code, "tail": tail}

        # 权限失败 → 先在同一个源上回退 --user（只重试一次，不改变默认安装路径）。
        if is_permission_error(full_output):
            attempts.append(record)
            _emit("检测到权限不足，改用 --user 重试（装到用户目录）")
            remaining = _budget()
            if remaining is not None and remaining <= 0:
                budget_exhausted = True
                break
            code2, lines2, timed_out2, err2 = _run(["--user"], url, remaining)
            if timed_out2:
                return False, "安装超时（超过 %d 秒，--user 重试，源：%s），可能是网络慢" % (
                    int(timeout), url)
            if err2 is not None:
                return False, "安装出错（--user 重试）：%s" % err2
            if code2 == 0:
                return True, "装好了（用了 --user，装到用户目录；源：%s %s）：%s" % (
                    label, url, " ".join(todo))
            tail2 = "\n".join(lines2[-8:])
            full2 = "\n".join(lines2)
            record["user_code"] = code2
            record["user_tail"] = tail2
            if is_permission_error(full2):
                # 同一个 --user 目录也写不进去，换源没用：保留首次 + --user 两次摘要。
                return False, (
                    "安装失败（源：%s %s；全局退出码 %d；--user 重试退出码 %d，已尝试 --user）：\n"
                    "首次失败摘要：\n%s\n--user 重试摘要：\n%s" % (
                        label, url, code, code2, tail, tail2))
            if not is_network_error(full2):
                # --user 重试不是网络问题（构建失败等），换源也没用。
                return False, (
                    "安装失败（源：%s %s；--user 重试退出码 %d，已尝试 --user）：\n"
                    "首次失败摘要：\n%s\n--user 重试摘要：\n%s" % (
                        label, url, code2, tail, tail2))
            # --user 重试是网络/找不到版本 → 换下一个源。
            _emit("该源 --user 重试仍失败（网络/找不到版本），换下一个源")
            continue

        attempts.append(record)
        if is_network_error(full_output):
            _emit("该源失败（网络/找不到版本），换下一个源")
            continue
        # 既不是权限也不是网络（例如编译失败）：换源也没用，直接报错。
        return False, "安装失败（退出码 %d，源：%s %s）：\n%s" % (code, label, url, tail)

    # 走到这里说明所有源都失败了（或总时限在换源前耗尽）。
    if not attempts:
        return False, "安装超时（超过 %d 秒），没有可用的 pip 源" % int(timeout or 0)
    first = attempts[0]
    last = attempts[-1]
    if budget_exhausted:
        head = "安装超时（超过 %d 秒），已尝试 %d 个 pip 源：" % (int(timeout), len(attempts))
    else:
        head = "安装失败：已尝试 %d 个 pip 源，全部失败。" % len(attempts)
    out = [
        head,
        "尝试顺序：" + " → ".join("%s %s" % (a["label"], a["url"]) for a in attempts),
        "首次失败（源：%s %s，退出码 %s）：" % (first["label"], first["url"], first["code"]),
        first["tail"] or "（无输出）",
    ]
    if last is not first:
        out.append("最后失败（源：%s %s，退出码 %s）：" % (last["label"], last["url"], last["code"]))
        out.append(last["tail"] or "（无输出）")
    if last.get("user_tail") is not None:
        out.append("最后失败（--user 重试，退出码 %s）摘要：" % last.get("user_code"))
        out.append(last["user_tail"] or "（无输出）")
    return False, "\n".join(out)


def _require_deps():
    """缺核心依赖时给人话提示。

    2026-11-27 改：不再甩 pip 命令（用户看不懂），改成
    「告诉用户下一步做什么」——在 DSH 里说一句话就行。
    """
    missing = missing_core_deps()
    if not missing:
        return
    names = []
    for mod, pip_name, cn, why in CORE_DEPS:
        if pip_name in missing:
            names.append("%s（%s，缺了%s用不了）" % (cn, pip_name, why))
    raise SystemExit(
        "还缺几个 Python 组件，装了才能用：\n"
        "  " + "\n  ".join(names) + "\n"
        "\n"
        "怎么装：对 DSH 说一句「帮我装 audioware 的依赖」就行，它会处理。\n"
        "（手动装也可以：本机 Python 里执行 pip install " + " ".join(missing) + "）"
    )


# scipy 惰性导入（2026-12-06 性能）。
#
# 实测：`import scipy.signal` 在冷启动里占 1455ms，
# 是整个 prosody.py 启动开销（1725ms）的 84%。
# 但它只被「音高振荡」和「共振峰（实验性，默认不接入）」用到。
# 一个只做转写+锚点的调用（--no-speaker --no-mfcc，且不需要振荡）
# 根本用不上它，白付 1.5 秒。
#
# 所以改成第一次真正用到时才导入。用法不变：调用 _scipy_signal() 而不是直接引用。
_sp_signal = None


_sp_signal_tried = False


def _scipy_signal():
    """第一次调用时导入 scipy.signal；缺失返回 None（振荡测量降级）。"""
    global _sp_signal, _sp_signal_tried
    if not _sp_signal_tried:
        _sp_signal_tried = True
        try:
            import scipy.signal as _m
            _sp_signal = _m
        except Exception:
            _sp_signal = None
    return _sp_signal


PUNCT_ONLY = "。！？!?；;，,、…—-. \t\n\r"


# 音高突变的判据阈值（半音）。以前这个 6.0 写死在 detect_changes 里，
# 配置项 changes.pitchJumpSemitone 是个没人读的死键，现在接上。
PITCH_JUMP_SEMITONE = cfg_num("XIYOUNG_CHANGES_PITCH_JUMP_SEMITONE", 6.0)


# 换腔判定：偏移量落在 [MIN, MAX] 半音之间才算"换了个发声位置"。
# 以前是 4.0 <= |diff| <= 12.0 写死在 registerShifts 里，
# 配置项 changes.registerMaxSemitone 是个没人读的死键，现在接上。
REGISTER_MIN_SEMITONE = cfg_num("XIYOUNG_CHANGES_REGISTER_MIN_SEMITONE", 4.0)


REGISTER_MAX_SEMITONE = cfg_num("XIYOUNG_CHANGES_REGISTER_MAX_SEMITONE", 12.0)

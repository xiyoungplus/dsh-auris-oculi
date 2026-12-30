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

    返回 (ok, message)。on_line 是逐行回调（给页面显示进度用）。
    """
    import subprocess as _sp
    import sys as _sys
    import threading as _th

    todo = list(pkgs) if pkgs else missing_core_deps()
    if not todo:
        return True, "依赖齐全，没有要装的"

    def _emit(line):
        if on_line:
            try:
                on_line(line)
            except Exception:
                pass

    def _run(extra_args):
        """跑一次 pip；返回 (退出码|None, 输出行, 是否超时, 错误文本|None)。

        2026-12-30 复核补修：原来在 proc.wait(timeout) 之前就把 stdout 读到
        EOF；pip 卡住时永远走不到超时分支。现在用读线程持续消费输出
        （on_line 仍逐行流式回调），主线程只做带超时的 wait。
        """
        cmd = ([_sys.executable, "-m", "pip", "install"] + list(extra_args)
               + ["--no-cache-dir"] + todo)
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
        try:
            proc.wait(timeout=timeout)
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

    code, lines, timed_out, err = _run([])
    if timed_out:
        return False, "安装超时（超过 %d 秒），可能是网络慢" % timeout
    if err is not None:
        return False, "安装出错：%s" % err
    if code == 0:
        return True, "装好了：" + " ".join(todo)
    first_tail = "\n".join(lines[-8:])
    full_output = "\n".join(lines)

    # 权限失败 → 自动回退 --user（只重试一次，不改变默认安装路径）。
    if is_permission_error(full_output):
        _emit("检测到权限不足，改用 --user 重试（装到用户目录）")
        code2, lines2, timed_out2, err2 = _run(["--user"])
        if timed_out2:
            return False, "安装超时（超过 %d 秒，--user 重试），可能是网络慢" % timeout
        if err2 is not None:
            return False, "安装出错（--user 重试）：%s" % err2
        if code2 == 0:
            return True, "装好了（用了 --user，装到用户目录）：" + " ".join(todo)
        tail2 = "\n".join(lines2[-8:])
        # 2026-12-30 复核补修：保留首次失败摘要，别让 --user 的结果把原因盖掉。
        return False, (
            "安装失败（全局退出码 %d；--user 重试退出码 %d，已尝试 --user）：\n"
            "首次失败摘要：\n%s\n--user 重试摘要：\n%s" % (code, code2, first_tail, tail2))

    return False, "安装失败（退出码 %d）：\n%s" % (code, first_tail)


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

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


def install_deps(pkgs=None, on_line=None, timeout=1800):
    """装 Python 依赖到当前解释器（全局，所有插件共享）。

    2026-11-27 加。设计依据：
      - 装到全局而不加 --target：实测往 DSH 的 Python 装包，
        0 个已有包被改版本、payloadDigest 不变、DSH 一切正常。
        装到插件私有目录会让每个插件各存一份 numpy/scipy（几百 MB 重复）。
      - 不锁版本：实测 numpy 2.3.5 与 2.5.5 在 26-27 个特征上逐位相同，
        锁死版本反而会和其他插件冲突、丢掉修复。
      - 只装缺的，不重复装。

    返回 (ok, message)。on_line 是逐行回调（给页面显示进度用）。
    """
    import subprocess as _sp
    import sys as _sys

    todo = list(pkgs) if pkgs else missing_core_deps()
    if not todo:
        return True, "依赖齐全，没有要装的"

    cmd = [_sys.executable, "-m", "pip", "install", "--no-cache-dir"] + todo
    try:
        proc = _sp.Popen(cmd, stdout=_sp.PIPE, stderr=_sp.STDOUT,
                         text=True, encoding="utf-8", errors="replace", bufsize=1)
        lines = []
        for line in proc.stdout or []:
            line = line.rstrip("\n")
            if line:
                lines.append(line)
                if on_line:
                    try:
                        on_line(line)
                    except Exception:
                        pass
        proc.wait(timeout=timeout)
        if proc.returncode == 0:
            return True, "装好了：" + " ".join(todo)
        tail = "\n".join(lines[-8:])
        return False, "安装失败（退出码 %d）：\n%s" % (proc.returncode, tail)
    except _sp.TimeoutExpired:
        try:
            proc.kill()
        except Exception:
            pass
        return False, "安装超时（超过 %d 秒），可能是网络慢" % timeout
    except Exception as e:
        return False, "安装出错：%s" % str(e)[:200]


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

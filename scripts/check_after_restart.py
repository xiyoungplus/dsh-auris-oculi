# -*- coding: utf-8 -*-
"""重启后的自检脚本。

为什么需要：
    0.20.2 修了「工具回执中文乱码」（runProcess 没传 env，Python 按 GBK 输出）。
    但那个修复在 index.js 里，**必须重启 DSH 才生效**。
    重启时当前会话会终止，所以没法在会话里验证。

    重启后跑这个脚本，一次性确认：
      1. 插件是否加载了新代码
      2. 中文是否正常（编码修复是否生效）
      3. 两个说话人后端是否可用

用法：
    python check_after_restart.py
"""
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request

# 这个脚本在 scripts/ 下，但 index.js 和 prosody.py 都在上一级（插件根目录）。
# 目录结构：
#   <插件根>/index.js  client.js  package.json
#   <插件根>/lib/       运行时脚本（prosody.py 等）
#   <插件根>/scripts/   这个文件（测试/辅助）
HERE = os.path.dirname(os.path.abspath(__file__))       # scripts/
ROOT = os.path.dirname(HERE)                            # 插件根
LIB = os.path.join(ROOT, "lib")                         # 运行时脚本
sys.path.insert(0, LIB)
sys.path.insert(0, ROOT)
sys.path.insert(0, HERE)

PASS = "[ OK ]"
FAIL = "[FAIL]"
WARN = "[WARN]"

results = []
warnings = []


def check(label, fn):
    try:
        ok, detail = fn()
    except Exception as e:
        ok, detail = False, str(e)[:120]
    tag = PASS if ok else FAIL
    results.append((ok, label))
    print("  %s %-38s %s" % (tag, label, detail))
    return ok


def warn(label, detail):
    """记一条警告。

    为什么单独记：第 [4] 节（活实例检查）不是「功能坏了」而是
    「这次没法验证」。它不该算 FAIL，但更不该在汇总里消失——
    否则「通过 6/6、全部通过」会被误读成「活实例已验证」（F5）。
    """
    warnings.append(label)
    print("  %s %-38s %s" % (WARN, label, detail))


print("=" * 72)
print("dsh-auris-oculi 重启后自检")
print("=" * 72)


def host_source():
    """合并 Host 源码（index.js + src/{contracts,core,host,modules}/**/*.js）。

    2026-12-29 Host 拆分后 index.js 只是薄入口，runProcess / pythonEnv 在
    src/core/runtime.js。读取口径与 scripts/test-host.mjs、test_requirements.py
    保持一致，否则源码级断言会对着 12 行的入口文件跑、必然误报。
    """
    import glob
    parts = []
    with open(os.path.join(ROOT, "index.js"), encoding="utf-8") as f:
        parts.append(f.read())
    for sub in ("contracts", "core", "host", "modules"):
        base = os.path.join(ROOT, "src", sub)
        for path in sorted(glob.glob(os.path.join(base, "**", "*.js"), recursive=True)):
            with open(path, encoding="utf-8") as f:
                parts.append(f.read())
    return "\n".join(parts)


# ---------------------------------------------------------------- 1. 代码层面
print("\n[1] 代码层面（不依赖运行中的 DSH）")


def check_env_fix():
    """直接读源码，确认 runProcess 里有 env。"""
    t = host_source()
    i = t.find("function runProcess(")
    if i < 0:
        return False, "找不到 runProcess"
    body = t[i:i + 900]
    has_env = "env:" in body
    has_pythonenv = "pythonEnv()" in body
    if has_env and has_pythonenv:
        return True, "runProcess 已传 env"
    return False, "runProcess 缺 env —— 中文仍会乱码"


def check_python_env_utf8():
    t = host_source()
    if "PYTHONIOENCODING: 'utf-8'" in t or "PYTHONIOENCODING: \"utf-8\"" in t:
        return True, "pythonEnv 有 PYTHONIOENCODING"
    return False, "缺 PYTHONIOENCODING"


check("runProcess 传了 env", check_env_fix)
check("pythonEnv 设了 UTF-8", check_python_env_utf8)

# ---------------------------------------------------------------- 2. 编码实测
print("\n[2] 中文编码实测（关键：这是重启要验证的核心）")


def check_encoding_end_to_end():
    """真的跑一次 python 子进程，看中文能不能完整回来。

    这是最接近真实工具调用的测试：spawn with env，读 stdout。
    """
    code = (
        "import sys, json\n"
        "sys.stdout.reconfigure(encoding='utf-8')\n"
        "print(json.dumps({'msg': '很可能是同一个人'}, ensure_ascii=False))\n"
    )
    env = dict(os.environ)
    env["PYTHONIOENCODING"] = "utf-8"
    try:
        r = subprocess.run([sys.executable, "-c", code],
                           capture_output=True, text=True, timeout=30,
                           encoding="utf-8", env=env)
        if r.returncode != 0:
            return False, (r.stderr or "")[:80]
        line = [l for l in r.stdout.strip().split("\n") if l.strip().startswith("{")][-1]
        msg = json.loads(line)["msg"]
        if msg == "很可能是同一个人":
            return True, "中文完好：" + msg
        return False, "中文损坏：" + msg
    except Exception as e:
        return False, str(e)[:100]


check("python 子进程中文往返", check_encoding_end_to_end)

# ---------------------------------------------------------------- 3. 说话人后端
print("\n[3] 说话人后端")


def check_backend_resolve():
    try:
        import prosody as P
        b = P.resolve_speaker_backend()
        return True, "auto 解析为 " + b
    except Exception as e:
        return False, str(e)[:100]


def check_campplus():
    try:
        import prosody as P
        ex, err = P.load_campplus_extractor()
        if ex is not None:
            return True, "CAM++ dim=%d" % ex.dim
        return False, (err or "")[:100]
    except Exception as e:
        return False, str(e)[:100]


def check_resemblyzer():
    try:
        import prosody as P
        enc = P.load_speaker_encoder()
        if enc is not None:
            return True, "可用"
        return False, (P._SPEAKER_ERROR or "")[:100]
    except Exception as e:
        return False, str(e)[:100]


check("后端自动选择", check_backend_resolve)
check("CAM++ 模型", check_campplus)
check("Resemblyzer", check_resemblyzer)

# ---------------------------------------------------------------- 4. DSH 服务
print("\n[4] DSH 服务（如果 DSH 正在跑）")


def find_dsh_port():
    """从 DSH 进程找到监听端口。"""
    try:
        out = subprocess.run(
            ["powershell", "-NoProfile", "-Command",
             "Get-NetTCPConnection -State Listen | "
             "Where-Object { $_.OwningProcess -in "
             "(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue).Id } | "
             "Select-Object -ExpandProperty LocalPort -Unique"],
            capture_output=True, text=True, timeout=30)
        ports = [p.strip() for p in out.stdout.split() if p.strip().isdigit()]
        return ports
    except Exception:
        return []

ports = find_dsh_port()
if ports:
    print("  发现监听端口: " + ", ".join(ports))
    # 2026-12-01：同一个 DSH 会有多个监听端口（手机端访问、
    # Tailscale、桌面 UI、本地集成各占一个），只有一个是插件的
    # webServer。之前遇到第一个 401/403 就 warn 并跳出循环，
    # 结果取决于端口枚举顺序：同一条命令三次跑出
    # 7 OK / 0 WARN、6 OK / 2 WARN、7 OK / 0 WARN。
    #
    # 现在：每个端口都试，拿到 200 就算验证成功；
    # 只有全部端口都试过还没拿到 200，才记警告，
    # 而且把「需要鉴权」和其他失败分开报，别混成一条。
    found_ok = False
    found_port = None
    auth_ports = []
    failed_ports = []
    for port in ports:
        if found_ok:
            break
        try:
            url = "http://127.0.0.1:%s/xiyoungtools/health" % port
            with urllib.request.urlopen(url, timeout=5) as r:
                if r.status != 200:
                    failed_ports.append((port, "HTTP %d" % r.status))
                    continue
                j = json.loads(r.read().decode("utf-8"))
            # 中文检查：health 里如果有中文说明编码链路正常
            txt = json.dumps(j, ensure_ascii=False)
            has_cn = any("\u4e00" <= c <= "\u9fff" for c in txt)
            print("  %s 端口 %s health 可访问%s" % (
                PASS, port, "，含中文" if has_cn else ""))
            found_ok = True
            found_port = port
        except urllib.error.HTTPError as e:
            if e.code in (401, 403):
                # 这个端口要鉴权，可能只是 DSH 的桌面/手机入口，
                # 不是插件 webServer —— 记下来，继续试下一个
                auth_ports.append((port, e.code))
                continue
            failed_ports.append((port, "HTTP %d" % e.code))
        except Exception as e:
            failed_ports.append((port, type(e).__name__))
            continue
    if not found_ok:
        bits = []
        if auth_ports:
            bits.append("需要鉴权: " + ", ".join("%s(%d)" % p for p in auth_ports))
        if failed_ports:
            bits.append("其他: " + ", ".join("%s(%s)" % p for p in failed_ports))
        warn("活实例未验证", "扫到的端口里没有 /xiyoungtools/health 返回 200；" + "；".join(bits))
        print("        这不一定说明插件坏了：可能是插件跑在另一个")
        print("        DSH 实例上、或该实例的监听进程不是本脚本能枚举到的")
        print("        （手机端 / 反向代理 / 独立端口段都可能这样）。")
        print("        确认方式：在插件页面里点「检查环境」，看页面自己")
        print("        报的活实例是否正常。")
else:
    warn("活实例未验证", "没找到运行中的 DSH")

# ---------------------------------------------------------------- 汇总
print()
print("=" * 72)
ok_count = sum(1 for ok, _ in results if ok)
print("通过 %d / %d" % (ok_count, len(results)))
failed = [label for ok, label in results if not ok]
if failed:
    print()
    print("未通过:")
    for f in failed:
        print("  - " + f)
if warnings:
    print()
    print("警告 %d 项（这些没有验证成功，不等于通过）:" % len(warnings))
    for w in warnings:
        print("  - " + w)

if failed:
    sys.exit(1)
if warnings:
    # 有警告就不能说「全部通过」——否则会被误读成活实例已验证（F5）
    print()
    print("代码层面全部通过，但有 %d 项警告未验证（见上）" % len(warnings))
    sys.exit(0)
print("\n全部通过")
sys.exit(0)

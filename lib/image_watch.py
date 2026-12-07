#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
image_watch.py — 把一张图片交给本机视觉模型识别，输出描述。

为什么单独一个脚本：
  video_watch.py 的入口假定输入是视频（要抽帧、拼图、加时间戳），
  图片没有这些。直接喂进去会被 ffmpeg 当成视频流，报错退出。
  所以图片走自己的路径：原图直接 base64 发给模型。

复用 video_watch.py 的三件东西，不重写：
  1. 配置读取（_env_* / cfg_str / cfg_num）——Host 注入的环境变量
  2. 重试策略——图太大撞 token repeat limit 时逐档缩小，这是实测踩出来的
  3. generate()——统一的文本/视觉生成入口

用法示例：
  python image_watch.py "C:\\path\\to\\pic.png" --outdir <dir>
  python image_watch.py "pic.jpg" --model qwen3.5:4b --prompt "这张图里有什么？"

依赖：Pillow、本机 Ollama（默认 http://127.0.0.1:11434）。
建议用 DSH 自带 Python 运行：
  %USERPROFILE%/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/python/python.exe
"""

import argparse
import base64
import io
import json
import os
import sys
import time

try:
    from PIL import Image
except Exception:
    Image = None

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from video_watch import (  # noqa: E402
    cfg_num,
    cfg_str,
    generate,
    model_base_url,
    model_name,
)

DEFAULT_PROMPT = (
    "请描述这张图片里的内容。\n"
    "先说画面上有什么（人物/物体/场景/文字），再说明关键细节。\n"
    "只描述你确实看到的东西，不要猜测没有依据的内容。"
)

# 重试表与 video_watch.analyze_one_sheet 同源：
# 逐档换一个失败模式去打——原图、加大输出、缩小尺寸。
# 缩图这档是实测加的：图太大时视觉 token 太多，qwen3.5:4b 会撞
# token repeat limit，加 num_predict 只会让它重复更久。
ATTEMPTS = ((600, 1.0), (1200, 1.0), (1200, 0.6), (1600, 0.45))

IMAGE_EXTS = (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".tif", ".tiff")


def shrink(b64, scale):
    """按比例缩小图片（base64 上做，省一次落盘）。"""
    if not scale or scale >= 1.0 or Image is None:
        return b64
    raw = base64.b64decode(b64)
    img = Image.open(io.BytesIO(raw))
    img = img.convert("RGB")
    w, h = img.size
    img = img.resize((int(w * scale), int(h * scale)), Image.LANCZOS)
    out = io.BytesIO()
    img.save(out, format="JPEG", quality=88)
    return base64.b64encode(out.getvalue()).decode("ascii")


def analyze_image(path, host, model, prompt, timeout=None):
    """识别单张图片，返回 (描述文本, 尝试次数)。失败抛异常。"""
    ext = os.path.splitext(path)[1].lower()
    if ext not in IMAGE_EXTS:
        raise ValueError("不是图片文件：" + ext or "（无扩展名）")

    b64 = base64.b64encode(open(path, "rb").read()).decode("ascii")
    if Image is None:
        print("[image] Pillow 不可用，无法缩图（重试表里的缩图档会跳过）", flush=True)

    last_err = None
    for attempt, (npred, scale) in enumerate(ATTEMPTS, 1):
        try:
            cur = shrink(b64, scale) if scale < 1.0 else b64
            print("[image] 第 %d 档：%s（%.0f token，图 %d%%）"
                  % (attempt, model, npred, int(scale * 100)), flush=True)
            text = generate(
                host, model, prompt, image_b64=cur,
                num_predict=npred, timeout=timeout,
            )
            if text and text.strip():
                return text.strip(), attempt
            print("[image] 第 %d 档返回空" % attempt, flush=True)
        except Exception as exc:
            last_err = exc
            print("[image] 第 %d 档失败：%s" % (attempt, str(exc)[:120]), flush=True)
        time.sleep(0.3)

    raise RuntimeError("四档都失败，最后一次错误：%s" % str(last_err)[:160])


def main():
    ap = argparse.ArgumentParser(description="识别一张图片")
    ap.add_argument("source", help="图片路径（本地）")
    ap.add_argument("--outdir", required=True, help="输出目录")
    ap.add_argument("--model", default=None, help="视觉模型名（默认读配置）")
    ap.add_argument("--prompt", default=None, help="识别提示词")
    ap.add_argument("--timeout", type=float, default=None, help="单次调用超时秒数")
    args = ap.parse_args()

    os.makedirs(args.outdir, exist_ok=True)
    host = model_base_url()
    model = args.model or model_name()
    prompt = args.prompt or cfg_str("XIYOUNG_IMAGE_PROMPT", DEFAULT_PROMPT)

    print("[image] 图片：%s" % args.source, flush=True)
    print("[image] 模型：%s（%s）" % (model, host), flush=True)

    t0 = time.time()
    try:
        text, attempts = analyze_image(args.source, host, model, prompt, args.timeout)
    except Exception as exc:
        print("[image] 识别失败：%s" % str(exc)[:200], flush=True)
        payload = {
            "ok": False,
            "source": args.source,
            "model": model,
            "error": str(exc)[:300],
            "elapsed": round(time.time() - t0, 1),
        }
        with open(os.path.join(args.outdir, "image.json"), "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)
        print("[image] done（失败）", flush=True)
        return 1

    elapsed = round(time.time() - t0, 1)
    payload = {
        "ok": True,
        "source": args.source,
        "model": model,
        "prompt": prompt,
        "attempts": attempts,
        "elapsed": elapsed,
        "description": text,
    }
    with open(os.path.join(args.outdir, "image.json"), "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)

    md = (
        "# 图片识别\n\n"
        "- 图片：`%s`\n"
        "- 模型：`%s`\n"
        "- 用时：%.1f 秒（%d 档）\n\n"
        "## 描述\n\n%s\n"
        % (args.source, model, elapsed, attempts, text)
    )
    with open(os.path.join(args.outdir, "image.md"), "w", encoding="utf-8") as f:
        f.write(md)

    print("[image] 识别完成：%d 字，%.1f 秒" % (len(text), elapsed), flush=True)
    print("[image] done", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())

# -*- coding: utf-8 -*-
"""Auris Oculi Python 运行时包。

导入任何子模块前先检查核心依赖，缺失时沿用原来的中文安装提示。
"""

import sys as _sys

from auris.config import _require_deps

# 2026-12-30：安装入口本身不能先被核心依赖守卫拦住。
# Host 的 /install-deps 走 `python lib/prosody.py --install-deps ...`；
# 这个进程在 import auris 时若执行 _require_deps()，缺 numpy/librosa 等
# 会直接 SystemExit，pip 根本没机会运行（前端只看到 500）。
# 只对带 --install-deps 的进程跳过；正常分析/CLI 仍保留守卫。
if "--install-deps" not in _sys.argv:
    _require_deps()

# -*- coding: utf-8 -*-
"""Auris Oculi Python 运行时包。

导入任何子模块前先检查核心依赖，缺失时沿用原来的中文安装提示。
"""

from auris.config import _require_deps

_require_deps()

# 模块索引

先读 [架构说明](../architecture.md)，再按需要进入对应模块。

| 模块 | 位置 | 公开入口 | 职责 |
|---|---|---|---|
| Host 装配 | `src/host/` | 根 `index.js` re-export | 注册工具/路由、组装服务 |
| 契约 | `src/contracts/` | 纯常量/类型 | 工具名、配置键、回执字段、路由等跨模块契约 |
| 核心服务 | `src/core/` | `src/core/*` | 配置、模型、运行时、任务、音源、复用 |
| 业务模块 | `src/modules/` | 各模块 `index.js` | prosody / toolbox / media-clip / speakers / maintenance |
| Python 运行时 | `lib/auris/` | `lib/auris/__init__.py` | 音频 I/O、测量特征、转写、分类、报告、CLI |
| Python 兼容入口 | `lib/*.py` | `lib/prosody.py` 等 | 保留旧路径/CLI/跨脚本 import |
| Client | `src/client/` | `scripts/build-client.mjs` → `client.js` | Web UI 源码与构建 |

## 改动规则

- 只改一个模块的内部实现时，不需要改其他模块的 import。
- 改模块导出表、工具参数、回执字段、配置键、路由或 Python CLI 输出时，视为公共契约变更：更新测试、文档和 CHANGELOG。
- 不在其他模块里直接 import 某模块的私有文件；需要复用的纯逻辑先提升为 `contracts/` 或独立服务。
- 新功能优先做成独立模块或实验模块，不要继续把逻辑堆进 `index.js` / `prosody.py`。

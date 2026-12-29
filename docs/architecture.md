# Auris Oculi 架构

这份文档定义插件的**长期结构边界**。目标不是追求文件数量，而是让持续更新、局部修改和多人协作都可控。

## 1. 核心原则

- **模块化单体**：一个 npm 包、一个 DSH 插件；内部按职责拆成有明确导出表的模块。不做二进制 DLL、动态加载或第二套插件系统。
- **导出表优先**：模块的 `index.js` / `__init__.py` 是对外接口；其他模块不得直接 import 内部文件。
- **单向依赖**：工具/路由 → 服务 → 适配器/工具函数；渲染只依赖纯数据；Python 的 CLI/报告不反向依赖测量模块。
- **按变化频率分层**：稳定契约和基础测量在内层；模型/转写/下载等易变外部世界放在 adapter；新算法放实验层。
- **兼容入口保留**：根 `index.js`、根 `client.js`、`lib/prosody.py` 等旧路径继续可用，内部实现可以替换。
- **一次改动一个模块**：功能改动尽量只碰一个模块；跨模块契约变更必须写清 CHANGELOG，并更新测试。

## 2. 目标目录

```text
index.js                     # Host 入口，只 re-export src/host
client.js                    # Client 入口/由 src/client 构建
src/
  contracts/                 # 跨模块常量、工具名、配置键、回执字段、路由
  core/                      # 稳定基础设施：config/models/runtime/jobs/sources/reuse
    adapters/                # DSH API、LLM、Python、HTTP/下载
  modules/                   # 业务模块：prosody/toolbox/media-clip/speakers/maintenance
  host/                      # composition root：只装配
  client/                    # 浏览器源码，构建到 client.js
lib/
  prosody.py                 # Python 兼容 facade + CLI
  speaker_diarize.py         # 独立领域入口（保留原路径）
  video_watch.py             # 独立领域入口（保留原路径）
  speaker_compare.py         # 独立领域入口（保留原路径）
  image_watch.py             # 独立领域入口（保留原路径）
  auris/                     # Python 实现包
    audio_io.py
    features/                # pitch/loudness/spectral/voice_activity
    content_class.py
    transcription.py
    anchors.py
    changes.py
    sound_map.py
    report.py
    cli.py
test/                        # 按 Host/Python/Client 分域
scripts/                     # release/audit/ops 与兼容测试入口
docs/
```

## 3. 依赖方向

```text
src/modules/* ─┐
src/routes      ├─→ src/core/* ─→ src/core/adapters/* ─→ 外部世界
                │        └────→ src/contracts/*
src/host/index.js 只做装配，不写业务逻辑
src/render/*   ─→ 纯数据（不 import core、不做 I/O）

Python: auris.cli / auris.report
          ↓
      auris.features / content_class / transcription / anchors / changes
          ↓
      auris.audio_io
```

禁止循环依赖；工具之间不要互相 import；Python 测量模块不要 import CLI/报告。

## 4. 公共契约（不可随手改）

这些是插件对 DSH、工具调用方和已有数据的“导出表”：

- DSH Host 入口导出形状：根 `index.js` 的 `name` / `inject` / `apply` 行为。
- 工具名、参数名、回执字段、错误语义。
- 配置键、环境变量（包括历史 `XIYOUNG_*`）、HTTP 路由。
- Python 脚本的 CLI 参数、输出文件路径和 JSON/Markdown 字段。
- `lib/prosody.py` 等兼容 facade 的公开函数（`speaker_diarize.py` 仍会 `import prosody as P`）。
- 缓存复用键：Python 源码拆分后必须对**整个 Python 源码包**做指纹，不能只 hash `prosody.py` 入口。

改这些契约时：先写 ADR/说明，更新测试和 CHANGELOG，再发版。内部实现、私有函数、私有文件可以自由调整。

## 5. 模块约定

### Host 模块

每个业务模块通过 `index.js` 导出表提供工具/路由/渲染器，例如：

```js
export const id = 'prosody'
export function createProsodyModule({ services }) {
  return { id, tools, routes, renderers }
}
```

`src/host/index.js` 静态装配所有模块，不动态 `import()`；不引入 DI 框架，依赖通过参数显式传入。

### Python 模块

- 实现放 `lib/auris/`；`lib/prosody.py` 只做兼容 facade + CLI。`lib/video_watch.py`、`lib/speaker_diarize.py`、`lib/speaker_compare.py`、`lib/image_watch.py` 作为独立领域入口保留，内部可再拆但对外路径不变。
- 模块公开函数用 `__all__` 或清晰的导出列表；避免模块级可变全局状态。
- 测量结果保持现有字段；新增字段只能追加，不删除/改名。
- 每个模块至少有一个对应的 Python 回归测试。

### Client 模块

- 源码在 `src/client/`，由 `scripts/build-client.mjs` 生成根 `client.js`。
- 保持 `window.__ModuleLoader__.load({ id: 'dsh-auris-oculi', factory: (require) => ... })` 格式。
- UI 只通过 `api.js` 调 Host；不要在页面里重复业务规则。

### 实验层

新算法/新后端/突破边界的尝试放 `src/modules/experimental/` 或 `lib/auris/experimental/`，默认关闭或显式注册；稳定核心不依赖实验层。实验失败可以整体删除，不影响现有功能。

## 6. 测试与协作

- `npm test`：Host JS 回归（smoke/host/audit/diar contract/metric guidance/reuse/perception summary）。
- `node scripts/build-client.mjs && node --check client.js`：Client 构建与语法检查。
- `python scripts/test_oscillation.py`、`python scripts/test_requirements.py` 等：Python 回归（部分测试依赖本地模型/测试音频）。
- 新增/改动模块时，同时更新对应模块 README、CHANGELOG 和测试。
- 未来协作者：按模块认领；先看 `docs/modules/` 的职责和公开接口，再改内部实现。CI/PR 保护可在协作人数增加后启用。

## 7. 当前状态

已完成第一轮切分：

- Host：根 `index.js` 为 12 行薄入口，实现在 `src/contracts/`、`src/core/`、`src/modules/`、`src/host/`。
- Python：`lib/prosody.py` 为 facade + CLI，实现在 `lib/auris/`；其余 Python 入口保持独立领域文件。
- Client：`src/client/` 源码经 `scripts/build-client.mjs` 生成 `client.js`。
- 测试：JS/Python/Client 回归均通过；`test_requirements.py` 仍有两项与结构无关的环境失败（缺测试音频 / fixture 缺 `state`）。

后续新增功能优先进入现有模块或实验层，不继续堆进入口文件。

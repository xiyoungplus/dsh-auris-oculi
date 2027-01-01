# Auris Oculi 架构

这份文档定义插件的**长期结构边界**，并记录 0.40.0 的实际目录与已知债务。目标不是追求文件数量，而是让持续更新、局部修改和多人协作都可控。

> 当前版本 **0.40.0**（发布候选，尚未发布到 npm）。新增/修改代码前先读本文和 [模块索引](modules/README.md)；测试入口见 [TESTING.md](TESTING.md)。

## 1. 核心原则

- **模块化单体**：一个 npm 包、一个 DSH 插件；内部按职责拆成有明确导出表的模块。不做二进制 DLL、动态加载或第二套插件系统。
- **DLL 式导出表**：每个业务模块的 `index.js` / Python 包的 `__init__.py` 是对外接口（类似 DLL 的导出表）。装配层只从导出表取实现；其他模块不得直接 import 内部文件。新增导出要写进导出表，私有文件可自由调整。
- **单向依赖**：契约 → 核心服务 → 业务模块 → 装配层。工具/路由调用服务，服务不反向依赖工具；Python 的测量模块不反向依赖 CLI/报告。**当前仍有一些已知的横向依赖与深层 import，见 §3.1；新代码不要扩大它们。**
- **按变化频率分层**：稳定契约和基础测量在内层；模型/转写/下载等易变外部世界放在 `src/core/` 与 `lib/auris/` 的对应模块；新算法先放实验层。
- **兼容入口保留**：根 `index.js`、根 `client.js`、`lib/prosody.py` 等旧路径继续可用，内部实现可以替换。
- **一次改动一个模块**：功能改动尽量只碰一个模块；跨模块契约变更必须写清 CHANGELOG，并更新测试。

## 2. 目录（0.40.0 实际结构）

```text
index.js                     # Host 薄入口，只 re-export src/host（name / inject / apply）
client.js                    # Client 构建产物（由 src/client 生成，不手改）
package.json                 # 版本、exports、files 发布白名单、npm scripts
cordis.patch.yml             # DSH 插件挂载声明
src/
  contracts/                 # 跨模块契约（纯常量/纯数据）
    plugin.js                #   插件标识 name / inject
    tools.js                 #   8 个工具名 TOOL_NAMES
    routes.js                #   39 条 HTTP 路由 ROUTES
    config-schema.js         #   BUILTIN_DEFAULTS（53 个配置键）与 PRESETS
    env.js / jobs.js / media.js / probe.js / cache.js
  core/                      # 稳定基础设施（服务）
    config.js                #   配置读写、envOverrides、预设合并
    models.js                #   模型调用与 DSH/Ollama/OpenAI 分发（dshGenerate 等）
    runtime.js               #   Python/ffmpeg/yt-dlp 探测、pythonEnv、runProcess
    jobs.js                  #   通用任务与日志
    health.js                #   环境体检
    labels.js                #   标注读写（唯一不可再生数据）
    media.js / migrate.js / paths.js / sources.js / http.js / fs.js / python-source-hash.js
  modules/                   # 业务域（各自 index.js 是导出表）
    prosody/                 #   index.js jobs.js tools.js render.js reuse.js anchors.js
    toolbox/                 #   index.js tools.js analyze.js job-kinds.js
    media-clip/              #   index.js jobs.js tools.js
    speakers/                #   index.js jobs.js tools.js render.js
    maintenance/             #   index.js cache.js download-models.js
  host/                      # composition root：只装配
    index.js                 #   apply()：注入服务、建目录、恢复任务、注册路由/工具、清理副作用
    tools.js                 #   TOOL_IMPLEMENTATIONS：契约名 → 工具定义
    routes/                  #   analyze/cache/config/health/jobs/labels/media-clip/prosody/speakers
  client/                    # 浏览器源码（构建到根 client.js）
    api.js constants.js plugin.js storage.js styles.js utils.js
    components/*.js          #   ClipCard/ProsodyCard/SpeakerCompareCard/CacheCard/ReportCard/EnvCard/ConfigCard/LogCard/ToolboxIcon
    pages/ToolboxPage.js     #   报告 / 运行 / 音频 / 配置 四个页签
    README.md                #   Client 分层与构建说明
lib/
  prosody.py                 # Python 兼容 facade + CLI（公开函数/常量，供旧 import 与 CLI 使用）
  video_watch.py             # 独立领域入口：视频抽帧/拼图/视觉模型
  speaker_diarize.py         # 独立领域入口：实验性说话人分离
  speaker_compare.py         # 独立领域入口：声纹比对
  image_watch.py             # 独立领域入口：识图
  list_models.py             # 模型列表
  auris/                     # Python 实现包
    __init__.py              #   导入前检查核心依赖
    analysis.py              #   测量聚合（pitchOscillation、dB 等）
    audio_io.py              #   解码/读取/下载
    features/                #   pitch.py loudness.py spectral.py voice_activity.py
    transcription.py         #   转写、后处理、分段
    content_class.py         #   内容分类、非言语、背景声
    anchors.py changes.py sound_map.py report.py speakers.py baseline.py config.py cli.py
  metric-guidance.mjs        # Host 侧共用的指标边界纯逻辑
  perception-summary.mjs     # Host 侧共用的感知摘要纯逻辑
  prosody-reuse.mjs          # Host 侧共用的复用键纯逻辑
scripts/                     # 构建、测试、审计、发布与运维脚本
docs/                        # 当前指南、研究记录、历史快照（见 docs/README.md）
models/                      # 可选模型放置说明（.onnx 等不入库）
locale/ assets/              # 界面文案、探测图等资源
.github/ISSUE_TEMPLATE/      # issue 模板
```

> 早期设计稿里出现过的 `src/routes/`、`src/render/`、`src/core/adapters/`、`test/` **并不存在**：路由在 `src/host/routes/`，渲染/回执在 `src/modules/<name>/render.js`，外部适配在 `src/core/` 各服务内，测试脚本统一在 `scripts/`。

## 3. 依赖方向

```text
src/host/index.js（装配）
  ├─→ src/host/tools.js ─→ src/modules/*/index.js ─→ src/modules/*/*.js
  ├─→ src/host/routes/*.js ─→ src/core/* + src/modules/*
  └─→ src/contracts/*

src/modules/* ─→ src/core/* ─→ src/contracts/*
src/client/* ─→ HTTP /auris-oculi/*（经 api.js）
lib/*.py 入口 ─→ auris.*（analysis/report/cli/…）─→ auris.features / content_class / transcription / anchors / changes ─→ auris.audio_io
```

- `src/host/index.js` 只做装配：注入 DSH 服务、建目录、恢复历史任务、注册路由与工具、挂清理副作用；不写业务逻辑。
- `src/host/tools.js` 的 `TOOL_IMPLEMENTATIONS` 是工具注册表，键序即注册顺序（`media_clip` → `prosody_analyze` → `speaker_compare` → `speaker_diarize` → `toolbox_analyze` → `toolbox_job` → `toolbox_cache_clean` → `toolbox_doctor`）。
- `src/modules/*/render.js` 把落盘结果转成回执/文本/摘要，会读本模块产物并复用 `lib/*.mjs` 纯逻辑；不要把业务判断塞进客户端。
- `lib/*.mjs` 是不依赖 Host 的纯逻辑，供 Node 侧渲染/复用使用；改它们要同时跑 JS 测试。
- 禁止新增循环依赖；工具之间不要互相 import；Python 测量模块不要 import CLI/报告。

### 3.1 已知依赖债务（0.40.0 现状）

以下与“严格单向 + 只走导出表”的理想还有差距，属于待收敛项，不要在新增代码里继续扩大：

- 部分 `src/host/routes/*.js` 直接 import 模块内部文件（例如 `../../modules/prosody/jobs.js`、`../../modules/toolbox/analyze.js`），而不是只经 `src/modules/<name>/index.js`。
- 业务模块之间存在横向引用：`toolbox/analyze.js` → `prosody/reuse.js`；`toolbox/job-kinds.js` → `prosody` / `media-clip` / `speakers` 的 jobs 与 render；`maintenance/cache.js` → 各模块 jobs。
- `prosody/anchors.js` 读取 `toolbox/analyze.js` 的任务表。

收敛方向：先把跨模块调用提升到导出表或独立服务，再逐步消除深层 import；改动时以现有测试为安全网（见 [TESTING.md](TESTING.md)）。

## 4. 公共契约（不可随手改）

这些是插件对 DSH、工具调用方和已有数据的“导出表”：

- DSH Host 入口导出形状：根 `index.js` 的 `name`（0.40.0 起为 `dsh-auris-oculi`，与包名一致）/ `inject` / `apply` 行为（实现来自 `src/contracts/plugin.js` 与 `src/host/index.js`）。
- 工具名（`src/contracts/tools.js`，共 8 个）、参数名、回执字段、错误语义。
- HTTP 路由（`src/contracts/routes.js`，共 39 条，前缀 `/auris-oculi/`；旧前缀 `/xiyoungtools/` 在 0.40.0 作为 deprecated 兼容别名再挂一版，下个版本移除）、配置键（`src/contracts/config-schema.js`，共 53 项）、环境变量（`XIYOUNG_*` 在 0.40.0 迁移中不改名，继续兼容）。
- Python 脚本的 CLI 参数、输出文件路径和 JSON/Markdown 字段。
- `lib/prosody.py` 等兼容 facade 的公开函数（`speaker_diarize.py` / `speaker_compare.py` 仍会 `import prosody as P`）。
- 缓存复用键：Python 源码拆分后必须对**整个 Python 源码包**做指纹（`lib/prosody.py` + `lib/auris/**/*.py`），不能只 hash `prosody.py` 入口。
- 客户端构建产物格式：`window.__ModuleLoader__.load({ id: 'dsh-auris-oculi', factory: (require) => ... })` 与插件 id。

改这些契约时：先写 ADR/说明，更新测试和 CHANGELOG，再发版。内部实现、私有函数、私有文件可以自由调整。

## 5. 模块约定

### Host 业务模块（`src/modules/<name>/`）

每个业务模块用 `index.js` 做导出表，只导出本域对外的函数/对象；装配层与路由从导出表取用：

```js
// src/modules/prosody/index.js（示意）
export { prosodies, loadProsodies, startProsody, readProsodyCurves } from './jobs.js'
export { prosodyAnalyzeTool } from './tools.js'
```

- `src/host/index.js` 静态装配所有模块，不动态 `import()`；不引入 DI 框架，依赖通过参数显式传入。
- 新工具在 `src/host/tools.js` 的 `TOOL_IMPLEMENTATIONS` 登记；新路由在 `src/contracts/routes.js` 定义路径，再由 `src/host/routes/` 注册。
- 模块内部按职责拆文件（`jobs` / `tools` / `render` / `reuse` / `anchors`），不要把逻辑堆回根 `index.js`。

### Python 模块（`lib/`）

- 实现放 `lib/auris/`；`lib/prosody.py` 只做兼容 facade + CLI。`lib/video_watch.py`、`lib/speaker_diarize.py`、`lib/speaker_compare.py`、`lib/image_watch.py` 作为独立领域入口保留，内部可再拆但对外路径不变。
- 模块公开函数用 `__all__` 或清晰的导出列表；避免模块级可变全局状态（facade 里的 `_BACKEND_USED` 等通过属性代理转发）。
- 测量结果保持现有字段；新增字段只能追加，不删除/改名。
- 每个模块至少有一个对应的 Python 回归测试（见 [TESTING.md](TESTING.md)）。

### Client 模块（`src/client/`）

- 源码在 `src/client/`，由 `scripts/build-client.mjs` 组装生成根 `client.js`；构建只做分层拼装，不转译、不引入 JSX/第三方依赖。
- 每个文件导出工厂函数；新增模块要在 `scripts/build-client.mjs` 的 `MODULES` 按依赖顺序登记，再运行 `node scripts/build-client.mjs`（详见 [src/client/README.md](../src/client/README.md)）。
- 保持 `__ModuleLoader__` 格式、插件 id 和 UI 行为；UI 只通过 `api.js` 调 Host，不要在页面里重复业务规则。
- `client.js` 是生成产物，不要直接手改；`node scripts/build-client.mjs --check` 与 `node scripts/test-client-build.mjs` 会检查一致性。

### 实验层

- 新算法/新后端/突破边界的尝试放 `src/modules/experimental/` 或 `lib/auris/experimental/`，默认关闭或显式注册；稳定核心不依赖实验层。实验失败可以整体删除，不影响现有功能。
- **当前仓库尚无 `experimental/` 目录**；已有实验性能力（如 `speaker_diarize` 的 pyannote 后端）仍在正式模块内，但对外明确标注实验性/不可信。

## 6. 测试与协作

- `npm test`：Host JS 回归（smoke / host / audit-config / diar contract / metric guidance / reuse / perception summary / sound events）**并包含** client 构建检查（`node scripts/test-client-build.mjs`），共 9 项。
- Client：`node scripts/build-client.mjs` 生成，`node scripts/build-client.mjs --check` 只校验，`node scripts/test-client-build.mjs` 验证可重复/形状/文案/渲染冒烟；另有 `node scripts/test-envcard.mjs`。
- Python：`python scripts/test_oscillation.py`、`python scripts/test_requirements.py` 等；部分测试依赖本地模型/测试音频（`testdata/` 不入库）。
- 完整矩阵、已知环境限制和诊断入口见 [TESTING.md](TESTING.md)。
- 新增/改动模块时，同时更新对应模块文档、CHANGELOG 和测试。
- 未来协作者：按模块认领；先看 `docs/modules/` 的职责和公开接口，再改内部实现。CI/PR 保护可在协作人数增加后启用。

## 7. 当前状态

第一轮结构切分已完成（随 0.40.0 发布候选，尚未发布到 npm）：

- Host：根 `index.js` 为薄入口（只 re-export `src/host`），实现在 `src/contracts/`、`src/core/`、`src/modules/`、`src/host/`。
- Python：`lib/prosody.py` 为 facade + CLI，实现在 `lib/auris/`；其余 Python 入口保持独立领域文件。
- Client：`src/client/` 源码经 `scripts/build-client.mjs` 生成 `client.js`。
- 计数不变：8 个工具、39 条路由、53 个配置键；当前版本 **0.40.0**（发布候选，未发布到 npm）。
- 0.40.0 在结构切分之上加入 P1 声音事件时间轴（`soundEvents` / `soundEventQuery` / `quiet`）与 P2 实验性分人提示（`overlaps` / `tracks` / `aligned`）；边界不变，不判断声源、真实身份或谁打断谁。详见 [CHANGELOG](../CHANGELOG.md)。
- 测试：JS/Client/Python 回归与 Bilibili E2E 已通过（2026-12-30 E2E 24 步：**23 pass / 0 fail / 1 skip**，唯一 skip 为缺真实 CAM++ 模型；`npm test` 9 项全部通过）；`test_requirements.py` 在带齐依赖的 venv 全通过，缺 `testdata/` 的用例 SKIP。详见 [TESTING.md](TESTING.md)。
- 已知债务见 §3.1；后续新增功能优先进入现有模块或实验层，不继续堆进入口文件。

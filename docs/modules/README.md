# 模块索引

先读 [架构说明](../architecture.md)，再按需要进入对应模块。当前版本 **0.40.0**（发布候选，尚未发布到 npm）；测试与诊断入口见 [TESTING.md](../TESTING.md)。

## Host 侧

| 模块 | 位置 | 公开入口 | 职责 |
|---|---|---|---|
| Host 装配 | `src/host/index.js`、`src/host/tools.js`、`src/host/routes/` | 根 `index.js` re-export `name` / `inject` / `apply` | 注入 DSH 服务、建目录、恢复任务、注册工具与 39 条路由、挂清理副作用 |
| 契约 | `src/contracts/` | `plugin.js` `tools.js` `routes.js` `config-schema.js` 等 | 插件标识（`name` = `dsh-auris-oculi`）、8 个工具名、39 条路由（前缀 `/auris-oculi/`，旧 `/xiyoungtools/` 仅一版 deprecated 别名）、53 个配置键与预设、回执/任务常量 |
| 核心服务 | `src/core/` | `config.js` `models.js` `runtime.js` `jobs.js` `health.js` `labels.js` `paths.js` `sources.js` `http.js` `media.js` `migrate.js` `fs.js` `python-source-hash.js` | 配置、模型分发、Python/ffmpeg 运行时、任务、体检、标注、路径迁移、HTTP 小工具 |
| 业务 · prosody | `src/modules/prosody/` | `index.js`（`jobs` / `reuse` / `anchors` / `render` / `tools` 的导出） | 韵律分析任务、结果复用、锚点、回执渲染、`prosody_analyze` 工具 |
| 业务 · toolbox | `src/modules/toolbox/` | `index.js` | 一站式分析、任务查询/清理/体检工具、任务类型索引 |
| 业务 · media-clip | `src/modules/media-clip/` | `index.js` | 片段截取任务与 `media_clip` 工具 |
| 业务 · speakers | `src/modules/speakers/` | `index.js` | `speaker_compare` / `speaker_diarize` 工具、分离任务与结果审阅 |
| 业务 · maintenance | `src/modules/maintenance/` | `index.js` | 缓存统计/清理、可下载模型清单 |
| Client | `src/client/` | `scripts/build-client.mjs` → 根 `client.js` | Web UI 源码（四页签：报告 / 运行 / 音频 / 配置）与构建；见 [src/client/README.md](../../src/client/README.md) |

## Python 侧

| 模块 | 位置 | 公开入口 | 职责 |
|---|---|---|---|
| Python 实现包 | `lib/auris/` | `lib/auris/__init__.py` | 音频 I/O、测量特征、转写、内容分类、锚点、变化点、声音地图、报告、CLI、说话人 |
| 特征子包 | `lib/auris/features/` | `pitch.py` `loudness.py` `spectral.py` `voice_activity.py` | 基频/响度/频谱/语音活动 |
| Python 兼容入口 | `lib/prosody.py` | 同名公开函数 + CLI | 兼容 facade + CLI；实现转发到 `lib/auris/` |
| Python 独立领域入口 | `lib/video_watch.py` `lib/speaker_diarize.py` `lib/speaker_compare.py` `lib/image_watch.py` `lib/list_models.py` | 各自 CLI / 模块函数 | 保留原路径；`speaker_diarize.py` / `speaker_compare.py` 仍 `import prosody as P` |
| Host 共享纯逻辑 | `lib/metric-guidance.mjs` `lib/perception-summary.mjs` `lib/prosody-reuse.mjs` | ES module 导出 | 指标边界、感知摘要、复用键的纯函数，供 `src/modules/*/render.js` 等使用 |

## 构建与脚本

| 位置 | 作用 |
|---|---|
| `scripts/build-client.mjs` | 按 `MODULES` 清单把 `src/client/` 组装成根 `client.js`（`--check` 只校验） |
| `scripts/test-client-build.mjs` | 构建可重复、loader/形状、文案、渲染冒烟 |
| `scripts/smoke.mjs` | 整页渲染冒烟 |
| `scripts/test-host.mjs` | Host 回归（隔离目录，不碰真实数据） |
| `scripts/audit-config.mjs` | 配置项 × 工具参数 × 环境变量/UI 通路审计 |
| `scripts/audit-market.mjs` | 发布清单/声明审计（`npm run audit:market`） |
| `scripts/test_diar_contract.mjs` `test_metric_guidance.mjs` `test_prosody_reuse.mjs` `test_perception_summary.mjs` | 分域契约回归，均接入 `npm test` |
| `scripts/test-envcard.mjs` `mutate-envcard.mjs` | EnvCard 专项与变异测试 |
| `scripts/test_oscillation.py` `test_requirements.py` `test_sound_map.py` `test_postprocess.py` `regression_content_class.py` `test_diar_backend.py` | Python 回归（部分依赖模型/`testdata/`） |
| `scripts/test_prosody_reuse_e2e.mjs` | 可选复用端到端（需带 librosa 的 Python） |
| `scripts/release.mjs` `switch-mode.mjs` `clean-pycache.mjs` `check_after_restart.py` | 发布/切换/清理/自检辅助（发布以 INSTALL 的 staged 流程为准） |

## 改动规则

- 只改一个模块的内部实现时，不需要改其他模块的 import。
- 改模块导出表、工具参数、回执字段、配置键、路由或 Python CLI 输出时，视为公共契约变更：更新测试、文档和 CHANGELOG。
- 不在其他模块里直接 import 某模块的私有文件；需要复用的纯逻辑先提升为 `src/contracts/`、`src/core/` 服务或 `lib/*.mjs`。当前仍存在的深层 import/横向依赖见 [架构 §3.1](../architecture.md#31-已知依赖债务0400-现状)。
- 新功能优先做成独立模块或实验模块，不要继续把逻辑堆进根 `index.js`、`lib/prosody.py` 或 `src/client/` 单文件。
- 新增模块的最小清单：`src/modules/<name>/index.js`（导出表）→ 在 `src/host/tools.js` / `src/host/routes/` 装配 → 契约写入 `src/contracts/` → 测试接入 `npm test` → 更新本页、架构、CHANGELOG。
- 改 Client：在 `src/client/` 新增/修改文件 → 在 `scripts/build-client.mjs` 的 `MODULES` 登记 → `node scripts/build-client.mjs` → `node scripts/test-client-build.mjs`。
- 改 Python：优先改 `lib/auris/` 实现；`lib/prosody.py` 只保留 facade/CLI 转发；改完跑对应 Python 回归。

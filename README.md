# Auris Oculi 感知工具箱

给 agent 的**本地音视频感知层**：把视频、音频或图片变成**可核对的转写**、**可回指的时间锚点**和**有边界的测量**。

> auris（耳）+ oculi（眼），拉丁语。

[![npm](https://img.shields.io/npm/v/dsh-auris-oculi)](https://www.npmjs.com/package/dsh-auris-oculi)
[![license](https://img.shields.io/badge/license-GPL--3.0-blue)](LICENSE)

## 它是什么

- **转写**：SenseVoice / Whisper，本地生成带时间点的文本；默认做繁简归一和标点还原。
- **测量**：音高、响度、频谱、语速等客观数字，附逐字段适用范围和边界警告。
- **全片地图**：`soundMap:true` 按 2 秒/格列响度、有没有人声、基频中位数和疑似在唱，适合两小时影片先定位再细听。
- **声音事件**：`soundEvents` 列出稳定音调（`tone`）和低电平/静音段（`quiet`），可用 `soundEventQuery` 按 kind/频率/时间过滤；只作候选，不判断声源。
- **锚点**：每句话可回指原音频秒数，方便复核和引用。
- **画面**：视频抽帧拼图、视觉描述、OCR；音视频对照只标注，不裁决。
- **比对**：`speaker_compare` 判断两条明确音频是否同一个人；`speaker_diarize` 只是不可靠的实验分组工具。
- **实验分人提示**：`speaker_diarize` 候选可带重叠区间、匿名候选组摘要，以及可选对齐后的同簇问答冲突提示；仍不确认身份、不改变 `unverified` / `needs_review` 边界。

**默认先给感知摘要。** `prosody_analyze` 默认 `detail:"brief"`，返回 `perceptionSummary`（声音类型、转写是否可用、变化点、少量本段描述、局部滑移提示、边界和下一步）；传 `detail:"full"` 才展开完整声学指标。`toolbox_analyze` 的声音侧也带 `perceptionSummary`。

**结果可复用。** 同一条本地文件、同一组参数、同一脚本/依赖/模型条件会命中已有结果；回执标 `reused` / `reuseFromJob`，传 `reuse:false` 强制重算。

## 安装

```bash
dsh plugin --profile web add dsh-auris-oculi
```

然后在 DSH 插件面板启用；配置与诊断在 **设置 → Auris Oculi 感知工具箱**，打开页面先点「检查环境」。依赖按功能装，详见[安装指南](docs/INSTALL.md)。最短依赖是 **ffmpeg**；韵律分析还需要 Python + librosa。

0.40.0 起品牌与路径统一为新名：插件 `name` 为 `dsh-auris-oculi`，HTTP 路由前缀 `/auris-oculi/*`，数据目录 `~/.dsh/auris-oculi/`（首次启动自动迁移旧的 `~/.dsh/xiyoungtools/`）。旧路由 `/xiyoungtools/*` 保留一版兼容别名（deprecated）；`XIYOUNG_*` 环境变量不改名。

当前版本 **0.40.0**（发布候选，尚未发布到 npm；npm 公开版本仍为 0.32.5），完整历史见 [CHANGELOG.md](CHANGELOG.md)。开发与测试先跑 `npm test`（含 client 构建检查）；测试矩阵见 [docs/TESTING.md](docs/TESTING.md)，结构约定见 [docs/architecture.md](docs/architecture.md)。

## 八个工具

| 工具 | 用途 | 注意 |
|---|---|---|
| `toolbox_analyze` | 一条视频/音频/图片：画面+声音一起看 | 声音侧带摘要；画面依赖视觉模型 |
| `media_clip` | 从视频/音频截一段 | 支持精确/快速模式 |
| `prosody_analyze` | 声音测量、转写、锚点；默认 `detail:"brief"` | 完整数字传 `detail:"full"` |
| `speaker_compare` | 两条明确音频是否同一个人 | 4 秒以上；按后端使用阈值 |
| `speaker_diarize` | 实验性多人分组 | ⛔ 不是可信发言人名单；常见问题请用 `speaker_compare` |
| `toolbox_job` | 查任务进度和结果 | 支持 `detail:"full"` 查看 prosody 完整结果 |
| `toolbox_cache_clean` | 清理中间产物、下载缓存 | `labels` 永不清理 |
| `toolbox_doctor` | 依赖、可用性、磁盘占用体检 | 缺什么会说明影响 |

每个工具的参数、返回字段和限制见[工具手册](docs/TOOLS.md)。

## 边界

- **不判断情绪。** 声学测量和转写只提供可核对的事实；不把“愤怒/试探/身份”当结论。
- **不把 `speaker_diarize` 当发言人名单。** 默认 Resemblyzer 的结果标 `unverified` 时不会返回可用的 `segments/groups`，`speakerCount:null` 表示“不结论”，不是 0 人。
- **数字有范围。** dB 系列和自研音高振荡只在本段内有意义，不能跨录音当绝对音量或 Praat jitter；跨录音响度看 LUFS。完整速查见[指标指南](docs/metrics-guide.md)。
- **转写、OCR、视觉描述都可能错。** 它们是自动识别或模型观察，不是原文；引用前核对原音频/原图。
- **唱歌歌词不在保证范围。** `soundMap.singingLike` / `singingRuns` 只是规则粗筛，不代表能转写歌词；SenseVoice 中文模型对英文演唱不保证，`forceTranscribe` 只解决被预检跳过。需要歌词请用 Whisper large-v3 或外部歌词源，并核对原音频；B 站无字幕轨时不要声称有逐句歌词。
- **跨设备尚未验证。** 换麦克风、噪声环境、压缩/降噪后的声纹和转写表现仍需补测。
- **本地不等于全部离线。** 韵律、转写、截取、声纹在本机；启用远程模型或 `semantic:true` 时，文本/画面会发给所选模型服务。见[网络去向](docs/网络去向.md)。

## 文档

完整目录、当前指南与研究/历史记录的区分见 **[docs 文档索引](docs/README.md)**。

- [安装指南](docs/INSTALL.md) · [工具手册](docs/TOOLS.md) · [界面说明](docs/UI.md)
- [配置参考](docs/CONFIG.md) · [指标指南](docs/metrics-guide.md) · [集成方接口](docs/INTEGRATION.md)
- [测试与诊断](docs/TESTING.md) · [架构说明](docs/architecture.md) · [模块索引](docs/modules/README.md)
- [项目介绍](docs/INTRO.md) · [实现细节](docs/DETAIL.md) · [参与开发](CONTRIBUTING.md)
- [更新日志](CHANGELOG.md)

## 许可

**GPL-3.0-or-later**。本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。不冒充官方插件。完整条文见 [LICENSE](LICENSE)。

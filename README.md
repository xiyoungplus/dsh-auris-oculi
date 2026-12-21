# Auris Oculi 感知工具箱

给 agent 装上**耳朵和眼睛**：把一段视频、音频或图片变成**能核对的字**、**能复现的数**、**能对照的画面**。

> auris（耳）+ oculi（眼），拉丁语。

[![npm](https://img.shields.io/npm/v/dsh-auris-oculi)](https://www.npmjs.com/package/dsh-auris-oculi)
[![license](https://img.shields.io/badge/license-GPL--3.0-blue)](LICENSE)

---

## 它解决什么问题

人听一段声音能说出很多：**说了什么**、怎么说的、声音抖不抖、有没有背景声。
但这些**感觉**没法量化，也就没法比较、没法复核。

插件负责六件事，**每一件都只做测量，不做判断**：

| 块 | 做什么 | 产物 |
|---|---|---|
| **转写** | 声音 → 字，两个后端可选 | 文本 + 逐句时间点 |
| **锚点** | 每句话 → 原音频第几秒 | `unit_id` + `t_start`/`t_end` + 原句 |
| **声学** | 声音 → 客观数字；顺带认出「这不是说话」 | 一组客观指标 + 逐帧曲线 |
| **画面** | 视频 → 拼图 + 模型描述 + 字幕 | 画面报告（含 `字幕：` 行）|
| **识图** | 图片 → 模型描述 | 画面描述（`prompt` 可问指定问题）|
| **印证** | 把转写和画面摆在一起，**只标注，不裁决** | crossCheck 段 |

### 锚点：每句话能指回原音频

转写给的是「说了什么」，锚点补的是「**这句话在第几秒**」——两者是「可核对」的前提。

```json
{
  "unit_id": "u1",
  "audio_ref": "testdata/dialog30s.wav",
  "t_start": 0.0, "t_end": 3.84,
  "text_span": "現在我覺得大家還在堅持說我手作做的比AI做的好",
  "kind": "speech",
  "merge_of": null, "used_flag": null,
  "f0Median": 158.0, "dbMedian": -9.1
}
```

`t_start`/`t_end` 是**原音频的绝对秒**（用 `start` 截取时会补偿偏移）。

- `merge_of` / `used_flag` 编不出来的值就留 `null`——**锚点表是依据，里面出现假值整张表就不能用**
- `used_flag` 由生成侧回填（`POST /xiyoungtools/anchors-use`），三种状态分明：
  `null` 未判定 / `true` 用上 / `false` 明确没用上。**未判定不写成 false**

### 三块边界，写清楚

**一、不判断情绪。**
真实说话上，纯声学 7 类情绪分类实测 **34.3%**（随机 14.3%）——这条路走过一轮，是方向错了，不是没调好。
插件给「说了什么」和「怎么发声」，判断交给人。

**二、不自动判定「画面和转写是否一致」。**
画面来自 OCR（会认错字），转写来自 ASR（会听错音）。两个都可能错的来源互相印证，得到的
「一致」没有信息量。crossCheck 只做客观标注：列出画面里的字幕行、统计有/无字幕，
两路都没有时明说「既没有画面佐证，也没有转写」。**判定留给读者。**
实测无字幕是常态——48 格里 23 格没字幕，45 格里 14 格没字幕。

**三、识图给的是「模型看到的」，不是原文。**
视觉模型会看错字，尤其是小字、艺术字、表格数字。图片识别的产物和转写一样，
是**可核对的观察**，不是可以直接引用的原文。

---

## 安装

在 DSH 中安装已发布的 npm 包：

```bash
dsh plugin --profile web add dsh-auris-oculi
```

然后在 DSH 的插件面板里启用。配置与诊断入口在 **设置 → Auris Oculi 感知工具箱**（不是左侧栏入口）。

**装完先打开页面点「检查环境」**——缺什么它会列出来：

- **Python 组件**（韵律分析用）：直接点按钮装，1-2 分钟
- **ffmpeg**（音视频都用）：对 DSH 说一句「帮我装 ffmpeg」
- **模型**（语义分析 + 视频逐帧观看要）：见下方「模型」

不装也能用一部分功能，缺哪个它会说清哪些功能用不了、怎么补。

**只想要「耳朵」（不用视觉、不用声纹）？** 在 DSH 的工具白名单里只放行
`prosody_analyze` / `media_clip` / `toolbox_job` / `toolbox_doctor` 这 4 个即可，
不用改插件。配置示例见 [docs/INSTALL.md §1.6](docs/INSTALL.md#16-只想要耳朵不用视觉不用声纹)。

| 依赖 | 缺了会怎样 |
|---|---|
| **ffmpeg** | 所有音视频工具不可用 |
| Python + librosa | 韵律分析不可用 |
| yt-dlp | 只能处理本地文件（B 站链接不可用） |
| 模型（文字 + 视觉） | 语义分析、视频逐帧观看不可用 |
| 声纹后端 | 两个 `speaker_*` 工具不可用 |

### 转写后端

| 后端 | 速度 | 准确 | 装什么 |
|---|---|---|---|
| SenseVoice | 快（约 10 倍实时）| 中文同音字偶尔错（「一块真的」→ 实为「真的」）| `sherpa-onnx` + 模型 |
| **Whisper** | CPU 约 0.7–1.5 倍实时 | **明显更准**：人名、中英混说 | `openai-whisper` + 模型文件 |

`audio.transcribeBackend` 取值 `auto`（默认，有 SenseVoice 就用）/ `sensevoice` / `whisper`。
想要最准就填 `whisper`。

> 实测对比（同一批音频）：29 秒口语 SenseVoice「吃上**天的**早餐」「**走路现在**外面在下雨」，
> Whisper 为「吃上**三天的**早餐」「**现在**外面在下雨」；60 秒中英混说 SenseVoice 把人名错成
> 「刘**成**浩 / **Klyan**」并有大量乱码，Whisper 全对。

**Whisper 首次运行会从网上下载模型（medium 约 1.4 GB）**，下到 `~/.cache/whisper/`。
这之后所有识别都在本机完成。只想完全离线，就先用 SenseVoice，或提前把模型文件放好。
CUDA 不可用时自动走 CPU，只是慢。

#### Whisper 的一些内建行为（2026-12 实测）

- **默认开词级时间戳**（`XIYOUNG_WHISPER_WORD_TIMESTAMPS=1`）。
  不开时 Whisper 在唱歌/连续人声上会「对齐失败回退成整秒占位」——
  实测 27/27 段的时间戳都是整数，13 个字铺在 20 秒上。
  开了之后最长段 21.00s → 7.96s，整秒戳 27/27 → 1/28。**代价约 +64% 耗时**，可在配置页关。
- **语言自适应**：配置 `audio.language=zh` 时，先做一次语言检测；
  检测明显不是中文（置信度 < 50%）就按检测结果转写。
  不这样的话，**英文音频会被 Whisper 强行翻译成中文**——实测英文演讲 3 次都出中文译文。
- **静音跳过转写**：VAD 判定全程无人声（speech 占比 < 1%）时跳过转写。
  实测菜市场 110 秒纯环境音，Whisper 花 310 秒转出 70 字幻觉；跳过之后 28 秒。
- **帧长按需**：音频 ≥ 300 秒时分析帧长自动从 10ms 放粗到 20ms（基频计算快 2.4 倍）。
  短音频不受影响。

### 模型

模型分两条路，按机器情况选：

- **DSH 模型**：用 DSH 自带或在本机接入的模型服务（DeepSeek 账号、Ollama、各家 OpenAI 兼容服务），
  立即能用，消耗相应账号的 token；
- **本机 Ollama**：本地免费，但要装 Ollama + 拉模型（约 3 GB）。

> **去向**：画面理解与语义特征会走所选模型服务——本机 Ollama 画面不离开本机，
> OpenAI 兼容 / DSH 会让画面帧、以及 `semantic:true` 的转写文本离开本机。
> 韵律、转写、截取、声纹都在本机。想完全不外发，用 SenseVoice + 本机 Ollama 且不开语义。
> 完整口径见 [docs/网络去向.md](docs/网络去向.md)。

语义分析用**文字模型**，画面理解用**视觉模型**，可以分开选（`dshTextModel` / `dshVisionModel`，
留空则走 `dshModel`）。

#### 两个 provider 字段别混：一个选路，一个填服务名

配置页「模型服务」里有两个名字很像的下拉/输入框，它们**不在同一个抽象层**：

| 字段 | 填什么 | 取值 |
|---|---|---|
| `model.provider` | **走哪条路**（三选一） | `dsh` / `ollama` / `openai` |
| `model.dshProvider` | **走 `dsh` 这条路时，本机实际注册的哪个服务** | `deepseek-account` / `ollama` / `qoder` / `amd` / `trae` / … |

要点：

- `dshProvider` 的合法值**只有本机 DSH 运行时已经注册的**那些（配置页的下拉框列出的就是全部）。
  **不要在配置页或 `config.json` 里手打**，特别是**不要填模型名或推断档位之类的词**——
  填成本机没有注册的名字，插件加载时**看不出问题**（`health.dshLlmAvailable` 仍然为 `true`），
  直到第一次真正调用模型时才报 `no adapter registered for provider "xxx"`，而且每次调用都报。
- **留空是安全的**：留空 = 跟随 DSH 当前实际可用的那个服务，
  实现见 `dshProviderId()`，**不要手填一个名字进去猜**。
- 面板下拉框里选模型时，插件会**自动同时写入** `dshProvider` 和 `dshModel`（[client.js:2056](client.js#L2056)），
  所以正常情况下你只需要在面板里选一次，不需要去碰 `config.json` 里的这两个键。
- 出现 `no adapter registered for provider` 时的排查顺序：
  1. 看是不是**手填**了 `dshProvider`；
  2. 在配置页把「模型后端」切一下再切回 `dsh`，让面板自己重写这两个字段；
  3. 仍是报错再去看日志里 `provider` 到底传出去的是什么、和 `health.dshModels` 里列出的对不对得上。
- `model.name` / `model.host` / `model.apiKey` 是给 **Ollama / OpenAI 兼容**那两条路用的，
  选了 `dsh` 时它们不参与调用。DSH 的模型名 / 服务名只有 `dshProvider` + `dshModel` 两个入口。

---

## 八个工具

| 工具 | 做什么 | 可靠性 |
|---|---|---|
| `toolbox_analyze` | 一条视频/音频/图片：视频画面+声音同时看（直接吃 B 站链接），声音侧默认给 perceptionSummary + 转写，回执带 crossCheck 和锚点；**图片直接识别** | 好 |
| `media_clip` | 从视频/音频截一段 | 好 |
| `prosody_analyze` | 默认给 perceptionSummary（声音类型、转写、结构/变化、边界）+ 转写；`detail:"full"` 看完整数字 | 好（数字本身） |
| `speaker_compare` | 两条音频像不像同一个人 | **好**（4 秒以上） |
| `speaker_diarize` | 显式尝试实验性分组（已知人数、pyannote） | ⛔ **不是可信发言人名单**：默认后端未核实的结果不返回 `segments`，要比较指定音频用 `speaker_compare` |
| `toolbox_job` | 查任务进度（一个入口查所有任务） | 好 |
| `toolbox_cache_clean` | 清理中间产物（含下载缓存） | 好 |
| `toolbox_doctor` | 环境体检：依赖、可用性、磁盘占用 | 好 |

声音结果默认按**同一条本地文件的内容哈希 + 有效参数 + 脚本/依赖/模型状态**复用（`prosody_analyze` 与 `toolbox_analyze` 声音侧），
回执用 `reused`/`reuseFromJob` 标明来源，`reuse: false` 可强制重算；换内容或条件自动失效。详见[工具手册](docs/TOOLS.md)。
`prosody_analyze` 默认只渲染 `perceptionSummary` 和转写，不铺开全部数字；需要完整声学指标传 `detail: "full"`。

**每个工具的参数、返回字段、实测限制** → [工具手册](docs/TOOLS.md)

---

## 页面

左侧栏四个标签页（按职能分，操作与配置分离）：

```
报告         ← 历史任务与结果（只读）
运行         ← 运行日志 + 缓存清理
音频         ← 截取 | 韵律与转写 | 声纹（纯操作）
配置         ← 环境检查 + 模型服务 + 52 个配置项
```

顺序即用法：先做任务（音频）→ 再看结果（报告）→ 最后改设置（配置）。
各页面的功能和操作 → [界面说明](docs/UI.md)

---

## 配置

```
工具参数 > 环境变量 > config.json > 预设 > 内置默认
```

7 个分组、51 个配置项：`model` `video` `audio` `speaker` `changes` `limits` `ui`

最常用的几个（**★ 的只能在 `config.json` / 环境变量里改，配置页没有**）：

| 配置项 | 作用 | 默认 |
|---|---|---|
| `model.provider` | 用哪套推理引擎：`ollama` / `qoder` / `trae` / … | `ollama` |
| `model.dshProvider` | 在 DSH 里实际的模型服务名 | 空（跟随 DSH 当前可用的） |
| `model.dshModel` | 模型名（语义分析 + 画面理解） | 空 |
| `audio.transcribeBackend` | 转写后端：`auto` / `sensevoice` / `whisper` | `auto` |
| `audio.whisperModel` | Whisper 用哪一档：`small` / `medium` / `large-v3` | `medium` |
| `video.height` | 下载分辨率 | 1080 |
| `video.sheetWidth` | 拼图宽度（影响 OCR 精度） | 1000 |
| `video.density` | 抽帧策略：`budget` / `max` / `smart` | `budget` |
| ★ `model.maxConcurrency` | 全局同时打模型的请求上限（跨任务） | 1 |
| ★ `video.sceneThreshold` | `smart` 模式的画面变化阈值 | 0.3 |
| `speaker.backend` | 声纹后端 | `auto` |

完整列表（51 项）→ [配置参考](docs/CONFIG.md)

---

## 文档

| 文档 | 内容 |
|---|---|
| [**项目介绍**](docs/INTRO.md) | 想先看懂这是什么、为什么值得用 → 读这个 |
| [安装指南](docs/INSTALL.md) | 依赖清单、每个坑的解法、换机器 |
| [工具手册](docs/TOOLS.md) | 8 个工具的参数和限制 |
| [界面说明](docs/UI.md) | 四个标签页怎么用 |
| [配置参考](docs/CONFIG.md) | 53 个配置项 |
| [实现细节](docs/DETAIL.md) | 算法怎么做的、阈值怎么定的 |
| [声纹可靠性实测](docs/speaker-reliability.md) | 24 说话人的完整数据 |
| [情绪可行性实测](docs/emotion-findings.md) | 六套语料的测试结论 |
| [指标使用指南](docs/metrics-guide.md) | 每个数字能干什么、不能干什么 |
| [**集成方接口**](docs/INTEGRATION.md) | 别的插件怎么接「耳朵」：HTTP 路由、入参出参、最小示例 |
| [开发与贡献](CONTRIBUTING.md) | 怎么跑测试、哪些问题不用报 |
| [交接书](docs/HANDOVER.md) | 状态、失败结论、踩过的坑 |
| [**体验报告·文档层面**](docs/体验报告-文档层面.md) | 文档与边界的评价：定位、锚点、指标边界、痛点、改进建议 |
| [**体验报告·功能层面**](docs/体验报告-功能层面.md) | 8 个工具的实际运行体验：逐功能点评、体验不均衡、三个核心痛点 |
| [更新日志](CHANGELOG.md) | 每个版本做了什么 |

---

## 已知限制

- **说话人分离在真实录音上分不开人。** 2026-12-01 用 10 分钟多人讨论实测：
  552 句里 **502 句被并成同一个人**；换成更准的 CAM++ 后同样失败
  （句子两两相似度中位数 0.266，正好是「不同人」的基准），四组聚类阈值全部落在「90%+ 句子一簇」。
  根因不是参数——两个嵌入模型都在干净单人短句上训练，真实录音的背景声、
  麦克风差异、语速变化会把同一个人的向量打散。工具会返回 `caveats` / `contrast` / `pairSpan`
  等信号，但 `speakerCount` 基本不能当作「有几个人」的答案。
  **需要分辨说话人时请用 `speaker_compare`**（两条指定音频，4 秒以上）。
  工具显示的是 `needs_review` 候选或 `unverified` 无结果；`speakerCount: null` 是不结论，
  不是「零人」。不要用原报告文件绕过此状态，也不要根据模型聚簇猜人数不断重跑。
  完整实验数据见 [声音研究第二阶段探针](docs/sound-phase2-probes.md)。
- **OCR 可能读错字**：4B 视觉模型对中文画面不完美，小字正确率约 37%（同一水印 60 张读出 14 种）。
  大字字幕几乎全对。关键帧建议人工核对。
  这个数字在业界区间内：中文 5px 超小字上，最好的视觉模型只有 47%，Tesseract 只有 1-3%
  （[TinyHanzi, 2026](https://arxiv.org/abs/2611.38978)），且该论文确认**放大图像会让 OCR 更差**。
- **一次只跑一个同类任务**：视频、截取、韵律各自独立排队。
- **不判断情绪**：语义只给带原文依据的语言特征，韵律只给客观数字；
  「这句话是催还是试探」留给人判断，那需要标注样本。
- **微颤需要多样本**：单条录音的抖动数字可能只是噪声。
- **声纹比对需要长音频**：4 秒以下「不像」的结论不可信。
- **自研指标不可与文献直接对照**：`pitchOscillation` 不是 Praat 的 jitter
  （前者是 3-12Hz 带通后的音高振荡，单位半音；后者是周期级时长差，单位百分比）。
  `dbRange` / `dbInterSegStd` / `dbIntraSegStd` 都是**相对本段峰值**的，
  只在同一条音频内部可比；**跨录音比音量请用 `lufsIntegrated` / `lufsRange`**（LUFS）。
  工具回执会把与本段字段相关的 `metricWarnings` 排在数字前；完整速查见 [指标使用指南](docs/metrics-guide.md)。
- **跨设备未验证**：换麦克风、换嘈杂环境还没测。

---

## 版本与安装方式

当前版本 **0.31.0**。完整历史见 [CHANGELOG.md](CHANGELOG.md)。

### 三种装法

| 方式 | 命令 | 说明 |
|---|---|---|
| **npm（推荐）** | `dsh plugin --profile web add dsh-auris-oculi` | 从 npm 装已发布版本 |
| **GitHub** | `dsh plugin --profile web add github:xiyoungplus/dsh-auris-oculi` | 从公开仓库安装，跟随 main |
| **本地开发** | 见 [switch-mode.md](docs/switch-mode.md) | profile 里 link 到源码目录 |

装完在 DSH 的插件面板启用，从 **设置 → Auris Oculi 感知工具箱** 进入配置。

> **npm 与 GitHub 的关系**：两者版本号一致，但 npm 发布依赖于本机 token，
> 偶尔会落后一两个提交。想要最新代码请用 GitHub 方式。

### 发布前检查

发布新版本前必须全绿：

```bash
node scripts/test-host.mjs        # Host 单元测试
node scripts/audit-config.mjs     # 配置项三处齐（每个配置项都要有通路）
node scripts/smoke.mjs
python scripts/test_requirements.py
python scripts/test_oscillation.py
```

`audit-config.mjs` 是硬门槛——**新增配置项如果只在 Python 里读、没注入环境变量、没上配置页，
这个检查会红**。加配置项时三处要一起改。

---

## 参与

这个插件的数字都是实测出来的，所以**报「数字不对」比报 bug 更有用**。

- 发现问题 → 开 [issue](https://github.com/xiyoungplus/dsh-auris-oculi/issues/new/choose)
- 想改代码 → 先看 [CONTRIBUTING.md](CONTRIBUTING.md)
- **已知不会修的问题**（情绪识别、说话人分离精度）写在 CONTRIBUTING 里，请先确认不是这些

最需要的帮助不是加功能，是拿真实音频去试，然后说哪里的数字不对。

---

## 许可

**GPL-3.0-or-later**

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

收录或插件中心的可用性由 [dsh-plugin.org](https://dsh-plugin.org/) 与宿主版本决定。
本项目不冒充官方插件。

- **用**：随便用，个人、公司、商用都行
- **改**：可以改，改了自己用也没问题
- **分发**：如果把改过的版本发出去，必须也以 GPL-3.0 开源

不需要付费，也不需要联系我们。完整条文见 [LICENSE](LICENSE)。

> 为什么选 GPL：这里的每个数字和结论都是实测出来的，花了很多时间验证
> 「什么能做、什么做不到」。选 GPL 是希望改进能回流，而不是被拿走闭源后
> 让别人再踩一遍同样的坑。

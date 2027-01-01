# 配置参考

优先级（共五层）：`工具参数 > 环境变量 > config.json > 预设 > 内置默认`（左侧更高）

所有默认值都能改，界面里能用选的就不用手输。

### 模型后端

不只支持本地 Ollama：

| 后端 | 协议 | 适合 |
|---|---|---|
| **DSH** | DSH 自带模型服务 | **仅文字**（语义分析）；用 DSH 已有模型，立即能用，消耗账号 token。**不支持视频逐帧观看/识图** |
| Ollama | `/api/generate` | 本机或远程 Ollama |
| OpenAI 兼容 | `/v1/chat/completions` | LM Studio、vLLM、OneAPI、云端 API |

**去向（会不会离开本机）**：画面理解把画面帧发给所选后端——**本机 Ollama 不出本机**，
OpenAI 兼容会离开本机；**DSH 模型只支持文字**，语义语言特征（`prosody_analyze` 的
`semantic:true`）把**转写文本**发给 DSH 文字模型。韵律、转写、截取、声纹本身都在本机。
完整口径见 [网络去向.md](网络去向.md)。

**DSH 模型只用于文字**：语义分析走 `dshTextModel`（留空则走 `dshModel`）。当前没有 DSH
视频/图片桥接，`dshVisionModel` 没有调用方，**配置页已将该下拉停用（仅保留旧配置兼容）**；
**视频逐帧观看请把 `model.provider` 设为 `ollama` 或 `openai`**（`provider=dsh` 时视频会明确报错）。用贵模型做纯文字活不划算。

**模型列表自动扫描**：界面里点「重新扫描」会去后端拉列表，只显示支持视觉的模型（带大小标记）。

> DSH 的 `canSeeImage` 只是**声明**，不是事实。实测 22 个标 true 的模型里只有 10 个真能识图，
> 最典型的 `loomy` 三个模型全标 true 却全部拒答。可用能力探测（`/auris-oculi/model-probe`）实测。

#### 注意：`model.provider` 和 `model.dshProvider` 不是一回事

这两项的**范围**容易看混：

| 字段 | 它选的是什么 | 合法取值 | 是否参与模型名拼接 |
|---|---|---|---|
| `model.provider` | 走哪条路 | `dsh` / `ollama` / `openai` | 否 |
| `model.dshProvider` | 走 `dsh` 时，本机已注册的哪个服务 | 本机 DSH 的 `listProviders()` 返回的 id 之一（配置页面板下拉框里列出的就是全部） | **是** |
| `model.dshModel` | 模型名 | 本机实际可用的模型名 | **是** |

实际调用模型的参数是 `provider: model.dshProvider, model: model.dshModel`
（见 [src/core/models.js](../src/core/models.js) 的 `dshGenerate()`）。也就是说 `dshProvider` 不是「显示用」的字段，
它直接决定去哪找模型。两者填混的后果，如今天的实测：

```text
上报：provider = "buddy"    model = "glm-5v-turbo"
结果：no adapter registered for provider "buddy"
```

「buddy」是本机 DSH 的一个服务名，但不是某一档智商档位的名字——它根本不在
本机的注册表里（`health.dshModels` 里列出的 provider 为 `deepseek-account` / `ollama` / `qoder` /
`qodercn` / `trae` / `loomy` / `raccoon` / `amd` / `gemini` / `our-free-model` 等）。

**如何避免这个坑**：

1. `model.dshProvider` **留空**，让 `dshProviderId()` 自动跟随 DSH 当前可用服务；
2. 或者**只在配置页的下拉框里选**模型——选完会同时写 `dshProvider` 和 `dshModel`
   （源码在 [src/client/components/ConfigCard.js](../src/client/components/ConfigCard.js)，构建到 `client.js`），不需要你手工拼 `config.json`；
3. 如果一定要改 `config.json`：`dshProvider` 只能填配置页下拉框里出现过的值，
   验证方法是 `/auris-oculi/health` 返回的 `dshModels[].provider` 里能找到它。

相关故障的修复记录见 [CHANGELOG](../CHANGELOG.md) 的 a4a082b 一条。

实测本机：

```text
qwen3-vl:4b     3.3GB  · 视觉
qwen3.5:4b      3.3GB  · 视觉
bge-m3:latest   1.2GB  （纯嵌入，不显示在可选列表）
```

扫不到时退回手输。

### 转写后端

| 配置项 | 默认 | 说明 |
|---|---|---|
| `audio.transcribeBackend` | `auto` | `auto` / `sensevoice` / `whisper` |
| `audio.whisperModel` | `medium` | Whisper 模型：small / medium / large-v3 |
| `audio.postprocess` | `true` | 繁简归一 + 标点还原；配置页可关，环境变量 `XIYOUNG_AUDIO_POSTPROCESS=0` 覆盖 |

`auto`：有 SenseVoice 就用（快），没有退 Whisper。
想要最准的把 `transcribeBackend` 设成 `whisper`（CPU 上约 0.7 倍实时）。

模型由 openai-whisper 自动下载到 `~/.cache/whisper/`（可用
`XIYOUNG_WHISPER_MODEL` 覆盖模型名）。medium 约 1.4 GB。

### 转写后处理

默认输出简体中文；繁简归一用 `zhconv`，标点用本地 CT-Transformer。
缺组件或结果无法与分段逐字对齐时，保留识别器原文并标 `transcriptPostprocess.status = degraded`，
不中断声学分析。关闭后处理仍可做停顿断句，不做繁简归一；停顿句读不是语言标点。
标点模型可用环境卡的「标点模型（CT-Transformer）」按钮从 ModelScope 下载（约 280 MB，
`punct` 条目：`model.onnx` + `tokens.json`）。需要 `XIYOUNG_PUNCTUATION_DIR` 时，目录须有
`model.onnx` 与 `tokens.json`；默认在 `<TOOLBOX_HOME>/models/punct-ct-transformer/` 查找。
模型推理不访问网络。

### 模型下载镜像（环境变量）

模型下载路由（环境卡「下载」按钮，`POST /auris-oculi/download-models`）内置 ModelScope 源，
按「单模型覆盖 → 内置 ModelScope → `XIYOUNG_MODEL_MIRROR` → 官方 GitHub」换源，
逐文件校验大小/SHA-256 后原子落盘。相关环境变量：

| 变量 | 作用 |
|---|---|
| `XIYOUNG_MODEL_URL_<KEY>` | 单模型覆盖。`<KEY>`：`SENSEVOICE` / `PUNCT` / `PYANNOTESEG` / `ERES2NET` / `CAMPPLUS`。单文件模型填完整 URL；SenseVoice 保持旧语义，填**整包 tar** URL（设置后直接走整包，不再先试 ModelScope 分文件）；`punct` 等多文件模型只支持以 `/` 结尾的目录前缀 |
| `XIYOUNG_MODEL_MIRROR` | 一个或多个镜像项（逗号/分号/换行分隔）。目录前缀（以 `/` 结尾，或末段不是同名/同扩展名文件）会拼上文件本地名；完整文件 URL（末段同名或扩展名一致）原样使用，允许改名和 `?token=...` |

ModelScope 大文件会 302 到 `cdn-lfs-cn-1.modelscope.cn`，代理/防火墙需同时放行
`www.modelscope.cn` 和该 CDN 域（至少 `*.modelscope.cn`）。CAM++ / ERes2Net 没有可用的
ModelScope ONNX，只能走官方 GitHub 或上面的环境变量；`pyannoteSeg` 的官方 GitHub 兜底是
tar.bz2（自动解包并改名落盘）；ffmpeg 不在模型下载范围内，也没有内置镜像。
详见 [INSTALL.md](INSTALL.md)。

### 机况预设

| 预设 | 适合 |
|---|---|
| 低配 | 4GB 显存 / CPU 也能跑 |
| 均衡 | 8GB 左右（默认） |
| 高配 | 12GB+ 独显 |
| 纯 CPU | 无可用 GPU |

### 配置文件

`<TOOLBOX_HOME>/config.json`（`TOOLBOX_HOME` 即数据目录 `~/.dsh/auris-oculi/`，可用 `DSH_HOME` 改根目录；0.40.0 起首次启动会把旧的 `~/.dsh/xiyoungtools/` 或更老的 `~/.dsh/xiyoung-toolbox/` 自动迁移过来），可用 `XIYOUNG_CONFIG` 指到别处。

```json
{
  "preset": "high",
  "model": { "provider": "openai", "host": "https://api.example.com", "apiKey": "sk-..." },
  "video": { "maxSheets": 8 }
}
```

### 环境变量

> 0.40.0 的品牌与路径迁移**不改环境变量名**：`XIYOUNG_*`（含 `XIYOUNG_CONFIG`、`XIYOUNG_MODEL_*` 等）继续有效，没有 `AURIS_*` 新名。

```bash
XIYOUNG_MODEL_PROVIDER=openai
XIYOUNG_MODEL_HOST=https://api.example.com
XIYOUNG_MODEL_API_KEY=sk-...
XIYOUNG_VIDEO_MAX_SHEETS=3
# 可选：中转站拒绝 urllib 默认 UA 时覆盖
XIYOUNG_HTTP_USER_AGENT="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36"
# 可选：视觉模型重试预算（每项 num_predict:缩图比例，0 表示原图；最多 8 项）
# 默认即 3000:0,4000:0,4000:0.6,4000:0.45；也可写 JSON 数组 [[3000,0],[4000,0.6]]，非法值回退默认
XIYOUNG_VIDEO_ATTEMPTS=3000:0,4000:0,4000:0.6,4000:0.45
```

UA 值含空格，在 bash 里必须加引号（PowerShell 用 `$env:XIYOUNG_HTTP_USER_AGENT = "Mozilla/5.0 ..."`），
否则 shell 会按空格断词，UA 只剩 `Mozilla/5.0`。`XIYOUNG_VIDEO_ATTEMPTS` 的第 1 列是单次
`num_predict` 预算（推理型模型思考也占 token，太小会被截断），第 2 列是拼图缩图比例（0 或空＝原图）；
只有解析出 `>= 期望格数` 才算成功，少格记为 `partial` 并继续按预算重试。

### 优先级

```text
工具调用参数 > 环境变量 > config.json > 预设 > 内置默认
```

手动设置的项会盖住预设；切换预设时接口会返回 `shadowed` 指出哪几项被盖住。

### 接口

```
GET  /auris-oculi/models          → 扫描后端可用模型
GET  /auris-oculi/config          → 当前配置 + 预设列表
POST /auris-oculi/config { preset: "high" }
POST /auris-oculi/config { patch: { video: { maxSheets: 8 } } }
POST /auris-oculi/config { reset: true }
```

### 配置项与界面的断点（2026-12-05 清理）

审计发现 9 个配置项「存在但界面改不到」。核实后分两类处理：

**删掉的死配置（3 个）**：`model.autoDiscover`、`ui.defaultTab`、`ui.showAdvanced`——
只在默认表里出现一次，没有任何代码消费。

**补上 UI 的活配置（6 个）**：

| 配置项 | UI 位置 | 说明 |
|---|---|---|
| `model.maxConcurrency` | 配置页 · 高级 | 同时分析几张拼图 |
| `model.slowModels` | 配置页 · 高级 | 逗号分隔的慢模型清单 |
| `video.sceneThreshold` | 配置页 · 视频 | smart 抽帧的画面变化阈值 |
| `video.maxSheetsHardCap` | 配置页 · 视频 | 拼图安全上限（防抽几百张拖垮机器） |
| `audio.overlapSec` | 配置页 · 音频 | 转写切块重叠 |
| `audio.hop` | 配置页 · 音频 | 韵律帧长 |

服务端专用（有意不暴露）：`limits.*` / `ui.language`——这些只影响服务端行为，不该由 agent 改。
`model.provider` / `model.host` / `model.apiKey` 在配置页「模型服务」中可直接设置（API Key 不回显明文）。

---

### 完整清单（53 项，8 个分组）

默认值定义在 [src/contracts/config-schema.js](../src/contracts/config-schema.js) 的 `BUILTIN_DEFAULTS`；下面按 `BUILTIN_DEFAULTS` 的分组列出（配置页按使用场景重新排序）。括号里是内置默认值。

**model**（13 项）

- `model.provider` = `"ollama"`
- `model.dshProvider` = `""`
- `model.dshModel` = `""`
- `model.dshTextModel` = `""`
- `model.dshVisionModel` = `""`
- `model.name` = `"qwen3.5:4b"`
- `model.host` = `"http://127.0.0.1:11434"`
- `model.apiKey` = `""`
- `model.numCtx` = `8192`
- `model.numPredict` = `600`
- `model.timeoutSec` = `600`
- `model.maxConcurrency` = `1`
- `model.slowModels` = `["qwen3-vl:4b"]`

**video**（11 项）

- `video.height` = `1080`
- `video.sheetWidth` = `1000`
- `video.frameWidth` = `1000`
- `video.framesPerSheet` = `4`
- `video.maxSheets` = `48`
- `video.concurrency` = `1`
- `video.minInterval` = `1.0`
- `video.density` = `"budget"`
- `video.sceneThreshold` = `0.3`
- `video.perRow` = `2`
- `video.maxSheetsHardCap` = `200`

**download**（1 项）

- `download.allowDirectUrl` = `false`

**audio**（12 项）

- `audio.chunkSec` = `8.0`
- `audio.overlapSec` = `0.5`
- `audio.vadBackend` = `"auto"`
- `audio.transcribeBackend` = `"auto"`
- `audio.postprocess` = `true`
- `audio.whisperModel` = `"medium"`
- `audio.whisperWordTimestamps` = `"1"`
- `audio.skipTranscribeOnSilence` = `"1"`
- `audio.f0Min` = `75.0`
- `audio.f0Max` = `400.0`
- `audio.language` = `"zh"`
- `audio.hop` = `0.01`

**speaker**（7 项）

- `speaker.diarizeBackend` = `"resemblyzer"`
- `speaker.diarizeSpeakers` = `0`
- `speaker.diarizeMinSpeakers` = `0`
- `speaker.diarizeMaxSpeakers` = `0`
- `speaker.diarizeWindow` = `2.0`
- `speaker.backend` = `"auto"`
- `speaker.modelPath` = `""`

> `speaker.diarizeBackend` 和 `speaker.backend` 不是一项，两者都叫“后端”但方向相反：
> 前者决定**怎么切分说话人**，可选只有 `resemblyzer` / `pyannote`，**不接受 `"auto"`**
> （[lib/speaker_diarize.py](../lib/speaker_diarize.py) 收到非法值会 `SystemExit`）；
> 后者决定**声纹嵌入用哪个模型**，可选 `auto` / `resemblyzer` / `campplus`。
> 曾经的坑：`diarizeBackend` 被误写或误填成 `"auto"`，运行直接报
> `未知后端 'auto'（可选 resemblyzer / pyannote）`。

**changes**（6 项）

- `changes.minPauseSec` = `0.4`
- `changes.loudnessFloorDb` = `12.0`
- `changes.loudnessCeilDb` = `25.0`
- `changes.minGapSec` = `5.0`
- `changes.pitchJumpSemitone` = `6.0`
- `changes.registerMaxSemitone` = `12.0`

**limits**（2 项）

- `limits.maxLogLines` = `400`
- `limits.maxJobs` = `60`

**ui**（1 项）

- `ui.language` = `"zh"`

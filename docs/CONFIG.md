# 配置参考

三层优先级：`工具参数 > 环境变量 > config.json > 预设 > 内置默认`

所有默认值都能改，界面里能用选的就不用手输。

### 模型后端

不只支持本地 Ollama：

| 后端 | 协议 | 适合 |
|---|---|---|
| **DSH** | DSH 自带模型服务 | 用 DSH 已有模型，立即能用，消耗账号 token |
| Ollama | `/api/generate` | 本机或远程 Ollama |
| OpenAI 兼容 | `/v1/chat/completions` | LM Studio、vLLM、OneAPI、云端 API |

**DSH 模型分角色**：语义分析用**文字模型**，画面理解用**视觉模型**，可以分开选
（`dshTextModel` / `dshVisionModel`，留空则走 `dshModel`）。用贵模型做纯文字活不划算。

**模型列表自动扫描**：界面里点「重新扫描」会去后端拉列表，只显示支持视觉的模型（带大小标记）。

> DSH 的 `canSeeImage` 只是**声明**，不是事实。实测 22 个标 true 的模型里只有 10 个真能识图，
> 最典型的 `loomy` 三个模型全标 true 却全部拒答。可用能力探测（`/xiyoungtools/model-probe`）实测。

#### 注意：`model.provider` 和 `model.dshProvider` 不是一回事

这两项的**范围**容易看混：

| 字段 | 它选的是什么 | 合法取值 | 是否参与模型名拼接 |
|---|---|---|---|
| `model.provider` | 走哪条路 | `dsh` / `ollama` / `openai` | 否 |
| `model.dshProvider` | 走 `dsh` 时，本机已注册的哪个服务 | 本机 DSH 的 `listProviders()` 返回的 id 之一（配置页面板下拉框里列出的就是全部） | **是** |
| `model.dshModel` | 模型名 | 本机实际可用的模型名 | **是** |

实际调用模型的参数是 `provider: model.dshProvider, model: model.dshModel`
（见 [index.js](../index.js) 的 `dshGenerate()`）。也就是说 `dshProvider` 不是「显示用」的字段，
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
   （[client.js](../client.js) 的「模型」下拉框），不需要你手工拼 `config.json`；
3. 如果一定要改 `config.json`：`dshProvider` 只能填配置页下拉框里出现过的值，
   验证方法是 `/xiyoungtools/health` 返回的 `dshModels[].provider` 里能找到它。

相关故障的修复记录见 [CHANGELOG](CHANGELOG.md) 的 a4a082b 一条。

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

`auto`：有 SenseVoice 就用（快），没有退 Whisper。
想要最准的把 `transcribeBackend` 设成 `whisper`（CPU 上约 0.7 倍实时）。

模型由 openai-whisper 自动下载到 `~/.cache/whisper/`（可用
`XIYOUNG_WHISPER_MODEL` 覆盖模型名）。medium 约 1.4 GB。

### 机况预设

| 预设 | 适合 |
|---|---|
| 低配 | 4GB 显存 / CPU 也能跑 |
| 均衡 | 8GB 左右（默认） |
| 高配 | 12GB+ 独显 |
| 纯 CPU | 无可用 GPU |

### 配置文件

`<TOOLBOX_HOME>/config.json`，可用 `XIYOUNG_CONFIG` 指到别处。

```json
{
  "preset": "high",
  "model": { "provider": "openai", "host": "https://api.example.com", "apiKey": "sk-..." },
  "video": { "maxSheets": 8 }
}
```

### 环境变量

```bash
XIYOUNG_MODEL_PROVIDER=openai
XIYOUNG_MODEL_HOST=https://api.example.com
XIYOUNG_MODEL_API_KEY=sk-...
XIYOUNG_VIDEO_MAX_SHEETS=3
```

### 优先级

```text
工具调用参数 > 环境变量 > config.json > 预设 > 内置默认
```

手动设置的项会盖住预设；切换预设时接口会返回 `shadowed` 指出哪几项被盖住。

### 接口

```
GET  /xiyoungtools/models          → 扫描后端可用模型
GET  /xiyoungtools/config          → 当前配置 + 预设列表
POST /xiyoungtools/config { preset: "high" }
POST /xiyoungtools/config { patch: { video: { maxSheets: 8 } } }
POST /xiyoungtools/config { reset: true }
```

### 完整清单（47 项）

分组顺序与配置页一致。括号里是内置默认值。

**model**（14 项）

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
- `model.autoDiscover` = `true`

**video**（11 项）

- `video.height` = `1080`
- `video.sheetWidth` = `1000`
- `video.frameWidth` = `1000`
- `video.framesPerSheet` = `4`
- `video.maxSheets` = `12`
- `video.concurrency` = `1`
- `video.minInterval` = `1.0`
- `video.density` = `"budget"`
- `video.sceneThreshold` = `0.3`
- `video.perRow` = `2`
- `video.maxSheetsHardCap` = `200`

**audio**（8 项）

- `audio.chunkSec` = `8.0`
- `audio.overlapSec` = `0.5`
- `audio.transcribeBackend` = `"auto"`
- `audio.whisperModel` = `"medium"`
- `audio.f0Min` = `75.0`
- `audio.f0Max` = `400.0`
- `audio.language` = `"zh"`
- `audio.hop` = `0.01`

**speaker**（3 项）

- `speaker.diarizeWindow` = `2.0`
- `speaker.backend` = `"auto"`
- `speaker.modelPath` = `""`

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

**ui**（3 项）

- `ui.defaultTab` = `"analyze"`
- `ui.showAdvanced` = `false`
- `ui.language` = `"zh"`

# 工具手册

**8 个会话工具**，任何 DSH 会话都能直接调用。

时间类工具（除了 `speaker_compare`）都是「等结果」模式：超时没跑完会返回一个 id，
之后用 `toolbox_job({ id })` 查——它按 id 自动判断类型，不需要记该用哪个 status 工具。

> 想先知道「该用哪个」，看 [README](../README.md#八个工具) 的总表。

### 选哪一个

| 你想做的事 | 用这个 |
|---|---|
| 一条视频/音频，画面和声音一起看（直接吃 B 站链接） | `toolbox_analyze` |
| 从视频/音频截一段下来 | `media_clip` |
| 一段音频的客观数字（音高、微颤、振幅、语速）+ 语言特征 + 转写 | `prosody_analyze` |
| 两条音频像不像同一个人 | `speaker_compare` |
| 比较两条明确音频是否同一个人 | `speaker_compare` |
| 显式尝试实验性多人分组（需已知人数、pyannote） | `speaker_diarize` |
| 查前面某个任务跑到哪了 | `toolbox_job` |
| 清理中间产物腾空间 | `toolbox_cache_clean` |
| 环境体检：依赖、可用性、磁盘占用 | `toolbox_doctor` |

**曾经有过、现在没有的**：`video_summary`（已并入 `toolbox_analyze`）、
`prosody_label` / `prosody_batch`（为训练情绪模型而建，方向已废）、
`speaker_cluster`（实测分组过粗）、`toolbox_benchmark`（评测对象已废）。
详见 [CHANGELOG](../CHANGELOG.md)。

---

### 总览表

| 工具 | 必填 | 调用方式 | 耗时 |
|---|---|---|---|
| `toolbox_analyze` | `source` | 等结果 | 分钟级 |
| `media_clip` | `source` `start` | 等结果 | 秒级 |
| `prosody_analyze` | `source` | 等结果 | 秒到分钟 |
| `speaker_compare` | `a` `b` | **同步返回** | 几秒 |
| `speaker_diarize` | `source`（仅试验性工具；不是可靠分人的入口） | 尽量尝试候选 | 分钟级 |
| `toolbox_job` | `id` | 立即返回 | 瞬时 |
| `toolbox_cache_clean` | 无 | 立即返回 | 秒级 |
| `toolbox_doctor` | 无 | 立即返回 | 秒级 |

超时没跑完会返回一个 id，之后用 `toolbox_job({ id })` 查——它按 id 自动判断类型，
不需要记「该用哪个 status 工具」。

---

### toolbox_analyze · 一站式分析

```ts
toolbox_analyze({ source: "video.mp4" })
toolbox_analyze({ source: "BV1xx411c7mD", only: "audio" })
toolbox_analyze({ source: "a.wav", start: 30, duration: 60 })
toolbox_analyze({ source: "screen.png" })                        // 识图
toolbox_analyze({ source: "table.png", prompt: "第三行是什么" })  // 带问题识图
```

视频走「抽帧拼图 + 视觉模型」，音频走「韵律 + 转写」，两条流水线并行。
`only` 可以只要其中一路。**B 站链接直接吃，不需要先单独下载。**
声音侧默认复用同一条本地文件（内容未变）、同参数、同脚本/依赖条件的结果（`audio.reused` / `audioReuseKey` / `audioReuseFromJob`），
`reuse: false` 可强制重算；本地源、下载后的实际文件按内容键，不按 URL 文本。
声音侧回执还带 `audio.perceptionSummary`：声音类型、转写是否可用、结构/变化、少量本段描述和不能判断的边界。
声音侧回执只暴露 `f0Median`/`voicedRatio` 等摘要时，`audio.metricWarnings` 附带与这些字段对应的参考基准边界；
要读 dB、频谱、微颤详细数值请用 `prosody_analyze`，它的完整回执按实际字段给边界。

**图片**（png/jpg/jpeg/webp/bmp/gif/tif/tiff）走单独的识图流水线：
原图直接交给视觉模型，不抽帧、不加时间戳、不跑音频。实测 800×500 的图约 17 秒出描述。

```json
{
  "ok": true,
  "image": {
    "ok": true,
    "model": "qwen3.5:4b",
    "elapsed": 17.2,
    "description": "{ \"image_description\": \"...\", \"key_details\": [...] }"
  }
}
```

> 视觉模型会看错字，尤其是小字、艺术字、表格数字。
> 它的产物是「可核对的观察」，不是原文——要引用图里的文字请对照原图。

**画面质量取决于 `video.*` 配置**（分辨率、拼图宽、每格帧数）。想看清屏幕上的字，
把 `video.sheetWidth` 和 `frameWidth` 调大——代价是慢。

**B 站多页 / 合集**：当前**不自动合并多页**。音频分析（`prosody_analyze` 直接吃 B 站链接）与截取（`media_clip`）的 yt-dlp 下载带 `--no-playlist`，只处理 P1（第一页）；`toolbox_analyze` 的 B 站预下载由 `video_watch.py` 完成，元数据探测也带 `--no-playlist`。例如 `BV1ZDU2zeEJm` 是 3 页合集（P1 中文 189s、P2 日文 182s、P3 英文 182s，总长 553s = 9:13），当前分析只覆盖 P1（实测 188.245s），返回的时长、转写和声音地图不是 9:13 全片。需要其他页时在 URL 后加 `?p=N` 单独处理（如 `https://www.bilibili.com/video/BV1ZDU2zeEJm?p=2`），或按页分别调用；跨页时间轴不自动拼接。

---

### media_clip · 截取片段

```ts
media_clip({ source: "video.mp4", start: "1:30", duration: 30 })
media_clip({ source: "audio.mp3", start: 83.5, end: 120 })
```

`precise` 模式重编码、帧级精确但慢；`fast` 流复制、快但起点会对齐到关键帧。

---

### prosody_analyze · 音频的客观数字 + 语言特征

```ts
prosody_analyze({ source: "a.wav" })
prosody_analyze({ source: "BV1xx411c7mD", start: 60, duration: 120 })
prosody_analyze({ source: "a.wav", semantic: true })   // 加语言特征
prosody_analyze({ source: "movie.mp4", soundMap: true }) // 整片 2 秒声音地图；跳过转写/声纹/MFCC
prosody_analyze({ source: "a.wav", forceTranscribe: true }) // 预检说没语音也照常转写
toolbox_analyze({ source: "movie.mp4", only: "audio", soundMap: true })
```

**全片声音地图（soundMap）**：`soundMap:true` 是给两小时影片先找歌/找人声的便宜第一遍。按 **2 秒/格** 输出 `soundMap.bins[]`：`start`/`end`、`dbFS`（本格 RMS dBFS）、`voiceRatio`（VAD 非静音帧占比）、`hasVoice`、`f0Median`（有基频帧的中位数，没有就 null）、`singingLike`。同时落一份 `sound-map.csv`（路径在 `soundMap.csvFile`）；`soundMap.singingRuns` 是连续 >=2 格（至少 4 秒）的疑似唱段。`soundMap.events` / 顶层 `soundEvents` 列出声音事件：`kind:"tone"`（`start`/`end`、`freqHz`、`peakRatio`、`note`，稳定频谱峰，不判断是提示音、乐音还是纯音）和 `kind:"quiet"`（低电平/静音段，`medianDb`，不说明原因）。可用 `soundEventQuery` 按 `kind`（tone/quiet）、`minHz`/`maxHz`、`start`/`end`、`limit` 过滤；返回 `soundEventsTotal`/`soundEventsTruncated`，过滤条件也进入复用键。`singingLike` 是保守规则粗筛，不是概率；短促唱句可能漏掉，单格只用于定位，不能替代细听或完整分析。`soundMap.vadBackend` 是本次实际使用的 VAD 后端（silero / webrtcvad / rms）；`voiceRatio`/`hasVoice` 只表示非静音/VAD 活动，不等于有人在说话。当后端为 `rms`（缺 silero/webrtcvad 时的能量阈值兜底）时 `singingLike` 不可用：所有格为 false、`singingRuns=[]`、`singingUnavailable=true`，`note` 会说明原因；普通模式的 `summary` 同样给 `singingUnavailable=true`、`singingLike=null`（不运行整段/句级唱歌规则，`segments[].singingLike` 全为 false），安装 webrtcvad-wheels 后恢复。`summary.vadBackend` 记录本次实际使用的后端（运行期回退 RMS 时也是 `rms`）。当后端为 `rms` 或 `webrtcvad` 时，`soundEvents` 里的 `tone` 事件改为扫描全部帧并把频谱单峰占比门槛提高到 0.5（RMS 下 `state` 由能量+基频决定，纯音会被标成 voiced；实测 webrtcvad 也会把 880Hz 纯音判成语音，不能再只扫 silence 帧），结果只是候选；`silero` 仍按 VAD silence 帧筛选。地图模式不会生成转写、声纹或 MFCC；挑中后用 `start`/`duration` 再跑正常 `prosody_analyze`。

默认 `detail:"brief"` 先返回 `perceptionSummary` + 转写，不铺开全部数字。需要完整声学指标时传 `detail:"full"`；此时仍返回下面四组：

| 组 | 字段 | 测什么 |
|---|---|---|
| 韵律 | `f0Median` `semitoneRange` `trendSemitone` `pitchOscillationMedian` `pitchOscillationP90` `voicedRatio` `unvoicedRatio` `silenceRatio` `dbMedian` `dbMax` | 音高、音域、微颤、清浊、响度 |
| 频谱 | `spectralCentroid` `spectralRolloff` `spectralFlatness` `hnrMedian` `hnrP10` | 音色亮度、高频边界、噪声性、嗓音沙哑度 |
| 音强包络 | `dbRange` `dbStd` `dbSwing` `dbJitter` | 音量动态范围、起伏快慢 |
| 语速 | `charsPerSec` `speechDensity` `segmentCount` `avgSegmentSec` | 每秒字速、说话占比 |

语速需要转写，没有转写时这四项缺省（不猜）。

**先读边界再使用数字**：回执顶层 `metricWarnings` 由工具按本次实际返回的字段固定生成，并在回执渲染时排在「值得先看」和数值前（不让模型自行解释）；`comparability[field]` 仍给逐字段范围。最常被误用的四条：

| 字段/组 | 能用它做什么 | 不能做什么 |
|---|---|---|
| `lufsIntegrated` / `lufsRange` | 跨录音比较响度（LUFS）或动态范围（LU） | 用下面 dB 组代替 |
| `dbRange` `dbStd` `dbMedian` `dbMax` `dbInterSegStd` `dbIntraSegStd` | 相对本段峰值，在同一条内看形状；`dbInterSegStd` 旧名 `dbSwing`，`dbIntraSegStd` 旧名 `dbJitter` | 跨录音比大小、当绝对声压级、当 Praat shimmer |
| `pitchOscillationMedian` / `P90` / `Rate` | 同一条内描述 3–12 Hz 音高振荡的幅度（半音）和频率（Hz） | 当 Praat/MDVP jitter 百分比、套用其阈值或下嗓音诊断 |
| `f0Median` / `semitoneRange` / 频谱与 `hnr*` | 以本段 `ref_hz` 为基准描述；频谱/HNR 仅在本次麦克风和环境条件下描述 | 不看基准跨录音横比基频；套文献音域或把跨设备频谱、HNR 当医学结论 |

完整速查与对照见 [指标使用指南](metrics-guide.md)。`metricWarnings` 只有摘要有对应数值时才出现；疑似非人声等数据可靠性警告仍看 `caveats`。

**perceptionSummary（默认 brief）**：`kind` / `kindLabel`（speech、singing、music、nonSpeech、nonverbal、mixed、unknown）、`transcript`（status、statusLabel、usable、postprocessStatus、postprocessStatusLabel）、`transcriptSegments`、`changes`（count、byKind、first）、`speechRateCharsPerSec`、`silenceRatio`、`localPitch`（glideCount、upCount、downCount、maxSemitones、first、examples）、`limits`、`followUp`。`localPitch` 只在 `pitchGlides` 存在时生成；旧缓存缺字段时省略，不写成“没有滑移”。brief 会显示一行“局部音高”（有滑移时给出次数/方向/最大半音和首个时间点，并指向 `detail:"full"`）。`followUp` 把不确定项接到下一步：`prosody_analyze(detail:"full")` 看完整指标，两条明确音频用 `speaker_compare`，复核某段传 `start`/`duration`。这些字段只从现有 prosody 结果派生，不新增测量算法；没有数值就不编造。`detail:"full"` 的完整回执也会在数字前带这份摘要，并保留 `comparability` / `metricWarnings`。brief 也会显示 `caveats`；停顿说明只写“停顿 X 秒”，不推测换人。

**值得先看 / 参考区间**：`highlights[]` 按偏离参考区间中点的程度排序，不是异常诊断；`why` 给出参考区间（启发式，不是诊断阈值）和实际值。只有值超出区间时才写“低于/高于参考区间”，区间内写“位于参考区间内、偏低侧/偏高侧”，不再用“语调平/声音偏低/很稳”这类结论词。音域亮点带 `localPitch`（局部滑移计数/方向/最大半音），`detail:"full"` 回执同时显示 `why` 和局部滑移；完整时间点仍在 `pitchGlides`。

**结果复用（P2）**：默认对**同一条本地文件（同路径、内容未变）、同一组有效参数、同一 `prosody.py` 脚本、同一 Python/依赖版本与模型文件状态**的结果做复用，不重跑 Python；回执 `reused: true` 并带 `reuseKey`（内容安全键）和 `reuseFromJob`（来源任务）。`reuse: false` 强制重新分析；换文件内容、区间/语言/f0/变化阈值、compare/baseline、脚本或模型条件会自动失效。compare/baseline 没有本地内容指纹时宁可不复用。`semantic:true` 的语言模型分析是独立步骤，仍按需执行。复用仍创建新的 `prosodyId` 目录，复制 `prosody.json`/`prosody.md`/`transcript.raw.json`/`anchors.json`，不把旧 id 冒充当新任务。索引在 `$DSH_HOME/xiyoungtools/cache/prosody/reuse-index.json`（`XIYOUNG_PROSODY_CACHE_DIR` 可改），旧任务被 `toolbox_cache_clean` 删除后失效条目会被修剪。`prosody_analyze` 的直链/ B 站链接不按 URL 文本复用（先下载到本地）；`toolbox_analyze` 下载后的实际文件可按内容命中声音侧复用，回执 `audioReused`/`audio.reused` 标出来源。换模型或参数若指纹未覆盖，仍可显式 `reuse:false` 强制重算。

**同时会做**：转写（SenseVoice / Whisper，按 `audio.transcribeBackend`）、变化点检测、内容类型判断（含非言语）、说话人嵌入。

**转写预检与 `transcriptStatus`**：转写前先用 VAD/分段做一次声学预检，认为没有可转写语音段时跳过转写并返回 `transcriptStatus: "no_speech_detected"`（回执中文标签「声学预检未找到可转写语音段，已跳过转写」，不是模型出错）。silero / webrtcvad 下沿用 `speech` 占比 < 1% 的判据；RMS 能量阈值兜底时只在整段几乎全静音（`silenceRatio >= 0.95` 且 `voicedRatio < 0.05`）才跳过，连续旁白/唱歌不会被误跳。传 `forceTranscribe: true`（CLI `--force-transcribe`，仅 `prosody_analyze`；`toolbox_analyze` 未加）可强制转写；该参数进入复用键。跳过时 `contentClass` 返回 `unknown`（不再报「正常说话」）。`summary.vadBackend` 记录本次实际使用的 VAD 后端（`silero` / `webrtcvad` / `rms`，运行期回退 RMS 也如实写）；RMS 下 `summary.singingUnavailable=true`、`singingLike=null`、句级 `singingLike` 全 `false`（soundMap 见上段），安装 `webrtcvad-wheels` 后恢复。

**句级唱歌提示**：正常转写时 `segments[]` 每句增加 `voicedRatio`、`switchPerSec`、`singingLike`（高浊音、低切换、有微颤；整段判成 singing 时也会补上）。回执会单列“疑似在唱的句子”，提醒**不要当台词引用**；它不是歌词语音校对，引用前仍要核对原音频。`prosody_analyze` 与 `toolbox_analyze` 声音侧都会显示这个提示。

**唱歌 / 歌词的能力边界**：`soundMap.singingLike` / `singingRuns` 和句级 `singingLike` 都只是基于浊音占比、切换率、微颤的**规则粗筛**，只用于定位疑似唱段，不代表能转写歌词，也不是“有歌词/有字幕”的证据。SenseVoice 中文模型对英文演唱/歌词不保证，可能输出同音字或幻觉式中文；`forceTranscribe: true` 只解决“被声学预检跳过”，不保证歌词质量。需要歌词时建议用 Whisper large-v3（`audio.transcribeBackend: "whisper"`、`audio.whisperModel: "large-v3"`；本仓库当前评估未在本机验证其歌词效果）或外部歌词源，并逐句核对原音频；B 站无字幕轨时不要声称有逐句歌词。

---

#### 转写后端可切换

`prosody_analyze` 的转写支持两个后端，按配置 `audio.transcribeBackend` 选：

| 后端 | 速度 | 准确度 | 依赖 |
|---|---|---|---|
| `sensevoice` | 快 | 中文同音字偶尔错 | sherpa-onnx + 模型 |
| `whisper` | CPU 约 0.7 倍实时 | **明显更准**（人名/中英混说）| openai-whisper + 模型 |

`auto`（默认）有 SenseVoice 就用它，没有退 Whisper。
Whisper 模型名由 `audio.whisperModel` 配（small/medium/large-v3，默认 medium）。

实测同一段 29 秒口语，SenseVoice 有三处读不通（「一块真的一个月」
「吃上天的早餐」「走路现在外面在下雨」），Whisper 全部修正。
60 秒含人名的中英混说，SenseVoice 输出大量乱码，Whisper 干净。

#### 转写后处理（默认开启）

`prosody_analyze` / `toolbox_analyze` 的声音分支在自己的转写出口执行一次
繁简归一（`zh-cn`）和本地标点还原。它不靠情绪分类，也不纠正同音字；
`summary.transcript`、`segments[].text` 与锚点 `text_span` 用同一份处理后文字。
只把标点归到原字符槽，不重算起止秒；有原始标点的 Whisper 段落和模型预测分开标记，
模型预测不是逐字校对。未后处理的信号/音频返回无转写，不添标点。

在回执或 `prosody.json` 查看 `transcriptPostprocess`：`applied` 已处理；
`degraded` 缺组件或无法无歧义对齐，保留原文，原因在 `note`；`disabled` 用户关闭；
`not_applicable` 无用标点的中文正文或未识别出话音。老结果缺字段时标 `legacy`，不会改写。
历史音频任务若只有处理后摘要，可读其独立原文副本 `transcript.raw.json`。

#### 锚点表（`anchors`）

回执里每个声音单元都带「第几秒 + 原句」，可回指导航：

```json
{
  "unit_id": "u1",
  "audio_ref": "testdata/dialog30s.wav",
  "t_start": 0.0, "t_end": 3.84,
  "text_span": "現在我覺得大家還在堅持說我手作做的比AI做的好",
  "kind": "speech",
  "merge_of": null, "used_flag": null,
  "f0Median": 158.0
}
```

`t_start`/`t_end` 是**原音频的绝对秒**（用 `start` 截取时会补偿偏移）。
完整表另存 `anchors.json`。

**标记用过的单元**

```
POST /xiyoungtools/anchors-use
  { prosodyId: "2026...", unit_ids: ["u1", "u3"] }

GET /xiyoungtools/anchors?id=2026...
  -> { anchors: [...], marked: 2, unjudged: 16 }
```

`used_flag` 三种状态：`null` 未判定 / `true` 用上 / `false` 明确没用上。
**未判定不写成 false**——那会把「没核过」误判成「错配」。

也支持 `prosodyPath`（直接给 prosody.json 路径）：
任务从内存淘汰后（DSH 重启），仍能按路径查到锚点。

**kind 的值**

| 值 | 含义 |
|---|---|
| `speech` | 语音段 |
| `background` | 背景段（静音 / 音乐 / 稳态噪声）|
| `mixed` | 证据不足，介于两者之间 |
| `null` | 算不出来（不默认成 speech）|

#### 语义语言特征（`semantic: true`）

用文字模型给每句标**可核对的语言特征**，**每条都带原文依据**，情绪留给读者判断。

```
【每句说了什么】
  0.0-7.8s [人声] 你是不知道啊现在在深圳，对普通人来说的话，这里十几块，那里要十几块。
       语气词（"啊"）；状语后置（"现在在深圳"）
  7.5-15.2s [人声] 一块真的一个月就那几千块钱的工资，很快就没了。所以。
       口误/赘余起头（"一块"疑为"一个月"）；强调词（"真的"）
```

- **带原文依据**：每条特征都引用原句片段，可核对、防幻觉
- **不判断情绪**：给的是「说了什么 + 语言特征」，「这句话是催还是试探」交给人
- **时间轴对齐**：每句标出所在时段的声音类型（`[人声]` / `[背景]` / `[音乐]`），
  读者能同时看到「这句说了什么」和「这段是不是人声」
- **整段不是纯说话时加 ⚠**：音乐/唱歌/非言语会明确说明，避免把笑声当「说的话」

> **不判断情绪**：这些数字够用来**描述**声音，不够用来**判断**情绪——
> 真实说话 7 类情绪分类只有 34.3%（随机 14.3%）。详见 [emotion-findings.md](emotion-findings.md)（研究记录）。

---

### speaker_compare · 两条音频像不像同一个人

```ts
speaker_compare({ a: "1.wav", b: "2.wav" })
speaker_compare({ a: "1.wav", b: "2.wav", extra: ["3.wav", "4.wav"] })
speaker_compare({ a: "1.wav", b: "2.wav", backend: "campplus" })
```

**同步返回**，几秒出结果，不进任务队列。

返回三个数：

| 字段 | 含义 |
|---|---|
| `raw` | 原始余弦（和旧阈值同坐标系，便于对照历史结论） |
| `centered` | 去中心化余弦（用本批均值） |
| `rankPercentile` | 在本批次所有配对里排第几（样本 <10 对时拒绝给） |

**为什么给三个**：嵌入有各向异性，原始余弦系统性虚高。实测 1176 个配对里
29.4% 被判成「同一人」，去中心化后降到 5.5%。

**两个后端**（`backend` 参数或配置 `speaker.backend`）：

| 后端 | 异人基准 | 同人/异人 | 错误率 |
|---|---|---|---|
| `campplus`（192 维，需模型） | 0.26 | 2.02 | 6.4% |
| `resemblyzer`（256 维，装了就能用） | 0.52 | 1.44 | 19.5% |

**⚠️ 两个后端的坐标系完全不同，不能混用阈值。** campplus 异人通常 0.1~0.4，
resemblyzer 能到 0.5+。拿旧阈值看 CAM++ 会把同人判成不像。

**音频要多长**：4 秒起，**8 秒稳定**。实测同一段录音切两半的同人相似度：

```text
1 秒 0.58   2 秒 0.56   4 秒 0.71   8 秒 0.88   12 秒 0.89
```

给 1~3 秒的音频时 `caveats` 会提示「判成不像时先别信」。

详见 [speaker-reliability.md](speaker-reliability.md)（研究记录）。

---

### speaker_diarize · 实验性分组，不是可信的分人结果

**常见场景别从这里开始。** 要让两个指定音频比较是否同一说话人用 `speaker_compare`；
要读文字保留 `prosody_analyze` 的转写、分段和回原音频的锚点，说话人身份留给人核对。
不要把 `speakerCount: 1` 直接解释成「只有一个说话人」，也不要把多簇或 pyannote
标为 `trustworthy` 的结果当作已核对的发言人名单。

```ts
speaker_diarize({ source: "meeting.mp4" })
```

当前默认仍 `resemblyzer`（系统默认后端决策尚未改）。详细测量值在诊断记录里，
不能用来确认真实人数。

**先看 `resultStatus`、`resultGuidance`。** 默认 `resemblyzer` 主要返回
`ok: false / resultStatus: "unverified"`，`groups` 和 `segments` 为空、`speakerCount: null`，
附带 `alternativeTool: "speaker_compare"`，不会把旧聚簇当成可用发言人名单。
任务的启动、工具调用和 `toolbox_job` 仍注册；原生 `status` 不代表最终结果可信。
若后端跳过或失败，不给整段冒充分组；pyannote 的已知人数尝试在成功才算
`needs_review / raw_candidate`（实验性未确认候选），返回受人数约束的原始分组，
`speakerCount`/`effectiveSpeakerCount` 仍不作为真实人数。候选仍需人工核对时间边界和归属。
候选失败或过分割也不建议让用户猜人数反复试验。

pyannote 候选成功时还会返回 `overlaps[]`（和 `overlapCount`）：不同匿名候选组在同一时段的相交区间，字段为 `start`/`end`/`duration`/`speakers`/`segmentIds`。它只表示“候选组在这段都有发言”，**不判断真实身份，也不判断谁打断谁**；没有重叠也不等于簇内没有混人。该字段不改变 `unverified` / `needs_review` 边界。

可选 `aligned` 参数接受逐行对齐 JSON（`lines:[{t,text,speaker}]`）。它只做同簇“疑问句→紧跟肯定回答”的结构检查，返回 `qaPairs` / `qaConflicts` / `clusterHints`（行号从 0 开始）。这是候选提示，不是身份或混簇定论；自问自答、反问、转述都可能误报，仍需人工听音核对。

候选成功输出还带 `tracks[]` / `trackCount`：按匿名候选组聚合本文件内的分段、`totalSec`、跨度和 `segmentIds`。`tracks` 的编号只在本次运行内有效，不能当真实身份，也不保证跨文件/跨窗口稳定。

实测：真实 2 人对话被判成 1 人（整段并成一段），单人录音被判成 2 人。
根因不是聚类算法，是 Resemblyzer 嵌入在这类音频上区分力不足——
同人内部 0.79、不同人之间 0.75，只差 0.04。

现在返回可信度信号：

| 字段 | 含义 |
|---|---|
| `minCohesion` | 最弱那簇的组内相似度 |
| `contrast` | 同簇均值 − 跨簇均值（>0.1 才算真分开）|
| `pairSpan` | 所有窗两两相似度的分布宽度（窄 = 分不开）|
| `caveats` | 不可信时逐条说原因 |

**直接结果路由 `GET /xiyoungtools/diarize-result?id=…` 只供诊断**：不可信的会话输出不因
换路由重新出现；诊断里的原始候选也标 `needs_review` 而不是已核实。`diarization.md`
和旧产物是参考记录，不当最终结论。默认不变，旧结果在重新读取时同样受新规则约束。

---

### toolbox_job · 查任务

```ts
toolbox_job({ id: "20261125-abc123" })
toolbox_job({ list: true, kind: "prosody" })
toolbox_job({ id: "20261125-abc123", cancel: true })   // 取消；kill 是别名
```

按 id 自动判断是视频分析、截取、韵律、说话人分离还是一站式分析。
不用记「该用哪个 status 工具」。

**取消（`cancel: true`；`kill: true` 是别名）**：只对**内存中**、`status` 为 `running` / `queued`
的任务有效。会 kill 子进程（一站式分析会 kill 它的全部子进程），并把任务置为
`status: "cancelled"`、`stage: "已取消"`、`error: "用户取消"`；回执为
`{ ok: true, kind, id, status: "cancelled", cancelled: true }`。取消后各 `waitFor*` 等待函数
立即返回，后续再查询该 id 会看到 `status: "cancelled"`。

**限制**：已结束的任务（`done` / `error` / `unverified` / `cancelled`）和磁盘上的历史任务
（进程重启后从 `job.json` 读到的）**不能取消**，会返回 `{ ok: false, error }`。

---

### toolbox_cache_clean · 清理

```ts
toolbox_cache_clean({ kind: "runs", maxAgeDays: 7 })
toolbox_cache_clean({ kind: "all", all: true, includeOutputs: true })
```

清理规则是表驱动的，每个任务类型有明确的「保留」和「删除」清单。

**`labels` 永远不碰**——那是唯一不可再生的数据，任何清理逻辑都跳过了它。

`maxAgeDays` 给值时只动够老的任务，**即使 `all: true` 也一样**
（之前 `all` 分支无视 `maxAgeDays` 直接整目录删，把「删 7 天前的」变成「全删」，已修）。

---

### toolbox_doctor · 环境体检

```ts
toolbox_doctor()
```

列出每个依赖是否可用、缺了影响什么、各部分磁盘占用，并给一句建议。

页面底部的实时检测也是走它。缺什么、缺了影响哪些功能，一眼能看到。

`dependencies.dshModel` 只表示**文字模型**可用（语义分析），且要求当前
`model.provider = "dsh"` 并至少能列出一个 DSH 模型；后端是 `ollama` / `openai` 时
语义分析不会走 DSH，doctor 会把这一项标成不可用并说明怎么切换。
**DSH 模型不参与视频逐帧观看**。`features['视频逐帧观看']` 按 `model.provider` 判断：
`ollama` 看 `ollamaOK`，`openai` 看是否配了 `model.host` / `model.name`，`dsh` 一律不可用
（视频逐帧看图需要 Ollama 或 OpenAI 兼容端点）。
本地文件只需要 ffmpeg + 视觉模型，**不依赖 yt-dlp**；B 站/直链下载另由
`features['视频链接观看']` 表示（额外要求 yt-dlp）。

其余功能项按真实依赖判定：`韵律分析` / `批量导入` 要求 ffmpeg、Python 以及
numpy / scipy / librosa / soundfile 都能 import；`声纹比对` 接受 CAM++ 模型或
resemblyzer 任一可用（`说话人聚类/分离` 仍要求 resemblyzer）。

---

## 相关

- 安装依赖 → [INSTALL.md](INSTALL.md)
- 页面上怎么操作 → [UI.md](UI.md)
- 算法细节 → [DETAIL.md](DETAIL.md)
- 测试与诊断 → [TESTING.md](TESTING.md)

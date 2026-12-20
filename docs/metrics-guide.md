# 自研指标的适用边界：使用者判断指南

> 这一节回答一个问题：**我拿到一个数字，能拿它干什么、不能拿它干什么。**
> 详细的技术对照见同目录 `custom-metrics-audit.md` 正文。

## 30 秒速查（先读这个）

> Agent 收到的 `prosody_analyze` 回执已在数字前带 `metricWarnings`，并用 `comparability`
> 给每个字段标注范围；`toolbox_analyze` 的声音侧摘要只带实际露出的字段对应边界。
> 下面这张表与回执的固定边界对应，不依赖模型自由解释。

| 你可能想问 | 最多能这样用 | **不能这样说** |
|---|---|---|
| 哪段录音更响、动态更大？ | 跨录音只用 `lufsIntegrated`（LUFS）或 `lufsRange`（LU） | ❌ 拿 `dbRange`/`dbStd`/`dbMedian`/`dbMax` 或 `dbInterSegStd`/`dbIntraSegStd` 跨录音比音量、当绝对声压级 |
| 声音有没有周期性的「抖」？ | 同一条内看 `pitchOscillationMedian`/`P90`（半音）与 `pitchOscillationRate`（Hz） | ❌ 把它当 Praat/MDVP 的 jitter 百分比、套用临床阈值或当嗓音诊断 |
| 音高、音域有多大区别？ | 先对齐本段 `ref_hz`/`refHz` 基准，再描述本段走向与跨度 | ❌ 直接拿基频或 `semitoneRange` 判同一个人、套用文献音域阈值 |
| 音色、噪声性怎样？ | 只在当前麦克风、环境、增益、压缩条件下描述 | ❌ 跨设备直接比较或下医学结论（跨设备尚未验证） |

`dbInterSegStd`（旧名 `dbSwing`）与 `dbIntraSegStd`（旧名 `dbJitter`）是自研 dB 标准差，
不是 Praat shimmer；只改 alias 名字，数值尺度不变。

## 一张表看清

| 指标 | 单位 | 能做什么 | **不能**做什么 |
|---|---|---|---|
| `lufsIntegrated` | LUFS | **跨录音比音量**（不同设备、不同环境录的都可比） | — |
| `lufsRange` | LU | **跨录音比动态范围**（声音忽大忽小到什么程度） | — |
| `dbRange` | dB | 同一条音频内部，看整体起伏多大 | ❌ 跨录音比较（各自除以自己峰值） |
| `dbInterSegStd`（旧名 `dbSwing`） | dB | 同一条音频内部，看慢变化起伏 | ❌ 跨录音比较；❌ 和 Praat 的 shimmer 对照 |
| `dbIntraSegStd`（旧名 `dbJitter`） | dB | 同一条音频内部，看快变化抖动 | ❌ 跨录音比较；❌ 和 Praat 的 shimmer 对照 |
| `pitchOscillation*` | 半音（Rate 为 Hz） | 看音高有没有周期性振荡（3-12 Hz 带通；0.5 秒窗） | ❌ 和 Praat / MDVP 的 **jitter 百分比**对照 |
| `ref_hz` | Hz | 知道半音是相对谁算的 | — |
| `semitoneRange` | 半音 | 看音高跨度 | ❌ 和文献里的「音域」直接比（定义可能不同） |
| `f0Median` / `trendSemitone` | Hz / 半音 | 相对本段说话人参考看基频和走向 | ❌ 不看 `ref_hz` 基准就直接跨录音比较 |
| `spectral*` / `hnr*` | Hz / log10 / dB | 描述本条在本次采集条件下的音色、噪声性与谐噪比 | ❌ 换麦克风或降噪后直接横比；❌ 当嗓音医学诊断 |

## 三句话记住

**1. 跨录音比音量，只用 LUFS。**

我们的 `db` 系列是「相对本段峰值」的。实测证据：同一段音频降 10dB，
`lufsIntegrated` 从 −14.12 → −24.13（准确），而 `dbRange` 恒为 11.4（完全不变）。
它测的是**形状**，不是**大小**。

**2. 「微颤」不是 Praat 的 jitter。**

| | Praat / MDVP | 我们 |
|---|---|---|
| 测什么 | 相邻**周期**的时长差 | 3-12 Hz 带通后逐帧的 RMS |
| 单位 | % | 半音 |
| 时间尺度 | 单周期（约 5-13 ms） | 0.5 秒窗 |

两者差一个量级，**数字不能互相比**。文献里「jitter < 1% 算正常」这类阈值，
对我们的半音值毫无意义。

**3. 我们的微颤是真的，只是名字不同。**

实测对照（同一套代码跑真实文件）：

| | 真人说话 | car 噪声 |
|---|---|---|
| `pitchOscillationRate` | **10.0 Hz** | **0.0 Hz** |
| `pitchOscillationMedian` | 0.308 半音 | 0.087 半音 |

10.0 Hz 落在生理性声带微颤的 4-12 Hz 区间内，噪声则是 0——说明抓到的是真实信号。
但它是**另一条测量路线**，不是 Praat 那条。

## 什么时候可以用这些数字对话

✅ 可以：
- 「同一条录音里，前半段比后半段抖得多」
- 「这段录音的音量起伏比那段大」（用 LUFS）
- 「这里音高有 8 Hz 的周期性抖动」

❌ 不可以：
- 「这段的 jitter 是 3%，属于病理嗓音」
- 「这段比文献里的样本音域窄」（除非确认对方定义一致）
- 「这段情绪是愤怒」（这条和指标无关，是方向问题，
  见 [claims-validation.md](claims-validation.md) 里 34.3% 的验证）

## 如果要用行业标准指标

目前**没有**实现以下标准指标，需要额外工作：

| 想要 | 需要什么 | 工作量 |
|---|---|---|
| Praat 的 jitter / shimmer | 声门脉冲标记 + 周期级计算 | 大（Praat 自己说跨工具都不能直接比） |
| openSMILE 的 88 维 eGeMAPS | 装 openSMILE（Python 包） | 中（但会引入新依赖） |
| 音节级语速 | 音节切分 | 中 |

`lufsIntegrated` / `lufsRange` 是**唯一**已经实现了行业标准的指标
（ITU-R BS.1770-4 / EBU R128），因为它的实现明确、无歧义。

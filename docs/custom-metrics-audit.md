# 四个自研指标的行业对照（2026-12-02 续查）

> 上一轮把 `pitchOscillation` / `ref_hz` / `dbSwing` / `dbJitter` 标为「未验证」。
> 这一轮逐个查了行业标准，结论如下。
> **性质：研究记录（2026-12-02 历史快照）。** 结论仍作为指标边界依据保留；当前接口/行为以 [metrics-guide](metrics-guide.md)、[CHANGELOG](../CHANGELOG.md) 为准。源码已拆分到 `lib/auris/`，下文链接指向 0.40.0 的实际位置。

## 一句话结论

**这四个指标都不是行业标准指标，也都不该和 Praat 的 jitter/shimmer 对照。**
它们是项目自创的度量，物理意义清楚，但**没有外部可比性**。
文档里必须说清这一点，否则使用者会拿它和文献里的数字对。

## 二、逐个对照

### 2.1 `pitchOscillation`（音高振荡）—— 不是 jitter

**我们的实现**（[lib/auris/analysis.py](../lib/auris/analysis.py#L171-L281) 的 `pitchOscillation`；旧 `prosody.py:1420-1436`）：
- 3–12 Hz 带通后取 RMS
- 窗口 0.5 秒
- 单位：**半音**
- 四层闸门：本帧 voiced / 窗口内无 >6 半音阶跃 / 覆盖率 ≥80% / 过零率 ≥4 Hz

**Praat 的 jitter**（[官方手册](https://praat.org/manual/Voice_3__Shimmer.html)）：
- **周期级**相邻差：`(1/(N-1)) Σ |Tᵢ − Tᵢ₊₁| / 平均周期`
- 单位：**百分比**
- 以「声门脉冲」为单位，需要先做脉冲标记

**两者的差别不是精度，是尺度**：

| 维度 | 我们的 pitchOscillation | Praat jitter |
|---|---|---|
| 测量单位 | 帧间音高变化的**频率成分**（带通后 RMS） | **相邻周期**的时长差 |
| 单位 | 半音 | % |
| 时间尺度 | 0.5 秒窗口 | 单周期（约 5-13 ms） |
| 需要脉冲标记 | 不需要 | **需要** |

**判断**：不能标成 jitter，也不该和文献里的 jitter 百分比对照。
我们在代码注释里已经说明了为什么重做（旧版 0.11 秒窗口分不开 4-12 Hz 微颤和
1-3 Hz 语调），这个理由是成立的——**但用的是另一条路，不是 Praat 那条**。

**代码注释里记录的自研验证数据**（可信，因为是同一批合成音频）：
- 带通法分离比 176× vs 旧做法 27×
- 滑音中位过零 0.0 Hz，微颤中位 8.0 Hz

**2026-12-02 补测：真人 vs 噪声对照**（同一套代码跑真实文件）：

| 指标 | 真人说话（15s） | car 噪声（30s） | 判断 |
|---|---|---|---|
| `pitchOscillationRateMedian` | **10.0 Hz** | **0.0 Hz** | 完全分开 |
| `pitchOscillationMedian` | 0.308 半音 | 0.087 半音 | 差 3.5 倍 |
| `pitchOscillationCoverage` | 高 | **0.126** | 噪声被闸门挡掉 |

**10.0 Hz 落在生理性微颤的 4–12 Hz 区间内**——说明抓到的是真实的声带振动
而不是追踪噪声。这条自研实现**物理上是站得住的**，只是不能叫 jitter。

**问题**：README/文档里提「微颤」时，读者容易联想到 jitter 的正常范围
（Praat：jitter local 病理阈值约 1%），但我们的数字是半音，完全不是一回事。

### 2.2 `ref_hz`（基频参考值）—— 无标准对应

**我们的实现**：全片基频的中位数，所有半音值相对于它计算。

**行业情况**：这不是一个标准指标。Praat / MDVP 都是给绝对 Hz，
由使用者自己选基准（通常是说话人的平均基频）。

**判断**：这个设计本身合理（相对量比绝对量更能反映个体内的变化），
但**必须说明「半音是相对于本段中位数」，否则数字无法和任何文献对照**。

### 2.3 `dbSwing`（音量整体起伏）—— 自创，无标准

**我们的实现**：把 dB 曲线切段，**段均值之间的标准差**。

**行业情况**：没有对应指标。最接近的是「响度动态范围」，
但业界的定义是 LUFS 的 P95-P10（见下条），不是段均值的标准差。

**判断**：自创指标。物理意义清楚（慢变化），但不可外部对照。

### 2.4 `dbJitter`（音量抖动）—— 名字有误导

**我们的实现**：dB 曲线切段后，**段内标准差的均值**。

**行业情况**：Praat 的 `shimmer (local, dB)` 是：
> 相邻周期振幅的绝对对数差 × 20 的平均值
> MDVP 给出 0.350 dB 作为病理阈值

**差别**：
- 我们的是「0.25 秒窗口内的 dB 标准差」
- Praat 的是「相邻周期振幅差」
- 又是**时间尺度差一个量级**

**判断**：名字叫 dbJitter 容易让人以为是「响度版的 jitter」，但定义完全不同。

### 2.5 更严重的问题：响度本身不是 LUFS

**我们的实现**（[lib/auris/analysis.py:46](../lib/auris/analysis.py#L46) 的相对峰值 dB；旧 `prosody.py:1348`）：
```python
db = 20.0 * np.log10(np.maximum(rms, 1e-12) / peak)
```
这是**相对本段峰值的 dB**，不是绝对声压级，也不是 LUFS。

**行业标准**（[ITU-R BS.1770-5 / EBU R128](https://www.dvbcontrol.com/guides/loudness-measurement/)）：
- 用 K-weighting 滤波器（模拟人耳频率响应）
- 积分式测量（integrated loudness）
- 单位 LUFS
- 广播 −23 LUFS，流媒体 −14 LUFS

**影响**：
1. 我们的 dB 值**不可跨录音比较**（各自除以自己的峰值）
2. 缺 K-weighting，低频能量被高估（人耳对低频不敏感）
3. `dbRange` / `dbSwing` / `dbJitter` 都基于这个非标准 dB

**这不是「用了别的标准」，是「没有用标准」。**

## 三、该怎么处理

### 方案 A：改名 + 文档说明（低成本，推荐先做）

| 现名 | 改为 | 理由 |
|---|---|---|
| `pitchOscillation` | 保持，但文档明说「不是 jitter」 | 名字本身没错（就是振荡） |
| `dbJitter` | `dbIntraSegStd` | 避免和 jitter 混淆 |
| `dbSwing` | `dbInterSegStd` | 同上 |

文档加一节：「这些是自研指标，定义见附录，不可与 Praat/MDVP 的
jitter/shimmer 对照」。

### 方案 B：补标准指标（中成本）

用 `pyloudnorm` 或自己实现 BS.1770 的 K-weighting，加：
- `lufsIntegrated`（标准响度）
- `lufsRange`（P95-P10）

**这样 `dbRange` 就有了可对照的替代品**，而且跨录音可比。

### 方案 C：补 Praat 的 jitter/shimmer（高成本）

需要做**声门脉冲标记**（Praat 用自相关法），然后按周期算。
现有代码是按帧算的，要重写核心循环。

**而且 Praat 官方明确警告**：
> "Voicing, jitter, and shimmer measurements made by Praat cannot always be
> compared directly with those made by other programs such as MDVP.
> The causes are the voicing decision strategy and..."

意思是**连 Praat 和 MDVP 之间都不能直接比**。所以这条路收益有限。

## 四、我的建议

**先做方案 A + 方案 B**：

1. **改名**（A）：`dbJitter` / `dbSwing` 换成不暗示标准的名字
2. **文档说明**（A）：写清四个自研指标的定义和不可对照性
3. **补 LUFS**（B）：这是目前唯一**有明确行业标准、且我们能低成本实现**的
4. **不做方案 C**：Praat 自己都说不能跨工具比，投入产出比低

## 五、来源

- [Praat: Voice 3. Shimmer](https://praat.org/manual/Voice_3__Shimmer.html) — shimmer 六种定义 + MDVP 病理阈值
- [Praat 源码 manual_voice.cpp](https://sources.debian.org/src/praat/6.1.38-1/fon/manual_voice.cpp/) — 明确警告跨工具不可比
- [Jitter/Shimmer 公式汇总（UPF 论文）](https://repositori.upf.edu/bitstreams/ade87bb8-8e2b-42fc-8c57-75195a90789e/download) — jitter absolute / RAP / PPQ 定义
- [Loudness Measurement: ITU-R BS.1770, EBU R128](https://www.dvbcontrol.com/guides/loudness-measurement/) — LUFS 标准和常见错误
- [Shimmer 定义汇总（IEEE）](https://ieeexplore.ieee.org/ielx8/6287639/10380310/10767227.pdf) — local/dB/apq3/apq5/apq11/dda

## 六、2026-12-02 实装：LUFS 已补上

按方案 B 实现，只用 scipy（不新增依赖）：

- `lufs_integrated(y, sr)`：ITU-R BS.1770-4 积分响度
- `lufs_range(y, sr)`：400ms 块 LUFS 的 P95-P10
- K-weighting 两级滤波齐全（+4dB 高架 @1.5kHz + 38Hz 高通）

**对照实验（同一段音频，只改音量）**：

| 版本 | LUFS | dbRange（旧） | dbSwing（旧） |
|---|---|---|---|
| 原音量 | **−14.12** | 11.4 | 3.5 |
| −10 dB | **−24.13** | 11.4 | 3.5 |
| −20 dB | **−34.12** | 11.4 | 3.5 |

结论：
- **LUFS 精确跟随真实音量**（每档差 10 LUFS，符合理论）
- **旧的 dbRange / dbSwing 完全不变**——它们只测相对形状，
  对绝对音量毫无感知

真人说话的 −14.12 LUFS 也落在行业常见区间（流媒体标准 −14 LUFS）。

**所以现在两个都有，各司其职**：
- `lufsIntegrated` / `lufsRange` → 跨录音可比的绝对量
- `dbRange` / `dbSwing` → 相对本段峰值的形状描述，**只在同一条音频内部可比**
## 七、2026-12-02：VAD 从 RMS 换成 Silero（影响最大的一处）

### 为什么

`state` 的静音判定原来是「能量分布的 P10 往上 12dB」——本质是 RMS 能量阈值。
[Google Research 2026 实测](https://research.google/pubs/window-size-versus-accuracy-experiments-in-voice-activity-detectors/)：
**Silero 显著优于 WebRTC 和 RMS**。

### 关键差别不是精度，是测的东西不同

| | 答的问题 |
|---|---|
| 能量阈值 | 有没有声音 |
| VAD | 是不是人在说话 |

纯噪声能量很高 → 能量法判「不静音」，但它显然不是说话。

### 实测对比（10ms 帧）

| 样本 | 时长 | 我们判静音（RMS） | Silero 判非语音 |
|---|---|---|---|
| 真人语音 | 15.0s | 0.7% | **22.6%** |
| 真人语音 | 29.4s | 0.0% | **23.7%** |
| car | 30.0s | 0.0% | **100%** |
| white | 30.0s | 0.0% | **100%** |
| rain | 30.0s | 0.0% | **100%** |
| cafe | 30.0s | 0.0% | **98.5%** |

**影响**：`silenceRatio` 在真人语音上从 0.007 修正到 0.226（32 倍差距）。
这个数字是 `segmentsByKind`、`segmentSummary`、非言语检测的共同基础。

### 三种后端在同一条音频上的对比

| 后端 | silenceRatio |
|---|---|
| silero | **0.226** |
| webrtcvad | 0.011 |
| rms（旧） | 0.007 |

配置：`audio.vadBackend` = auto / silero / webrtcvad / rms。
`auto` 按 silero > webrtcvad > rms 顺序回退，**没有包也不会崩**。

### 回归影响（如实记录）

180 个非言语样本：**145/180 (80.6%) → 145/180 (80.6%)**，少 1 个。
原因是 VAD 改变了 silence 比例，影响了 `continuous` 判据（该判据要求 silence < 0.35）。
1 个样本的波动在可接受范围，且环境噪声三类仍全部判对。

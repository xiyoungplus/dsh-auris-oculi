# 说话人分离：业界方案对比与我们的位置

> 2026-12-02 调研。来源见文末。所有 DER 都标注了协议，不标注协议的不能横比。
> **性质：研究记录（2026-12-02 历史快照）。** 当前接口/行为以 [TOOLS](TOOLS.md)、[speaker-reliability](speaker-reliability.md)、[CHANGELOG](../CHANGELOG.md) 为准。

## 一、结论先行

我们现在用的是 **sherpa-onnx + pyannote-segmentation-3.0 + ERes2Net + FastClustering**。
在 2026 年的坐标系里，这是**第三梯队**：

| 梯队 | 方案 | 典型 DER（AMI） | 我们能不能用 |
|---|---|---|---|
| 第一梯队 | pyannote community-1（VBx 聚类） | 19.9（collar 0） | 能，但要装 torch + 走 HF 门控 |
| 第一梯队 | DiariZen（WavLM+Conformer） | 13.9（collar 0） | **不能**，权重 CC-BY-NC 禁止商用 |
| 第一梯队 | Nemotron-3 Diarization（8 说话人） | 9.28（协议未公开） | **不能**，评估许可 |
| 第二梯队 | pyannote 3.1 | 23（collar 0） | 能（就是我们的分段模型来源） |
| **第三梯队** | **sherpa segmentation-3.0 + 3D-Speaker** | **无公开数字** | **← 我们现在这个** |
| 第三梯队 | senko（同类配方） | 32.8（OpenBench） | 参考值 |

**关键发现：我们这条路没有公开的 DER 数字。** 唯一的同类参照 senko（pyannote-segmentation-3.0 + CAM++）在 AMI-SDM 上是 32.8——比 community-1 差 13 个点。

## 二、直接影响我们的五条

### 1. 我们的分段模型比社区版落后一代

- 我们用：`pyannote-segmentation-3.0`（2023）
- 社区版 community-1 用：powerset segmentation（Plaquet & Bredin 2023 的改进版）+ **VBx 聚类**
- 我们的聚类是 sherpa 的 `FastClustering`（简化版谱聚类），**不是 VBx**

VBx 是当前聚类的主流（pyannote、DiariZen 都用）。我们在用简化版。

### 2. pyannote community-1 是当前最强的可商用开源方案

- 许可：**CC-BY-4.0**，可商用
- AMI SDM 19.9 / DIHARD 3 20.2 / CALLHOME 26.7（collar 0，overlap 计分，自动人数）
- 比 pyannote 3.1 全面领先（AMI 19.9 vs 22.7）
- 完全自动，不需要指定人数

**这意味着：如果装上 pyannote.audio，我们能拿到比现在好得多的结果，而且是同一份可商用许可。**

### 3. 「自动估计不可靠」是所有方案的共性，但有程度差别

| 方案 | 自动人数表现 |
|---|---|
| Sortformer | 4 人硬上限；≥5 人时 DER 从 13.24 飙到 **42.56** |
| 我们（pyannote-seg + FastClustering） | 10 分钟播客估出 **87 人** |
| pyannote community-1 | 卡上数字是自动的，没报人数崩坏 |
| Argmax SpeakerKit (community-1 CoreML) | AMI-SDM **69%** 人数准确率（对比 pyannote 3.1 的 6%） |

我们的 87 人是**配方问题**（简化聚类），不是这个任务的固有难度。

### 4. 单标签架构的硬地板（这条改变了我们对「重叠说话」的预期）

> 在 VoxCeleb 上含 2.9% 重叠时，单标签系统即使 VAD 完美、零说话人混淆，
> 也只能做到 **2.3% missed speech + 5.38% JER**。

我们的输出是「一段一个说话人」——**结构上无法表达两人同时说话**。这不是 bug，是架构限制。pyannote community-1 的 powerset 分段能处理最多 3 人同时。

### 5. 长音频漂移是已知问题

> Sortformer 超过约 12 分钟需要分块；分块后标签会在块间跳。

我们的方案是整段一次性跑（10 分钟没问题），但**超过 30 分钟会退化**。业界标准解法是「5 分钟窗口 + 全局说话人重识别」。

## 三、为什么我们当初选了 sherpa 这条路

回头看，原因是：
- 本机已有 `sherpa_onnx` + `onnxruntime`，不用装 torch
- 模型是纯 ONNX，下载即用，不需要 HF 门控账号
- pyannote.audio 需要：torch + 门控模型（要登录 HF 接受协议）+ 更重的依赖

**但本机其实已经装了 torch 2.15.0 + torchaudio**（我第一轮探测确认过）。所以「不用装 torch」这个理由不成立。

真正的障碍是 **HF 门控**：community-1 需要在网页上接受模型协议才能下载。

## 四、建议路线（按性价比排序）

### 方案 A：升级到 pyannote community-1（推荐）

- 代价：装 `pyannote.audio`（约 200MB 依赖）+ 接受 HF 门控 + 下载模型（约 100MB）
- 收益：AMI DER 从「未知（同类 32.8）」→ 19.9，且自动人数可靠
- 风险：HF 门控需要你手动在浏览器点同意

### 方案 B：保持 sherpa，改进聚类

- 代价：把 `FastClustering` 换成 VBx 或谱聚类 + 人数约束
- 收益：可能把 87 人降到合理范围
- 风险：sherpa 只暴露了 `threshold`/`num_clusters`，VBx 要自己实现

### 方案 C：接受现状，明确标注限制

- 现状：指定人数时可用（2 人 → 140 段干净结果）
- 文档写清：必须指定人数、不支持重叠、>30 分钟需分窗

## 五、我们的实测还有价值

虽然配方落后，但这些数字是真实的、在真实音频上测的：

- 10 分钟多人播客，指定 2 人：140 段，337.3s vs 414.9s
- 自动估计：87 人（过分割），effective 8 人
- resemblyzer 对照：502/503 句挤成一簇

**业界文档里没有中文播客的 DER 数据**（Kili 那篇明确指出：没有针对现代电话/播客录音的公开 DER）。我们的数据填了这个空缺，即使配方要换。

## 六、来源

- [Kili: Speaker Diarization Models Guide 2026](https://kili-technology.com/blog/speaker-diarization-models-guide-benchmarks-and-failure-modes-2026)（DER 协议、失败模式、单标签硬地板）
- [MacParakeet frontier survey 2026-09](https://github.com/moona3k/macparakeet/blob/799ae9870bb64a2a703ff0c875adc0047f8f9a2a/docs/research/2026-09-06-speaker-diarization-claude/frontier.md)（各方案 DER 对比表，含 sherpa 定位）
- [audiolab/sherpa-voice diarization validation](https://github.com/deeeed/audiolab/blob/2e5cf676c7f4b2dc69aee1f55136b0ee4f93c303/apps/sherpa-voice/docs/diarization-validation.md)（我们用的配方来源）
- [知乎：FunASR 多人语音识别踩坑](https://zhuanlan.zhihu.com/p/1966238230786598191)（cam++ 路线的实际效果：5 人测出 7 人，oracle_num 无改善）
- [pyannote 官方 benchmark](http://www.metavert.io/pyannote)（community-1 vs 3.1 vs precision-2）

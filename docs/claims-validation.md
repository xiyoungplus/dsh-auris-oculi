# 现有结论的独立验证（2026-12-02）

> 目的：拿外部资料核对项目里对外宣称的数字，看哪些站得住、哪些表述有问题。
> 原则：每个数字必须标明它测的是什么、和谁可比。
> **性质：研究记录（2026-12-02 历史快照）。** 结论仍作为边界依据保留；当前接口/行为以 [TOOLS](TOOLS.md)、[metrics-guide](metrics-guide.md)、[CHANGELOG](../CHANGELOG.md) 为准。源码已拆分，下文链接指向 0.40.0 的实际位置；行号按 2026-12-30 工作区快照核对（如 `regression_content_class.py:135` 为 `not_speech`），后续改动可能漂移，以函数名和文件为准。

## 一、结论速览

| 我们的结论 | 验证结果 | 需要修正什么 |
|---|---|---|
| 情绪分类 34.3%（随机 14.3%） | ✅ **站得住**，且业界有更惨的数字 | 无需改 |
| 非言语识别 80.6%（145/180） | ⚠️ **测的东西和业界不是一回事** | 必须改表述 |
| OCR 小字 37% | ✅ **站得住**，业界更差 | 可补业界对照 |
| 说话人分离不可靠 | ✅ **站得住**，且已有更好方案 | 已改（pyannote 后端） |
| 单标签架构限制 | ✅ **业界有硬数据** | 应写进文档 |

## 二、逐条验证

### 2.1 情绪分类 34.3% —— 站得住，甚至偏乐观

**我们的结论**：真实说话 7 类情绪，纯声学 34.3%，随机 14.3%。

**外部验证**：

1. **随机基线 14.3% 是对的**——7 类均匀分布就是 1/7 = 14.29%。
   有独立文献确认这个算法：*"if a rater were to randomly guess without any guidance,
   they would have a chance of approximately 14.3%"*
   （[NII 博士论文](https://sucra.repo.nii.ac.jp/record/2001083/files/GD0001718.pdf)）

2. **34.3% 这个量级是合理的**，业界在真实场景下也差不多：
   - [2026 年 8 月的临床普通话语音 SER 评测](https://arxiv.org/abs/2609.26054)：
     三个开源模型（emotion2vec+、SenseVoice、FunASR）在真实门诊录音上评测，
     明确指出「多数系统是在表演语音上验证的，不是自然环境」
   - [ACAMT 论文](https://www.jidmis.org)指出：**报告高准确率的 SER 系统
     常常是训练集和测试集说话人重叠**——按说话人隔离后大幅下降
   - [2026 年 7 月的独立研究](https://uu.diva-portal.org/smash/get/diva2:2086140/FULLTEXT01.pdf)
     直接对比人和机器在非语义语音上的表现

**判断**：我们的 34.3% **不是「我们做得差」，而是这个任务的真实上限附近**。
业界用大模型（emotion2vec+ 等）在真实数据上也不乐观。

**建议**：可以补一句「业界大模型在真实场景下同样如此」，增强结论可信度。

### 2.2 非言语识别 80.6% —— ⚠️ 口径问题和业界不可比

**我们说的**：「80.6%（145/180）能正确识别非言语声音」。

**实际测的**（看 [regression_content_class.py:135](../scripts/regression_content_class.py#L135)，函数 `not_speech`）：
```python
def not_speech(counter):
    return sum(v for k, v in counter.items() if k != "speech")
```
判「对」的标准是 **「没被判成说话」**，不是「识别出具体是哪一类」。

**外部对照**：

1. [Speech Event Detector（2026-10）](https://arxiv.org/abs/2610.14232)：
   54 类（20 种人声 + 34 种背景声），5.8M 参数，在真实留出录音上：
   - balanced profile：**宏召回 0.37，精确率 0.36，宏事件 F1 = 0.32**
   - sensitive profile：平均找到 49% 的事件，宏精确率只有 0.30

2. [TurnSense（2026-04）](https://github.com/Baiji-Team/TurnSense)：
   用的**正是同一个 OpenSLR SLR99 数据集**，做「无效语义」二分类，
   F1 = 94.34%（precision 100%，recall 90.37%）

**关键判断**：

- 我们的 80.6% 是**「二分类：是不是说话」**，TurnSense 的 94.34% 也是二分类
  → 和 TurnSense 比，我们偏低但不离谱（他们只做 invalid/valid 两分，我们做 15 类不同声音）
- 和 Speech Event Detector 的 0.32 F1 比 → **不可比**，他们做的是 54 类的多标签检测

**问题在哪**：我们文档写「**能正确识别**」，读者会理解成「能认出是哭还是笑」。
实际是「能排除掉，不当成说话」。**这是两个不同的能力，数字会误导。**

**建议修正**：
- 把「识别率 80.6%」改成「**未误判为说话的比率 80.6%**」
- 明确写：**不能识别具体是哪一类**（哭/笑/咳嗽不区分）
- 补一句业界对照：多类检测在真实数据上 F1 只有 ~0.32

### 2.3 OCR 小字 37% —— 站得住，业界更差

**我们的结论**：4B 视觉模型对中文小字正确率约 37%（同一水印 60 张读出 14 种）。

**外部验证**——[TinyHanzi 论文（2026-11）](https://arxiv.org/abs/2611.38978)
专门测中文超小字 OCR：

| 模型 | 5px 高度中文正确率 |
|---|---|
| Tesseract 5 | 1.1%–2.6% |
| GOT-OCR 2.0 (0.6B) | 5.8%–43.1% |
| LLaVA-OneVision-1.5-8B | 3.4%–27.8% |
| **最佳视觉语言模型** | **47%** |
| 他们的方法 Phrolova-t | 84.2% |

**关键发现**（论文明确说的）：
> **超分辨率会让每个读者都变差**。

这直接验证了我们的观察——把小字放大不能提升 OCR。

**判断**：我们的 37% **在业界区间内，甚至偏好**（我们的不是 5px 极端小字）。
这个数字站得住。

**可选增强**：补一句「业界同类任务在 5px 小字上最好也只有 47%」，
说明不是我们选错模型，是任务本身难。

### 2.4 说话人分离 —— 已修正

已在 [diarization-landscape.md](diarization-landscape.md) 详述，这里只补一条**新的验证**：

业界文档明确指出**没有中文播客的公开 DER**：
> "No academic evaluation of diarization on modern contact-centre recordings
> at scale appears in the public literature at all"
> —— [Kili 2026 综述](https://kili-technology.com/blog/speaker-diarization-models-guide-benchmarks-and-failure-modes-2026)

我们的实测（10 分钟中文播客，指定 2 人 → 140 段 / 337.3s vs 414.9s）
**填了这个空缺**，即使配方要换，数据本身有价值。

### 2.5 单标签架构限制 —— 业界有硬数据，应写进文档

> 在 VoxCeleb 上含 2.9% 重叠时，单标签系统**即使 VAD 完美、零说话人混淆**，
> 也只能做到 **2.3% missed speech + 5.38% JER**。
> —— [Landini et al. 2020](https://arxiv.org/pdf/2010.11718)

**这是数学下界，不是调参能解决的。** 我们的 `contentClass` /
`segmentsByKind` / `speaker_diarize` 全是单标签输出，都必须承认这条限制。

## 三、发现的表述问题（要改）

| 位置 | 现在写的 | 问题 | 改为 |
|---|---|---|---|
| INTRO.md:125 | 「80.6%（145/180）**能正确识别**」 | 暗示能识别类别 | 「80.6% 未被误判为说话」 |
| DETAIL.md:85 | 「加后两条覆盖 145/180（80.6%）」 | 同上 | 同 + 注明「不含类别区分」 |
| README.md:208 | OCR「小字正确率约 37%」 | 没问题，可补业界对照 | 补「业界 5px 最优 47%」 |

## 四、还没验证的

这几条我**没有**找到可靠的独立来源，标注为「未验证」：

1. `pitchOscillation` 这个自研指标的物理意义（业界用 jitter/shimmer，不是这个）
2. 我们的 `ref_hz`（基频参考值）算法是否有标准对应
3. `dbSwing` / `dbJitter` 这些自研响度指标的可靠性
4. MFCC 13 维均值做声纹的有效性（远不如嵌入模型，但我们只在拿不到模型时用）

## 五、来源清单

- [Speech Event Detector (arXiv:2610.14232)](https://arxiv.org/abs/2610.14232) — 54 类非言语+背景声检测，F1 0.32
- [TinyHanzi: 6px 中文 OCR (arXiv:2611.38978)](https://arxiv.org/abs/2611.38978) — 5px 中文最优 47%
- [Kili: Speaker Diarization 2026](https://kili-technology.com/blog/speaker-diarization-models-guide-benchmarks-and-failure-modes-2026) — DER 协议、失败模式、无中文播客数据
- [Landini et al. 2020](https://arxiv.org/pdf/2010.11718) — 单标签架构的数学下界
- [Mandarin SER 临床评测 (arXiv:2609.26054)](https://arxiv.org/abs/2609.26054) — 真实场景 SER
- [TurnSense](https://github.com/Baiji-Team/TurnSense) — 同一 SLR99 数据集的二分类 F1 94.34%
- [NII 博士论文](https://sucra.repo.nii.ac.jp/record/2001083/files/GD0001718.pdf) — 7 类随机基线 14.3%
- [Google Research: VAD 窗长实验](https://research.google/pubs/window-size-versus-accuracy-experiments-in-voice-activity-detectors/) — Silero >> WebRTC > RMS

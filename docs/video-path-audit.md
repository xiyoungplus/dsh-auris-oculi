# 视频分析路径审计（2026-12-02）

> **落地状态（2026-12-10）**：下方「方案 A」已执行——`video.maxSheets` 默认从 12 提到 **48**
> （`BUILTIN_DEFAULTS` 与「均衡」预设，0.40.0 中位于 `src/contracts/config-schema.js`；「高配」预设提到 64），
> 详见 `CHANGELOG.md` 0.30.0 与 `docs/UI.md`。方案 B（画面覆盖度回执）此前已落地。
> 本文件保留为审计证据，其中的 12 是**审计时**的状态，勿当作当前默认。
> **性质：研究/审计记录（2026-12-02 历史快照）。** 当前接口/行为以 [TOOLS](TOOLS.md)、[CONFIG](CONFIG.md)、[CHANGELOG](../CHANGELOG.md) 为准。

> 用 GDELT 的大规模实测数据核对我们的抽帧策略。GDELT 做过 TV News Archive
> 的整档新闻 OCR 实验，是公开文献里少见的「规模化实测代价与精度」的一手数据。

## 一、结论速览

| 项 | 我们的做法 | 业界实测建议 | 判断 |
|---|---|---|---|
| 抽帧密度 | 12 张 × 4 帧 = **48 帧**（244 秒 → 5.09 秒/帧） | **1fps 或 0.5fps**（1–2 秒/帧） | 🔴 **稀疏 2.5–5 倍** |
| 场景检测 | `smart` 模式用 `gt(scene,0.3)` | **明确不推荐**，会漏字 | 🟡 默认没用（`budget`），但选项存在 |
| 拼图尺寸 | `sheetWidth=1000`，2×2 每格 500px | 原生分辨率优先 | 🟡 受模型限制，可接受 |
| 拼图布局 | 2×2 网格 | 1×N 竖向更易解析回帧 | 🟢 有 `perRow` 可调 |

## 二、抽帧密度：这是最大的差距

### 我们的现状

```
默认：maxSheets=12, framesPerSheet=4 → 48 帧
244 秒视频 → 每 5.09 秒一帧
```

真实跑的那次（四川火车站台，244 秒）报告里写的是「每 5.09 秒抽 1 帧，共 48 帧」。
`crossCheck` 只拿到 48 格里的 23 格有字幕——**大部分画面根本没被看到**。

### GDELT 的实测结论

原话（[Part 3](https://blog.gdeltproject.org/using-thumbnail-montages-to-optimize-ai-based-ocr-speed-costs-part-3/)）：

> **We find that 1fps and 1/2fps sampling rates work the best, while scene detection,
> while initially promising, ultimately leads to too much missed text and complex
> nuances to resulting analyses.**

他们测的是 1 小时新闻，3665 帧（1fps）vs 1832 帧（0.5fps），
**0.5fps 的结果和 1fps 几乎一样好**。

### 换算到我们的场景

| 密度 | 244 秒视频需要 | 相对我们 |
|---|---|---|
| 1fps | 244 帧 | **5.1×** |
| 0.5fps | 122 帧 | **2.5×** |
| 我们现在 | 48 帧 | 1× |

**即使只按最低建议 0.5fps，我们也少看了 60% 的画面。**

### 为什么当初设成 48 帧

看代码注释和 CHANGELOG，原因是**模型速度**：qwen3.5:4b 在 CPU 上每张拼图
40–90 秒，12 张就要 8–18 分钟。244 帧按 4 帧一张 = 61 张拼图，
按每张 60 秒算就是 **1 小时**。

**这是真实的取舍，不是疏忽。** 但文档里没写清这个代价——
用户看到「48 帧」以为全看了。

## 三、场景检测：GDELT 明确反对

我们的 `density: smart` 模式用 `gt(scene, 0.3)`。

GDELT 实测（1 小时新闻，3665 帧为基础）：

| 变化阈值 | 保留帧数 | 结果 |
|---|---|---|
| 1% | 2686 | 「often leads to large enough jumps that some text is barely captured」 |
| 5% | 1351 | **明显漏字**（滚动字幕被截断） |
| 10% | 930 | 更糟 |
| 20% | 591 | 严重漏字 |

他们的结论：

> **anything beyond 1% change detection leads to dropped text**

而且指出另一个问题：

> the variable nature of change detection gaps means some gaps might be a single
> frame while others might be tens of frames, making it difficult to use the
> resultant text for many kinds of time-based analyses

**时间轴变得不均匀**——这对我们特别致命，因为 `crossCheck` 要拿画面字幕
和转写时间点对照。

**好消息**：我们的默认是 `density: budget`（均匀铺满），不是 `smart`。
所以默认行为没有掉进这个坑。但 `smart` 作为一个可选项存在，
文档里应该标注它的风险。

## 四、拼图尺寸：受模型限制，可接受

GDELT 用的是 Cloud Vision（原生 1280×720，单图 75M 像素上限），
所以能塞 78 帧一张。

我们用 4B 视觉模型，拼图 `sheetWidth=1000`、2×2 布局 → 每格 500×889。

不是不想用更大，是模型读不了。`docs/precision-compare/` 里那两张对比图
（640 宽单格 101×180 vs 1000 宽单格 500×889）就是这个取舍的实测记录。

**这一项判断：可以接受，但应说明这是模型能力上限，不是最优解。**

## 五、布局：1×N 比 2×2 更容易解析

GDELT 后来改成竖向单列：

> In contrast to our previous demos that used square montage grids, let's arrange
> our montage lengthwise, with a single image in each row, to **minimize the
> complexity of our downstream logic that will have to decompose the OCR results
> back into their respective frames.**

我们是 2×2（`perRow=2`），模型输出是自然语言描述而不是结构化 OCR 框，
所以没有「反解回帧」的问题。但我们用时间戳标注（`- **00:05**`），
如果模型把格子顺序读错，时间戳就会错配。

**这一项：有 `perRow` 可调，暂不需改。**

## 六、该怎么办

### 方案 A：改默认密度（推荐先评估代价）

把 `maxSheets` 从 12 提到 24–48（48 帧 → 96–192 帧，相当于 2.5–5 秒/帧）。

**代价**：CPU 上时间从 8 分钟涨到 16–32 分钟。

**收益**：看到的画面从 20% 提到 40–80%。

### 方案 B：不改默认，但把代价写清楚

在工具描述和回执里明确写：
「本次只看了 48 帧 / 244 秒 = 每 5.09 秒一帧，约 20% 的画面。
 要看更细请调 video.maxSheets。」

**代价**：0
**收益**：用户知道自己看到的是什么

### 方案 C：标注 smart 模式的风险

在 `density: smart` 的文档里加一句：
「场景检测会漏掉渐变字幕。GDELT 实测即使 1% 阈值也会漏。
 需要完整字幕请用 budget 模式。」

**代价**：0
**收益**：防止用户选了 smart 之后拿到残缺结果

## 七、我的建议

**先做 B + C**（零成本，立刻消除误导），
**A 作为可配置项暴露给用户决定**（因为 CPU 时间是真的代价）。

如果将来接了更快的视觉模型（GPU 或 API），A 的默认值就该调。

## 八、来源

- [GDELT Part 3：1fps/0.5fps 最优，场景检测漏字](https://blog.gdeltproject.org/using-thumbnail-montages-to-optimize-ai-based-ocr-speed-costs-part-3/)
- [GDELT Part 7：拼图 vs 单帧精度差异](https://blog.gdeltproject.org/using-thumbnail-montages-to-optimize-ai-based-ocr-speed-costs-part-7-what-have-we-learned-so-far/)
- [GDELT Part 6：网格布局对比](https://blog.gdeltproject.org/using-thumbnail-montages-to-optimize-ai-based-ocr-speed-costs-part-6-further-grid-layout-experiments/)
- ffmpeg `scene` 阈值参考：0.3 是「激进检测」，0.4 平衡，0.5 只抓硬切

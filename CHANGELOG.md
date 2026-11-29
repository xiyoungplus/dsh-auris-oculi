# 更新日志

按版本倒序。每条只写「做了什么」和「为什么值得记」，实验过程和推理细节不放在这里
（需要追溯的看 `docs/` 下的专题报告和 git 历史）。

---

## 0.25.2

**DSH 模型按 provider 分组。**

### 实测数据

重启后 `ctx.get('llm')` 生效了，DSH 后端列出 **171 个模型 / 10 个 provider**：

| provider | 模型数 |
|---|---|
| workbuddy | 40 |
| trae | 38 |
| buddy | 25 |
| our-free-model | 20 |
| qoder | 17 |
| qodercn | 14 |
| loomy | 10 |
| ollama | 3 |
| deepseek-account | 2 |
| our-free-model-region | 2 |

**171 个平铺在一个 `<select>` 里根本没法选。**

### 做了什么

**1. 按 provider 分组（`<optgroup>`）**

```
── workbuddy ──
  Workbuddy-Model-1 · 可看图 · 1M上下文
  Workbuddy-Model-2 · 仅文字 · 128K上下文
── trae ──
  ...
```

`provider` 提到分组标题，模型行里只留差异信息。

**2. label 优化**

之前：`deepseek-flash · deepseek-account · 可看图`
现在：`DeepSeek-V4.1-Flash · 可看图 · 1M上下文`

- 用 `name`（DSH 给的显示名）优先，比 model id 好读
- provider 不再重复出现在每行（已提到分组标题）
- 加了上下文大小（1M / 128K）

**3. select() 支持分组**

`options` 里带 `group` 字段就自动分到 `<optgroup>`。
保持首次出现顺序，空的 group 走无分组分支，不影响其它下拉。

**4. 顺手修：option 加 `selected`**

之前的 `h('option', {key, value}, label)` 没设 `selected`，
受控 select 在某些实现下会显示成第一项而不是当前值。

### 为什么不做搜索

使用者明确说：「不用谈搜索，C 就行」。

原生 `<optgroup>` 能分组、能键盘导航、能输入首字母跳转，
**这些都是浏览器白送的**。自绘弹层要重写搜索、滚动、键盘，
成本大且容易有 bug。

10 个分组、每组 2-40 个，`optgroup` 够用。

### 测试

`test_requirements.py` 从 37 项增到 **40 项**，新增 3 项：

- select 支持 optgroup 分组
- dsh 模型选项带 group
- option 有 selected 属性

**变异测试 4/4 全抓。**

其中「去掉分桶逻辑」第一次没抓住——断言只查 `buckets.get(g)` 存在，
变异把 `const g = o.group || ''` 改成 `const g = ''` 后字符串还在。
改成「找到分桶循环，验证那段真的用了 o.group」才抓住。

**这是第五次踩「查字符串抓不住行为」。**

---

## 0.25.1

**补上配置页的 DSH 模型选择（0.25.0 只做了 Host 侧）。**

### 问题

0.25.0 发布后使用者说：

> 配置中并不存在 DSH 本身的模型列表

**我确实只做了 Host 侧。** `ctx.llm` 接好了、`health` 也返回 `dshModels` 了，
但配置页的后端下拉还是只有 `ollama` / `openai` 两项。

`dshModels` 这个字段在前端出现 **0 次**——后端算了，界面上看不见。

### 修了什么

**1. 后端下拉加 `dsh`，放在第一位**

```
DSH 自带的模型（快，消耗 token）      ← 排第一
Ollama（省 token，但装起来要 1-2 小时）
OpenAI 兼容（LM Studio / vLLM / 云端）
```

列表顺序本身就是引导：先说「不用装东西」的那档。

**2. 模型下拉按后端分流**

```
provider=ollama → 扫描到的本地模型（带大小、视觉标记）
provider=dsh    → health.dshModels（带 provider 名、可看图片/仅文字）
```

**「可看图片 / 仅文字」这个标记很关键**——画面理解要视觉模型，语义分析只要文字模型。

**3. 切到 dsh 时自动挑第一个能看图的模型**

省得用户自己一个个试。

**4. dsh 下隐藏无意义的控件**

- 「服务地址」不显示（没有地址可填）
- 「重新扫描」不显示（模型列表来自 DSH 本身，刷新页面就会重拉）
- 模型输入框换成说明文字（手填名字没用，provider 对不上）

**5. 没有模型时给出解释，而不是空下拉**

```
这台 DSH 里还没有可用的模型。先在 DSH 设置里配一个。
```

或

```
这台 DSH 没有模型服务，改用 Ollama 或 OpenAI 兼容接口。
```

### 顺手修的一个崩溃

改完之后 `smoke` 崩了：

```
tab=config 渲染崩溃: Cannot read properties of null (reading 'provider')
```

**原因**：`m` 来自 `const m = cfg ? cfg.model : null`，
config 没加载完时是 null，而我写的 `m.provider === 'dsh'` 直接取值。

改成 `const providerNow = (m && m.provider) || 'ollama'`。

**这个坑笔记里早就有了**（每个后端字段都要当「可能不存在」处理），
但写新代码时又犯了一次。

### 测试

`test_requirements.py` 从 31 项增到 **37 项**，新增 6 项：

- 配置页有 dsh 后端选项
- 前端读 health.dshModels
- 选 DSH 模型存到 dsh 字段
- dsh 选项排在最前
- dsh 下不显示重新扫描
- 配置页对 m 为 null 有保护

**变异测试 5/5 全抓**（前端部分）。

其中「前端读 health.dshModels」第一次没抓住——原断言只查字符串存在，
变异成 `const dshModels = []` 后仍能通过。改成「找到赋值行，那行必须真的读 health」才抓住。

**这是第四次踩「查字符串抓不住行为」这个坑。**

---

## 0.25.0

**两档模型：花 token 或省 token，用户自己选。**

### 问题：门槛太高

群友实测：装 Ollama 要 1-2 小时，拉 3.1 GB 模型更久。
**期间没有任何进度提示。**

这不是「不好用」，是**劝退**——一个想试试的人，开口就要等一个下午。

而且我们的引导写的是：

> 对 DSH 说一句「帮我装 Ollama」。装完要重启一次 DSH。

**完全没提时间成本。** 用户以为是几分钟。

### 解决：两条路都给

| 档 | 代价 | 体验 |
|---|---|---|
| **花 token** | 不折腾 | 用 DSH 已有模型，立即能用 |
| **省 token** | 装 Ollama（1-2 小时）| 本地免费 |

**关键是「花 token」这一档之前根本不存在**——插件走不了 DSH 的模型。

### 做了什么

**1. 接入 `ctx.llm`**

```js
export const optional = ['llm']    // optional，不是硬依赖
```

写成硬依赖会让插件在没 `llm` 服务的 DSH 上起不来。

提供三个能力：
- `listDshModels()` —— 枚举用户配好的模型，带 `canSeeImage` 标记
- `dshGenerate()` —— 调模型生成文字
- `analyzeSemantics()` —— 语义分析

**2. 配置加 `dsh` 后端**

```
model.provider: 'dsh' | 'ollama' | 'openai'
```

不新造 `backend` 字段——已经有 `provider` 了，两个字段表达同一件事会漂移。

**默认仍是 `ollama`**（保守），升级上来的老用户行为不变。

**3. 语义分析（第一版）**

严格按讨论定的边界：**只给「可核对的事实」，不给情绪判断**。

```
1|感叹句；有语气助词
2|（没有可标的事实）
```

prompt 里明确禁止：

> 严格禁止：不要写「愤怒」「悲伤」「激动」「高兴」这类情绪词，
> 也不要写「听起来像……」。

**默认关闭**——它花 token，用户没要求就不该扣钱。要显式传 `semantic: true`。

**4. doctor 文案改成两档并列**

```
Ollama（省 token 那档）
  装 Ollama + 拉模型大约要 1-2 小时（安装包约 100 MB，模型约 3 GB），
  网络慢更久。装完要重启一次 DSH。
  ——如果不想等，可以改用上面那个「DSH 自带模型」，立刻能用，只是花 token。
```

新增 `dshModel` 检查项，**放在 Ollama 前面**——列表顺序本身就是引导：先说快的。

### 为什么不动画面那一路

`video_watch.py` 里有 3 处 `/api/generate`、8 处 `urllib.request`。

要走 `ctx.llm`，必须把「抽帧循环」从 Python 搬到 JS。**那是另一次重构**，
不能和「补一档」混在一起。

所以这一版：**语义走 DSH，画面仍走 Ollama。**

### 测试

`test_requirements.py` 从 24 项增到 **31 项**，新增「DSH 模型后端」一组 7 项：

- llm 是 optional 不是硬依赖
- dsh 调用前有可用性判断
- 语义分析默认关闭
- 语义 prompt 禁止输出情绪词
- doctor 里两档并列且写清时间成本
- 配置里有 dsh 字段
- health 返回 dsh 字段

**变异测试 7/7 全抓。**

### 踩的坑（记进笔记了）

改这个功能时我一次改多处、最后才验语法，结果 `index.js` 被改坏，
只能 `git checkout` 回退重做。

**教训：每步单独验证语法。** 一次改五处、最后才发现坏了，
就不知道是哪一步坏的。

---

## 0.24.2

**`toolbox_analyze` 直接吃 B 站链接。**

### 缝在哪

使用者说得最准确：

> 我为什么要自己跑 yt-dlp？因为两个工具各管一半：
> `video_summary` 能吃 B 站链接自己下载，但输出的是老格式（摘要+目录）；
> `toolbox_analyze` 输出今天这套新的（值得先看的、按句切、免责），但只吃本地文件。
>
> **我跑的六步里，只有这一步是在替两个工具之间的缝付账。**

### 怎么做的

**先预下载，再并行** —— 不是串行。

```
B 站链接 → 预下载（最小 video_watch，只为拿文件）→ video/video.mp4
         → 两条流水线并行，都用这个本地文件
```

**为什么必须预下载**：实测 `prosody.py` 的 `decode_to_wav` 里没有 `urlopen`，
**读不了 http**。只有 `video_watch.py` 能下。

**为什么不串行**（先完整跑 video 再跑 audio）：音频要等视频分析完（可能几分钟），退化。

**为什么复用 video_watch 而不自己写下载器**：它已经处理了 B 站元信息、
下载缓存、分段下载。重写是浪费也是风险。

### 顺带修的：标题显示

之前 `render` 用 `path.basename(value.source)`——无论什么来源都只显示文件名：

```
B 站链接 → 显示成 BV1SN4n6CEXb
本地文件 → 显示成 gpu.mp4
```

使用者原话：「今天回执里标题就是文件名，因为我喂的是本地文件。」

改成优先用视频报告里的标题：

```
分析完成：豆奶：非凡之爱【AI全民制作人】
UP 主：伍鸣石
```

### 技术细节

`startAnalyze` 从同步改成 `async`（要 await 下载）。只有一处调用，
调用方 `toolbox_analyze` 的 `execute` 本身就是 async，改起来干净。

### 实测

用 `BV1SN4n6CEXb`（65 秒音乐视频）跑：

| 项 | 结果 |
|---|---|
| 耗时 | 54.4 秒（含下载） |
| 下载 | 21.9 MB |
| 音频分析 | 完成，转写 + contentClass |
| 标题 | 正确显示（不再是 BV 号） |

同时 audio 那路正确识别成 `music`（「更像音乐/旋律，不是说话」）。

### 测试

`test_requirements.py` 从 19 项增到 **24 项**，新增一组「B 站链接支持」。

**变异测试 4/4 全抓。**

过程中「去掉预下载」这条第一次没抓住——因为断言只查日志字符串，
变异成 `if (false)` 时字符串还在。改成验证控制流（分支里必须真的 spawn）后才抓住。

---

## 0.24.1

**修使用者用了一天之后报的三个问题。**

### 一、基频那条没有参照区间

「值得先看的」输出四条，但「依据」只给了前三个（代码里是 `_hl[:3]`）。

使用者抓得很准：

> 四条里三条带了参照，基频那条没有。「235 Hz 声音偏高」是从哪来的？
> 没有区间，它就是一句判决。

改成给全部。

### 二、回执只印一格画面（比报的更严重）

使用者说「回执只印了第一格画面，盘上 48 格是齐的」。

**实际是：`entries` 根本没被 render 使用。**

`entries`（逐格内容：时间/场景/动作/画面文字）早就算好并返回了，
但 `render` 只印了 `summary` 和 `outDir`。所以 agent 拿到的是
「摘要 + 一个目录路径」，要看逐格得自己去读文件。

修了两处：
- `render` 里按时间印出逐格内容（前 80 条 + 完整清单路径）
- `schema` 里补声明 `entries` / `entriesPath` 等（之前返回了但没声明，
  可能被过滤）

### 三、转写印一句就断了

`slice(0, 200)` 截断。改成不截断。

**为什么这个比看上去严重**：截断不会说「还有更多」，
读的人会以为全文就这么长。比空着更糟。

### 测试

`test_requirements.py` 从 15 项增到 **19 项**，新增一组「使用后反馈」：

- 每条亮点都有依据（不是只前三个）
- entries 在 schema 里声明
- render 里真的印 entries
- 转写不截断

**变异测试 4/4 全抓。**

---

## 0.24.0

**四条使用者需求，全部带验收标准。**

来自实际使用中撞到的问题（`下一轮需求.md`）。

### 一、滑移拐弯漏进振荡 → 加标注

**现象**：真实录音里两行几乎完全重叠
```
音高振荡 2.88–3.35s  峰值 0.639 半音（来回 8 次/秒）
音高滑移 2.93–3.1s   ↓3.35 半音 / 0.17 秒
```

**验证**：造合成音（0.17s 滑 3.35 半音），振荡峰值实测 **0.132**，
比真微颤（0.822）低 6 倍——能分开，但会给读的人「这里有轻微振荡」的错觉。

**做法**：不改变数值，只加标记。

```json
{
  "start": 0.89, "end": 1.19, "peak": 0.738,
  "note": "这个时段和音高滑移重叠，峰值可能有部分来自滑音拐弯",
  "overlapsGlides": [{"start": 0.69, "end": 0.99, "semitones": 5.2}]
}
```

需求原文二选一（「要么不报，要么标注」），选标注——
不报会丢掉真实信息（滑移段里可能真有微颤）。

### 二、转写按 8 秒硬切 → 按句子重建

**现象**：29 秒录音切成 4 段，**全部 8.00 秒**，而且段间重叠 0.5 秒，
段4 和段3 内容重复。

**根因**：8 秒块是为了**转写质量**（注释有实测：28 秒块只出 1.17 字/秒，
8 秒块 3.75 字/秒）。这个设计没错，错在**把块边界当成了句子边界**。

**做什么**：转写仍按 8 秒块（保质量），**输出前重建成句子**。
按标点（。！？；）+ 停顿（>0.45s）切，太短的合并。

**顺带修了一个 9 字重复**：块3 结尾「我还是走路回去吧。」和块4 开头
「我还是走路回去吧，」差一个标点，原来的精确匹配去重失效。
改成去标点后比较。

用「字数 ÷ 语速」验证过：原始 116 字（29 秒 × 3.39 字/秒 ≈ 100 字，偏多），
重建后 107 字（合理）。

**实测**：4 段 → 5 段，时长 7.76 / 7.69 / 5.78 / 1.78 / 6.22 秒，不再是固定值。

### 三、转写没有免责说明 → 固定加一句

**现象**：使用者「分不出哪句是听错的」，而且「写东西时会直接引用转写」。
实例：「下辈子我还当你的兵」→「还讲你病」。

**先查了能不能给置信度**：实测 `result.ys_log_probs` 长度 0
（greedy_search 不解码概率），`segment_timestamps` 也空。
**给不了**。

**做法**：按需求第二条，固定加免责，三个位置都要：

| 位置 | 作用 |
|---|---|
| `summary.transcriptCaveat` | 机器可读 |
| `prosody.md` | 人看的 |
| **工具回执** | agent 直接读的（最关键）|

文案：「转写为自动识别（SenseVoice），同音字、人名、专有名词可能错。
不要当作可直接引用的原文——引用前请核对原始音频。」

### 四、没有一句话概览 → 挑「偏离最多」的

**现象**：「那 27 个数字我一个没看，只看 summary 里四五个。
没人告诉我该看哪几个。」

**关键设计**：挑「偏离正常范围中点最多」的，**不是绝对值最大的**。
按绝对值排的话 `f0Median`（180）永远第一，只因为它数字大。

```
## 值得先看的

- **音域 24.1 半音** —— 起伏大
- 气声 47% —— 气声很多
- 停顿 0% —— 几乎不停
- 音量起伏 10.4 dB —— 音量起伏大

依据：音域（正常范围 6–16，实际 24.1 半音）；气声（正常范围 5%–40%…）
```

每个亮点带「依据」，让人能反驳。**不放「像什么」**——
那是判断，留给读的人。

### 测试

新增 `scripts/test_requirements.py`（15 项，四组对应四条需求）。

**变异测试 6/6 全抓**（故意改坏六处，确认会红）。
过程中发现两个测试只查源码字符串抓不住变异，改成端到端行为测试后才抓住。

### 已知限制

**滑音上叠微颤时，滑移可能检不出。**
`_pitch_glides` 用「净位移 / 总路程」判单调性，微颤放大总路程，
比值掉到 0.55 以下。造测试时连续三版合成音都遇到这个。
这是判据的固有取舍（要排除「来回抖」就得要求「走得直」），不是 bug。

---

## 0.23.1

**安装卡片的前端部分（0.23.0 只做了后端）。**

### 做了什么

配置页顶部新增「环境检查」卡片，列出 5 项依赖：

`
● ffmpeg        缺它：视频、音频、截取，几乎所有音视频功能
                对 DSH 说一句「帮我装 ffmpeg」，它会用系统包管理器装。
● 音频分析组件   可自动安装        [ 帮我装 ]
                缺它：韵律分析、批量导入
● yt-dlp        可自动安装        [ 帮我装 ]
● Ollama        对 DSH 说「帮我装 Ollama」
● 视觉模型       对 DSH 说「帮我拉 qwen3.5:4b 模型」
`

三种状态用颜色区分：绿=已就绪，蓝=可自动装，黄=需要手动。

### 三个必须（都吃过亏）

**① 严格判 	rue**

`js
if (res && res.ok === true)     // 对
if (res && res.ok)              // 错：字符串、对象都会通过
`

后端可能返回 {ok:false} 或字符串，宽松判断会把失败显示成成功。
这个坑在测试脚本里踩过，**掩盖了 3 个真失败**。

**② 防重复点击**

装 400 MB 的时候用户会连点，没有 if (busy) return 会并发装好几遍。

**③ 装完清缓存**

依赖探测缓存 60 秒，不清的话用户看到的状态还是旧的，以为没装上。

### 配套

- collectHealth 新增 pythonDeps 字段（前端据此显示缺哪些包）
- health 加载抽成 
eloadHealth()，装完能主动重查
- 新增 scripts/test-envcard.mjs：16 项断言
- 新增 scripts/mutate-envcard.mjs：**变异测试 7/7 全抓**

### 验证

| 项 | 结果 |
|---|---|
| test-envcard | 16 通过 |
| mutate-envcard | 7/7 抓住 |
| smoke（三页真渲染） | 通过 |
| 其余测试 | 全过 |

---

## 0.23.0

**安装体验改造：从「29 条命令」到「缺什么点一下」。**

背景：这个插件依赖多（Python 包 + ffmpeg + yt-dlp + Ollama）。
原来的 INSTALL.md 有 457 行、29 条命令，对不熟悉命令行的用户等于劝退。

### 一、可以自动装 Python 依赖了

新增 `/xiyoungtools/install-deps` 路由和 `prosody.py --install-deps`。

**三条设计都有实测依据：**

**① 装到全局，不加 `--target`**

实测：往 DSH 的 Python 里装一个包（pytest），
- 新增 5 个包，**0 个删除、0 个版本变化**
- 9 个关键依赖（numpy/scipy/librosa/numba/llvmlite/soundfile/sklearn/resemblyzer/sherpa）**全部未变**
- `runtime.json` 的 `payloadDigest` **没变**
- DSH health 一致，工具正常跑

装到插件私有目录 (`vendor/`) 的坏处：每个插件各存一份 numpy+scipy（约 400 MB 重复），
用户看不见也删不干净。**所以走全局。**

**② 不锁版本**

实测 numpy 2.3.5 与 2.5.5：3 条音频、26-27 个特征，**逐位相同**。

原因：我们只用基础运算（median/std/log2/percentile），这些在 1.x→2.x 语义没变。

锁版本反而有害——和其他插件的需求冲突，且永远收不到修复。

**③ 只装缺的**

先查再装，已经有了就跳过。

### 二、错误提示说人话

**A 类（含 PATH / XIYOUNG_ / pip install 等术语）：13 条 → 0 条**

改写前后：

```
之前：找不到 ffmpeg，请装 ffmpeg 或设置 XIYOUNG_FFMPEG
现在：视频和音频功能需要一个叫 ffmpeg 的小工具，现在还没装。
      对 DSH 说一句「帮我装 ffmpeg」就行，它会处理好。

之前：缺少 Pillow：请用 DSH 自带 Python 运行（含 Pillow），或 pip install pillow。
现在：处理图片需要一个叫 Pillow 的组件，现在还没装。
      打开插件页面，点「检查环境」可以一键装上。
```

### 三、doctor 的 fix 字段区分「能自动装」和「需要人做」

每个缺失项现在带 `autoInstall`：

| 依赖 | 能自动装 | 做法 |
|---|---|---|
| librosa / scipy / soundfile / numpy | ✅ | 点按钮 |
| yt-dlp | ✅ | 点按钮 |
| resemblyzer | ✅ | 点按钮 |
| **ffmpeg** | ❌ | 让 DSH 用包管理器装 |
| **Ollama / 视觉模型** | ❌ | 让 DSH 装 + 拉模型 |

**为什么 ffmpeg 不自动下载：** 实测下载速度 **28.8 KB/s**，
113.9 MB 要 **67 分钟**。换源也一样（npmmirror 25.3 KB/s，GitHub 超时）。
让 DSH 用 winget/choco 装，走包管理器比直连快得多。

### 四、没做的

- **不用 vendor 目录**：改成全局，理由见上
- **不锁版本**：实测无影响
- **不拆包**：13 个工具时拆不划算
- **不做小白/开发者分版文档**：交接书等材料已经够，懂开发的能翻到

### 验证

| 项 | 结果 |
|---|---|
| 全局装包对 DSH 的影响 | 0 个包被改，digest 不变 |
| numpy 2.3.5 vs 2.5.5 | 26-27 个特征逐位相同 |
| `--install-deps` 真装一个包 | 成功（iniconfig） |
| A 类错误提示 | 13 → **0** |
| 测试套件 | host/smoke/audit/oscillation/regression 全过 |

---

## 0.22.0

**重做「微颤」测量：`jitter` → `pitchOscillation`。**

这个字段叫「微颤」（jitter），但它测的是别的东西，而且会误导人。

### 问题

```python
win = 5                                     # ±5 帧 = 0.11 秒
jitter[i] = np.std(12 * np.log2(seg / med))  # 0.11 秒窗口里的半音标准差
```

0.11 秒的窗口里，说话人的音高正常可以动 6 个半音（这就是语调）。
工具把这个叫「抖」。

**三条实测证据：**

1. 合成音频：纯音、阶跃、断口都报 0.000，只有真微颤报 0.253 —— 因为纯正弦没有语调
2. 真实录音：`53_anger.wav` 的 jitter 前 10% 帧，**80% 落在「窗口内单调滑动」**
3. `jitterPeaks` 取 top-3 最大值，而最大值必然落在语调滑动最快处。
   用户实际被误导过：看到 3.99 以为是「抖得最明显」，去看帧才发现是断口

### 物理约束

```
频率分辨率 ≈ 1 / 窗口长度
0.11 秒 → 约 9 Hz
```

**0.11 秒里分不开 2 Hz（语调）和 5 Hz（微颤）。** 不是算法不够好，是分辨率不够。

### 新算法

3–12 Hz 带通后取 RMS，窗口 0.5 秒。

六条已知答案的合成音频实测（分离比 = 有微颤均值 / 无微颤均值）：

| 算法 | 分离比 |
|---|---|
| 线性去趋势（旧思路） | 27× |
| **3-12 Hz 带通 0.5 秒** | **176×** |
| 3-12 Hz 带通 1.0 秒 | 214× |

取 0.5 秒：1.0 秒提升很小但边界损失更大。

### 五层闸门

任一不过就留 `NaN`：

| 闸门 | 拦什么 | 为什么 |
|---|---|---|
| 0. 音域极窄 + 贴下限 | 机械声/纯音 | f0 被钉在搜索下限（实测 car.wav 2819 帧只有 14 个不同值），
小抖动在带通后成了持续振荡，报 0.0999 的假微颤 |
| 1. 本帧 voiced | 噪声 | 噪声 f0 随机，带通 RMS 高达 1.31，**比真微颤 0.73 还高** |
| 2. 窗口内无 >6 半音阶跃 | 跨八度断口 | 阶跃不是趋势，任何线性方法都救不了 |
| 3. 窗口覆盖率 ≥ 80% | 大片断裂 | 数据不够，滤出来不可信 |
| 4. 过零率 ≥ 4 Hz | 滑音 | 滑音单调（过零 0 次），微颤来回（5 Hz → 8 次/秒） |

### 过零率是关键

实测滑音 vs 微颤：

```
滑音组  0.0, 0.0, 0.0, 0.0  Hz
微颤组  8.0, 16.0, 8.0      Hz
```

完全分开。但**滑音两端拐弯处过零会到 10–14 Hz**，所以判据用分位数不用峰值。

### 两条独立轨道，允许重叠

不再是把每段判成「滑音」或「振荡」二选一。一句话里完全可以先滑下去、
滑到底再抖——人激动时就是这样。

新增 `pitchGlides`：

```
音高滑移  1.02–1.28s  ↓6.0 半音 / 0.26 秒（单调性 93%）
振荡时段  1.64–2.95s  峰值 0.836 半音（来回 8.0 次/秒）
```

### 删掉的东西

**`jitterPeaks` 已删除。** 它取 top-3 最大值，而最大值必然落在语调滑动最快处，
不可能是真正微颤处。替代品是 `pitchOscillationSpans`（连续时段）。

### 标签不写「抖」

即使过零率能分开，标签也写成：

```
音高振荡（3-12 Hz）中位 0.23 半音
```

**不写「这里在抖」。** 数字给现象，判断留给读的人。

### 连带重标四个判定阈值

`0.02` / `0.05` 是给旧算法标定的，新量级不同：

| 位置 | 旧 | 新 |
|---|---|---|
| 合成音（微颤过小） | < 0.02 | < 0.08 |
| 阶梯性 | < 0.05 | < 0.08 |
| 唱歌检测 | ≥ 0.05 | ≥ 0.15 |

### 修了一个连带 bug

改成新算法后，机械声（car.wav）的振荡值从 `0.000` 变成 `None`（闸门 0 拦），
于是音乐判定少了「微颤极小」这一票，`car.wav` 从 `nonSpeech` 变成 `nonverbal`。

**这是跑回归才发现的。**

修法：机械声时给 `pitchOscillationNegligible = True` ——
不编造一个 0（那是假数值），但让下游拿到该拿的证据。

### 验证

| 项 | 结果 |
|---|---|
| 六条合成音频 | 6/6 判定正确（含「先滑后抖」双检出） |
| regression_content_class | 全部通过（含 car/cafe/white 噪声 100%） |
| test-host / smoke / audit-config | 全过 |
| 真实录音 | 输出合理（振荡 0.228、滑移 1 处、过零 7.4 Hz） |

### 已知取舍

真实语音上**振荡有效帧占比约 18–45%**。因为闸门 2/3 会拦掉跨阶跃和断裂的窗口，
而真人口语里这类窗口很常见。

这不是 bug：那段时间本来就没有可测的微颤。
但读的人要看到覆盖率，否则会把「没测到」当成「没有」。

---

## 0.21.2

**修一个严重回归：改名后左侧栏入口消失。**

0.21.0 改包名时只改了 `package.json`，漏了三处「必须等于包名」的地方：

| 位置 | 事故时的值 | 应该的值 |
|---|---|---|
| profile `dependencies` | `xiyoungtools` | `dsh-auris-oculi` |
| profile `bundles` | `xiyoungtools` | `dsh-auris-oculi` |
| `node_modules` junction | `xiyoungtools` | `dsh-auris-oculi` |
| **`client.js` 的模块 id** | `xiyoungtools` | `dsh-auris-oculi` |

DSH 按 `bundles` 里的名字找包，读到 `package.json` 发现名字对不上就不加载前端；
`client.js` 的模块 id 也必须等于包名（DSH 文档原文：*the browser artifact
registers a lazy factory whose id equals the package name*）。

**表现**：Host 半完全正常（`/xiyoungtools/health` 返回 200，13 个工具都能调），
只有前端挂不上——左侧栏没有入口，页面点不开。这类「一半正常」最容易误判。

### 为什么测试没发现

`grep xiyoungtools` 搜不到，因为要检查的是「**等于包名**」而不是「等于某个值」。
已有的测试也没有一条断言这个关系。

### 补的检查（16 条，永久回归）

`scripts/test-host.mjs` 新增「身份一致性」一节：

- `package.json` name 非空
- `cordis.patch.yml` 的 id / name 等于包名
- **`client.js` 模块 id 等于包名**
- **`PANEL_ID` 等于包名**
- `client.js` 注册了 `sidebar.panellist` 和 `main` 两个 slot
- `exports["."]` / `exports["./client"]` 正确且文件存在
- `dsh.client.platform` 是 web、`dsh.bundle.patch` 正确
- profile 的 dependencies / bundles 含该包，且无旧名残留

### 顺带修了测试本身的三个 bug

修完 `check()` 后立刻暴露出三个一直被掩盖的假阳性——**之前全是 ✓，其实是红的**。

**bug 1：`check()` 把字符串当通过**

```js
if (result === true) ✓
if (result === false) ✗
else ✓ + ' → ' + result      // ← 字符串在这里打勾
```

而大量测试用 `return cond ? true : '失败原因'` 的写法——失败时返回的正是字符串。
所以那些测试**从来没有真正失败过**。修完后立刻红了 3 项。

**bug 2：「spawn 传了 env」的正则永远匹配不到**

```js
/spawn\([^)]*env\s*:/    // [^)]* 遇到 pythonEnv() 的 ) 就停了
```

代码本身是对的（`env: options.env || pythonEnv()` 一直在），但断言永远失败；
再叠加 bug 1，就变成「永远打勾、实际什么都没检查」。

**bug 3：函数体只截 600 字符**

`runProcess` 开头有 12 行解释「为什么必须传 env」的注释，
`spawn(` 恰好落在第 572 字符，`env:` 被截在外面。

### 测试写死数字的问题

`41 条路由全部注册` 写死了数量（实际 44）。改成动态校验：
数量下限 + 前缀统一 + **源码声明数 == 运行时注册数**。

`smoke.mjs` 里写死的 `xiyoungtools` 也改成从 `package.json` 读——
凡是「必须等于包名」的断言都不该写死字符串。

### 验证

| 项 | 结果 |
|---|---|
| test-host | 76 通过 / 0 失败（含 16 条新增身份检查）|
| smoke | 15 通过 / 0 失败 |
| audit-config | 43 个配置项无死键 |
| regression | 全部通过 |
| 旧名残留扫描 | 0 处（兼容层除外）|
| **前端模拟加载** | id / slot / apply 全链路通过 |
| **运行时 slot 状态** | `sidebar.panellist` 和 `main` 均 active |
| 13 个工具可用性 | 13/13 |
| 真实分析 | 33 个特征，中文转写完好 |

---

## 0.21.1

**把 0.21.0 留下的三项后续做完。工具从 12 个增到 13 个。**

### 一、下载缓存纳入清理（重要）

0.21.0 加了 `cache/video` 下载缓存，但 `CLEAN_ROOTS` 里没有它——
**那个目录会一直涨，`cache_clean` 完全不知道它的存在。**

不能直接塞进 `cleanKind`：它遍历的是「任务目录」，而 cache 下是**平铺的 mp4**。
所以写了独立的 `cleanCache()`。

**三条安全边界**（都实测过）：

| 参数 | 行为 |
|---|---|
| 不给 `all` 也不给 `maxAgeDays` | **只统计，什么都不删** |
| `maxAgeDays: 7` | 只删 mtime 超过 7 天的 |
| `all: true` | 全删，但只动 `.mp4` / `.part` / `.ytdl` |

实测：7 个文件里 2 个老的被删、`notes.txt` 保留。

**顺手修了一个隐患**：`fixLegacyPathsInRecords()` 的循环原本也被我加进了 `cache`，
但那个函数是遍历 JSON 记录去改路径前缀的——cache 下既没有 JSON 也没那层结构，
放进去只是白白遍历几百 MB 的 mp4。已撤回。

### 二、maxSheets 上限不再静默

schema 写 `maximum: 500`，但实际被 `video.maxSheetsHardCap`（默认 200）夹住。
用户传 300 会变成 200，**之前完全看不到**。

现在回执里给 `maxSheetsCapped` / `effectiveMaxSheets` / `wantedMaxSheets`，
被夹时还说一句「想要更多拼图，调高 maxSheetsHardCap」。

### 三、新增 `toolbox_doctor`（第 13 个工具）

页面底部的依赖探测现在也做成了工具，agent 可以自己查环境，
不用让用户去翻页面。

**和 health 端点的分工**：
- health 给页面渲染用，列原始事实
- doctor 给 agent 用，说清「缺什么会导致什么不可用」+ 磁盘占用 + 一句话建议

两者共用 `collectHealth()`，避免两套逻辑漂移。

**修了一个假警报**：第一版我把 `librosa: { ok: false }` 写死了，
实际 librosa 明明可用。现在用 `probePythonDeps()` 真起 python 去 import，
结果缓存 60 秒（每次起 python 要 1-2 秒）。

**为什么必须真探测**：PATH 里可能有多个 python，系统那个往往没装 librosa。
只看「python 存在」不够，得实际 import 一次。

### 验证

| 项 | 结果 |
|---|---|
| cache 清理三条边界 | 默认不删 / 按天数 / all 但保留非缓存文件 |
| doctor 依赖探测 | 依赖齐全（不再误报 librosa） |
| doctor 磁盘统计 | 7 个目录共 259 MB |
| maxSheets 夹取 | 链路完整（计算→存储→回执） |
| health 端点 | 抽取后仍正常 |
| 工具数 | 12 → **13** |
| 配置审计 | 43 个配置项，无死键 |
| 其余测试 | host / smoke 全过 |

---

## 0.21.0

**合并社区补丁 + 实现两项后续：smart 抽帧、全局并发闸门。**

补丁来自外部贡献者，针对「长视频重复下载」和「结果要自己解析」两个痛点。
原补丁基于 0.20.2 的发布包结构（`package/`），当前代码已到 0.20.5
且脚本在 `lib/`，所以手工移植而非 `git apply`。

### 一、跨任务下载缓存（补丁）

原来 `startJob` 每次用「时间戳+uuid」建新目录，`download_video` 只在
**同一个 outDir** 里复用 `video.mp4`。所以「先看 40–52 分钟，再看 60–70 分钟」
会把整条视频下两遍；116 分钟的片子一次几百 MB。

现在按「视频 id + 短边 + 时间段」缓存到 `$DSH_HOME/xiyoungtools/cache/video`，
命中就**硬链接**（同盘零拷贝）到本次 run 目录，跨盘回退 `copy2`。

### 二、只下载需要的那一段（补丁）

`start/end/duration` 原来只影响抽帧，下载仍是整条。现在追加
`--download-sections --force-keyframes-at-cuts --downloader ffmpeg`。

**失败自动退回整条**（有些站点/格式走不了 ffmpeg 下载器），可用
`--no-section-download` 显式关闭。

### 三、逐格结果直接返回（补丁）

`analysis.json` 里已有逐格结构化结果，但工具只返回 `reportPath`，
agent 要自己读文件、解析 Markdown 找时间点。

现在 python 额外落一份 `entries.json`（按时间排序的扁平表），
`video_summary` / `toolbox_job` 直接返回前 80 条 + `entriesTotal` /
`entriesPath`。旧 run 目录没有 `entries.json` 时从 `analysis.json` 现推。

### 四、`density: "smart"`（补丁列出的后续 1）

按画面变化抽帧，替代固定 `interval`。

**为什么要补帧**：纯 scene 检测在静态视频（访谈、板书）上抽不到帧。
所以先按 scene 阈值抽变化点，不足时补足到固定间隔应有的数量。

实测（60 秒片段，固定间隔 5 秒应该抽 12 帧）：

| 模式 | 帧数 |
|---|---|
| 固定间隔 | 13 |
| **smart（阈值 0.30）** | **20** |
| smart（阈值 0.50） | 12（触发保底补帧） |

阈值可调 `video.sceneThreshold`（默认 0.30），或工具参数 `sceneThreshold`。

### 五、全局并发闸门（补丁列出的后续 2）

原来每个任务独立 spawn python、各自开 ThreadPoolExecutor，
**N 个任务 × M 并发 = N×M 个请求同时打 Ollama**，显存直接爆。

现在用**跨进程锁文件**做闸门（`$DSH_HOME/xiyoungtools/locks/slot-N`），
限制同时进入模型调用的 worker 数。配置项 `model.maxConcurrency`（默认 1，0 = 不限制）。

**为什么用文件锁而不是内存信号量**：内存信号量只管本进程，跨进程无效。
**为什么不用 fcntl**：Windows 上不可用。`O_CREAT|O_EXCL` 更可移植。

实测：6 个进程、上限 2，峰值并发严格 = 2，分成 3 波，平均等待 1.61 秒。

**兜底**：拿不到槽位时等 180 秒后**照常放行**（记一行日志）。
卡死比慢一点更糟，限制是优化不是正确性要求。
僵尸槽位（进程崩溃没删）超过 10 分钟自动清理。

### 修复补丁里的两个 bug

**bug 1：`target != video` 时的 glob 路径错了**

```python
# 补丁原样：glob 的是 outdir，但 target 指向 cache_dir
hits = sorted(glob.glob(os.path.join(outdir, "video.*")))
```

yt-dlp 若给文件加了后缀（`video.mkv`），在 outdir 里找不到，
会误报「下载完成但找不到 video 文件」。改成按 `target` 所在目录 + 同 stem 查找。

**bug 2：`write_entries` 定义了但没调用**

补丁的 python 侧加了函数，但主流程里没有调用点，`entries.json` 不会生成。
已补在 `analyze_sheets` 之后。

### 新增配置项（41 → 43）

| 配置项 | 默认 | 作用 |
|---|---|---|
| `video.sceneThreshold` | 0.30 | smart 模式的画面变化阈值 |
| `model.maxConcurrency` | 1 | 全局同时打模型的请求数上限 |

### 验证

| 项 | 结果 |
|---|---|
| 缓存键唯一性 | 整条 / 分段 / 不同短边 各自区分 |
| 硬链接 | inode 相同，同盘零拷贝 |
| `write_entries` 归一化 | 「无」「None」→ 空串，`ok=False` 的跳过 |
| smart 抽帧 | 60 秒片段：固定 13 帧 vs smart 20 帧 |
| 全局闸门 | 6 进程上限 2，峰值严格 = 2 |
| 端到端 | 真实视频跑通：16 帧 / 4 拼图 / 16 条 entries |
| 配置审计 | 43 个配置项全部有通路，无死键 |
| 其余测试 | host / smoke / regression / check_after_restart 全过 |

---

## 0.20.5

**Python 脚本移进 lib/，根目录从 18 个文件收到 12 个。**

`	ext
<插件根>/
├── index.js  client.js        两个主文件
├── package.json  cordis.patch.yml  icon.svg
├── README.md  README.en.md  CHANGELOG.md  CONTRIBUTING.md  LICENSE
├── lib/       8 个运行时 Python 脚本
├── scripts/   测试和辅助脚本
├── docs/      9 份文档
├── locale/  models/  testdata/
`

**改了两处引用**：

1. index.js 的 8 处 
ew URL('./xxx.py') → 
ew URL('./lib/xxx.py')
2. 6 个脚本的 sys.path 各加一行 ROOT

**移动时踩到的两个坑**：

**坑 1：prosody.py 的模型查找静默失效**

它原来用 here = dirname(__file__) 找 here/models/。
移到 lib/ 后变成找 lib/models/（不存在），于是 **CAM++ 模型找不到、
静默退回 Resemblyzer，不报任何错**。

修法：显式算出 
oot = dirname(here)，用 
oot/models/。

这个坑很难发现——功能还是能用，只是精度悄悄降了。

**坑 2：scripts/ 里的脚本 import 不到已迁移的模块**

它们把 ROOT 加进了 sys.path，但 prosody.py 现在在 lib/。
修法：LIB = join(ROOT, lib) 也加进去。

**验证**：端到端检查 8/8 路径正确、8 个脚本能独立启动、
7 个脚本能 import prosody、CAM++ 模型能找到，并真跑了一次分析
（33 个特征、转写中文完好）。

---

## 0.20.4

**文档拆分与目录整理。功能无变化。**

README 涨到 964 行，新来的想知道「这是什么」要先滑过 200 行依赖说明。
拆成按需阅读的结构：

| 原来（都在 README） | 现在 |
|---|---|
| 依赖 194 行 | docs/INSTALL.md |
| 页面 222 行 | docs/UI.md |
| 会话工具 291 行 | docs/TOOLS.md |
| 配置 73 行 | docs/CONFIG.md |

README 从 964 行降到 182 行，只留概览和导航。

**目录整理**：

- INSTALL.md / HANDOVER.md 移进 docs/
- emotion-data-findings.md 改名 emotion-findings.md
- 测试/辅助脚本移进 scripts/
- 删掉 dist/（0.10.1 的旧包）和 __pycache__/

**移动文件踩的坑**：两个脚本移到 scripts/ 后 import 全挂了——
它们原来靠 HERE = dirname(__file__) 找 prosody.py 和 	estdata/，
移动后这两个都在上一级。修法是加 ROOT = dirname(HERE) 到 sys.path。

**教训**：移动文件后必须重跑测试。
egression_content_class.py 和
check_after_restart.py 都是这么发现的（移动前正常，移动后 5/6 项失效）。

---

## 0.20.3

**改名为 `dsh-auris-oculi`，补开源相关文件和许可证。**

原名 `xiyoungtools` 不好搜、也不说明用途。新名字来自拉丁语
auris（耳）+ oculi（眼）—— 给 agent 装上耳朵和眼睛。

**已改**：npm 包名、DSH 插件 id、界面显示名、文档标题。

**故意没改**（兼容性，详见 `docs/HANDOVER.md` 的「改名的兼容性决定」）：

- 数据目录 `~/.dsh/xiyoungtools/`（里面有 1212 条不可再生标注）
- 路由前缀 `/xiyoungtools/*`（前端 48 处引用）
- 环境变量 `XIYOUNG_*`（用户 config.json 在用）

**许可证**：LICENSE 从 MIT 改为 **GPL-3.0**。`package.json` 的 license
字段、两份 README 的许可章节同步更新。

**新增**：

- `CONTRIBUTING.md`：怎么跑测试、哪些已知问题不用报、三条不能碰的硬编码规则
- `.github/ISSUE_TEMPLATE/`：bug 报告 + 「数字不对」专用模板
- `.gitignore` / `.npmignore`
- `scripts/check_after_restart.py`：重启后自检（编码修复是否生效、后端是否可用）

---

## 0.20.2

修掉工具回执中文乱码。

**根因**：`runProcess()` 里的 `spawn()` 没传 `env`，Python 拿不到 `PYTHONIOENCODING=utf-8`，
在 Windows 上按 GBK 输出，Node 用 UTF-8 解码就成了 `�ܿ�����ͬһ����`。

表现是「数字能读、文字全废」，因为 ASCII 在两种编码里字节相同。

**为什么只有这个工具**：其他任务都走 `spawn(PYTHON, args, { env: pythonEnv() })`，
只有 `speaker_compare` 用的 `runProcess` 漏了。

**防复发**：新增 5 条测试断言，检查源码里所有 `spawn` 都带 `env`。

---

## 0.20.1

说话人可靠性实测，纠正两组之前算错的数字。

**修正 1**：早期用「区间均匀插值」算错误率，得出 CAM++ 30.9% / Resemblyzer 37.8%。
真实分数有长尾，均匀假设会低估。改用真实配对逐个阈值统计后：

| 后端 | 错误率 | EER |
|---|---|---|
| CAM++ | **6.4%** | 8.3% |
| Resemblyzer | 19.5% | 20.9% |

**修正 2**：早期「同人配对」用同一段音频切两半，内容几乎相同，分数虚高。
改成同一说话人来自不同录音的拼接才公允。

**新发现**：音频长度是决定因素。同一段录音切两半算同人相似度（CAM++）：

```text
1 秒 0.58   2 秒 0.56   4 秒 0.71   8 秒 0.88   12 秒 0.89
```

**8 秒是拐点**。已写进 `caveats`：1~3 秒会提示「判成不像时先别信」。

**顺带修**：`speaker_verdict()` 的阈值原来写死一套（0.70/0.65/0.55），
对 CAM++ 完全错误。现在按后端分开。

完整数据见 `docs/speaker-reliability.md`。

---

## 0.20.0

说话人嵌入支持多后端。

| 后端 | 维度 | 安装 | 异人基准 | 同人/异人 |
|---|---|---|---|---|
| `resemblyzer` | 256 | pip 装即可 | 0.52 | 1.44 |
| `campplus` | 192 | 需 .onnx（27 MB） | **0.26** | **2.02** |

CAM++ 的价值不在「同人更像」，而在**异人基准低**——
Resemblyzer 的各向异性把所有声音挤在一个锥角里，判断「不像」时很不可靠。

**三种模式**：`auto`（默认，有 CAM++ 就用）/ `campplus`（强制，缺模型报错）/ `resemblyzer`。

**三个入口**都能控制：配置文件 `speaker.backend`、界面「嵌入模型」下拉、工具参数 `backend`。

**⚠️ 两个后端的余弦坐标系完全不同**，不能混用阈值。campplus 异人通常 0.1~0.4，
resemblyzer 能到 0.5+。拿旧的 0.70 去看 CAM++ 会把同人全判成不像。

---

## 0.19.0

按用户逐项评估收尾。

- **删** `prosodyLabelsTool`（51 行死代码，0.18.0 漏掉的）
- **补** 4 个字段进 `prosody_label({action:'list'})`：`total` / `tally` / `datasets` / `file`
- **修** `count` 语义（现在是命中数，不受 limit 截断）
- **修** dataset 筛选统一走 `filterByDataset()`（原来和路由各写一份，处理不一致）
- **修** render 自己数 `labels` 算 tally 的错（labels 被 limit 截断）
- **改** `speaker_diarize` 加可信度判断

**关于 diarize**：用户实测真实 2 人对话被判成 1 人、单人录音被判成 2 人。
根因是 Resemblyzer 嵌入在短句上区分力不足（实测同人 0.79 / 异人 0.75，只差 0.04）。

现在返回 `minCohesion` / `contrast` / `pairSpan` / `caveats`，不可信时明确说
「这可能是分不出来，而不是真的只有一个人」。

---

## 0.18.0

减法：删 388 行死代码，功能零变化。

**删 7 个 `*_status` 工具对象**（378 行）。这些从 0.11.0 起就是「文档说删了、注册表里没有、
代码还在」——三处不一致持续了 7 个版本。

**删** `_intensity_note`（只定义未调用的 10 行）。

**审计发现但保留的**：

- `cluster_speakers`：`prosody.py` 里「只出现 1 次」，但被 `speaker_cluster.py:142`
  以 `P.cluster_speakers` 调用。正则查不出跨文件调用。
- 9 条 HTTP 路由：前端不 fetch，但 `/sheet` `/file` 是给用户点开文件用的。

**教训**：「全文只出现 1 次」不能直接判死刑，要先查跨文件引用和非 fetch 的访问。

---

## 0.17.0

补齐音强包络和语速，把「测量」这一层做完整。

**音强包络**：`dbRange` / `dbStd` / `dbSwing`（慢变化）/ `dbJitter`（快变化）

**语速**：`charsPerSec` / `speechDensity` / `segmentCount` / `avgSegmentSec`（需转写）

**实测**：真实说话 7 类情绪分类，5 维韵律 18.6% → 加频谱 25.7% → **加包络 34.3%**
（随机 14.3%）。音强包络贡献最大（+8.6 个百分点）。

但**边际/散布始终 0.06~0.08 没有改善**——各类在特征空间里始终挤在一起。
所以：能做「测量」，不能做「判断」。

---

## 0.16.0

新增四维频谱特征，并纠正一条被误解很久的结论。

**新增**：`spectralCentroid`（音色亮度）/ `spectralRolloff`（高频边界）/
`spectralFlatness`（噪声性，取 log10）/ `hnrMedian` + `hnrP10`（谐噪比）

**没有用共振峰 F1/F2**——代码里 `extract_formants` 的注释已记录：1~3 秒短句上
LPC 求根不稳定（同一人 F1 从 349 跳到 1736），实测失败，不重复踩。

**纠正**：交接书说「情绪识别失败（13.9%）」，但那是**让 LLM 用语言判断**的结果。
用 9 维韵律做 1-NN 分类，CASIA 上有 40.4%（随机 16.7%）。
不是「情绪分不开」，是「不该让 LLM 判断」。

**实测**：CNEV 上 5 维韵律 66.5% → 合并 10 维 71.1%，多轮抽样 +3.3 个百分点。
幅度不大但真实。

完整数据见 `docs/docs/emotion-findings.md`。

---

## 0.15.0

新增「非言语人声」识别（`nonverbal`）。

`detect_non_speech` 只回答「是不是人声」，于是打哈欠、磨牙、牙齿打颤全被判成「正常说话」。
它们确实是人的声音，但没有任何语言内容。

**判据取双端**：正常说话音域 8~15 半音，非言语要么极窄（磨牙 1.9）要么极宽（打哈欠 23.1）。
所以是 `音域 > 18` 或 `音域 < 3 且 f0 贴下限`。

**三重信号缺一不可**，加了两条踩坑得来的：

1. 音域判据
2. **有转写文字则排除**（两条真实中文朗读音域 26.7，形状和打哈欠几乎一样，区别只在有文字）
3. **转写必须真的跑过**（`transcriptStatus=None` 是「没跑」，`empty`/`punct` 才是「跑过没出字」）

**实测**：SLR99 670 条 15 类，未判成说话 76.1%。机械音接近 100%（磨牙/弹舌/咂嘴/打哈欠），
哭 25%、尖叫 17%——它们和说话共用发声机制，抓不住。

**75 条真实语料回归：nonverbal = 0，零误判。**

---

## 0.14.0

新增 `speaker_compare`（声纹比对）和「声音笔记」的嵌入存档。

**`speaker_compare`** 是同步工具（不进队列），比两段音频是不是同一个人。

同时给三个数：`raw`（原始余弦）/ `centered`（去中心化）/ `rankPercentile`（本批排位）。

**为什么给三个**：Resemblyzer 嵌入有各向异性，所有向量挤在同一锥角里（投影长度 0.604~0.926）。
后果是原始余弦系统性虚高——实测 1176 个配对里 29.4% 被判成「同一人」，
去中心化后降到 5.5%。f0 78 vs 138 的两条不同声音，raw 给 0.918。

**声音笔记**：`prosody_label` 改为 note-first，存嵌入向量，可用 `label-find-similar`
在笔记池里找最像的几条。

---

## 0.13.0

标注功能改造：从「攒情绪训练样本」变成「记声音观察」。

原来叫「语气标注」，定位是给情绪分类攒训练集。但那条路已被证伪（见 0.12.1）。
现在改为**声音笔记**：记一条观察（「7.76 秒里断了 9 次」），可选短标签（「哭腔」）。

理由：「断几次」「自相关多少 Hz」这类观察是可靠的，值得记下来回看；
「这是什么情绪」不可靠，不该假装能标。

---

## 0.12.1

修正 `cosine_similarity()` 对 numpy 数组的处理。

`if not a` 对 numpy 数组会抛 `ValueError: truth value of an array is ambiguous`。
现有代码一直传 list 所以没暴露，加 CAM++ 后端时才踩到。改用 `len()` 判长度。

---

## 0.12.0

抽帧密度可自定义，配置项全面对齐。

**新增三个旋钮**：`minInterval`（密度下限）/ `density`（budget 或 max）/ `perRow`（拼图每行几格）。

**修**：`video.*` 六个配置项之前没注入 `pythonEnv()`，配置完全不生效。
`interval` 原来被夹在 >=1 秒，短视频怎么调都是 1 秒/帧。

**新增 `scripts/audit-config.mjs`**：交叉检查 39 个配置项 × 72 个工具参数 × 环境变量注入，
确保每个配置项都有明确通路。这条测试后来抓到过多次「加了配置但没接上」。

---

## 0.11.1

视频分析精度提升（用户要求「牺牲速度换精度」）。

**竖屏自适应**：拼图单格宽高比跟随首帧（夹在 0.5~2.2），不再把竖屏压成方块。

**1080p 下载**：`probe_best_format()` 用 `-j` 元数据按像素降序选，拿精确的 `format_id`。
之前的 `bv*[height<=1080]+ba` 会选到 480（B站 1080P60 需要会员）。

**OCR 精度**：`sheetWidth` / `frameWidth` 从 640/800 提到 1000，单格从 101×180 提到 500×889。

对比图在 `docs/precision-compare/`。

---

## 0.11.0

- 统一 `pumpLog()`，替换 8 处重复的日志泵
- 清理规则改为表驱动（`CLEAN_KEEP` / `CLEAN_ROOTS`），覆盖 8 个根目录
- **修** `maxAgeDays` 在 `all:true` 时被忽略导致误删全部
- 背景音时间轴（人声/背景/交织分段）
- 回执瘦身：曲线默认不带（3 MB 回执对模型没用）

---

## 0.10.2

`health` 端点从 3196 ms 降到 107 ms（`probeResemblyzer()` 缓存），并在页面挂载时调用。

修 `video_summary: 目前只支持 null`——`DEFAULT_MODEL` 是 `null`，守卫条件永远为真。

---

## 0.10.x 及更早

初始化阶段：视频逐帧观看、截取、韵律分析、说话人聚类/分离、特征评测、缓存清理。
细节见 git 历史。

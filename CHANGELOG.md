# 更新日志

按版本倒序。每条只写「做了什么」和「为什么值得记」，实验过程和推理细节不放在这里
（需要追溯的看 `docs/` 下的专题报告和 git 历史）。

---

## 0.40.0

**声音事件时间轴与检索、实验性匿名分人提示（重叠 / 问答冲突 / 候选组摘要）。** 本版为发布候选，尚未发布到 npm（npm 公开版本仍为 0.32.5）；重构、诊断与文档审计见下方「未发布」。本版同时完成**品牌与路径迁移**（插件 `name`、HTTP 路由前缀、数据目录改用 `dsh-auris-oculi` 新名），见下方「品牌与路径迁移」。

### 0.40 · 品牌与路径迁移

- 插件导出 `name` 由 `xiyoungtools` 改为 `dsh-auris-oculi`，与 npm 包名、client 模块 id、DSH 插件 id 一致（`src/contracts/plugin.js`）。
- HTTP 路由前缀 `/xiyoungtools/*` → `/auris-oculi/*`（`src/contracts/routes.js` 的 `CANONICAL_ROUTE_PREFIX`）。旧前缀 `/xiyoungtools/*` 保留**一版**兼容别名（deprecated：每条 canonical 路由额外挂一条 exact 旧路径），下个版本移除。
- 数据目录 `~/.dsh/xiyoungtools` → `~/.dsh/auris-oculi`（`src/core/paths.js` 的 `AURIS_HOME`，`TOOLBOX_HOME` 导出名保留指向新目录）。**首次启动自动迁移**：新目录不存在时把旧目录整体搬过来，更老的 `~/.dsh/xiyoung-toolbox` 也迁移；新旧目录并存时保留旧数据并警告，不自动删除或合并。任务记录（`clip.json`/`job.json`）里写死的旧路径前缀一并改写为新目录。
- `XIYOUNG_*` 环境变量暂不改名，保留兼容：`XIYOUNG_CONFIG`、`XIYOUNG_MODEL_*`、`XIYOUNG_FFMPEG`、`XIYOUNG_YTDLP` 等继续可用，不引入 `AURIS_*`。
- 旧数据目录的读取兜底保留一版：SenseVoice、标点模型、`speaker-models` 查找仍会查 `~/.dsh/xiyoungtools/...`。
- 文档同步：README、README.en、CONTRIBUTING 与 docs/INTEGRATION、CONFIG、INSTALL、TOOLS、UI、architecture、TESTING、网络去向、HANDOVER 的**当前**路由示例与数据目录改用新名，旧路由标注 deprecated；历史 CHANGELOG 条目与历史快照保留当时名称（0.20.3 改名条目补了 0.40.0 迁移指引）。

### 0.40 · 稳定音调事件与实验分人提示

- `prosody_analyze` 的 `soundMap` 新增 `soundMap.events`，并在 `summary`/顶层同步 `soundEvents*`：在 VAD 静音帧中用频谱主峰占比和频率稳定性检测稳定音调事件，返回 `start/end/freqHz/peakRatio/note`。
- `prosody_analyze` / `toolbox_analyze` 新增 `soundEventQuery`：按 `kind`（tone / quiet）、`minHz`/`maxHz`、`start`/`end`、`limit` 过滤事件，返回 `soundEventsTotal`/`soundEventsTruncated`；查询进入复用键，不同过滤条件不会误用同一缓存。
- `soundEvents` 增加 `quiet` 低电平/静音段事件（`medianDb`，不判断原因）；事件回执按 `kind` 展示，`soundEventQuery.kind` 可选 `tone` 或 `quiet`。
- `speaker_diarize` 的候选成功输出新增 `overlaps[]` / `overlapCount`：不同匿名候选组在同一时段的相交区间；不判断真实身份或谁打断谁，保持 `unverified` / `needs_review` 边界。
- `speaker_diarize` 新增可选 `aligned`（逐行对齐 JSON）：检测同簇“疑问句→紧跟肯定回答”，输出 `qaPairs`/`qaConflicts`/`clusterHints` 候选提示；回执显式展示 `clusterHints` 的 `mixed` 和行号（低置信）；不生成名字，不改 `unverified`/`needs_review`。
- `speaker_diarize` 候选输出新增 `tracks[]` / `trackCount`：按匿名候选组聚合本文件内的分段、总时长、跨度和 segmentIds；编号只在本次运行内有效，不是身份。
- 这是 P1 声音事件时间轴的第一块，不做声源判断；可能把提示音、乐音、纯音都标成 `tone`，不能据此断言是门铃/手机等具体声源。
- 边界：声音事件与分人提示都只是候选，不判断具体声源、真实身份或谁打断谁；`overlaps`/`tracks`/`aligned` 提示不改变 `unverified` / `needs_review`，`tracks` 编号只在本次运行内有效。
- P0 评测记录见外部 `auris-0.40-eval/RESULTS.md`（本次移植未复跑；仓库内不含评测材料，不引用其数字）。
- 文档与版本：`package.json` 与当前版本文档同步为 0.40.0（发布候选，未发布到 npm）；README/README.en/TOOLS/TESTING 与 docs 索引补充 0.40 功能与边界。

### 0.40 · 移植与验证

- 按重构后的 `src/modules/prosody/*`、`src/modules/toolbox/*`、`src/modules/speakers/*`、`lib/auris/sound_map.py`、`lib/auris/cli.py`、`lib/speaker_diarize.py` 重放 P1/P2：`soundEvents`/`soundEventQuery` 与 `aligned` 问答冲突候选在拆分后的模块上行为一致。
- 修复 `toolbox_analyze` 未把 `soundEventQuery` 传给 Python 的问题：`--sound-event-query` 现在透传，`audio.soundEvents`/`audio.soundEventQuery` 与 `prosody_analyze` 一致（用合成 2 秒 880Hz 纯音验证）。
- `scripts/test_sound_events.mjs` 接入 `npm test`（`package.json` 的 `test` 链第 8 项）。
- 2026-12-30 Bilibili E2E（`BV1Lc411n7vk`，30 秒素材）：24 步 **23 pass / 0 fail / 1 skip**，`findings=[]`；唯一 skip 是 `speaker_compare_campplus`（缺真实 CAM++ 模型）。新增 `p1_prosody_sound_event_query_tone`、`p1_toolbox_analyze_sound_event_query_tone`、`p2_speaker_diarize_aligned_qa` 三步。
- 全量 JS 回归（`npm test` 的 9 项按同顺序用 `node` 逐项运行）全部 exit 0，`test-envcard.mjs` 通过；Python 侧 `test_oscillation`/`test_sound_map`/`test_requirements`/`test_diar_backend`/`regression_content_class` 通过（`testdata/` 相关 SKIP），`test_postprocess` 因缺 CT-Transformer 标点模型失败（已知环境限制），`check_after_restart.py` 5/6（缺 CAM++ 模型）+ 1 WARN（无活 DSH）。
- 2027-01-01 全量测试修复：`test_postprocess.py` 的 mock 改打 `auris.transcription._postprocess_punct`（38 项通过）；E2E resemblyzer shim 显式 `backend:"resemblyzer"`，P2 素材换含重叠区间片段；`npm test`、`audit:market`、Python 矩阵、E2E **24/24 pass / 0 fail / 0 skip** 全部通过。详见 `docs/TESTING.md` §4.3。
- 移植时修正了 `minHz`/`maxHz` 只作用于 `tone`（`quiet` 无频率，不再被当成 0 误杀）、无查询默认 `limit` 50、事件时间随 `--start` 偏移、`aligned` 相对路径解析，以及边界措辞统一为 `unverified`/`needs_review`（均为移植时修正，非原 0.40 已有）。

### 0.40 · 安装门槛、RMS 音频与视频配置修复

**音频（RMS 兜底下的误跳过/误报唱）**

- 修复 RMS 兜底时旁白/唱歌被误判「全程无人声」而跳过转写：RMS 只是能量阈值、不是语音 VAD，`segment_speech_background` 会把连续旁白/唱歌整段判成 `background`。现在 RMS 下只在整段几乎全静音（`silenceRatio >= 0.95` 且 `voicedRatio < 0.05`）才跳过，其余照常转写；silero / webrtcvad 仍沿用 `speech` 占比 < 1% 的判据。实测旁白 28–52 秒恢复 `transcriptStatus=ok`（130 字 / 7 段），唱歌 188 秒不再误跳。
- 新增 `--force-transcribe`（`prosody_analyze` 参数 `forceTranscribe`）：即使声学预检给出 `no_speech_detected` 也照常转写；该参数进入复用键，不同取值不会误用同一缓存。`toolbox_analyze` 本轮未加该参数。
- 新增 `summary.vadBackend` 与 `soundMap.vadBackend`：记录本次实际使用的 VAD 后端（`silero` / `webrtcvad` / `rms`），运行期 mask 返回 `None` 回退到 RMS 时也如实写 `rms`，不再只看静态解析结果。
- RMS 下停用 `singingLike`（不再把连续旁白误报成「疑似在唱」）：普通模式 `summary.singingUnavailable=true`、`singingLike=null`、`segments[].singingLike` 全为 `false`；`soundMap` 同片段 `singingUnavailable=true`、`singingRuns=[]`、各格 `singingLike` 全为 `false` 并在 `note` 说明。安装 `webrtcvad-wheels` 后恢复。
- `no_speech_detected` 补中文标签（`perception-summary` 与 `prosody_analyze` 回执）；`contentClass` 在跳过时不再报 `speech/trustworthy`，改为 `unknown` 并说明「声学预检未找到可转写语音段」；soundMap 回执的「有人声」文案改为「非静音/VAD 活动」，`hasVoice` 只表示非静音帧。
- 修复长音频 `hop` 键名 bug：`a.get("hop")` 改为 `a.get("hop_s")`（skip 预检、`segmentsByKind`、锚点分段），长音频自动 0.02 帧长时不再回退 0.01 导致分段只覆盖一半。

**能力边界（文档补充，未改行为）**

- 唱歌/歌词：`soundMap.singingLike`/`singingRuns` 与句级 `singingLike` 只是规则粗筛，不代表能转写歌词；SenseVoice 中文模型对英文演唱不保证，可能出同音字/幻觉式中文；`forceTranscribe` 只解决“被预检跳过”，不保证歌词质量。需要歌词时建议 Whisper large-v3 或外部歌词源并核对原音频；B 站无字幕轨时不要声称有逐句歌词。本版未实现歌词转写。
- B 站多页/合集：音频分析/截取路径的 yt-dlp 下载带 `--no-playlist`，只处理 P1，**不自动合并多页**；`BV1ZDU2zeEJm` 的 9:13 是 3 页合集，当前只下载 P1（约 188 秒）。需要其他页时在 URL 后加 `?p=N` 单独处理，或按页分别调用；本版未实现多页合并。

**安装门槛**

- `toolbox_doctor` 修复 `value is not lossless JSON`：`transcribeModel` 的 `packages`/`modelKey` 不再写成值为 `undefined` 的属性；返回前统一递归清理（`toLosslessJson`：对象去掉 `undefined` 键、数组里的 `undefined` 补 `null`、`NaN`/`Infinity` 转 `null`、`bigint` 转字符串、循环引用转 `null`）。
- `toolbox_doctor` 新增 VAD 项：按与 Python `resolve_vad_backend()` 相同的规则报告 `configured`（配置值）与 `backend`（实际后端）；`auto` 缺依赖回退 RMS 时 `ok=false` 并推荐安装 `webrtcvad-wheels`（轻量、无需 torch；不要装 `webrtcvad`），显式配置 `rms` 时 `ok=true` 但会说明是能量阈值兜底。
- pip 权限失败自动回退 `--user`：`install_deps` 首次失败且输出命中权限特征（`Permission denied` / `Access is denied` / `WinError 5` / `拒绝访问` 等）时，用 `pip install --user --no-cache-dir` 重试一次并说明；同时修掉「先读 stdout 到 EOF 再 wait，超时分支永远走不到」的问题（改为读线程 + 带超时 wait），`--user` 也失败时保留首次失败摘要。
- SenseVoice 模型候选目录增加 `TOOLBOX_HOME`（数据目录；0.40.0 起为 `%DSH_HOME%\auris-oculi\...`，改名前的 `xiyoungtools` 目录仍兜底查一次）与 legacy `~/.dsh/...` 兜底，JS `probeSenseVoiceModel` 与 Python `_sensevoice_dirs()` 对齐；`checked` 始终列出全部候选目录。
- JS `findYtDlp()` 与 `video_watch.py` 的 `which_ytdlp()` 读取 `XIYOUNG_YTDLP`（最优先）；`which_ytdlp()` 还保留 legacy `YTDLP` 与 `python -m yt_dlp` 兜底。
- 模型下载支持 `XIYOUNG_MODEL_MIRROR`（目录前缀或完整 URL，逗号/分号/换行分隔）与 `XIYOUNG_MODEL_URL_<KEY>`（单模型完整 URL），按「单模型 URL → 镜像 → 官方」依次尝试；落盘文件名取 URL pathname 的 basename，带 `?token=...` 的地址不会把查询串当文件名。
- `config.json` 兼容 UTF-8 BOM：解析前去掉行首 `\uFEFF`，Windows 记事本/PowerShell 写出的配置不再静默回退默认值。

**视频（`video_watch.py`）**

- 修复 openai 路线 host 被 Ollama 默认 11434 覆盖：新增 `resolve_base_url()`，`openai` 只用配置的 `XIYOUNG_MODEL_HOST`（忽略 `--host`/11434），`ollama` 才走 `--host` 或配置默认值。
- 统一 User-Agent：`_http_json` 与 `list_models` 的 GET 都带 `User-Agent`，默认浏览器 UA，可用 `XIYOUNG_HTTP_USER_AGENT` 覆盖（中转站拒绝 urllib 默认 UA 时用）。
- 推理型视觉模型的 token 预算可配（`XIYOUNG_VIDEO_ATTEMPTS`，如 `3000:0,4000:0,4000:0.6,4000:0.45` 或 JSON 数组；默认 3000/4000/4000/4000，非法值回退默认）；`parse_items` 改用 `raw_decode` 逐个扫描 `{`/`[` 抠 JSON（支持嵌套包装、代码块、思考草稿、杂散示例 JSON，并按「最终答案之后 > 普通答案 > 示例/草稿」选择）；只有 `len(items) >= n` 才算成功，少格记为 `partial`（保留部分结果并标注，但不计成功、写入 `entries.json` 与报告时带 partial 标记）。
- `summary.md` 过滤思考内容：`strip_reasoning()` 去掉 `<think>...</think>` / `<thinking>`（含未闭合）与显式「思考过程/草稿 → 最终答案」段，`write_summary` 写之前先过滤。
- 模型闸门锁文件记录 PID + token（`pid-thread-token`）：清理僵尸槽位时先看 PID 是否存活（Windows `OpenProcess` / POSIX `kill(pid, 0)`，拿不准保守当存活），死 PID 立即清、活 PID 不因超过 TTL 被误删；`__exit__` 只删自己写的那把锁；清理时先改名再校验内容/大小/mtime，避免把别人刚建的新锁删掉；无 PID/损坏的锁回退 600 秒 TTL。

**测试与验证**

- 新增 `scripts/test_install_deps.py`（权限错误识别 + `--user` 回退，假 `Popen`，不触网/不改环境）与 `scripts/test_video_watch.py`（当时 16 项；当前 23 项：`XIYOUNG_YTDLP` 优先级、openai host、UA、JSON 解析、attempts 计划、少格不算成功、partial 落盘、thinking 过滤、锁 PID 存活/溢出/竞态/并发/损坏回退）。
- `test-host.mjs`、`test_sound_events.mjs`、`test_sound_map.py`、`test_perception_summary.mjs` 补回归（BOM、doctor lossless JSON/VAD 项、SenseVoice 候选、`forceTranscribe`、`vadBackend`/`singingUnavailable`、`no_speech_detected` 标签等）。
- JS 10 项（`smoke`、`test-host`、`audit-config`、`test_diar_contract`、`test_metric_guidance`、`test_prosody_reuse`、`test_perception_summary`、`test_sound_events`、`test_client-build`、`test-envcard`）全部 exit 0；Python `test_sound_map` / `test_oscillation` / `test_requirements` / `test_diar_backend` / `test_install_deps` / `test_video_watch`（当时 16/16；当前 23 项）/ `regression_content_class` 通过；`test_postprocess` 因缺标点模型失败（已知环境），`check_after_restart` 5/6（缺 CAM++ 模型）+ 1 WARN。
- 真实 RMS 复测：旁白 28–52 秒普通模式 `transcriptStatus=ok`（130 字 / 7 段、`vadBackend=rms`、`singingUnavailable=true`、`singingLike=null`），同片段 soundMap `vadBackend=rms`、`singingUnavailable=true`、`singingRuns=0`、`singingLike` 全 `false`；唱歌 188 秒 soundMap 95 格、`vadBackend=rms`、`singingUnavailable=true`、`singingRuns=0`、`singingLike` 全 `false`。
- 2026-12-30 Bilibili E2E 复跑：24 步 **23 pass / 0 fail / 1 skip**，`findings=[]`；唯一 skip 仍是缺真实 CAM++ 模型。`toolbox_doctor` 的 `vad` 项显示「可用（实际后端：silero；配置：auto）」。

### 0.40 · 依赖下载镜像与安装门槛

**pip 多源回退（`lib/auris/config.py`）**

- 新增 `PIP_MIRRORS`：腾讯云 → 阿里云 → 中科大 → 清华，官方 PyPI 兜底；`XIYOUNG_PIP_INDEX_URL` 最优先（可用来强制官方或内网源），已设置的 `PIP_INDEX_URL` 被尊重并排在镜像之前，去重后依次尝试。
- 每个源都带 `--timeout 20 --retries 1`（`PIP_TIMEOUT`/`PIP_RETRIES`）：源超时、连不上、被限流（403/429）或找不到版本时自动换下一个；编译失败等非网络错误不换源。
- 权限失败（`Permission denied` / `Access is denied` / `WinError 5` / `拒绝访问`）先在**同一个源**上 `--user --no-cache-dir` 重试一次；`--user` 重试若变成网络/找不到版本问题再换源，两次都是权限问题直接报错。
- 成功/失败信息都写明实际用的源；全部源失败时同时保留**首次**和**最后**一次失败摘要并列出尝试顺序；整次安装（含换源与 `--user` 重试）共用一个总时限。
- 顺序来自 2026-12-30 实测（腾讯最稳、阿里偶发慢、中科大 HEAD 403 但 GET/pip 正常、清华实测 403 放末位）；全部 HTTPS，不需要 `--trusted-host`。

**模型下载：多文件 + 内置 ModelScope 源（`src/modules/maintenance/download-models.js`）**

- 模型清单从「单 URL + 整包」升级为 `files[]` + `archive` 多文件结构，每个文件自带 `urls`（镜像）/`official`（官方兜底）/`size`/`sha256`；兼容旧字段 `url`/`sha256`/`sizeMB`/`after`。
- 内置 ModelScope 源：SenseVoice（`model.int8.onnx` 239,233,841 B + `tokens.txt` 315,894 B，失败回退官方 GitHub tar）、标点 CT-Transformer（`model.onnx` 294,372,519 B + `tokens.json` 4,207,480 B，落 `<数据目录>/models/punct-ct-transformer`，0.40.0 起为 `auris-oculi`）、pyannote 分段（ModelScope `model.onnx` 5,992,913 B，落盘改名 `pyannote-segmentation-3-0.onnx`；官方 GitHub tar 兜底，解包后只取该文件）。
- 候选顺序逐文件解析：`XIYOUNG_MODEL_URL_<KEY>` 单模型覆盖 → 内置 ModelScope → `XIYOUNG_MODEL_MIRROR` → 官方 GitHub。SenseVoice 的 `XIYOUNG_MODEL_URL_SENSEVOICE` 保持旧语义（整包 tar，设置后直接走整包）；多文件模型（`punct`）的 `XIYOUNG_MODEL_URL_PUNCT` 只支持以 `/` 结尾的目录前缀；`XIYOUNG_MODEL_MIRROR` 区分目录前缀与完整文件 URL（可改名、可带 `?token=...`）。
- 下载路由：逐文件流式落临时文件 → 校验字节数与 SHA-256 → 通过后原子 rename；校验不符/超长即丢弃该源并换源；单文件失败不影响已成功文件（已存在且通过校验的文件跳过）；60 秒无数据超时、客户端断开即取消；全部失败时错误摘要列出每个文件试过的源。
- CAM++ 与 ERes2Net 仍只有官方 GitHub（ModelScope 上没有 sherpa-onnx 可用的 ONNX，只有 PyTorch 文件），无内置镜像：ERes2Net 官方资产名是 `3dspeaker_speech_eres2net_sv_en_voxceleb_16k.onnx`（26,485,264 B），落盘改名 `3dspeaker-eres2net-en.onnx`；CAM++ 两者同名（28,281,139 B）；两者都无内置 SHA-256，可用 `XIYOUNG_MODEL_URL_CAMPPLUS`/`XIYOUNG_MODEL_URL_ERES2NET` 指向内网镜像或手动放入插件 `models/`。
- ModelScope 大文件会 302 到 `cdn-lfs-cn-1.modelscope.cn`：代理/防火墙需放行 `*.modelscope.cn`（至少 `www.modelscope.cn` 与 `cdn-lfs-cn-1.modelscope.cn`），否则会看到 302 之后失败。

**EnvCard / 外部程序**

- 环境检查卡片新增「语音活动检测（VAD）」项：缺 `silero_vad`/`webrtcvad` 时推荐一键装 `webrtcvad-wheels`（约 1 MB、无需 torch；不要装 `webrtcvad`）。
- 新增「标点模型（CT-Transformer）」下载项（`punct`，约 280 MB）；「说话人分离模型」改用 `pyannote` bundle（= `pyannoteSeg` + `eres2net`，约 32 MB）；`client.js` 已按源码重新构建。
- ffmpeg/ffprobe：JS 侧读取 `XIYOUNG_FFMPEG`/`XIYOUNG_FFPROBE`（`XIYOUNG_FFMPEG` 所在目录会加进插件子进程 `PATH`，yt-dlp 分片下载也能用）；环境变量指向的文件不存在时忽略并继续走 PATH/固定目录。
- ffmpeg 目前**没有可靠国内镜像**（gyan.dev、GitHub Releases 在大陆网络下可能很慢），`XIYOUNG_MODEL_MIRROR` 与内置 ModelScope 只作用于模型文件；ffmpeg 仍需自备安装包，后续有稳定网盘/蓝奏云再补分发（尚未做）。

**文档与测试**

- `docs/INSTALL.md` 新增「pip 镜像与自动回退」「模型下载：内置 ModelScope 源」两节（镜像顺序、ModelScope 仓库/文件/大小/SHA-256 清单、CDN 域提醒、`XIYOUNG_MODEL_URL_<KEY>`/`XIYOUNG_MODEL_MIRROR` 语义、CAM++/ERes2Net/ffmpeg 手动说明）与 ffmpeg 环境变量说明；`docs/CONFIG.md` 补标点模型下载与模型下载镜像小节；`docs/网络去向.md` 补 pip 镜像与 ModelScope/GitHub 模型拉取去向；`docs/INSTALL.md` 的「验证装好了」补环境卡条目表（VAD / 标点 / pyannote bundle / ffmpeg 无镜像）。
- `scripts/test_install_deps.py` 扩到 **17 项**（当时；当前 20 项，含 B4 SenseVoice 候选目录、`--install-deps` guard 与快速路径）（pip 镜像顺序、`--timeout 20 --retries 1`、网络失败换源、官方兜底、权限同源 `--user`、权限后转网络再换源、编译失败不换源、全部失败保留首次+最后摘要、`XIYOUNG_PIP_INDEX_URL`/`PIP_INDEX_URL` 优先级、超时 kill 子进程、stdout 不 EOF 时超时仍生效），2026-12-30 实跑 17 项全部通过（另有一条依赖 numpy 的环境检查按设计 SKIP，不计入 17 项）。
- `scripts/test-host.mjs` 新增 B3（模型清单多文件 / ModelScope 地址 / 单模型 URL 覆盖 / 下载路由校验与换源 / tar 兜底改名 / 断流与超时）与 B14（`XIYOUNG_FFMPEG`/`XIYOUNG_FFPROBE` 覆盖、指向不存在文件时忽略、只设 ffmpeg 时同目录 ffprobe 仍可找到、`pythonEnv` 透传与子进程 `PATH` 含 ffmpeg 目录）等回归，2026-12-30 实跑全部通过；`docs/TESTING.md` 同步。

### 0.40 · 审查修复（未发布）

**Host 安全与下载**

- H1：下载白名单 `assertDownloadHostAllowed` 覆盖 `speaker_compare` 的 `a`/`b`/`extra`、`speaker_diarize` 的 `source`、`prosody_analyze` 的 `compare`；非 B 站直链仍默认拒绝，并补回归。
- H2：SenseVoice 官方 tar 兜底按真实包布局递归查找 `model.int8.onnx`/`tokens.txt` 并搬平到目标目录，临时目录用后清理；`test-host.mjs` 用带顶层目录的 tar fixture 覆盖。
- tar 解包安全：拒绝 `../` 等越界成员、限制解包总大小与整包下载大小，超限不落盘并清理 `.part`；恶意成员不会写到目标目录外。
- H6：`/install-deps` 失败响应同时带 `error` 与 `message`；Client `api()` 非 2xx 优先 `data.error`、回退 `data.message`，不再只显示 HTTP 500。
- M1：`/clip-cancel`、`/prosody-cancel`、`/cancel` 等 HTTP 取消路由统一走 `cancelJob`，状态钉成 `cancelled`；再次取消返回 400，取消后 `finish`/`finalize` 不改回 done/error。
- `toolbox_job` 的 `cancel`/`kill` 按任务取消（五类任务、已完成/错误/取消态与磁盘任务拒绝），`install-deps` 失败不再只显示 HTTP 500、页面不再出现重复「重新检查」按钮。
- M2：prosody / clip / analyze / video / diarize 重启后按 `meta.status='cancelled'` 保留取消态，即使已有产物也不再重算成 done/error。
- M3：图片分析重启后按 `image/image.json` 判 done。
- M4：diarize 历史新增 `loadDiarizes`，重启后 `GET /diarizes` 能列出历史。
- M5：`toolbox_doctor` 功能可用性修正——本地视频不要求 yt-dlp；韵律看 ffmpeg+python+numpy/scipy/librosa/soundfile；声纹接受 CAM++ 或 resemblyzer；`dshModel.ok` 只在当前后端是 DSH 且能列出模型时为 true。
- M6：`/selfcheck` 校验 Origin / Content-Type，并把 `maxTokens` 夹到上限（8000）。
- M7：`/clip` 增加并发守卫，已有截取在跑时返回 409 + `clipId`，不再启动新任务。
- M8：`toolbox_analyze.prompt` 透传到 `startAnalyze`。
- M9：`cache-clean` 的 `maxAgeDays` 默认保留 clips 成品 `mp4/mp3`，只有 `includeOutputs=true` 才删整个 clips 目录。
- M11：取消任务时 Windows 用 `taskkill /T` 清理整棵进程树（best-effort）。
- M12：`labels.json` 兼容 UTF-8 BOM（损坏仍拒绝写入）；`toolbox_job` 等 job id 做形状校验，拒绝 `../`、绝对路径与含斜杠的 id。
- M13：analyze 预下载失败分支结束 `logStream` 并置 `finalized`，不再泄漏。
- M14：doctor 的 `dshModel` 判定按 provider；其余小项（同名模型并发下载无锁、`MEDIA_EXT` 局部遮蔽等）仍列为后续。

**Python**

- H3：只装 Whisper、配置保持 `auto` 时会进入 `transcribe()` 并由调度器回退到 Whisper，不再跳过转写或误报「Whisper 未安装」；`no_model` 提示按 `sensevoice`/`whisper`/`auto` 分开。
- M1：响度变化文案方向修正（接近静音后出现=升，降到接近静音=降）。
- M2：`ffprobe` 使用专用路径，不再对 `FFMPEG` 做字符串替换。
- M3：`XIYOUNG_VIDEO_CONCURRENCY` 真正生效（`--concurrency` 默认不再写死 1）。
- M4：`--force` 会清理缓存的帧/拼图/清单后重跑，改 `interval` 不会复用旧帧。
- M5：`density=smart` 使用每帧真实 pts，拼图时间戳与报告不再按帧序号估算；场景切换重试也保留 pts。
- M6：后续失败尝试不会覆盖先前的 `partial`；更差的解析结果不再抹掉已有部分结果。
- M7：resemblyzer 默认后端显式给 `--speakers` 时跳过前置判断（仍按声纹自动聚类，不强制组数）。
- M8：`countSource` 来源贯穿 JS `--count-source` 与 Python `resolve_count_source`：仅 `call` 才可能给 `needs_review`，`config`/`config_hint`/`auto` 保持 `unverified`。
- L1：报告「走向」行不再缩进在「没语速」分支里；L3：`find_ytdlp` 查找顺序与 `video_watch` 对齐；L6：`speaker_compare --backend` 接受 `auto`；L8：CAM++ / diarize 模型候选读取 `DSH_HOME`。
- 已知未修（后续）：L4 长音频 `detect_tonal_events` 整段 STFT 内存；L5 `speaker_compare` 固定 `_cmp_i` 临时目录；L7 CLI `None` 处理；L9 默认模型；L10 报告文案；L12 `missing_core_deps` 只捕 `ImportError`；L13 pip 超时只 kill 直接子进程；L14 `--install-deps` guard 跳过范围偏宽；L15 smart 补帧边界；L16 `fmt_time` 仍为 `mm:ss`（拼图格超过 1 小时已带小时）。

**Client / UI**

- H4：配置页 DSH 文案改为「仅用于文字语义分析；视频/画面请切 Ollama 或 OpenAI 兼容端点」；`dshVisionModel` 下拉停用，仅保留旧配置兼容。
- H5：保存文字模型时同时保存对应 `dshProvider`；「检测当前模型」要求 `dshProvider`，避免跨 provider 选错。
- H7：滑块与受控输入改用本地草稿，松手/失焦才提交，不再每敲一个字符就 POST 并禁用。
- ConfigCard 增加 health loading/error/ready 占位；EnvCard 补 `sherpa_onnx`/`zhconv`/声纹（Resemblyzer/CAM++）条目，Ollama/视觉模型按 provider 标为可选，状态区分「全部就绪 / 核心就绪」。
- 小修：`minGapSec` 默认标签 5.0、UI 支持 `density=smart`、路径占位符转义、声纹说明去掉 Markdown 星号、CacheCard 数量未知文案、可访问性（aria/label）等。

**测试与验证**

- `test_install_deps.py` 扩到 **20 项**（含 B4 SenseVoice 候选目录、`--install-deps` guard 与快速路径）；`test_video_watch.py` 扩到 **23 项**（含 ffprobe/并发/force/smart pts/partial）；`test_diar_backend.py` 补 M7/M8 与 `countSource`；`test_requirements.py` 补 H3/M1/L1/L3/L6/L8。
- `test-host.mjs` 补 H1/H2/H6 与 M1–M14 回归；`test-client-build.mjs` 新增 8 项、`test-envcard.mjs` 新增 2 项断言；`docs/TESTING.md` 同步数字与已知限制。
- 2026-12-30 Bilibili E2E 步骤数未变，仍为 24 步（23 pass / 0 fail / 1 skip，唯一 skip 为缺真实 CAM++ 模型）；`test_postprocess` 缺 CT-Transformer 标点模型、`check_after_restart` 缺 CAM++ 模型仍属已知环境限制。
- `regression_content_class.py` 在缺 `testdata/nonverbal`、`testdata/noise` 时会空跑（两个数据集都 skip，exit 0 不代表内容分类回归通过），已在 `docs/TESTING.md` 如实标注。

## 未发布

### 标准代码结构切分（纯重构，无功能变更）

- Host：`index.js` 变为薄入口；实现拆分到 `src/contracts/`、`src/core/`、`src/modules/`、`src/host/`。工具名/参数/回执、39 条路由、53 个配置键与缓存行为保持不变。
- Python：`lib/prosody.py` 变为兼容 facade + CLI；实现拆分到 `lib/auris/`（`audio_io`、`features/*`、`content_class`、`transcription`、`anchors`、`changes`、`sound_map`、`report`、`cli` 等）。`video_watch.py`、`speaker_diarize.py`、`speaker_compare.py`、`image_watch.py` 保持独立领域入口。
- Client：`client.js` 改为由 `src/client/` 源码经 `scripts/build-client.mjs` 生成，保持 `__ModuleLoader__` 格式、插件 id 和 UI 行为不变。
- 测试/文档：新增 `docs/architecture.md`、`docs/modules/README.md`；Host/Python 源码扫描测试适配新结构；`package.json` 的发布白名单加入 `src`，`test` 加入 client 构建检查。
- `prosody-reuse` 的脚本指纹改为覆盖 `lib/prosody.py + lib/auris/**/*.py`，避免改内部模块后错误复用旧缓存。
- 不改变测量算法、转写、工具参数、回执字段、配置键、路由或缓存语义。

### 文档全量审计与测试入口

- 新增 `docs/TESTING.md`：Host/Client/Python/E2E Bilibili 测试矩阵、`npm test` 组成、已知环境限制（缺 `testdata/` 时相应用例 SKIP、缺标点模型等）与诊断入口（诊断报告由对应诊断任务生成，不手写结果）。
- `docs/architecture.md` / `docs/modules/README.md` 按实际目录重写：`src/contracts`、`src/core`、`src/modules`、`src/host`、`src/client`、`lib/auris`、`lib/*.mjs`、`scripts/`；明确 DLL 式导出表、单向依赖、实验层约定与当前已知依赖债务，删除不存在的 `src/routes`/`src/render`/`src/core/adapters`/`test/` 描述。
- `docs/README.md` 重建索引：当前指南、实现参考、研究/历史快照分开；新增 TESTING/architecture/modules/client README 入口，补列声音方案。
- `README.md` / `README.en.md` / `CONTRIBUTING.md` 更新测试与构建入口（`npm test` 含 client 构建检查；补 `node scripts/build-client.mjs`、`test-client-build.mjs`、`test-envcard.mjs`、Python 回归）；配置项三处改为 `src/contracts/config-schema.js`、`src/core/config.js`、`src/core/runtime.js`；修正 Python 语法检查范围。
- `INSTALL.md`：包结构与开发流程按拆分后结构更新（`src/`、`lib/auris/`、`lib/*.mjs`、`scripts/build-client.mjs`）；数据目录改为实际的 `runs/clips/prosody/labels/diarize/analyze/anchors/cache`；修正「批量导入」与 `speaker_*` 工具数量表述；补 TESTING 链接。
- `INTRO.md` / `UI.md` / `DETAIL.md` / `CONFIG.md` / `网络去向.md` / `声音方案.md` / `INTEGRATION.md` / `switch-mode.md`：修正把 `index.js`/`prosody.py`/`client.js` 当实现源码的旧表述，改为 `src/`、`lib/auris/`、`src/client/` 的正确位置；配置项分组改为 8 组；界面入口改为「设置 → 感知工具箱」；`video.maxSheets` 说明补 `maxSheetsHardCap` 默认 200；非言语覆盖数统一为 145/180（80.6%）。
- 历史/研究文档（HANDOVER、0.30.2 体验报告、claims-validation、custom-metrics-audit、emotion-findings、diarization-landscape、sound-phase2-probes、video-path-audit）保留原文并加注历史快照边界；修复其中指向旧绝对路径的链接为仓库相对路径。
- 不改代码、脚本与 `package.json` 版本（版本号同步见 0.40.0）。

### 重构后全量诊断修复

- Bilibili 端到端诊断（`BV1Lc411n7vk`，30 秒素材，2026-12-29 快照）：21 步 **20 pass / 0 fail / 1 skip**；唯一 skip 是缺真实 CAM++ 模型。覆盖 `media_clip`、`prosody_analyze` brief/full/soundMap、`toolbox_analyze`、`speaker_compare`、`speaker_diarize`、`toolbox_job`、`toolbox_cache_clean`、`toolbox_doctor`、配置/health 与 client 构建。
- 修复 `src/host/index.js` 清理 effect 引用未定义 `batches`（改用 `analyzeJobs`/`diarizeJobs`）。
- 修复 `lib/auris/speakers.py` 拆包后 CAM++ 模型根目录少退一层，以及 `*.onnx` 通配会把 diarize 的 eres2net 误当 CAM++ 的问题；只匹配文件名含 `campplus` 的 ONNX。
- 修复 Resemblyzer 在 torch ≥ 2.6 下 `torch.load` 默认 `weights_only=True` 导致的 `VoiceEncoder` 构造失败；仅在加载可信本地权重期间临时兼容。
- 修复 `src/modules/speakers/jobs.js` 的 `waitForDiarize` 不识别 `unverified` 终态、导致自动估计等待到 `waitSeconds` 超时的问题。
- `toolbox_doctor` 的 Resemblyzer 探测改为实际构造 encoder，避免只 import 造成的假阳性；修复 `check_after_restart.py`/`test_diar_backend.py` 的旧路径与 `test_requirements.py` 的 fixture/SKIP 处理。
- 全量诊断报告：`scripts/e2e-diagnostic-report.json`、`scripts/code-diagnostic-report.json`、`scripts/python-diagnostic-report.json`；测试矩阵见 `docs/TESTING.md`。

## 0.32.5

**声音地图、唱歌提示、文档整理，以及另一账户的 highlights 中性化和局部滑移提示。**

### 感知摘要：中性化亮点文案与局部滑移提示

- `highlights[]` 的“语调平/声音偏低/很稳/说话快…”改为“低于/高于参考区间”“位于参考区间内、偏低侧/偏高侧”等可核对描述；只有超出参考区间才写低于/高于，区间内不再用结论词。
- `perceptionSummary` 增加 `localPitch`（滑移次数、↑/↓计数、最大半音、首个时间点）；brief 增加一行“局部音高”提示并指向 `detail:"full"`；旧缓存缺 `pitchGlides` 时不乱报“没有滑移”。
- `detail:"full"` 的“值得先看”显示每条 `why`（参考区间+实际值）和局部滑移；滑移显示上限从 4 提高到 12，超出时明确提示，完整数据仍在 `prosody.json`。
- 不改测量算法、转写或后处理；`prosody.py` 改动会通过脚本哈希使旧 prosody 缓存自动失效。

### 全片声音地图与句级唱歌提示

- `prosody_analyze({ soundMap: true })` / `toolbox_analyze({ only: "audio", soundMap: true })`：整条音频按 2 秒/格输出 `dbFS`、`voiceRatio`/`hasVoice`、`f0Median`、`singingLike`，跳过转写、声纹、MFCC，另落 `sound-map.csv`；适合长片先找歌/找人声，再传 `start`/`duration` 细查。
- 正常转写的 `segments[]` 增加 `voicedRatio`、`switchPerSec`、`singingLike`；回执单列“疑似在唱的句子”，提示不要当台词引用。整段 singing 时逐句补标记。
- 声音地图的 `singingLike` 是保守规则粗筛（至少连续 2 格/4 秒），不是概率；不替代细听。保留现有数字、边界和提醒。

### 文档整理

- 根 README 从长篇说明精简为入口页（定位、安装、8 个工具、核心边界、文档导航）；细节留在 docs。
- 新增 `docs/README.md` 文档索引，区分当前指南、研究/验证记录与历史快照；HANDOVER 与 0.30.2 体验报告标注为历史。
- 修正过期内容：配置项统一为 53 项、INTRO 的安装方式与默认 brief 说明、INSTALL 的 `dsh plugin` 安装与 npm staged 发布流程、CONTRIBUTING 的测试入口；README.en 同步为简短英文版。

## 0.32.0

**给文本模型先听感知摘要，再按需看数字；结果可复用，边界更清楚。**

### 感知摘要层（perceptionSummary）

- `prosody_analyze` 默认 `detail:"brief"`：渲染先给 `perceptionSummary`（声音类型、转写是否可用、转写分段/变化点、本段语速/静音占比、边界）和转写，不再默认铺开全部数字；传 `detail:"full"` 获取完整指标、`comparability` 和 `metricWarnings`。完整模式也在数字前带摘要。
- `toolbox_analyze` 声音侧加入同一 `perceptionSummary`，`toolbox_job({id, detail:"full"})` 可看 prosody 完整结果。摘要只从现有字段派生，不改测量算法、不新增工具或配置；`perceptionSummaryLines` 避免把语速/静音占比直接写成“快慢/质量”结论。
- 用 4 条真实 QQ 语音重新验证：默认摘要约 470–540 字符（完整数字回执约 1.8–2.2k），本地模型仍能拒绝情绪/身份判断；摘要加入“静音占比不等于录音质量差或背景噪音多”的边界后，上一轮的无依据结论减少。验证脚本与报告在 `auris-validation-20261221/`。
- 措辞小修：brief 的转写状态/后处理状态翻成中文（`punct`→“只有标点或语气词”、`applied`→“已完成”等）；去掉“需要转写”的冗余说明；brief 也渲染 `caveats`；停顿说明不再推测“可能是换段、换人或换气”，改为中性的“停顿 X 秒”（疑似非人声样本也不再暗示换人）。
- 追问路径：`perceptionSummary.followUp` 给出 `prosody_analyze(detail:"full")`、`speaker_compare({a,b})`、`prosody_analyze({source,start,duration})` 三种下一步；speaker 比对只对人声/混合样本提示，不把非人声往身份判断上引。

### P2：本地结果复用（内容级安全键）

- `prosody_analyze` 默认复用同一条本地文件（内容未变）、同有效参数、同 `prosody.py` 脚本、同 Python/依赖版本与模型文件状态的已分析结果，不重跑 Python。键包含源文件/compare/baseline 的实际内容哈希、影响结果的参数与运行时指纹；换内容、参数、脚本或模型条件自动不命中。
- 回执新增 `reused`/`reuseKey`/`reuseFromJob`（复用仍创建独立 `prosodyId` 目录），`reuse:false` 强制重算。索引位于 `$DSH_HOME/xiyoungtools/cache/prosody/reuse-index.json`，缓存清理会修剪已删任务的索引。
- `toolbox_analyze` 声音侧也按相同键复用（本地源或下载后的实际文件），回执 `audioReused`/`audio.reused` 标出来源；不改测量算法、转写默认后端、配置项或 8 个工具。URL 文本不作为复用键。
- 修复 P2 参数规范化的回归：未传的 `changes.*` 阈值被变成 `null` 后，`changesEnvOverrides` 把 `Number(null)=0` 当成显式阈值，导致默认路径把每一帧微小抖动报成“音高突变”。现在忽略 null/空值，保留配置默认；补回归测试（显式 0 仍生效）。

### P1：实验性分人不再以「已验证发言人」回执暴露

- 默认后端仍为 `resemblyzer`，仍保留 8 个独立工具。`speaker_diarize` 的描述、入口指引与
  `docs/TOOLS.md` 明确优先 `speaker_compare` 比较两条指定音频；不依据 `speakerCount`
  猜测人数或反复重跑。
- 回执新增 `resultStatus/resultGuidance/alternativeTool`。默认未核实的分族标
  `unverified`，不返回用于分配的 `segments/groups`，`speakerCount` 不清零而写 `null`。
  pyannote 已知人数的受控实验才返回 `needs_review/raw_candidate`，仍是一件人工复核的候选；
  前置判断跳过不再以整段 `segments` 冒充分组。`toolbox_job` 和直接结果接口遵循相同边界。
- 旧诊断文件保留以核对；默认推理和分离算法未改动。后台推荐速度只做有对照的改动，
  跨设备验证用真实麦克风样本补测并分别记录条件。

### P5：把易误用指标的边界放到读数前面

- `prosody_analyze` 回执新增结构化 `metricWarnings`（工具按本次实际返回字段固定注入），
  并在渲染时排在「值得先看」和数字前。覆盖 dB 系列 vs LUFS、音高振荡 vs Praat jitter、
  基频/音域参考基准、频谱/HNR 设备条件。`comparability` 的逐字段口径保留。
- `toolbox_analyze` 声音侧只露出 `f0Median` 等摘要时，`audio.metricWarnings` 也带相应参考基准边界，
  不需要 Agent 自己记住术语口径。
- `docs/metrics-guide.md` 增加 30 秒速查表并更正振荡频段标注，`docs/TOOLS.md` 解释新字段。
  历史摘要读取回执也按字段生成边界；无对应数值不出现无关警告。未改测量算法、未加配置项或工具。

---

## 0.31.0

**默认转写可直接阅读：标点还原 + 繁简归一。** 这是同一条本地转写链路的后处理，
不是情绪分类，也不改变声学测量、转写后端或工具数量（8 个）。

- `audio.postprocess` 默认开启，在配置页可关；`XIYOUNG_AUDIO_POSTPROCESS=0` 也可关闭。
  **关闭时不做繁简归一，不用语言标点模型还原**（保留可用的停顿断句）。
- `prosody_analyze` 的全文、分段和锚点使用同一份处理后文本。繁简归一用 `zhconv`，
  标点还原按需使用本地 CT-Transformer，无需联网；不纠正同音字，不重算句子的起止秒。
- 处理结果带 `transcriptPostprocess.status`。模型缺失或无法和分段逐字对齐时保留原转写，
  标 `degraded` 并说明原因；工具回执和历史结果未处理时也不会伪装成已完成。
  `transcript.raw.json` 单独保留原文和精简原始分段，`toolbox_doctor` 查后处理依赖。
- 安装：`dsh plugin --profile web add dsh-auris-oculi`。现有安装需更新并重启 DSH 才能使用新外壳；
  需安装 `zhconv` 并准备 CT-Transformer 模型（文件、校验值与查找目录见安装指南）。
- README 按社区要求写明 DSH Plugin 收录授权、安装命令与兼容边界；P1 等后续工作另行安排。

---

## 0.30.2

**用户反馈的两个部署痛点：`toolbox_doctor` 查不出转写模型缺失，以及外部集成方不知道稳定接口。**

### 体检补齐转写模型检查

之前 `toolbox_doctor` 只查 Python 包、不查模型文件：sherpa-onnx 包都装齐了 →
不报缺 → 第一次跑 `prosody_analyze` 才蹦 `no_model`，部署方无从下手。

现在 doctor 新增「转写模型（SenseVoice）」一项，**同时检查包和模型文件**，
缺哪个说哪个：

- 缺 `sherpa-onnx` 包 → 给自动安装指引
- 包在但模型不在 → 明确列出缺哪些文件（`model.int8.onnx` / `tokens.txt`）和落盘目录，给下载指引（163 MB）
- 可选组件单独一栏显示，避免与必须项混在一起误导

底层把模型探测拆成 `probeSenseVoiceModel()`，返回查过哪些目录、缺哪个文件、该放到哪，
缺 / 部分缺 / 全有三种情况均已实测验证。

### 集成方接口文档

新增 `docs/INTEGRATION.md`：把插件已有的 `/xiyoungtools/*` HTTP 路由写成**对外契约**
（连接方式、鉴权规则、`prosody` 提交/轮询/取结果/取消、Python 最小示例），
并写明两个坑：指标不可跨录音比、转写是可选步骤。

目的：让别的插件接「耳朵」时**不用猜 `lib/prosody.py` 的 CLI**——稳定入口早已存在，
只是没写进文档。

### 只想要「耳朵」的部署指引

`docs/INSTALL.md` 加 §1.6，`README.md` 安装小节加指引：只想要音频能力时，
在 DSH 工具白名单里放行 `prosody_analyze` / `media_clip` / `toolbox_job` /
`toolbox_doctor` 四个即可，**不用改插件**。

说明为何不加 `audioOnly` 配置项：工具放行是 DSH 宿主层职责，在宿主层配一次
更不易与插件内过滤冲突，也不触碰 `audit-config.mjs`。

---

## 0.30.1

**面板按职能重排、指标口径随数走、网络去向写清，外加三个真 bug 修复。**

### 面板：四个标签页，操作与配置分离

之前把「截取 / 韵律 / 声纹」这些**操作入口**和「模型服务 / 音频与转写」这些**设置项**
混在同一个「配置」页里，用户进配置想改参数，却先看到一堆要填的任务表单。

现在按职能分四页：

| 标签页 | 内容 |
|---|---|
| 报告 | 历史任务与结果（只读） |
| 运行 | 运行日志 + 缓存清理 |
| 音频 | 截取 / 韵律与转写 / 声纹（纯操作） |
| 配置 | 环境检查 + 各配置项（纯设置） |

顺序即用法：**先做任务 → 再看结果 → 最后改设置**。

### 指标口径随数走（`prosody_analyze`）

数字旁直接标可比范围，**工具注入、模型不参与**——口径是写死的工程事实，
不靠模型现场解释，避免同一份数字被不同调用方解读出不同结论。

返回值新增 `comparability`（每个字段标「跨录音可比 / 仅本条内 / 看参考基准」）
和 `comparabilityNote`，面板上也在数字下方显示。

- `lufsIntegrated` / `lufsRange` → 跨录音可比（ITU-R BS.1770-4 绝对量）
- `db` 系列、微颤 → 仅本条内（相对本段峰值的形状，整段降 10dB 数值不变）
- `f0Median` / `trendSemitone` → 看参考基准（相对说话人自己的 `refHz`）

### 网络去向：本地 vs 远端写清（用户选择层）

之前文档写「全程本机、不上传」，但实际**画面理解**和**语义语言特征**两步会走模型服务。
现在新增 `docs/网络去向.md`，并在配置页「模型服务 → 后端」就地标注：

- **本机 Ollama**：画面帧不离开本机
- **OpenAI 兼容 / DSH 模型**：画面帧（`semantic:true` 时还有转写文本）会离开本机

`prosody_analyze` 描述里「全部本地计算，不上传」的绝对化表述同步修正为
「韵律与转写本机、仅 semantic 时文本外发」。

### 工具描述：8 个工具都加了「何时用 / 别用哪个」

之前描述只讲「这个工具能做什么」，没讲「什么时候别用它」。
在几十个工具同时暴露的场景里，agent 很难判断该调哪个。

现在每个描述开头都点明划界，例如：

- `prosody_analyze`：要测客观声学数字时用 → **要完整分析含画面视频用 `toolbox_analyze`，截片段用 `media_clip`，比同人用 `speaker_compare`**
- `speaker_compare`：判断两段是不是同一个人时用（可靠）→ **要分清几个人各说哪段，这个做不到，用 `speaker_diarize`**
- `toolbox_job`：只查进度和拿结果，**不启动任务**
- `toolbox_cache_clean`：只删中间产物，**别当删除工具乱清**

同时**修掉 `toolbox_job` 的过时描述**——原来还写着「批量 / 聚类 / 评测」，
以及 7 个早已合并的 `_status` 工具名。

### 三个真 bug 修复

- **清理逻辑从未生效**（`0a1d7db`）：`pruneDir` 的比较函数传了没调用，
  `keep` / `drop` 判定恒为假——「清理缓存」实际一个文件都没删。
- **标注文件损坏时被覆盖归零**（`7863cf7`）：`labels` 解析失败后走了空数组覆写，
  用户的标注会丢。现在损坏时保留原文件不动。
- **会崩的默认值 + 4 处数字不一致**（`f15549f`）。

### 安全加固（承接 0.30.0 之后）

- **下载主机白名单接线**（`d3a5d00`）：`isAllowedHost()` 从死代码改为真正生效。
  非 B 站 `http(s)` 直链默认拒绝，需显式开 `download.allowDirectUrl`。
- **子进程环境白名单**（`28ed0f7`）：`pythonEnv()` 不再全量继承宿主环境，
  宿主 API key 不再透传给 Python 子进程。
- **apiKey 不回显**（`de52e87`）：`/config` 只回「是否已设置」。

### 其他

- **图标重设计**：拟物「眼 + 声波瞳」（蓝紫径向渐变徽标 + 杏仁眼 + 三根声波柱作瞳孔），
  新增 GitHub 横幅 `assets/github-banner.svg`。
- **抽帧密度默认 12→48**（`46373c2`）：244 秒视频从 0.2 帧/秒提到约 0.78 帧/秒，
  落入 GDELT 推荐区间。
- **`locale/zh.json` 与包描述**跟上现行 8 工具。
- **`scripts/release.mjs`**：一键发版（测试 → 版本 → 推送 → tag → Release → npm）。

---

## 0.30.0

**识图入口：`toolbox_analyze` 现在能吃图片。**

### 之前是什么状态

插件里"把图发给模型"的机制一直是好的——
`video_watch.py` 的 `analyze_one_sheet()`、`generate(image_b64=...)`、
健康检查用的 `probeModel()` 都在正常工作。

**但没有对外的入口。** 实测：

```
喂 png 给 prosody_analyze → ffmpeg「Output file does not contain any stream」
喂 png 给 toolbox_analyze → ff_frame_thread_encoder_init failed
```

两条流水线都把图片当音频/视频解码，连模型都没见到这张图。

### 现在

`toolbox_analyze({ source: "C:\path\pic.png" })` 直接返回模型对图片的描述。

- **按扩展名识别**：png / jpg / jpeg / webp / bmp / gif / tif / tiff
- **走单独脚本**（`lib/image_watch.py`）：原图 base64 直接交给视觉模型，
  不抽帧、不加时间戳、不跑音频
- **新增 `prompt` 参数**：想问特定问题（「图里的表格第三行是什么」）就写在这里
- 沿用视频流水线的**四档重试**（图太大撞 token repeat limit 时逐档缩小），
  这是之前实测踩出来的

### 实测

一张 800×500 的测试图（红圆 + 白色 "IMG TEST"）：

```
分析完成：img_test.png
【图片】
  模型 qwen3.5:4b · 17.2 秒

  {
    "image_description": "图像中心是一个红色的圆形区域，内部有白色文字"IMG TEST"。...",
    "key_details": ["红色圆形区域占据画面中心位置", "圆形内包含白色无衬线字体文字"IMG TEST"", ...]
  }
```

**17 秒出结果**，模型准确识别了所有元素。

### 顺手修的一个竞态

子进程写完 `image.json` 就退出，但文件刷盘和 `close` 事件之间有毫秒级延迟——
实测第一次跑就踩到：日志写着「[image] done」，任务却被判成 error。

修法：`close` 时如果文件还没出现，最多等 1.5 秒；同时把**子进程退出码**记下来当兜底判据
（「退出码 0」是确定的事实，不依赖文件系统时序）。

### 回执

```
【图片】
  模型 qwen3.5:4b · 17.2 秒
  <模型描述>

  注：这是本机视觉模型看到的画面描述，不是原文考证；
      图里的文字、数字如需准确引用，请对照原图。
```

最后这句是有意的：**视觉模型会看错字**，尤其是小字、艺术字体、表格数字。
和转写一样，它的产物是"可核对的观察"，不是原文。

### 画面抽帧密度默认值 12 → 48（对齐 GDELT 实测推荐）

**之前**：默认 `maxSheets=12` × 4 格 = 48 帧。244 秒视频只有 5.09 秒/帧（0.2 帧/秒），
比 GDELT 用 1 小时新闻实测的最优抽样率（0.5–1 帧/秒）稀疏 2.5–5 倍——大部分画面没被看到。

**现在**：默认提到 48 张（192 帧预算）。244 秒视频约 1.28 秒/帧（0.78 帧/秒），
落入推荐区间；回执的「画面覆盖度」会据此给出「覆盖充分」。

**为什么现在能提**：`docs/video-path-audit.md` 设定的调默认条件是「接了更快的视觉模型」——
本机实测 API 后端单张拼图 8.5 秒，48 张约 6.8 分钟，代价可接受。
纯 CPU 低配仍可用「低配」/「纯 CPU」预设（拼图数不升）。

**同步**：`docs/UI.md` 补上 `density: "smart"` 的漏字幕风险（此前只在工具描述里有）。

### 子进程环境白名单：不再全量继承宿主环境（安全加固）

**之前**：`pythonEnv()` 用 `Object.assign({}, process.env, …)` 全量继承宿主环境。
宿主里若带 API key 等敏感变量，会原样进入 Python 子进程及其依赖。

**现在**：只放「Python 运行必需项」（`PATH`/`TEMP`/`HOME`/`DSH_HOME`/`PYTHONHOME` 等）
+「插件自己的 `XIYOUNG_*` 命名空间」。宿主的其它变量（含各类 API key）不再透传。

**取舍**：`XIYOUNG_*` 全量透传，是为了保留 `XIYOUNG_FFMPEG` / `XIYOUNG_YTDLP` /
`XIYOUNG_SENSEVOICE_DIR` 这类不在配置里、只能靠环境变量设的插件变量。

**验证**：`test-host.mjs` 新增回归断言，用受控环境喂假密钥，断言子进程环境不出现；
`npm test` 全过。

### 下载主机白名单：非 B 站直链默认拒绝（安全加固）

**之前**：`isAllowedHost()` 写了但从未被调用——任何 `http(s)` 直链都会进 yt-dlp 拉取，
包括内网地址，形成任意地址下载面。

**现在**：新增 `assertDownloadHostAllowed()`，在三个真实下载入口（`startAnalyze` /
`startProsody` / `runClipJob`）下载前拦截。B 站域名（`bilibili.com` / `b23.tv`）始终放行；
其它 `http(s)` 直链默认拒绝。

**显式开关**：确需下载其它直链时，传工具参数 `allowDirectUrl: true`，
或在配置页「下载白名单」打开 `download.allowDirectUrl`（默认 `false`）。

**验证**：`test-host.mjs` 新增回归断言，覆盖本地/BV/B 站放行、非 B 站与内网默认拒绝、
显式与配置开关放行；`npm test` 全过。

### 配置 GET 不再回显 apiKey 明文（安全底线）

**之前**：`GET /config` 把 `model.apiKey` 明文下发——面板输入框虽是 password 遮蔽，
但响应体里 key 是明文，任何能读到响应的人都能拿到。

**现在**：新增 `maskSecretConfig()`，`/config` 的所有响应（GET / POST reset / preset / patch）
都只回「是否已设置」（`apiKeySet`），`apiKey` 本体不回显；写入仍走 POST。

**面板适配**：API Key 输入框不预填明文，已设置时提示「留空不修改」，
留空不会把空值写回去清掉已有 key。

**验证**：`test-host.mjs` 新增断言：写入密钥后 GET 返回 `apiKey=null`、`apiKeySet=true`、
响应体不含明文；`npm test` 全过。

---

## 0.29.1

**补上 0.29.0 漏掉的 Whisper 词级时间戳修复。**

0.29.0 发布时代码停在 5c5d5a7，而修「整秒占位时间戳」的提交 3f1d6c6 是之后才有的。
这个版本把它放进去。

### 修了什么

Whisper 在唱歌/连续人声上会「对齐失败回退成整数占位」——
13 个字铺在 20 秒上，中间 7 秒伴奏被算进这句的区间。

| 配置 | 段数 | 最长段 | 整秒时间戳 | 耗时 |
|---|---|---|---|---|
| 不开 | 27 | 21.00s | 27/27 | 106s |
| **开（新默认）** | 28 | **7.96s** | **1/28** | 174s |

首个锚点从 0.0s 移到 13.0s（真实歌声起点）。

**代价 +64% 耗时。** 想关：配置页「词级时间戳」选「关」，或
udio.whisperWordTimestamps: 0。

### 边界

只修**段边界**，不修**段内切句**——词级时间本身也是均匀铺开的猜测。

VAD 路线试过，不可用：Silero 在唱歌上只判出 1.04 秒语音，
webrtcvad 判出 96%（连伴奏都算语音），两个反向失效。

---

## 0.29.0

**锚点表：把「这句话在第几秒」变成可取用的依据。**

### 为什么

使用者把插件定位说清楚了：**给 agent 用，不是给人用。**

agent 读完音频后，需要能指回「是哪一句、第几秒」。
没有这个，「我听说了什么」就只是一个摘要——不可核对。

《坚耳方案》3.2 原话：
> 锚点必须生成前就可得，不能生成完再补。事后补出来的锚点只是解释，不是依据。

### 做了什么

**锚点表**（prosody_analyze 回执新增 `anchors` 字段，同时落盘 `anchors.json`）

```json
{
  "unit_id": "u1",
  "audio_ref": "luo-test/luo180.wav",
  "t_start": 0.0, "t_end": 3.54,
  "text_span": "但就是现在我觉得大家还在坚持说，我手做做的比AI做的好。",
  "kind": "speech",
  "merge_of": null, "used_flag": null,
  "f0Median": 158.0, "semitoneMedian": 5.0, "dbMedian": -9.1
}
```

- `t_start`/`t_end` 是**原音频的绝对秒**（用 `--start` 截取时补偿偏移）
- `audio_ref` 取文件名+上级目录（≤80 字符，Windows 反斜杠先归一化）
- `merge_of` / `used_flag` 固定 null——编不出来的值就留空

**used_flag 回填**（两条路由）

| 路由 | 做什么 |
|---|---|
| `POST /anchors-use` | 标记「这次生成用上了哪几个单元」|
| `GET /anchors` | 读带 used_flag 的锚点表 |

三种状态分明：`null`（未判定）/ `true`（用上）/ `false`（明确没用上）。
**「未判定」不写 false**——那会让误判成「错配」，报假故障。

**kind：声音类型**（speech / background / mixed）
拿不到时是 None，不默认成 speech。

**prosodyPath 参数**：任务从内存淘汰后仍能按路径查锚点——
DSH 重启 Map 清空，但结果文件还在盘上。

### 顺手修的三个真 bug

1. **切句重复字**：停顿分支把当前字算了两遍
   （输入 10 字「第一句内容第二句内容」→ 输出 11 字「第一句内容第第二句内容」）。
   正常对话里停顿处的字多是语气词，重复不扎眼；噪声文件 37 字拆成 73 字才暴露。

2. **99.3 秒的假长段**：新闻联播片尾 161 秒背景音乐里，
   8 秒块只转了 1 个字，这个字继承了整块时长，
   跨两个单字合并成「点。啦」99.29 秒。
   修：一个字最多占 1.5 秒，合并间隔超 3 秒不合并，收紧保 end 前移 start。
   **修复后 u30 从 99.29 秒回到 1.15 秒，最长段 99.29→12.07，>15 秒的段 1→0。**

3. **`/anchors` 查不到音视频分析的锚点**：
   `prosody_analyze` 任务在 `prosodies` Map，`toolbox_analyze` 在 `analyzeJobs`。
   只查前者的话，用户跑 B 站视频后锚点表取不出来。
   改成两张表都查；读 prosody.json 时也试 `<outDir>/audio/` 子目录。

### 实测验证

**10 个样本**（对话/圆桌/演讲/唱歌×2/白噪音/短片/纪录片/纯音乐/vlog）：

| 类型 | 时长 | 段数 | 最长段 | 分类 |
|---|---|---|---|---|
| 演讲 BV1UT4y187Ez | 55s | 5 | 12.0s | speech |
| 纪录片 BV1YCkYz3E2K | 221s | 35 | 15.1s | speech |
| 对话 BV1B9PqeKEAL | 46s | 2 | 7.5s | speech |
| 唱歌 BV1i5kaz3Eih | 292s | 28 | 35.3s | speech |
| 白噪音 BV19e411p7y7 | 360s | 11 | 11.5s | speech |
| 纯音乐 BV1u8HR6oEMY | 216s | 0 | — | **nonSpeech** |
| 短片 BV1GB1LzaEpq | 30s | 0 | — | **nonSpeech** |

**极端样本全部不崩。** 碎片率全部 0%。

### 诚实记录：被推翻了三个判断

这轮从「短的发布会」单一样本得出的三个结论，被多类素材推翻：

| 我之前说 | 实际 |
|---|---|
| 碎片化是普遍问题（18%）| 4 类常规素材碎片率 **0%** |
| 片头 BGM 会被判成 speech | 唱歌样本正确判 **music** |
| kind 能区分「人话/BGM」| 它标的是「语音段/背景段」，是准的；「人话/BGM」是 contentClass 的事 |

**教训：一个特殊样本暴露的问题，不等于工具普遍有问题。**

### 已知未修

- **唱歌吞字**：翻唱样本 292 秒仍有一段 35.3 秒。
  根因是 Whisper 对唱歌不敏感。修它要换切分策略（VAD 预切/词级时间戳），是更大改动。
- **两个男声分不开**：f0 完全重叠（罗永浩那段 80~334 Hz 连续分布）。
  工具如实说「分不开」，不硬分。

---

## 0.28.2

**转写终于有标点了。**

### 问题

使用者反馈（原文）：

> 我们的插件给到用户和鱼的转写文字都是一堆糊在一起的文字，
> 没有任何标点符号，大大增加了理解难度

实测确认：`chandou-speech.wav` 29 秒，Whisper 转出 95 个字，
**一个标点都没有**。历史样本里 82 个有 5 个这样（全是 Whisper；
SenseVoice 走 `use_itn=True` 会正常出标点）。

### 试过但不采用：initial_prompt

给 Whisper 一段带标点的样例（`initial_prompt`）确实能出标点，
0/11 → 25/25 段有标点。但它**会改字**：

| | 无 prompt | 加 prompt |
|---|---|---|
| 人名 | 刘承浩 ✓ | 刘**成**浩 ✗ |
| 那句 | 怪不得德国闪击波兰 | 贝普的德国闪击波兰啊 ✗ |
| 幻觉 | — | 多出「哈哈哈哈」✗ |

对一个「准确转写」的工具，**改字比没标点更糟**。

### 做法：用分段 + 停顿确定性补标点

只加分隔符，一个字都不动：

| 条件 | 插入 |
|---|---|
| 段末已有标点 | 保留，不重复加 |
| 到下一段停顿 ≥ 1.0 秒 | 句号 |
| 其他段间 | 逗号（中文「，」/ 英文「, 」按前一段语种） |
| 全文末尾 | 补句号 |

**一致性校验**：补完去掉标点，字数必须和原文完全一致；
不一致就原样返回——宁可没标点，也不拼出别的句子。

效果：

```
改前：你是不是知道现在在深圳对普通人来说的话这里十几块那里要十几块真的一个月就那几千块的工资很快就没了
改后：你是不是知道现在在深圳。对普通人来说的话，这里十几块那里要十几块。真的一个月就那几千块的工资，很快就没了。
```

### 附带修：免责声明写死「SenseVoice」

配置是 Whisper，回执却说「自动识别（SenseVoice）」。
两个原因：

1. `TRANSCRIPT_CAVEAT` 是写死的常量 → 改成 `transcript_caveat()`，
   按实际用的后端选名字。
2. `index.js` 构建工具回执时**根本没读** `transcriptCaveat`，
   `render` 永远走兜底字符串 → 补上读取。

第 2 条是「算了但没读」的老坑（之前踩过 entries / dshModels / semantic）。

### 回归测试

5 条断言 + 变异测试 5/5：

- 没标点的转写会补分隔符
- 补标点不改字（真跑函数，含「分段不一致要原样返回」用例）
- 没用 initial_prompt 改字
- 免责声明带真实后端名
- 免责声明真的进回执

---

## 0.28.1

**修 B 站链接在页面上报 HTTP 405，以及一批「用户装的是 0.28.0」看不到的修复。**

> 0.28.0 发布后又有 8 个提交没进 npm。这个版本把它们放出去——
> 下面每一条都是使用者实测反馈触发的。

### P0：B 站链接点「开始」报 HTTP 405

现象：分析页粘贴 BV 号点开始，输入框下方直接红字 `HTTP 405`，
不建任务、没日志、不下载。**同一台机器 `toolbox_analyze` 工具调用正常**，
所以后端没坏，坏在页面调的旧接口。

三个原因叠在一起：

1. **页面还在调已删除的 `/xiyoungtools/video-watch`**
   `dd379fa` 砍工具时删了这个路由，`client.js` 的 B 站分支没跟着改。
2. **`/analyze` 路由漏了 `await startAnalyze(...)`**
   `startAnalyze` 是 async，不等待时 `job` 是 Promise，
   `job.id` 是 `undefined`，页面拿到 `{ analyzeId: undefined }`，
   后续轮询 404。**本地文件入口同样起不来**，不只是 B 站。
3. **B 站分支的轮询还在查已废弃的 `jobs` 表**
   新任务在 `analyzeJobs` 里，`/job` + `/report` 查不到。

修法：B 站和本地统一走 `/analyze` + `/analyze?id` + `/analyze-result?id`；
补 `await`；历史条目的查询路径用 `q` 字段区分（新任务 `local`，旧数据 `bili`）。

### P1：B 站标题 / UP 主丢失

报告标题变成《video.mp4》、UP 主为空。原因：预下载后交给 `video_watch.py`
的是本地 `video.mp4`，`probe_local_media` 从文件名取标题，
预下载拿到的 `[meta]` 标题/UP 主没传下去。

修：`--download-only` 时写 `meta.json`；正式分析传 `--title/--uploader` 覆盖。

### P1：本地文件强制依赖 yt-dlp

`which_ytdlp()` 排在 `is_local_file()` 之前，没装 yt-dlp 的机器
分析本地 mp4 直接抛「下载 B 站视频需要 yt-dlp」——
而那条错误信息自己写着「本地文件不受影响」。

修：yt-dlp 解析挪进远程分支。

### P1：yt-dlp 找不到 ffmpeg / 预下载产物名写死

- `pythonEnv()` 没把 ffmpeg 目录加进子进程 `PATH`，
  yt-dlp 分片下载报 `ffmpeg is not installed`，退回整条下载并写出
  `video.f30080.mp4`。
- 预下载完成却写死检查 `video.mp4`，于是「下载成功 72MB」判成失败。

修：`pythonEnv` 加 `PATH: dirname(FFMPEG) + 原PATH`；
预下载后扫目录取任意 `video.*` 媒体文件。

### P2：`toolbox_analyze` 的 model 枚举写死

`schema` 是 `enum: ['qwen3.5:4b']`，agent 选不了已装的其他视觉模型
（用户本机有 `Qwen3-vl:8b-instruct`）。schema 是静态的、拿不到运行时列表，
所以放宽成 string：不传就用配置里的 `model.name`。

### P2：doctor 磁盘统计漏了 analyze

分析任务目录（占比最大的一类）没被统计。
顺带删掉 `batches/clusters/bench` 三个已砍工具的残留根。

### 使用者反馈：回执印语速 + 停顿措辞中性化

> ① 语速算得出来，但回执不印。
> ② 「停顿 X 秒（可能换人说话）」是写死的字符串，单人录音也照打。
> 我差点把它当成有第二个人在场。
>
> 这条对我影响最大：我本来就容易把话里的一点点线索当成真的。

- 语速进回执（有值印值，没有就印「未生成 + 原因」，不再静默消失）。
- 停顿措辞改成中性的「可能是换段、换人或换气」——
  **短停顿不指向任何一种原因**，判断留给读的人。

### 回归测试

- `POST /analyze` 必须返回字符串 `analyzeId`（HTTP 回归，变异测试确认能抓住）
- 本地文件不依赖 yt-dlp
- ffmpeg 目录进了子进程 PATH
- 预下载接受任意 `video.*`

---

## 0.28.0

**画面活跃度：给「这段到底动没动」一个数字。**

### 为什么加

用户反馈（原文）：

> 我夸过一条片子「四格排得好」，回头一量：2.38MB／57.6 秒 ≈ 331kbps，
> 画面几乎不动。四张静帧正好避开它最会露馅的地方。

拼图看的是「这个时刻有什么」，**看不出「这段到底动没动」**。
四张静帧能很好看，而整条片子可能是 PPT 轮播或固定机位。

### 做了什么

`video_watch.py` 新增 `probe_liveness()`：

| 指标 | 含义 |
|---|---|
| `bitrateKbps` | 视频流码率（不是文件整体） |
| `sceneP50` / `sceneP90` / `sceneMax` | 逐帧「与前一帧差异」分数（ffmpeg scdet） |
| `staticRatio` | 「几乎不动」（<0.01）的帧占比 |

报告里直接输出，且 `staticRatio > 0.7` 时给警告：
「拼图会显得很规整，但这片子本身可能接近静态。『四格排得好』不等于『画面信息丰富』。」

实测（10 分钟多人播客 480p 源）：

```
bitrateKbps : 159.6
sceneP50    : 0.0016
sceneP90    : 0.0092
staticRatio : 0.92（92% 的帧几乎不动）
```

### 说话人分离加 min/max 范围

pyannote 官方博客：**the count is only estimated when you don't provide it**，
并称这是「the single cheapest accuracy improvement available」。

之前只支持确切人数，不知道确切人数时体验差。新增 `--min-speakers` / `--max-speakers`。

底层 sherpa 只暴露 `num_clusters`（固定簇数），没有范围参数，
所以实现是「按 max 切分，再按占比判断主要说话人」——**不是严格的范围内约束**，
caveats 里如实说明。

实测（10 分钟多人播客，min=2 max=10）：`speakers=10`，`effectiveSpeakerCount=5`。

### UI 同步（补上 0.27.0 漏的）

0.27.0 加了 5 个配置项，但 `client.js` 里出现 **0 次**——用户无法通过界面操作。
这是流程漏洞：加配置项时忘了同步 UI。

配置页新增 4 个控件：

- 「分离后端」resemblyzer / pyannote
- 「已知人数」数字输入（0=自动）
- 「人数范围」min ~ max
- 「语音检测」auto / silero / webrtcvad / rms

结果展示新增：

- prosody 结果表加「响度 LUFS」「动态范围 LU」
- analyze 结果加「画面覆盖度」区块，低于推荐值 60% 时用警告色

### 视频路径审计

新增 [docs/video-path-audit.md](docs/video-path-audit.md)，用 GDELT 的大规模实测核对抽帧策略。

**最大发现：我们默认抽帧比业界建议稀疏 2.5–5 倍。**

| 密度 | 244 秒视频需要 |
|---|---|
| 1fps（GDELT 推荐） | 244 帧 |
| 0.5fps（最低建议） | 122 帧 |
| **我们默认** | **48 帧** |

GDELT 原话：「We find that 1fps and 1/2fps sampling rates work the best」，
且「scene detection… ultimately leads to too much missed text」。

**没改默认值**（CPU 时间从 8 分钟涨到 16–32 分钟，是用户该自己决定的取舍），
但回执里新增 `videoCoverage` 直接报覆盖度，`density: smart` 的描述加漏字警告。

### 配置项

50 → 52：新增 `speaker.diarizeMinSpeakers`、`speaker.diarizeMaxSpeakers`。

---

## 0.27.0

**底层测量的两处修正 —— 之前一整层数字都建立在它们上面。**

### VAD：从 RMS 能量阈值换成 Silero

原来判「静音」用能量分布的 P10 + 12dB，本质是 RMS 阈值。
Google Research 2026 实测：Silero 显著优于 WebRTC 和 RMS。

关键差别不是精度，是测的东西不同——能量阈值答「有没有声音」，
VAD 答「是不是人在说话」。纯噪声能量很高，能量法判「不静音」，但它显然不是说话。

| 样本 | 时长 | 旧（RMS）判静音 | Silero 判非语音 |
|---|---|---|---|
| 真人语音 | 15.0s | 0.7% | **22.6%** |
| 真人语音 | 29.4s | 0.0% | **23.7%** |
| car / white / rain | 30.0s | 0.0% | **100%** |
| cafe | 30.0s | 0.0% | 98.5% |

真人语音上 `silenceRatio` 从 0.007 修正到 0.226。新增配置 `audio.vadBackend`
（auto / silero / webrtcvad / rms），没有包时自动回退。
回归影响：180 个非言语样本 145/180 → 145/180，少 1 个。

### 响度：补上标准 LUFS

原来的 `db = 20*log10(rms/peak)` 是相对本段峰值的，跨录音不可比，缺 K-weighting。
新增 `lufsIntegrated` / `lufsRange`（ITU-R BS.1770-4，只用 scipy）。

实测（同一段音频只改音量）：

| 版本 | LUFS | dbRange（旧） |
|---|---|---|
| 原音量 | **−14.12** | 11.4 |
| −10 dB | **−24.13** | 11.4 |
| −20 dB | **−34.12** | 11.4 |

LUFS 精确跟随音量，旧指标完全不变。

### 说话人分离：新增 pyannote 可选后端

旧方案在真实多人录音上分不开人（10 分钟播客 552 句，502 句挤成一簇）。
新增 `--backend pyannote`（pyannote-segmentation-3.0 + ERes2Net + FastClustering）。

| 配置 | 结果 |
|---|---|
| resemblyzer | 502/503 句 → 1 个说话人 |
| pyannote，指定 2 人 | 140 段，337s vs 415s |
| pyannote，指定 6 人 | 162 段，S2 58.6% / S1 52.4% + 4 个次要 |

**自动估计不可靠**：同一段自动估出 87 人（threshold 0.5）/ 58 人（0.7），
但「主要说话人」（占比 ≥3%）稳定。已加 `trustworthy=false` +
`effectiveSpeakerCount` + caveats 警告。新增 `speaker.diarizeBackend` / `diarizeSpeakers`。

### 背景声识别

`classify_background()`：三个语义类（宽带噪声 / 低频机械 / 人声嘈杂）+ 未知。
同时修了 car 噪声落在两个判据盲区、被误判成说话的既有 bug。

边界：**说话时的背景测不到**（-18dB 以上噪声填满静音帧），如实返回「测不到」。

### 自研指标改名 + 边界写清

`dbSwing` → `dbInterSegStd`，`dbJitter` → `dbIntraSegStd`（旧名保留 alias）。
新增 [指标使用指南](docs/metrics-guide.md)。核心：`pitchOscillation` 不是 Praat 的
jitter（3-12Hz 通带 RMS / 半音 vs 周期级时长差 / 百分比），不能对照。

### 文档

新增：[声音研究第二阶段探针](docs/sound-phase2-probes.md)、
[说话人分离业界对比](docs/diarization-landscape.md)、
[现有结论验证](docs/claims-validation.md)、
[自研指标审计](docs/custom-metrics-audit.md)、
[指标使用指南](docs/metrics-guide.md)。

---
## 0.26.0

> 版本号说明：npm 上一个发布版本是 **0.24.2**。
> 0.24.2 之后的 0.25.0 / 0.25.1 / 0.25.2 / 0.25.3 / 0.26.0 这几个中间版本号在仓库里改过，但**一次都没发过 npm**，
> 所以本版沿用仓库里已有的 `0.26.0`，而不是再顺着已发布号涨一个没人见过的版本。
> 中间那几版做了什么，见下方「0.25.x / 0.26.0 未发布的中间版本」一栏。

**方向大改：从「声学推测情绪」转向「语义为主 + 声学佐证」。**

**本次发布的改动**（相对仓库里的 0.24.2）：

- 「语义分析」改名为「转写」并加入多后端：SenseVoice / Whisper 可选（`audio.transcribeBackend`、`audio.whisperModel`）
- 声学补足：非言语识别率 79% → **80.6%（145/180）**；极短片段不再输出补零假值（置 NaN）
- 新增音视频互相印证（crossCheck）：只标注、不自动判定「一致 / 矛盾」
- 删除 `video_summary`（并入 `toolbox_analyze`）、`prosody_label`、`prosody_batch`、`speaker_cluster`、`toolbox_benchmark`：工具 13 → **8**
- `speaker_diarize` 标注为不可靠：同人 0.79 / 异人 0.75，只差 0.04，`speakerCount` 不能当「有几个人」用
- 配置修正：`model.dshProvider` 留空时不再拼出不存在的值（此前每次模型调用都报 `no adapter registered`，而健康检查仍显示可用）→ `dshProviderId()`
- 新增回退点：分支 `legacy-0.24.2` + tag `v0.24.2`



### 背景

声学判情绪这条路已证伪：真实说话 7 类情绪分类 **34.3%**（随机 14.3%）。
不是做得不够好，是方向错了——情绪主要承载在「说了什么」，不是「怎么说」。

### 转写支持多后端（2026-11-30）

**问题**：SenseVoice 的同音字/人名/中英混说错误明显，撑不住后续工作。

实测对比（同一批音频）：

| 位置 | SenseVoice | Whisper medium |
|---|---|---|
| 29 秒口语 | 「**一块**真的一个月」「吃上**天的**早餐」「**走路现在**外面在下雨」 | 「真的一个月」「吃上**三天的**早餐」「**现在**外面在下雨」 |
| 60 秒中英混说 | 人名错成「刘**成**浩 / **Klyan**」，中英混杂处大量乱码 | 人名正确「刘**承**浩 / **Killian**」，中英干净 |

**做法**：`transcribe()` 改成调度器，按 `audio.transcribeBackend` 选后端：

| 取值 | 行为 |
|---|---|
| `auto`（默认）| 有 SenseVoice 就用（快），没有退 Whisper |
| `sensevoice` | 强制 SenseVoice |
| `whisper` | 强制 Whisper（最准，CPU 约 0.7 倍实时）|

新增配置 `audio.whisperModel`（small/medium/large-v3，默认 medium）。
模型由 openai-whisper 自动下载到它自己的缓存目录，跨机器通用。
没装 openai-whisper 时 auto 仍走 SenseVoice，行为不变。

### 主要变化

**1. 砍掉 5 个工具（13 → 8）**

| 砍掉 | 依据 |
|---|---|
| `video_summary` | 并入 `toolbox_analyze`（后者已能吃 B 站链接）|
| `prosody_label` / `prosody_batch` | 为训练情绪模型而建，方向已废 |
| `speaker_cluster` | 实测分组过粗（10 人聚成 53-75 簇）|
| `toolbox_benchmark` | 评测对象（声学→情绪）已废 |

**2. 语义分析落地**

`prosody_analyze({ semantic: true })` 用文字模型给每句标**带原文依据的语言特征**，
情绪由读者判断。这是语义优先的落点——判断错了没法追溯，而依据可以逐字核对。

**3. 非言语补足**

180 个样本实测，判据从 73% 覆盖提升到 **80.6%（145/180）**（加「连续发声」「f0 贴下限」两条），
并带 confidence 分级。护栏：有文字不判、没转写不判。

**4. 时间轴对齐**

语义句与声学段按时间重叠匹配，每句标出所在时段的声音类型
（`[人声]` / `[背景]` / `[音乐]`），读者能同时看到「说了什么」和「这段是不是人声」。

**5. 修了若干 bug**

- `PROBE_PATH` 初始化顺序错误，导致整个插件加载失败
- `toolbox_job({id})` schema 声明与返回不符，100% 报错
- 语义分析 `maxTokens` 只有 400，正文为空——facts 全空的真实根因
- `reasoningEffort` 未按模型能力传，部分 provider 直接报错

详见 [交接书](docs/HANDOVER.md)。

---

## 0.26.0

**模型能力探测：实测 22 个模型，只有 10 个真能识图。**

### 问题

DSH 的 `health.dshModels` 里 `canSeeImage` 只是**声明**，
实测 22 个标 `true` 的模型里只有 10 个真的能看图：

| provider | 真能用 | 情况 |
|---|---|---|
| trae | 3/3 | 正常 |
| qoder | 3/3 | 正常 |
| our-free-model | 2/3 | 一个限流 |
| buddy | 1/3 | 两个「账号不支持」|
| deepseek-account | 1/1 | 正常 |
| **loomy** | **0/3** | **全部拒答**（"我是纯文本模型"）|
| workbuddy | 0/3 | 全部限流 |
| qodercn | 0/3 | pricingUrl 错误 |

**最典型**：`loomy` 三个模型全标 `canSeeImage=true`，实际全部拒答。

### 做了什么

**1. 探测图（assets/probe-sheet.jpg，39 KB）**

2×2 四格，四色背景 + 中央大字 + 左上时间戳 + 右下编号。

**为什么用生成图**：不依赖外部文件；文字大（避开「小字识别」这个已知边界）；
四格内容明显不同，能验「分开描述」。

**实测验证**：三个可用模型 **9/9 全对**，拒答的模型 **0/9**。

**2. 三条判据**

```
① 有输出 > 50 字
② 能分格（提到 ≥2 处格子位置，或有 3 段编号）
③ 不拒答（不出现「无法查看图片」等）
```

**只看「能不能干这活」，不管准确率**——实测小字识别极不稳定
（同一水印 60 张里 14 种读法），但那是能力边界，不是「能不能用」。

**3. 六种分类**

```
✅ ok          可用
❌ refused     拒答
🚫 rateLimited 限流（暂时，会显示解禁时间）
❌ noSegments  不能分格
❌ empty       无输出
⚠️ error       其他错误
```

**「限流」和「不可用」必须分开**——限流是暂时的。

**4. 按需触发，默认不跑**

| 时机 | 跑什么 |
|---|---|
| 插件启动 | **不跑**（171 个 × 10 秒 = 30 分钟，不能偷偷跑）|
| 点「检测当前模型」 | 1 个，约 10 秒 |
| 点「检测全部」 | 全部，**二次确认**（会消耗 token）|

**5. 结果持久化 + 指纹**

存 `model-probe.json`，带模型列表指纹。列表变了旧结果自动失效。

**6. UI：每个模型前面标状态**

```
── trae ──
  ✅ GLM-5v-Turbo · 可用 · 195K
── loomy ──
  ❌ DeepSeek-V4.1-Flash · 拒答 · 1M
── buddy ──
  ⚠️ hy3 · 未检测
```

**「未检测」必须单独标**——不能让用户以为「没测过 = 能用」。

### 实测发现的两个关键问题

**1. 只收 `text-delta` 会严重低估能力**

诊断数据：
```json
{"block-start":2, "reasoning-delta":413, "text-delta":169, "block-end":2}
```

`reasoning-delta` 是 `text-delta` 的 2.4 倍——大部分输出是「思考过程」，
真正的回答只在末尾一小段。而某些 adapter **只在 `block-end` 给完整内容**。

**只收 delta 时：4/15 可用。收了 block-end：10/22 可用。**

**6 个可用模型被误判成不可用。**

**2. 60 张真实负载测试（qoder/auto）**

| 指标 | 结果 |
|---|---|
| 总耗时 | **8.5 分钟** |
| 成功 | **60/60** |
| 限流/失败 | 0 |
| 单张平均 | 8.5 秒 |
| 分格正确 | 57/60 提到四格位置 |

但 **OCR 极不稳定**：同一水印「冬冰 bilibili」在 60 张里出现 **14 种读法**
（冬冰 22 / 冬泳 11 / 冬冬 10 / 冬凌 2 / 寒汐 雫冰 冬沐 冬泠 冬冷 冬寒 冬凛 冬沫 冬深 各 1）。

**正确率 37%。** 而字幕（大字）几乎全对。

**这是能力边界，不是 bug**——小字识别超出了当前视觉模型的能力。

### 测试

`test_requirements.py` 从 45 项增到 **52 项**，新增「模型能力探测」一组 7 项。

**变异测试 5/5 全抓。**

其中两条第一次没抓住——「block-end」和「拒答词表」都只查了字符串存在，
变异成 `if (false)` 后抓不住。改成「找到真正执行的那一行」才抓住。

**这是第十次踩「查字符串抓不住行为」这个坑。**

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

> 0.40.0 起已迁移：数据目录改为 `~/.dsh/auris-oculi/`（首次启动自动迁移旧目录），路由前缀改为 `/auris-oculi/*`（旧前缀保留一版 deprecated 别名），`XIYOUNG_*` 环境变量仍不改名。见 0.40.0「品牌与路径迁移」。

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

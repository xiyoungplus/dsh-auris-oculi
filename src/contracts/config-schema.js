/**
 * src/contracts/config-schema.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */


// ---------------------------------------------------------------------------
// 配置系统
//
// 问题：之前所有默认值都是按"这台机器"调的——qwen3.5:4b、480p、8 秒块、
// 并发 1、阈值全是实测出来的固定数。换台机器、换个用途就不合适了。
//
// 三层优先级（高的覆盖低的）：
//   1. 工具调用参数（单次生效）
//   2. 环境变量 XIYOUNG_*（进程级）
//   3. 配置文件 config.json（用户级，持久）
//   4. 内置默认值（按"最保守"设，不偏向任何机器）
//
// 配置文件位置：<TOOLBOX_HOME>/config.json
// 也可以用 XIYOUNG_CONFIG 指定别处。
//
// 各种"机况预设"见 PRESETS。用户不用逐项调，选一个预设再改几项就行。
// ---------------------------------------------------------------------------

/** 内置默认值。按"最小机器也能跑"设，不偏向任何特定硬件。 */
const BUILTIN_DEFAULTS = {
  // --- 模型与推理 ---
  "model": {
    // provider 三个取值（2026-11-29 加 dsh）：
    //   dsh     —— DSH 自己的模型服务。立即能用，消耗账号 token（花 token 那档）
    //   ollama  —— 本机/远程 Ollama。要装 + 拉模型（1-2 小时），但本地免费（省 token 那档）
    //   openai  —— 任何 OpenAI 兼容接口（LM Studio、vLLM、OneAPI、各家云）
    //
    // ⚠ 默认仍是 ollama（保守）。升级上来的老用户行为不变；
    //   新用户第一次打开配置页会看到「两条路」的说明。
    "provider": "ollama",
    // provider=dsh 时用这两个（从 DSH 的 listProviders/listModels 拉，前端是下拉框）
    "dshProvider": "",
    "dshModel": "",
    // 模型分工（2026-11-29）。
    //
    // 语义分析 → 只要文字能力，便宜的就够。
    // 画面理解 → B8 起 DSH 只做文字，画面走 Ollama / OpenAI 兼容端点；
    //            dshVisionModel 字段保留仅为兼容旧配置。
    //
    // 实测 DSH 里 171 个模型，135 个能看图。
    // 用能看图的贵模型做纯文字任务不划算。
    //
    // 留空 = 用 dshModel（不破坏现有配置，也不破坏只想配一个模型的用户）。
    "dshTextModel": "",
    "dshVisionModel": "",
    "name": "qwen3.5:4b",
    "host": "http://127.0.0.1:11434",
    "apiKey": "",
    "numCtx": 8192,
    "numPredict": 600,
    "timeoutSec": 600,
    "maxConcurrency": 1,
    "slowModels": ["qwen3-vl:4b"]
  },
  // --- 视频分析 ---
  // 清晰度优先：这些值决定模型能不能读出字幕。
  // 实测 480p 源 + 640 宽拼图的竖屏片，单格画面只有 101x180，字幕全糊。
  // 慢一点可以接受，读错要重跑才是真贵。
  "video": {
    "height": 1080,
    "sheetWidth": 1000,
    "frameWidth": 1000,
    "framesPerSheet": 4,
    // 抽帧密度（2026-12-10，审计方案 A）：默认从 12 提到 48。
    // 依据 docs/video-path-audit.md——GDELT 实测 0.5–1 帧/秒最优，旧默认 12×4=48 帧
    // 对 244 秒视频只有 5.09 秒/帧（0.2 帧/秒），稀疏 2.5–5 倍。
    // 审计设定的调默认条件是「接了更快的视觉模型（GPU 或 API）」：CHANGELOG 实测
    // API 后端单张拼图 8.5 秒，48 张约 6.8 分钟，代价可接受，故按方案 A 提默认。
    "maxSheets": 48,
    "concurrency": 1,
    // --- 抽帧密度（0.12.0）---
    // minInterval 是"自动规划"时的间隔下限。想让模型看得更细就调小它。
    // 0.05 是 ffmpeg 的 fps 过滤器还能给出不同帧的实用下限（20 帧/秒）。
    "minInterval": 1.0,
    // budget = 在 maxSheets*framesPerSheet 的预算内均匀铺满（快）
    // max    = 不管预算，按 minInterval 抽到最密（细，但慢很多）
    "density": "budget",
    "sceneThreshold": 0.3,
    // 拼图每行几格。2 = 2x2；3 = 3 格一排，适合宽画面
    "perRow": 2,
    // maxSheets 的硬上限。默认放开到 200，一部长片也能逐 2 秒看全。
    "maxSheetsHardCap": 200
  },
  // --- 音频 / 转写 ---
  "audio": {
    "chunkSec": 8.0,
    "overlapSec": 0.5,
    // 转写后端（2026-11-30）。三个取值：
    //   auto       有 SenseVoice 就用（快），没有退 Whisper
    //   sensevoice 强制 SenseVoice（快，中文同音字偶尔错）
    //   whisper    强制 Whisper（明显更准，尤其人名/中英混说，但 CPU 上约 0.7 倍实时）
    //
    // 实测对比（同一段 29 秒口语）：
    //   SenseVoice 「一块真的一个月」「吃上天的早餐」「走路现在外面在下雨」三处读不通
    //   Whisper    「真的一个月」「吃三天的早餐」「现在外面在下雨」全部修正
    // 语音活动检测后端（2026-12-02）。
    // auto：有 silero-vad 就用它，没有退 webrtcvad，再没有退回能量阈值。
    // silero   ：强制 Silero（ONNX 版，约 145 倍实时）。实测噪声上判 100% 非语音，
    //            比能量阈值干净得多——能量法只会说「这里有声音」。
    // webrtcvad：WebRTC 的 VAD，比能量阈值强，但比 Silero 弱。
    // rms      ：原来的能量阈值（P10+12dB）。只在没有上面两个包时才有意义。
    "vadBackend": "auto",
    "transcribeBackend": "auto",
    // 2026-12-19 · P0：统一出口默认简体 + 标点；原文另存 transcript.raw.json。
    "postprocess": true,
    // Whisper 模型名。tiny/base/small/medium/large-v3。
    // medium（约 1.42GB）是精度和速度的平衡点；large-v3 更准但慢很多。
    // 模型由 openai-whisper 自动下载到它自己的缓存目录，跨机器通用。
    "whisperModel": "medium",
    // Whisper 词级时间戳（2026-12-06）。默认 "1"（开）。
    // 实测能修「对齐失败回退成整秒占位」：27/27 段整秒 → 1/28，
    // 最长段 21s → 7.96s。代价 +64% 耗时。设 "0" 关掉。
    // 不暴露到配置页——草稿级参数，只在极端性能场景需要关。
    "whisperWordTimestamps": "1",
    // VAD 判定全程无人声时跳过转写（2026-12-06 性能）。
    // 实测菜市场 110 秒纯环境音：VAD 判 speech=0%，Whisper 仍花 310 秒
    // 转出 70 字幻觉。跳过省 98% 时间。默认 "1"（开）。
    "skipTranscribeOnSilence": "1",
    "f0Min": 75.0,
    "f0Max": 400.0,
    "language": "zh",
    // 分析帧长（秒）。0.01 = 10ms 一帧；调小更细但更慢、prosody.json 更大。
    "hop": 0.01
  },
  // --- 说话人 ---
  "speaker": {
    // 说话人分离后端（2026-12-01）。
    // resemblyzer：老方案，一句话/2秒窗一个嵌入。真实多人录音上分不开人。
    // pyannote   ：业界验证的配方（pyannote 分段 + ERes2Net 声纹 + FastClustering）。
    //   实测同一段 10 分钟多人播客：resemblyzer 502/503 句挤成一簇，
    //   pyannote 分出 140 段 / 2 个说话人（337s vs 415s）。
    //   需要两个 ONNX 模型（见 docs/sound-phase2-probes.md），CPU 约 3 倍实时。
    "diarizeBackend": "resemblyzer",
    // 已知说话人数（2026-12-01）。0 = 自动估计。
    // 业界实测：自动聚类在真实播客上会严重过分割——同一段 10 分钟音频，
    // 自动估出 87 个说话人，指定 2 就是 2 个（140 段，337s vs 415s）。
    // 已知人数时一定要填。
    "diarizeSpeakers": 0,
    // 人数范围（2026-12-02）。只知道「大概几个人」时用，0 = 不限。
    // pyannote 官方推荐：the count is only estimated when you don't provide it，
    // 知道确切人数给 diarizeSpeakers，只知道范围给这两个。
    // 注意 sherpa 底层只有固定簇数，所以按 max 切分后再按占比判断主要说话人。
    "diarizeMinSpeakers": 0,
    "diarizeMaxSpeakers": 0,
    "diarizeWindow": 2.0,
    "backend": "auto",
    "modelPath": ""
  },
  // --- 变化点检测 ---
  "changes": {
    "minPauseSec": 0.4,
    "loudnessFloorDb": 12.0,
    "loudnessCeilDb": 25.0,
    "minGapSec": 5.0,
    "pitchJumpSemitone": 6.0,
    "registerMaxSemitone": 12.0
  },
  // --- 资源 ---
  "limits": {
    "maxLogLines": 400,
    "maxJobs": 60
    // maxSheetsHardCap 归到 video 组了（它只影响视频抽帧，放 limits 里语义不对）
  },
  // --- 下载 ---
  // 下载主机白名单开关。默认只允许 B 站（bilibili.com / b23.tv）；
  // 其它 http/https 直链默认拒绝，避免任意地址（含内网）被 yt-dlp 拉取。
  // 确需下载其它直链时，显式把 allowDirectUrl 设为 true。
  "download": {
    "allowDirectUrl": false
  },
  // --- 界面 ---
  "ui": {
    "language": "zh"
  }
}

/** 机况预设。选一个当起点，再改个别项。
 *
 *  注意：这里**不再靠降分辨率换速度**。
 *
 *  实测（2026-11-26，48 帧竖屏 B 站视频）：
 *    - 格子宽高比跟随画面后，同样 640 宽的单格画面从 101x180 变成 320x568，
 *      不再有 68% 的黑边浪费；
 *    - 下载高度从 480 提到 1080，源视频的细节才留得住（480 是源头就丢了）。
 *  降清晰度省下的时间，远不如"模型读错字幕、要重跑"代价大。
 *  真正影响速度的是 maxSheets 和 concurrency，那两个才是该调的地方。
 */
const PRESETS = {
  "low": {
    "label": "低配（4GB 显存 / CPU 也能跑）",
    "note": "靠减少拼图张数省时间，不牺牲清晰度（清晰度降了模型会读错，反而更慢）",
    "patch": {
      video: { height: 720, sheetWidth: 800, frameWidth: 800, maxSheets: 8, concurrency: 1 },
      model: { numCtx: 4096, numPredict: 400 },
      audio: { chunkSec: 12.0 },
    },
  },
  "balanced": {
    "label": "均衡（默认）",
    "note": "8GB 显存左右，能开一点并发；1080p 源 + 1000 宽拼图",
    "patch": {
      video: { height: 1080, sheetWidth: 1000, frameWidth: 1000, maxSheets: 48, concurrency: 2 },
    },
  },
  "high": {
    "label": "高配（12GB+ 显存 / 独显）",
    "note": "分辨率高、并发高、更细的采样",
    "patch": {
      video: { height: 1080, sheetWidth: 1280, frameWidth: 1280, maxSheets: 64, concurrency: 3 },
      model: { numCtx: 8192, numPredict: 800 },
    },
  },
  "cpu": {
    "label": "纯 CPU（无可用 GPU）",
    "note": "不并发、拼图少，但清晰度仍保 720p —— 宁可少看几张，不要看错",
    "patch": {
      video: { height: 720, sheetWidth: 800, frameWidth: 800, maxSheets: 6, concurrency: 1 },
      model: { numCtx: 4096, numPredict: 400, timeoutSec: 1200 },
      audio: { chunkSec: 14.0 },
    },
  },
}

export { BUILTIN_DEFAULTS, PRESETS }

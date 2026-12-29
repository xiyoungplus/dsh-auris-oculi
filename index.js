/**
 * Auris Oculi 感知工具箱 — Host half.
 *
 * Serves the local routes the browser page uses to start a video/audio analyze job,
 * poll it, read the report, and fetch a contact sheet. The heavy lifting stays
 * in video_watch.py (yt-dlp + ffmpeg + local Ollama vision model); this file
 * only manages jobs and files.
 *
 * Job state is both in memory and on disk: every run directory carries
 * job.json + job.log, so re-entering the page (or restarting DSH) can restore
 * the latest job and its log.
 */

import { spawn, spawnSync } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import { createWriteStream, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { metricWarningsForSummary, metricWarningLines } from './lib/metric-guidance.mjs'
import { buildProsodyReuseKey, stableJsonStringify } from './lib/prosody-reuse.mjs'
import { buildPerceptionSummary, perceptionSummaryLines, transcriptStatusLabel, localPitchLine } from './lib/perception-summary.mjs'

export const name = 'xiyoungtools'
export const inject = ['webServer', 'tools']

const SCRIPT = fileURLToPath(new URL('./lib/video_watch.py', import.meta.url))
// 2026-12-07 识图入口：图片走自己的脚本，不复用 video_watch.py
//（它的入口假定输入是视频，喂图片会被 ffmpeg 当成视频流报错）。
const IMAGE_SCRIPT = fileURLToPath(new URL('./lib/image_watch.py', import.meta.url))
// 模型名一律在运行时用 resolveModel() 解析：工具参数 > config.json model.name > 内置默认。
// 这里只保留一个兜底常量，绝不参与判断——之前的 `=== DEFAULT_MODEL` 守卫就是因为
// 它是 null、而模型名是 'qwen3.5:4b'，永远不相等，把 video_summary 整个拦死了。
const FALLBACK_MODEL = 'qwen3.5:4b'

// ---------------------------------------------------------------------------
// DSH 自带的模型服务（2026-11-29）
//
// 为什么加：之前只支持 Ollama，等于强迫所有人装 Ollama + 拉 3 GB 模型。
// 实测有人装了 1-2 小时还没完，直接放弃。
//
// 定位是「两档」：
//   花 token —— 用 DSH 已有的模型，立即能用
//   省 token —— 装本地 Ollama，1-2 小时，但本地免费
//
// _dshLlm 在 apply() 里赋值（模块级工具定义拿不到 ctx）。
// 可能是 null（DSH 没有 llm 服务时）。
// ---------------------------------------------------------------------------
let _dshLlm = null

// attachments 服务（探测要存图片用）。
// 和 _dshLlm 同理：模块级函数拿不到 ctx，只能存全局。
let _attachments = null

// DSH 模型列表的缓存。
// 为什么缓存：listDshModels 要对每个模型调一次 resolveModelInfo，
// 模型多的机器上可能几秒。health 路由会被频繁调用，不能每次都枚举。
let _dshModelsCache = { at: 0, value: null }

// ---------------------------------------------------------------------------
// 模型能力探测（2026-11-29）
//
// 为什么需要：DSH 的 health.dshModels 里 canSeeImage 只是**声明**，
// 实测 22 个标着 true 的模型里只有 10 个真能识图。
//
// 最典型：loomy 的三个模型全标 canSeeImage=true，实际全部拒答
//        （"我是一个纯文本模型，无法查看图片"）。
//
// 所以必须**真的发一张图**，看它能不能完成任务。
//
// 探测图是插件自带的 assets/probe-sheet.jpg：
//   2×2 四格，四色背景 + 中央大字 + 左上时间戳 + 右下编号
//   实测三个可用模型都是 9/9 全对，拒答的模型 0/9。
//
// 判据只在「能不能干这活」，不管准确率——
// 实测小字识别极不稳定（同一水印 60 张里 14 种读法），
// 但那是能力边界问题，不是「能不能用」的问题。
// ---------------------------------------------------------------------------
const PROBE_SHEET = fileURLToPath(new URL('./assets/probe-sheet.jpg', import.meta.url))

const PROBE_PROMPT = '这张图由 4 个画面拼成（2×2，每格左上角有时间戳）。'
  + '请按左上、右上、左下、右下分别描述每格的颜色和文字。'

// 「明确拒答」的措辞。命中任意一条就判 refused。
const PROBE_REFUSAL = [
  '无法查看', '无法读取', '无法解析', '视觉分析被跳过', '纯文本模型',
  '无法获取图片', '没有实际视觉信息', '无法读取或解析', '无法直接解析',
  '无法直接读取', '不支持图片', 'not a multimodal', 'cannot view',
]

// 分格词。命中 2 个以上（或编号 3 段以上）说明真的分开了四格。
const PROBE_SEG_WORDS = ['左上', '右上', '左下', '右下', '第一格', '第二格', '第三格', '第四格']

/**
 * 判一次探测结果。
 *
 * 返回 { verdict, why }，verdict 六选一：
 *   ok / refused / noSegments / empty / error / rateLimited
 */
function judgeProbe(text, errorMsg) {
  const err = String(errorMsg || '')
  if (/限流|额度|quota|rate.?limit|解禁|无可用账号/i.test(err)) {
    return { verdict: 'rateLimited', why: err.slice(0, 100) }
  }
  if (err) return { verdict: 'error', why: err.slice(0, 100) }

  const body = String(text || '')
  if (body.trim().length < 50) return { verdict: 'empty', why: '输出不足 50 字' }
  if (PROBE_REFUSAL.some((w) => body.includes(w))) {
    return { verdict: 'refused', why: '明确说无法查看图片' }
  }

  const segHits = PROBE_SEG_WORDS.filter((w) => body.includes(w))
  const numbered = (body.match(/^\s*[*\-#]*\s*[1-4][.、）)]/gm) || []).length
  if (segHits.length < 2 && numbered < 3) {
    return { verdict: 'noSegments', why: '没能分开描述四格（分格 ' + segHits.length + ' 处）' }
  }
  return { verdict: 'ok', why: '' }
}

// 探测结果缓存文件。
//
// 注意：必须用函数，不能写成模块顶层 const——
// 这段代码在 TOOLBOX_HOME 定义**之前**（探测逻辑插得比较靠前），
// 顶层 const 顺序执行，引用后定义的变量会直接抛
// "Cannot access before initialization"，导致整个插件加载失败。
//
// 这个坑很隐蔽：语法检查过得去，只有真正 import 时才炸。
// 所以那次「加载失败」是被 node 报错发现的，不是被测试发现的。
function probePath() {
  return path.join(TOOLBOX_HOME, 'model-probe.json')
}

function loadProbeCache() {
  try {
    if (!existsSync(probePath())) return { fingerprint: null, results: {} }
    const d = JSON.parse(readFileSync(probePath(), 'utf8'))
    return d && typeof d === 'object' ? d : { fingerprint: null, results: {} }
  } catch {
    return { fingerprint: null, results: {} }
  }
}

function saveProbeCache(cache) {
  try {
    writeFileSync(probePath(), JSON.stringify(cache, null, 2), 'utf8')
  } catch {
    /* 写不了就算了，探测结果不是关键数据 */
  }
}

/** 模型列表的指纹：列表变了，旧探测结果就失效。 */
function probeFingerprint(models) {
  return (models || [])
    .map((m) => (m.provider || '') + '|' + (m.model || ''))
    .sort()
    .join(',')
    .slice(0, 2000)
}

/** 探测一个模型。返回 { verdict, why, ms, chars }。 */
async function probeModel(provider, model, signal) {
  if (!dshLlmAvailable()) {
    return { verdict: 'error', why: '这台 DSH 没有模型服务' }
  }
  if (!existsSync(PROBE_SHEET)) {
    return { verdict: 'error', why: '探测图缺失：assets/probe-sheet.jpg' }
  }

  // 用模块级变量，不能用 ctx（probeModel 在模块作用域，拿不到 ctx）
  const attachments = _attachments
  if (!attachments || typeof attachments.saveImages !== 'function') {
    return { verdict: 'error', why: '拿不到 attachments 服务（插件可能没激活）' }
  }

  let imageBlock
  try {
    const buf = readFileSync(PROBE_SHEET)
    const refs = await attachments.saveImages([{
      data: buf, mediaType: 'image/jpeg', name: 'probe-sheet.jpg',
    }])
    if (!refs || !refs[0]) throw new Error('saveImages 返回空')
    imageBlock = { type: 'image', attachment: refs[0] }
  } catch (e) {
    return { verdict: 'error', why: '读探测图失败：' + String(e && e.message ? e.message : e).slice(0, 80) }
  }

  const started = Date.now()
  const chunks = []
  let errMsg = ''
  try {
    const stream = _dshLlm.stream({
      provider,
      model,
      messages: [{ role: 'user', content: [imageBlock, { type: 'text', text: PROBE_PROMPT }] }],
      maxTokens: 1200,
      temperature: 0.1,
      signal,
    })
    for await (const chunk of stream) {
      if (!chunk) continue
      if (chunk.type === 'text-delta' && chunk.text) chunks.push(String(chunk.text))
      // 关键：某些 adapter 只在 block-end 给完整内容（实测 6 个模型如此）
      if (chunk.type === 'block-end' && chunk.block && chunk.block.type === 'text' && chunk.block.text) {
        chunks.push(String(chunk.block.text))
      }
      if (chunk.type === 'finish' && chunk.reason) {
        if (chunk.reason.kind === 'error') {
          errMsg = String((chunk.reason.failure && chunk.reason.failure.message) || '模型返回错误')
        } else if (chunk.reason.kind === 'aborted') {
          errMsg = '调用被取消'
        }
      }
    }
  } catch (e) {
    errMsg = String(e && e.message ? e.message : e)
  }

  const text = chunks.join('')
  const j = judgeProbe(text, errMsg)
  return {
    verdict: j.verdict,
    why: j.why,
    ms: Date.now() - started,
    chars: text.length,
  }
}

function dshLlmAvailable() {
  return Boolean(_dshLlm && typeof _dshLlm.stream === 'function')
}

/**
 * 带缓存的模型列表（60 秒）。
 *
 * health 路由会被频繁调用，而 listDshModels 要对每个模型
 * 调一次 resolveModelInfo，不能每次重算。
 */
async function cachedDshModels() {
  const now = Date.now()
  if (_dshModelsCache.value && now - _dshModelsCache.at < 60000) {
    return _dshModelsCache.value
  }
  const value = await listDshModels()
  _dshModelsCache = { at: now, value }
  return value
}

/**
 * 枚举 DSH 里已配置的模型。
 *
 * canSeeImage 是关键：画面理解要视觉模型，语义分析只要文字模型。
 * 分开之后，用户配的「纯文字模型」也能用于语义那一半。
 */
async function listDshModels() {
  if (!dshLlmAvailable()) return []
  const out = []
  let providers = []
  try {
    providers = (await _dshLlm.listProviders()) || []
  } catch {
    return []
  }
  for (const p of providers) {
    const providerId = String((p && (p.id || p.provider)) || '')
    if (!providerId) continue
    let models = []
    try {
      models = (await _dshLlm.listModels(providerId)) || []
    } catch {
      continue
    }
    for (const m of models) {
      const modelId = String((m && (m.id || m.name)) || '')
      if (!modelId) continue
      let canSeeImage = null
      let contextWindow = null
      try {
        const info = await _dshLlm.resolveModelInfo(providerId, modelId)
        const mods = (info && info.inputModalities) || []
        canSeeImage = mods.includes('image')
        contextWindow = (info && info.context && info.context.contextWindow) || null
      } catch {
        /* 拿不到元信息也列出来，只是标成不确定 */
      }
      out.push({
        provider: providerId,
        model: modelId,
        name: String((m && m.name) || modelId),
        canSeeImage,
        contextWindow,
      })
    }
  }
  return out
}

/**
 * 模型服务的真实来源（DSH 路由名）。
 *
 * 两个字段不在同一个抽象层，**不许互相回退**：
 *
 *   model.provider    —— 走哪条路：'dsh' | 'ollama' | 'openai'
 *                         'ollama' / 'openai' 是本机或远程的兼容接口，
 *                         **不是 DSH 的路由名**，不能拿去找 DSH 要适配器
 *   model.dshProvider —— 走 'dsh' 这条路时，DSH 运行时里注册的哪个适配器：
 *                         deepseek-account / ollama / qoder / amd / …
 *
 * 曾经这里写成 `dshProvider || provider || 首个已注册路由`，
 * 后果是：用户把 provider 选成 ollama/qoder（本机推理），
 * 代码却拿着这个词去 DSH 注册表里查，查不到再**静默**退回第一个
 * 注册路由（deepseek-account），于是模型分工全乱套。
 * 2026-12-01 实测：provider=ollama 配 glm-5v-turbo 时，
 * 调用报 `no adapter registered for provider "buddy"`，
 * 而 health 全程显示可用——错误只在这个函数被调用时才暴露。
 *
 * 现在：只有 provider 确实是 'dsh' 时才解析 dshProvider；
 * 否则返回空串，由 dshGenerate 明确报「这个后端不走 DSH」。
 * 空 dshProvider 表示「跟随 DSH 当前第一个已注册路由」，
 * 这是 dshProvider 自己该处理的语义，不再牵连别的字段。
 */
async function dshProviderId() {
  const backend = String(cfg('model', 'provider', 'ollama') || 'ollama').trim().toLowerCase()
  if (backend !== 'dsh') return ''
  const configured = String(cfg('model', 'dshProvider', '') || '').trim()
  if (configured) return configured
  if (!dshLlmAvailable()) return ''
  try {
    const providers = (await _dshLlm.listProviders()) || []
    for (const p of providers) {
      const id = String((p && (p.id || p.provider)) || '')
      if (id) return id
    }
  } catch {
    /* 拿不到就当作没配 */
  }
  return ''
}

// DSH 的数据根目录：优先用它自己的 DSH_HOME，回退到 ~/.dsh。
// 写死 homedir()/.dsh 在自定义安装位置（或换了 DSH_HOME）时会指错地方。
const DSH_HOME = process.env.DSH_HOME || path.join(homedir(), '.dsh')
const TOOLBOX_HOME = path.join(DSH_HOME, 'xiyoungtools')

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
    // 语义分析和画面理解的需求不同：
    //   语义分析 → 只要文字能力，便宜的就够
    //   画面理解 → 必须能看图片（inputModalities 含 image）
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

const CONFIG_PATH = process.env.XIYOUNG_CONFIG
  ? path.resolve(process.env.XIYOUNG_CONFIG)
  : path.join(TOOLBOX_HOME, 'config.json')

let configCache = null
let configCacheAt = 0

function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object') return base
  const out = Array.isArray(base) ? base.slice() : Object.assign({}, base)
  for (const key of Object.keys(patch)) {
    const pv = patch[key]
    const bv = out[key]
    if (pv && typeof pv === 'object' && !Array.isArray(pv) && bv && typeof bv === 'object' && !Array.isArray(bv)) {
      out[key] = deepMerge(bv, pv)
    } else {
      out[key] = pv
    }
  }
  return out
}


/** 找出"用户手动设置盖住了预设"的项。
 *
 *  切换预设时，之前手动改过的字段不会跟着变（手动设置优先级更高）。
 *  这在逻辑上对，但用户会以为预设没生效。这里把冲突列出来让他知道。
 */
function findPresetShadowed(presetName, userData) {
  const preset = PRESETS[presetName]
  if (!preset) return []
  const shadowed = []
  const walk = (patch, userPatch, prefix) => {
    for (const key of Object.keys(patch)) {
      const pv = patch[key]
      const uv = userPatch ? userPatch[key] : undefined
      const path = prefix ? prefix + '.' + key : key
      if (pv && typeof pv === 'object' && !Array.isArray(pv)) {
        if (uv && typeof uv === 'object') walk(pv, uv, path)
      } else if (uv !== undefined && uv !== pv) {
        shadowed.push({ path, presetValue: pv, userValue: uv })
      }
    }
  }
  const userPatch = Object.assign({}, userData)
  delete userPatch.preset
  walk(preset.patch, userPatch, '')
  return shadowed
}

/** 从环境变量读覆盖项。XIYOUNG_VIDEO_HEIGHT=720 这种。 */
function envOverrides() {
  const patch = {}
  const env = process.env
  const num = (v) => {
    const n = Number(v)
    return Number.isFinite(n) ? n : undefined
  }
  const bool = (v) => /^(1|true|yes|on)$/i.test(String(v).trim())
  // 逐项映射，命名规则 XIYOUNG_<分组>_<字段>（大写蛇形）
  const map = [
    ['XIYOUNG_MODEL_PROVIDER', 'model', 'provider', String],
    ['XIYOUNG_MODEL_API_KEY', 'model', 'apiKey', String],
    ['XIYOUNG_MODEL_NAME', 'model', 'name', String],
    ['XIYOUNG_MODEL_HOST', 'model', 'host', String],
    ['XIYOUNG_MODEL_NUM_CTX', 'model', 'numCtx', num],
    ['XIYOUNG_MODEL_NUM_PREDICT', 'model', 'numPredict', num],
    ['XIYOUNG_MODEL_TIMEOUT_SEC', 'model', 'timeoutSec', num],
    ['XIYOUNG_MODEL_MAX_CONCURRENCY', 'model', 'maxConcurrency', num],
    ['XIYOUNG_VIDEO_HEIGHT', 'video', 'height', num],
    ['XIYOUNG_VIDEO_SHEET_WIDTH', 'video', 'sheetWidth', num],
    ['XIYOUNG_VIDEO_FRAME_WIDTH', 'video', 'frameWidth', num],
    ['XIYOUNG_VIDEO_FRAMES_PER_SHEET', 'video', 'framesPerSheet', num],
    ['XIYOUNG_VIDEO_MAX_SHEETS', 'video', 'maxSheets', num],
    ['XIYOUNG_VIDEO_CONCURRENCY', 'video', 'concurrency', num],
    ['XIYOUNG_VIDEO_SCENE_THRESHOLD', 'video', 'sceneThreshold', num],
    ['XIYOUNG_DOWNLOAD_ALLOW_DIRECT_URL', 'download', 'allowDirectUrl', bool],
    ['XIYOUNG_AUDIO_CHUNK_SEC', 'audio', 'chunkSec', num],
    ['XIYOUNG_AUDIO_OVERLAP_SEC', 'audio', 'overlapSec', num],
    ['XIYOUNG_AUDIO_VAD_BACKEND', 'audio', 'vadBackend', String],
    ['XIYOUNG_AUDIO_TRANSCRIBE_BACKEND', 'audio', 'transcribeBackend', String],
    ['XIYOUNG_AUDIO_POSTPROCESS', 'audio', 'postprocess', bool],
    ['XIYOUNG_WHISPER_MODEL', 'audio', 'whisperModel', String],
    ['XIYOUNG_AUDIO_F0_MIN', 'audio', 'f0Min', num],
    ['XIYOUNG_AUDIO_F0_MAX', 'audio', 'f0Max', num],
    ['XIYOUNG_AUDIO_LANGUAGE', 'audio', 'language', String],
    ['XIYOUNG_AUDIO_HOP', 'audio', 'hop', num],
    ['XIYOUNG_SPEAKER_DIARIZE_WINDOW', 'speaker', 'diarizeWindow', num],
    ['XIYOUNG_SPEAKER_DIARIZE_BACKEND', 'speaker', 'diarizeBackend', String],
    ['XIYOUNG_SPEAKER_DIARIZE_SPEAKERS', 'speaker', 'diarizeSpeakers', num],
    ['XIYOUNG_SPEAKER_DIARIZE_MIN_SPEAKERS', 'speaker', 'diarizeMinSpeakers', num],
    ['XIYOUNG_SPEAKER_DIARIZE_MAX_SPEAKERS', 'speaker', 'diarizeMaxSpeakers', num],
    ['XIYOUNG_SPEAKER_BACKEND', 'speaker', 'backend', String],
    ['XIYOUNG_SPEAKER_MODEL', 'speaker', 'modelPath', String],
    ['XIYOUNG_CHANGES_MIN_PAUSE_SEC', 'changes', 'minPauseSec', num],
    ['XIYOUNG_CHANGES_LOUDNESS_FLOOR_DB', 'changes', 'loudnessFloorDb', num],
    ['XIYOUNG_CHANGES_LOUDNESS_CEIL_DB', 'changes', 'loudnessCeilDb', num],
    ['XIYOUNG_CHANGES_MIN_GAP_SEC', 'changes', 'minGapSec', num],
    ['XIYOUNG_CHANGES_PITCH_JUMP_SEMITONE', 'changes', 'pitchJumpSemitone', num],
    ['XIYOUNG_CHANGES_REGISTER_MAX_SEMITONE', 'changes', 'registerMaxSemitone', num],
    ['XIYOUNG_LIMITS_MAX_LOG_LINES', 'limits', 'maxLogLines', num],
    ['XIYOUNG_LIMITS_MAX_JOBS', 'limits', 'maxJobs', num],
    ['XIYOUNG_UI_LANGUAGE', 'ui', 'language', String],
  ]
  for (const [envName, group, field, cast] of map) {
    const raw = env[envName]
    if (raw === undefined || raw === '') continue
    const val = cast(raw)
    if (val === undefined) continue
    patch[group] = patch[group] || {}
    patch[group][field] = val
  }
  return patch
}

/** 读配置文件。文件不存在或坏掉都退回空对象，不抛。 */
function readConfigFile() {
  try {
    if (!existsSync(CONFIG_PATH)) return { data: {}, exists: false }
    const raw = readFileSync(CONFIG_PATH, 'utf8')
    const data = JSON.parse(raw)
    return { data: data && typeof data === 'object' ? data : {}, exists: true }
  } catch (err) {
    return { data: {}, exists: false, error: String(err && err.message ? err.message : err) }
  }
}

/** 算出生效配置。带 1 秒缓存，避免每次读盘。 */
function getConfig(force = false) {
  const now = Date.now()
  if (!force && configCache && now - configCacheAt < 1000) return configCache
  const file = readConfigFile()
  // 预设先铺底，用户覆盖放最后
  let cfg = deepMerge(BUILTIN_DEFAULTS, {})
  const presetName = file.data && file.data.preset
  if (presetName && PRESETS[presetName]) {
    cfg = deepMerge(cfg, PRESETS[presetName].patch)
    cfg.preset = presetName
  }
  // 用户配置里除 preset 外的字段都是覆盖
  const userPatch = Object.assign({}, file.data)
  delete userPatch.preset
  cfg = deepMerge(cfg, userPatch)
  // 环境变量最高
  cfg = deepMerge(cfg, envOverrides())
  cfg.__meta = {
    configPath: CONFIG_PATH,
    configExists: file.exists,
    configError: file.error || null,
    preset: presetName || null,
    presetApplied: Boolean(presetName && PRESETS[presetName]),
  }
  configCache = cfg
  configCacheAt = now
  return cfg
}

/** 取某一项配置，带默认兜底。 */
function cfg(group, field, fallback) {
  const c = getConfig()
  const g = c[group]
  if (!g || typeof g !== 'object') return fallback
  const v = g[field]
  return v === undefined || v === null ? fallback : v
}

/** 写配置。只写用户显式设过的值，不把默认值全写进去。 */
function saveConfig(patch) {
  const file = readConfigFile()
  const next = deepMerge(file.data || {}, patch || {})
  mkdirSync(path.dirname(CONFIG_PATH), { recursive: true })
  writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2), 'utf8')
  configCache = null
  configCacheAt = 0
  return next
}

const LEGACY_HOME = path.join(DSH_HOME, 'xiyoung-toolbox')
const WORK_ROOT = process.env.XIYOUNG_WORK_ROOT || path.join(TOOLBOX_HOME, 'runs')

/**
 * 0.2.0 起数据目录从 ~/.dsh/xiyoung-toolbox 改成 ~/.dsh/xiyoungtools。
 * 老用户升级后如果只新建目录，会看不到之前的任务和标注池——所以第一次启动时
 * 把旧目录整个搬过来。只搬一次：新目录已经存在就跳过，不会覆盖新数据。
 */
function migrateLegacyHome() {
  try {
    if (!existsSync(LEGACY_HOME)) return
    if (existsSync(TOOLBOX_HOME)) return
    mkdirSync(path.dirname(TOOLBOX_HOME), { recursive: true })
    renameSync(LEGACY_HOME, TOOLBOX_HOME)
    console.log('dsh-auris-oculi: migrated data from ' + LEGACY_HOME + ' to ' + TOOLBOX_HOME)
  } catch (error) {
    console.warn('dsh-auris-oculi: could not migrate the legacy data directory', error)
  }
}
/**
 * 修正记录里写死的旧路径。
 *
 * 0.2.0 改名时目录从 xiyoung-toolbox 变成 xiyoungtools，但 clip.json / job.json 里
 * 存的绝对路径是当时写下的，搬家后仍然指向旧位置——文件其实在，只是记录说错了。
 * 这里把记录里的旧前缀替换成新前缀，只改文本，不动文件。
 */
function fixLegacyPathsInRecords() {
  if (!existsSync(TOOLBOX_HOME)) return
  if (!LEGACY_HOME || LEGACY_HOME === TOOLBOX_HOME) return
  // JSON 文件里反斜杠是转义过的（\\\\），按原文匹配会一个都匹配不上。
  const oldPrefix = LEGACY_HOME.replace(/\\/g, '\\\\')
  const newPrefix = TOOLBOX_HOME.replace(/\\/g, '\\\\')
  let fixed = 0
  const visit = (dir, depth = 0) => {
    if (depth > 3) return
    let entries = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        visit(full, depth + 1)
        continue
      }
      if (!/^(clip|job)\.json$/.test(entry.name)) continue
      try {
        const raw = readFileSync(full, 'utf8')
        if (!raw.includes(oldPrefix)) continue
        const next = raw.split(oldPrefix).join(newPrefix)
        writeFileSync(full, next, 'utf8')
        fixed += 1
      } catch {
        /* 单个文件失败不影响别的 */
      }
    }
  }
  for (const kind of ['clips', 'prosody', 'runs', 'analyze', 'diarize']) {
    const dir = path.join(TOOLBOX_HOME, kind)
    if (existsSync(dir)) visit(dir)
  }
  if (fixed > 0) {
    console.log('dsh-auris-oculi: fixed legacy paths in ' + fixed + ' record file(s)')
  }
}

const MAX_BODY = 1024 * 1024
// 这几个改成运行时从配置读，不再写死。
// 保留同名包装函数，调用点不用改。
function MAX_LOG() { return cfg('limits', 'maxLogLines', 400) }
function MAX_JOBS() { return cfg('limits', 'maxJobs', 60) }
function SLOW_MODELS() { return new Set(cfg('model', 'slowModels', ['qwen3-vl:4b'])) }
function OLLAMA() { return String(cfg('model', 'host', 'http://127.0.0.1:11434')).replace(/\/+$/, '') }
/** 运行时解析模型名：工具参数 > 配置 > 内置默认。 */
function resolveModel(explicit) {
  if (explicit) return String(explicit)
  return String(cfg('model', 'name', 'qwen3.5:4b'))
}

/**
 * 用 DSH 的模型生成一段文字（2026-11-29）。
 *
 * 只用于文字任务（语义分析）。画面照旧走 Ollama——
 * 把抽帧循环从 Python 搬到 JS 是另一次重构，不能和这件事混在一起。
 *
 * 返回 { ok, text, error, provider, model }
 */
// reasoningEffort 缓存（2026-11-29）。
//
// 为什么要它：实测不同 provider 下的模型对 effort 的要求完全不同——
//   buddy/glm-5v-turbo   efforts=['medium'] 默认 None  → 不传就报「不支持该思考强度」
//   buddy/hy4-preview    efforts=['high']   默认 high  → 强制思考，关不掉
//   trae/qoder 的模型    没有 reasoning 信息           → 传不传都行
//
// 所以不能硬编码一个值，要按模型查。
const _effortCache = new Map()

/**
 * 决定这个模型该传什么 reasoningEffort。
 *
 * 规则：
 *   - 没有 efforts 列表 → 返回 undefined（不传）
 *   - 有多档 → 选**最低**那档（省 token、少思考）
 *   - 只有一档 → 就用它（不传会报错）
 *
 * 返回 undefined 表示不传这个字段。
 */
async function resolveReasoningEffort(provider, model) {
  const key = provider + '|' + model
  if (_effortCache.has(key)) return _effortCache.get(key)

  let result
  try {
    const info = await _dshLlm.resolveModelInfo(provider, model)
    const rea = info && info.reasoning
    const efforts = (rea && rea.efforts) || []
    if (!efforts.length) {
      result = undefined        // 不是推理模型，不传
    } else {
      // 选最低档。efforts 的顺序通常是 强→弱 或 弱→强，不可靠，
      // 所以按 id 的语义排序：disabled < none < minimal < low < medium < high
      const order = ['disabled', 'none', 'minimal', 'low', 'medium', 'high', 'max']
      const sorted = efforts
        .map((e) => String(e && e.id || ''))
        .filter(Boolean)
        .sort((a, b) => {
          const ia = order.indexOf(a.toLowerCase())
          const ib = order.indexOf(b.toLowerCase())
          return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
        })
      result = sorted[0]
    }
  } catch {
    result = undefined          // 查不到就不传
  }
  _effortCache.set(key, result)
  return result
}

async function dshGenerate(prompt, options = {}) {
  if (!dshLlmAvailable()) {
    return { ok: false, error: '这台 DSH 没有模型服务', text: null }
  }
  // 按角色选模型（2026-11-29）。
  //
  // options.role 有两种：
  //   'text'   —— 语义分析这类纯文字任务，用 dshTextModel（没配就用 dshModel）
  //   'vision' —— 画面理解，用 dshVisionModel（没配就用 dshModel）
  //
  // 为什么分：语义分析只要文字能力，便宜的模型就够；
  // 画面必须能看图片。用贵模型做纯文字活不划算。
  const role = String(options.role || 'text')
  const fieldOf = role === 'vision' ? 'dshVisionModel' : 'dshTextModel'
  const byRole = String(cfg('model', fieldOf, '') || '')
  const provider = String(options.provider || (await dshProviderId()) || '')
  const model = String(options.model || byRole || cfg('model', 'dshModel', '') || '')
  // provider 为空有两种可能，别混成一句「还没选模型」（2026-12-01）：
  //   一、用户没配 DSH 路由，该去配置页选；
  //   二、用户把 model.provider 选成了 ollama / openai，
  //       语义分析和画面理解这两件事本来就不走 DSH，本实例上不可用。
  // 第二种情况如果也报「还没选模型」，用户会一直去配置页找，找不到。
  if (!provider || !model) {
    const backend = String(cfg('model', 'provider', 'ollama') || 'ollama').trim()
    if (!provider && backend && backend !== 'dsh') {
      return {
        ok: false,
        error: '当前后端是 ' + backend + '，语义分析和画面理解要走 DSH 模型服务；'
          + '请把「模型后端」切到 DSH 再选一个模型（配置页 → 模型服务）。',
        text: null,
      }
    }
    return {
      ok: false,
      error: role === 'vision'
        ? '还没选「画面理解」用的模型（配置页 → 模型服务）'
        : '还没选「语义分析」用的模型（配置页 → 模型服务）',
      text: null,
    }
  }
  const chunks = []
  // 2026-11-29 重建：这里之前是旧版本，所有改进都丢了。
  //
  // 要处理三件事：
  //   1. reasoning 块的内容不能当正文
  //   2. block-end 只能兜底，不能和 delta 叠加（否则正文重复两遍）
  //   3. 推理模型会先思考再回答，思考也吃 maxTokens
  let blockEndText = ''
  let reasoningChars = 0
  // 按模型能力选 effort：某些 provider 不传就报错
  // （实测 buddy/glm-5v-turbo 只接受 'medium' 且无默认值）
  const effort = await resolveReasoningEffort(provider, model)
  const _effortDebug = { provider, model, effort: effort === undefined ? '(未传)' : effort }
  try {
    const stream = _dshLlm.stream({
      provider,
      model,
      messages: [{ role: 'user', content: [{ type: 'text', text: String(prompt) }] }],
      system: options.system,
      temperature: options.temperature,
      // 默认 4000：推理模型的思考会吃掉可观的一部分，1200 必然不够
      maxTokens: options.maxTokens || 4000,
      reasoningEffort: effort,
      signal: options.signal,
    })
    for await (const chunk of stream) {
      if (!chunk) continue
      if (chunk.type === 'reasoning-delta' && chunk.text) {
        reasoningChars += String(chunk.text).length
      }
      if (chunk.type === 'text-delta' && chunk.text) {
        chunks.push(String(chunk.text))
      }
      if (chunk.type === 'block-end' && chunk.block
          && chunk.block.type === 'text' && chunk.block.text) {
        blockEndText = String(chunk.block.text)
      }
      if (chunk.type === 'finish' && chunk.reason) {
        if (chunk.reason.kind === 'error') {
          return {
            ok: false,
            error: String((chunk.reason.failure && chunk.reason.failure.message) || '模型返回错误'),
            text: chunks.join(''),
            provider,
            model,
          }
        }
        if (chunk.reason.kind === 'aborted') {
          return { ok: false, error: '调用被取消', text: chunks.join(''), provider, model }
        }
      }
    }
    // 优先 delta；一个都没有才用 block-end
    const text = chunks.length ? chunks.join('') : blockEndText
    if (!text.trim()) {
      return {
        ok: false,
        error: (reasoningChars > 0
          ? '模型只输出了思考（' + reasoningChars + ' 字），正文为空。'
            + '换一个不做长思考的模型试试。'
          : '模型没有输出任何内容')
          // 把实际用的参数写进错误里，排查时不用猜
          + '（实际调用：' + provider + '/' + model
          + '，effort=' + (effort === undefined ? '未传' : effort)
          + '，maxTokens=' + (options.maxTokens || 4000) + '）',
        text: '',
        reasoningChars,
        provider,
        model,
        _effortDebug,
      }
    }
    return { ok: true, text, error: null, reasoningChars, provider, model, _effortDebug }
  } catch (error) {
    return {
      ok: false,
      error: String(error && error.message ? error.message : error),
      text: chunks.join(''),
      provider,
      model,
    }
  }
}

/**
 * 语义分析（2026-11-29）。
 *
 * 为什么加：使用者提出「语义的重要性严重被低估」——
 * 我们之前全力做声学测情绪（34.3%，接近随机），
 * 但情绪主要承载在「说了什么」里，那部分一直没算。
 *
 * 严格边界（这条最重要）：
 *   只给「可核对的观察」，不给「这是什么情绪」。
 *
 *   错：「这句听起来很生气」——读的人没法核对
 *   对：「这句有感叹号；音高 24 半音（全段中位 8.2）」——能核对
 *
 * 所以 facts 全是能追回原文或数字的陈述，不含情绪词。
 */
async function analyzeSemantics(segments, options = {}) {
  if (!Array.isArray(segments) || !segments.length) {
    return { ok: false, error: '没有分句，无法做语义分析', sentences: [] }
  }
  if (!dshLlmAvailable()) {
    return {
      ok: false,
      error: '这台 DSH 没有模型服务（语义分析需要文字模型）',
      sentences: [],
    }
  }

  // 只取有文字的句子，并限制条数（长视频会很多句）
  const maxSentences = Math.max(1, Math.min(60, Number(options.maxSentences) || 24))
  const usable = segments
    .filter((s) => s && String(s.text || '').trim())
    .slice(0, maxSentences)
  if (!usable.length) {
    return { ok: false, error: '分句里没有文字', sentences: [] }
  }

  const numbered = usable
    .map((s, i) => String(i + 1) + '. ' + String(s.text).trim())
    .join('\n')

  // 极简 prompt（2026-11-29 定稿）。
  //
  // 为什么极简：实测同一份句子，完整 prompt（含 8 条格式说明 + 禁止段）
  // 会让推理模型疯狂思考——
  //   qoder/auto      完整 36717 字思考 / 极简 1609 字
  //   deepseek-flash  完整 20896 字 / 正文空 → 极简 正常
  //   hy4-preview     完整  8916 字 / 正文空 → 极简 正常
  //
  // 而且极简版输出质量更好：它会引用原文片段，正是我们要的证据。
  //   1|口语化；强调提醒"你是不知道啊"；重复结构"这里十几块，那里要十几块"
  //
  // 所以「说明写得越细越好」是错的——对这个任务是越简短越好。
  const prompt = '逐句标出语言特征，格式：序号|特征。没有就写「—」。\n\n' + numbered

    // maxTokens：自检实测 4000 才能出正文（buddy/glm-5v-turbo 是推理模型，
    // 思考就吃掉几千 token）。原来的 Math.min(1500, 40*句数+200) 在 5 句时
    // 只给 400，连思考都不够，正文必然为空——这就是 facts 全空的真正原因。
    // 每句正文约 100 token，思考留 3000，上限 8000。
    const budget = Math.max(4000, Math.min(8000, 100 * usable.length + 3000))
    const result = await dshGenerate(prompt, {
      // 语义分析是纯文字任务，用 dshTextModel（没配就退回 dshModel）
      role: 'text',
      temperature: 0.1,
      maxTokens: budget,
      signal: options.signal,
    })
  if (!result.ok) {
    return { ok: false, error: result.error, sentences: [] }
  }

  // 解析「序号|事实」
  const factsByIdx = new Map()
  for (const line of String(result.text || '').split(/\r?\n/)) {
    const m = line.match(/^\s*(\d+)\s*[|｜]\s*(.*)$/)
    if (!m) continue
    const idx = Number(m[1]) - 1
    const body = String(m[2] || '').trim()
    if (idx < 0 || idx >= usable.length) continue
    if (!body || /^没有|^无|none/i.test(body)) {
      factsByIdx.set(idx, [])
      continue
    }
    factsByIdx.set(idx, body.split(/[;；,，]/).map((x) => x.trim()).filter(Boolean).slice(0, 2))
  }

  return {
    ok: true,
    error: null,
    provider: result.provider,
    model: result.model,
    sentences: usable.map((s, i) => ({
      start: s.start,
      end: s.end,
      text: s.text,
      facts: factsByIdx.get(i) || [],
    })),
    note: '这些是句子层面的事实标注，不是情绪判断。情绪由读的人根据原话判断。',
  }
}

/** @type {Map<string, any>} */
const jobs = new Map()

function detectPython() {
  const candidates = [
    process.env.XIYOUNG_PYTHON,
    path.join(DSH_HOME, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'),
    path.join(DSH_HOME, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'bin', 'python3'),
    process.platform === 'win32' ? 'python.exe' : 'python3',
    'python'
  ].filter(Boolean)

  // 逐个解析成真实可执行路径，再按「能不能 import librosa」排序。
  // 光看存在不够：PATH 里的系统 Python 往往没装 librosa，
  // 直接选它会等到跑韵律分析时才崩，错误还很难懂。
  const resolved = []
  for (const candidate of candidates) {
    const full = candidate.includes('/') || candidate.includes('\\')
      ? (existsSync(candidate) ? candidate : null)
      : findCommand(candidate)
    if (full && !resolved.includes(full)) resolved.push(full)
  }
  for (const full of resolved) {
    if (pythonHasLibrosa(full)) return full
  }
  // 一个都没装 librosa 的话，仍返回第一个能跑的（视频分析只要有 Pillow 就够）
  if (resolved.length) return resolved[0]
  return process.platform === 'win32' ? 'python.exe' : 'python3'
}

/** 这个解释器能不能 import librosa。同步探测一次，结果缓存。 */
const librosaCache = new Map()
function pythonHasLibrosa(pythonPath) {
  if (librosaCache.has(pythonPath)) return librosaCache.get(pythonPath)
  let ok = false
  try {
    const res = spawnSync(pythonPath, ['-c', 'import librosa'], {
      timeout: 15000,
      windowsHide: true,
      stdio: 'ignore'
    })
    ok = res.status === 0
  } catch {
    ok = false
  }
  librosaCache.set(pythonPath, ok)
  return ok
}

/** 这个解释器能不能 import resemblyzer。同步探测一次，结果缓存。 */
let resemblyzerProbe = null
function probeResemblyzer() {
  if (resemblyzerProbe !== null) return resemblyzerProbe
  try {
    const res = spawnSync(PYTHON, ['-c', 'import resemblyzer'], { timeout: 15000, windowsHide: true, stdio: 'ignore', env: pythonEnv() })
    resemblyzerProbe = res.status === 0
  } catch {
    resemblyzerProbe = false
  }
  return resemblyzerProbe
}

function findCommand(name, extraDirs = []) {
  const names = process.platform === 'win32'
    ? [name + '.exe', name + '.cmd', name + '.bat', name]
    : [name]
  const dirs = String(process.env.PATH || '')
    .split(path.delimiter)
    .filter(Boolean)
    .concat(extraDirs)
  for (const dir of dirs) {
    for (const candidate of names) {
      const full = path.join(dir, candidate)
      if (existsSync(full)) return full
    }
  }
  return null
}

function findYtDlp() {
  const fromPath = findCommand('yt-dlp')
  if (fromPath) return fromPath
  // Windows 的 pip 用户安装位置；别的平台 pip 一般已经在 PATH 里了
  if (process.platform !== 'win32') return null
  const bases = [
    path.join(homedir(), 'AppData', 'Roaming', 'Python'),
    path.join(DSH_HOME, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'Scripts')
  ]
  for (const base of bases) {
    try {
      if (!existsSync(base)) continue
      // 前者是「Python3XX/Scripts/」，后者本身就是 Scripts 目录
      const direct = path.join(base, 'yt-dlp.exe')
      if (existsSync(direct)) return direct
      for (const entry of readdirSync(base)) {
        const candidate = path.join(base, entry, 'Scripts', 'yt-dlp.exe')
        if (existsSync(candidate)) return candidate
      }
    } catch {
      /* 这个位置没有 */
    }
  }
  return null
}

const PYTHON = detectPython()
const FFMPEG = findCommand('ffmpeg', [path.join(process.env.ProgramData || 'C:\\ProgramData', 'chocolatey', 'bin')])
const YTDLP = findYtDlp()

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  })
  res.end(body)
}

/** 请求体不合法时抛这个，路由据此回 400 而不是 500。 */
class BadRequestError extends Error {
  constructor(message) {
    super(message)
    this.name = 'BadRequestError'
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new BadRequestError('请求体过大（上限 1MB）'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim()
        resolve(text ? JSON.parse(text) : {})
      } catch {
        reject(new BadRequestError('请求体不是有效 JSON'))
      }
    })
    req.on('error', reject)
  })
}

function originOK(req) {
  const origin = req.headers.origin
  if (!origin) return true
  try {
    const host = new URL(origin).hostname
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1'
  } catch {
    return false
  }
}

function contentTypeOK(req) {
  return String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')
}

function normalizeInput(raw) {
  const text = String(raw || '').trim()
  if (/^BV[0-9A-Za-z]+$/.test(text)) return 'https://www.bilibili.com/video/' + text
  try {
    const url = new URL(text)
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.toString()
  } catch {
    /* not a URL */
  }
  return null
}

function isAllowedHost(url) {
  try {
    const host = new URL(url).hostname.toLowerCase()
    return host === 'bilibili.com' || host.endsWith('.bilibili.com') || host === 'b23.tv' || host.endsWith('.b23.tv')
  } catch {
    return false
  }
}

/**
 * 下载前校验来源主机（2026-12-10 安全加固）。
 *
 * 风险：之前 isAllowedHost() 写了但从未被调用，任何 http/https 直链
 *   都会进 yt-dlp 拉取——包括内网地址，形成任意地址下载面。
 *
 * 策略：B 站域名（bilibili.com / b23.tv）始终放行；其它 http/https 直链
 *   默认拒绝，需显式开开关（download.allowDirectUrl / 工具参数 allowDirectUrl）才放行。
 *   本地路径不涉及下载，直接放行。
 *
 * 不通过时抛错，报错里写清解决方式，避免用户拿到一个看不懂的失败。
 */
function assertDownloadHostAllowed(source, allowDirect) {
  const parsed = normalizeSource(source)
  if (!parsed || parsed.kind !== 'url') return   // 本地路径 / 无法识别：不涉及下载
  if (isAllowedHost(parsed.url)) return
  const allowed = allowDirect === true || cfg('download', 'allowDirectUrl', false) === true
  if (allowed) return
  throw new Error(
    '下载白名单：仅允许 bilibili.com / b23.tv 的链接，该链接的主机不在其中。' +
    '确需下载其它直链，请传 allowDirectUrl:true（或在配置里把 download.allowDirectUrl 设为 true）。'
  )
}

function stageOf(line) {
  if (line.startsWith('[meta]')) return '读取视频信息'
  if (line.startsWith('[plan]')) return '规划抽帧'
  if (line.startsWith('[download]')) return '下载视频'
  if (line.startsWith('[frames]')) return '抽帧'
  if (line.startsWith('[sheets]')) return '拼图'
  if (line.startsWith('[vision]')) return '逐张识别'
  if (line.startsWith('[report]')) return '生成报告'
  if (line.startsWith('[summary]')) return '生成摘要'
  if (line.startsWith('[toolbox]')) return '准备中'
  return null
}


/** 读任务日志的最后几行，用来把真原因带进失败回执。 */
function tailLog(dir, lines = 3) {
  try {
    const p = path.join(dir, 'job.log')
    if (!existsSync(p)) return ''
    const all = readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean)
    return all.slice(-lines).join(' | ').slice(0, 400)
  } catch {
    return ''
  }
}

/** 从日志里挑出最像"真原因"的那一行。 */
function pickErrorLine(dir) {
  try {
    const p = path.join(dir, 'job.log')
    if (!existsSync(p)) return ''
    const all = readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean)
    // 优先找常见的错误特征
    const patterns = [
      /Error opening input/i,
      /Requested format is not available/i,
      /No such file/i,
      /Traceback/,
      /error:/i,
      /失败/,
      /ERROR/,
    ]
    for (let i = all.length - 1; i >= 0; i--) {
      const line = all[i]
      if (patterns.some((re) => re.test(line))) return line.slice(0, 300)
    }
    return all.length ? all[all.length - 1].slice(0, 300) : ''
  } catch {
    return ''
  }
}

/**
 * 统一日志泵：所有任务家族共用。
 *
 * 以前 8 个 append*Log 各自抄了一遍"剥 ANSI → 按行切 → 截断 → 写 stream"，
 * 差别只在 stage 解析。抄出来的问题很实在：改一处忘七处，0.10.2 修清理规则时
 * 就栽在这上面。这里把共通部分收进来，各家族只传自己的 onLine。
 *
 * @param {object} job           任务对象（需要有 log 数组，可选 logStream）
 * @param {string|Buffer} chunk  子进程输出
 * @param {object} [opts]
 * @param {(line:string)=>void} [opts.onLine]  每行的额外解析
 * @param {number} [opts.maxLines]             保留多少行，默认取配置
 */
function pumpLog(job, chunk, opts = {}) {
  const maxLines = Number(opts.maxLines) > 0 ? Number(opts.maxLines) : MAX_LOG()
  // eslint-disable-next-line no-control-regex
  const clean = String(chunk).replace(/\x1b\[[0-9;]*m/g, '').replace(/\r/g, '')
  for (const line of clean.split('\n')) {
    const text = line.replace(/\s+$/, '')
    if (!text) continue
    if (!Array.isArray(job.log)) job.log = []
    job.log.push(text)
    while (job.log.length > maxLines) job.log.shift()
    if (job.logStream) {
      try {
        job.logStream.write(text + '\n')
      } catch {
        /* 日志文件是尽力而为 */
      }
    }
    if (opts.onLine) {
      try {
        opts.onLine(text)
      } catch {
        /* 单行解析失败不该影响整条日志 */
      }
    }
  }
}

function appendLog(job, chunk) {
  pumpLog(job, chunk, {
    onLine(text) {
      const stage = stageOf(text)
      if (stage) job.stage = stage

      const sheets = text.match(/\[sheets\]\s*共\s*(\d+)\s*张/)
      if (sheets) job.total = Number(sheets[1])

      const vision = text.match(/\[vision\]\s*(\S+\.jpg).*?ok=(True|False).*?items=(\d+)/)
      if (vision) {
        const file = vision[1]
        if (!job.seen.has(file)) {
          job.seen.add(file)
          if (vision[2] === 'True') job.done += 1
          // 记录每张实际耗时，用来估剩时间
          const elapsed = text.match(/\s([\d.]+)s$/m)
          if (elapsed) {
            job.sheetTimes = job.sheetTimes || []
            job.sheetTimes.push(Number(elapsed[1]))
            if (job.sheetTimes.length > 12) job.sheetTimes.shift()
          }
        }
      }
      // 当前正在分析哪张：出现 [vision] xxx 但还没出 ok= 时
      const started = text.match(/^\[vision\]\s*(\S+\.jpg)(?!.*ok=)/)
      if (started) job.currentSheet = started[1]
      if (vision) job.currentSheet = null
    },
  })
}

/** 估剩余秒数。样本不足或没有总数时返回 null，不猜。
 *
 *  用已完成的平均耗时 × 剩余张数。因为单张耗时抖动很大
 *  （实测 45–84 秒），这个数只能当"还要等几分钟"的量级参考。
 */
function estimateEta(job) {
  const times = job.sheetTimes || []
  const total = job.total
  if (!times.length || !total || job.status !== 'running') return null
  const avg = times.reduce((a, b) => a + b, 0) / times.length
  // 正在处理的那张算半张
  const remaining = Math.max(0, total - job.done - (job.currentSheet ? 0.5 : 0))
  return Math.round(avg * remaining)
}

function publicJob(job) {
  return {
    id: job.id,
    url: job.url,
    model: job.model || null,
    status: job.status,
    stage: job.stage || null,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    endedAt: job.endedAt,
    error: job.error || null,
    progress: {
      done: job.done,
      total: job.total,
      currentSheet: job.currentSheet || null,
      // 剩余时间估算：用已完成的平均耗时 × 剩余张数。
      // 实测这台机器单张 45–84 秒（极差 1.9 倍），所以估算只能当量级参考。
      etaSeconds: estimateEta(job)
    },
    result: job.result || null,
    log: job.log.slice(-160)
  }
}

/** 把某个任务表压到 MAX_JOBS() 以内：先删最老的已结束任务。 */
function pruneMap(map) {
  while (map.size > MAX_JOBS()) {
    const finished = [...map.values()]
      .filter((job) => job.status !== 'running' && job.status !== 'queued')
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
    if (finished.length === 0) return
    map.delete(finished[0].id)
  }
}

function pruneJobs() {
  pruneMap(jobs)
}

function buildJobResult(job) {
  const outDir = job.outDir
  const analysisPath = path.join(outDir, 'analysis.json')
  let analysis = []
  try {
    if (existsSync(analysisPath)) analysis = JSON.parse(readFileSync(analysisPath, 'utf8'))
  } catch {
    analysis = []
  }
  const analyzed = Array.isArray(analysis) ? analysis.filter((entry) => entry && entry.ok).length : 0
  const total = Array.isArray(analysis) ? analysis.length : 0

  // 2026-11-27 补丁（社区贡献）：扁平清单（时间 → 场景/动作/文字），给 agent 直接消费。
  // python 那边新版本会写 entries.json；旧版本的 run 目录没有，就从 analysis.json 现推。
  const entriesPath = path.join(outDir, 'entries.json')
  let entries = []
  try {
    if (existsSync(entriesPath)) {
      const raw = JSON.parse(readFileSync(entriesPath, 'utf8'))
      if (Array.isArray(raw)) entries = raw
    }
  } catch {
    entries = []
  }
  if (!entries.length && Array.isArray(analysis)) {
    for (const sheet of analysis) {
      if (!sheet || !sheet.ok) continue
      for (const it of sheet.items || []) {
        const text = String(it?.text ?? '').trim()
        entries.push({
          time: String(it?.time ?? ''),
          sheet: sheet.sheet,
          range: sheet.range,
          scene: String(it?.scene ?? '').trim(),
          characters: String(it?.characters ?? '').trim(),
          action: String(it?.action ?? '').trim(),
          text: ['', '无', '没有', 'None', 'none', 'null'].includes(text) ? '' : text
        })
      }
    }
  }

  const sheetsDir = path.join(outDir, 'sheets')
  let sheetFiles = []
  try {
    if (existsSync(sheetsDir)) sheetFiles = readdirSync(sheetsDir).filter((file) => file.endsWith('.jpg')).sort()
  } catch {
    sheetFiles = []
  }

  return {
    outDir,
    reportPath: path.join(outDir, 'report.md'),
    summaryPath: path.join(outDir, 'summary.md'),
    analysisPath,
    entriesPath,
    entries,
    entriesTotal: entries.length,
    sheets: sheetFiles.length,
    analyzed,
    total,
    sheetFiles
  }
}

function writeJobMeta(job) {
  try {
    writeFileSync(path.join(job.outDir, 'job.json'), JSON.stringify({
      id: job.id,
      url: job.url,
      model: job.model || null,
      summary: job.summary !== false,
      status: job.status,
      stage: job.stage || null,
      createdAt: job.createdAt,
      startedAt: job.startedAt || null,
      endedAt: job.endedAt || null,
      error: job.error || null,
      result: job.result || null
    }, null, 2), 'utf8')
  } catch {
    /* metadata is best effort */
  }
}

function finalize(job, code) {
  if (job.finalized) return
  job.finalized = true
  job.endedAt = Date.now()
  job.exitCode = code
  job.result = buildJobResult(job)

  if (code === 0 && existsSync(job.result.reportPath)) {
    job.status = 'done'
    job.stage = '已完成'
  } else {
    job.status = 'error'
    job.stage = '失败'
    if (!job.error && job.result.total > 0 && job.result.analyzed === 0) {
      job.error = '视觉模型“' + (job.model || '') + '”没有返回可用结果；请改用 qwen3.5:4b 重试'
    } else if (!job.error && job.model === 'qwen3-vl:4b') {
      job.error = 'qwen3-vl:4b 运行失败（可能内存不足或返回空内容）；请改用 qwen3.5:4b'
    }
    if (!job.error) {
      const reason = pickErrorLine(job.outDir)
      const tail = tailLog(job.outDir, 2)
      job.error = (existsSync(job.result.reportPath)
        ? '分析进程退出码 ' + code
        : '分析进程退出码 ' + code + '（没有生成 report.md）')
        + (reason ? '\n原因：' + reason : '')
        + (tail && tail !== reason ? '\n日志末尾：' + tail : '')
    }
    appendLog(job, '[toolbox] ' + job.error)
  }

  if (job.logStream) {
    try {
      job.logStream.end()
    } catch {
      /* already closed */
    }
    job.logStream = null
  }
  writeJobMeta(job)
}

/** 把 "90" / "1:30" / "0:01:30" 转成秒数。看不懂返回 null。
 *  这是 python 侧 parse_time 的 JS 镜像，只用于路由层的浅校验——
 *  真正的解析和边界检查在 video_watch.py 里，那边才对视频时长有认知。
 */
function timeToSeconds(value) {
  if (value === null || value === undefined || String(value).trim() === '') return null
  const parts = String(value).trim().split(':')
  const nums = parts.map((p) => Number(p))
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null
  if (nums.length === 1) return nums[0]
  if (nums.length === 2) return nums[0] * 60 + nums[1]
  if (nums.length === 3) return nums[0] * 3600 + nums[1] * 60 + nums[2]
  return null
}

/** 把生效配置注入成环境变量，供 python 子进程读。
 *
 *  python 侧不直接读 config.json——路径传递、编码、竞态都麻烦。
 *  统一由 Host 读好配置，用环境变量下发，python 只认环境变量。
 */
/**
 * 把"单次调用"的模型参数翻译成环境变量覆盖。
 *
 * 为什么走环境变量而不是 CLI：模型参数是所有 python 脚本共享的（video_watch.py
 * 和 prosody.py 都读 XIYOUNG_MODEL_*），但它们的 CLI 参数各叫各的名字。
 * 走 pythonEnv(extra) 这一层，一处生效、所有脚本受益，也不用给每个脚本都加 CLI 参数。
 */
function modelEnvOverrides(options = {}) {
  const extra = {}
  const numCtx = Number(options.numCtx)
  if (Number.isFinite(numCtx) && numCtx > 0) extra.XIYOUNG_MODEL_NUM_CTX = String(numCtx)
  const numPredict = Number(options.numPredict)
  if (Number.isFinite(numPredict) && numPredict > 0) extra.XIYOUNG_MODEL_NUM_PREDICT = String(numPredict)
  const timeoutSec = Number(options.timeoutSec)
  if (Number.isFinite(timeoutSec) && timeoutSec > 0) extra.XIYOUNG_MODEL_TIMEOUT_SEC = String(timeoutSec)
  if (options.modelHost) extra.XIYOUNG_MODEL_HOST = String(options.modelHost)
  return extra
}

/**
 * 把单次调用的 changes 阈值翻译成环境变量覆盖。
 * 和 modelEnvOverrides 同样的道理：prosody.py 读的是 XIYOUNG_CHANGES_*，
 * 给它加 6 个 CLI 参数不值当，走环境变量一层就够。
 */
function changesEnvOverrides(options = {}) {
  const extra = {}
  const map = [
    ['minPauseSec', 'XIYOUNG_CHANGES_MIN_PAUSE_SEC'],
    ['loudnessFloorDb', 'XIYOUNG_CHANGES_LOUDNESS_FLOOR_DB'],
    ['loudnessCeilDb', 'XIYOUNG_CHANGES_LOUDNESS_CEIL_DB'],
    ['minGapSec', 'XIYOUNG_CHANGES_MIN_GAP_SEC'],
    ['pitchJumpSemitone', 'XIYOUNG_CHANGES_PITCH_JUMP_SEMITONE'],
    ['registerMaxSemitone', 'XIYOUNG_CHANGES_REGISTER_MAX_SEMITONE'],
  ]
  for (const [key, envName] of map) {
    const raw = options[key]
    // P2 规范化会把未传的数字参数变成 null；Number(null)=0 会把默认阈值误覆盖成 0。
    // 只有真正给了值才发环境覆盖，让 python 侧继续使用配置默认。
    if (raw === undefined || raw === null || raw === '') continue
    const v = Number(raw)
    if (Number.isFinite(v) && v >= 0) extra[envName] = String(v)
  }
  return extra
}

/**
 * 子进程环境白名单（2026-12-10 安全加固）。
 *
 * 之前 pythonEnv() 用 Object.assign({}, process.env, …) 全量继承宿主环境：
 * 宿主里若带 API key 等敏感变量，会原样进入 Python 子进程及其依赖。
 * 现在只放「Python 运行必需项」+「插件自己的 XIYOUNG_* 命名空间」。
 *
 * 每一项的取舍：
 *   PATH                 ffmpeg / yt-dlp / python 自身靠它定位
 *   TEMP / TMP / TMPDIR  Python tempfile 的临时目录
 *   HOME / USERPROFILE   os.path.expanduser('~')，模型缓存落点
 *   APPDATA / LOCALAPPDATA  Windows 上 pip --user / 模型缓存的常见位置
 *   DSH_HOME             插件自己的数据目录（闸门锁、缓存），video_watch.py 会读
 *   SYSTEMROOT / WINDIR / COMSPEC  Windows 运行时基础
 *   PYTHONHOME / PYTHONPATH  自定义/独立 Python 运行时的定位
 *   PYTHONIOENCODING / PYTHONUNBUFFERED  由插件显式设置，保证子进程输出是 utf-8
 */
const PYTHON_ENV_WHITELIST = [
  'PATH', 'TEMP', 'TMP', 'TMPDIR',
  'HOME', 'USERPROFILE',
  'APPDATA', 'LOCALAPPDATA',
  'DSH_HOME',
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'NUMBER_OF_PROCESSORS',
  'PYTHONHOME', 'PYTHONPATH',
]

/**
 * 子进程环境：白名单 + 插件命名空间 + 配置派生值。
 *
 * 合并顺序（后覆盖前）：
 *   1. 白名单里的系统/运行时项（只取宿主实际存在的）
 *   2. 宿主里所有 XIYOUNG_*（用户在环境里设的插件变量也透传，
 *      比如 XIYOUNG_FFMPEG / XIYOUNG_YTDLP / XIYOUNG_SENSEVOICE_DIR 不在配置里）
 *   3. 由生效配置派生的 XIYOUNG_*（config 是生效值，覆盖同名透传项）
 *   4. extra（单次调用的覆盖，如 modelEnvOverrides / changesEnvOverrides）
 */
function pythonEnv(extra = {}) {
  const c = getConfig()
  const env = {}
  // 1) 系统/运行时必需项
  for (const key of PYTHON_ENV_WHITELIST) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  // 2) 插件命名空间透传
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('XIYOUNG_')) env[key] = process.env[key]
  }
  // 3) 配置派生
  Object.assign(env, {
    PYTHONIOENCODING: 'utf-8',
    PYTHONUNBUFFERED: '1',
    // 2026-12-02：把 ffmpeg 所在目录加进子进程 PATH。
    //
    // 为什么：yt-dlp 分片下载（DASH）需要 ffmpeg 在 PATH 上。
    // 之前只有插件自己用绝对路径调 ffmpeg，子进程里没有，
    // 于是 yt-dlp 报 "ffmpeg is not installed"，退回整条下载并写出
    // video.f30080.mp4（不是 video.mp4），预下载检查就判「下载失败」。
    PATH: FFMPEG
      ? path.dirname(FFMPEG) + path.delimiter + (process.env.PATH || '')
      : (process.env.PATH || ''),
    // 模型
    XIYOUNG_MODEL_PROVIDER: String(c.model.provider || 'ollama'),
    XIYOUNG_MODEL_API_KEY: String(c.model.apiKey || ''),
    XIYOUNG_MODEL_NAME: String(c.model.name || 'qwen3.5:4b'),
    XIYOUNG_MODEL_HOST: String(c.model.host || ''),
    XIYOUNG_MODEL_NUM_CTX: String(c.model.numCtx || 8192),
    XIYOUNG_MODEL_NUM_PREDICT: String(c.model.numPredict || 600),
    XIYOUNG_MODEL_TIMEOUT_SEC: String(c.model.timeoutSec || 600),
    XIYOUNG_MODEL_MAX_CONCURRENCY: String(c.model.maxConcurrency ?? 1),
    // 视频：这一组之前漏了，导致 config 里的 video.* 对页面上发起的分析完全无效，
    // video_watch.py 只能回落到它自己的默认值（480 / 12 / 800）。
    XIYOUNG_VIDEO_HEIGHT: String(c.video.height || 480),
    XIYOUNG_VIDEO_SHEET_WIDTH: String(c.video.sheetWidth || 800),
    XIYOUNG_VIDEO_FRAME_WIDTH: String(c.video.frameWidth || 800),
    XIYOUNG_VIDEO_FRAMES_PER_SHEET: String(c.video.framesPerSheet || 4),
    XIYOUNG_VIDEO_MAX_SHEETS: String(c.video.maxSheets || 48),
    XIYOUNG_VIDEO_CONCURRENCY: String(c.video.concurrency || 1),
    // 抽帧密度控制（0.12.0）：原来只有 interval 一个旋钮，且 python 侧把它夹在 >=1 秒，
    // 短视频怎么调都是 1 秒/帧。现在这三个一起决定"看多细"。
    XIYOUNG_VIDEO_MIN_INTERVAL: String(c.video.minInterval ?? 1.0),
    XIYOUNG_VIDEO_DENSITY: String(c.video.density || 'budget'),
    XIYOUNG_VIDEO_SCENE_THRESHOLD: String(c.video.sceneThreshold ?? 0.3),
    XIYOUNG_VIDEO_PER_ROW: String(c.video.perRow || 2),
    // 音频
    XIYOUNG_AUDIO_CHUNK_SEC: String(c.audio.chunkSec || 8),
    XIYOUNG_AUDIO_VAD_BACKEND: String(c.audio.vadBackend || 'auto'),
    XIYOUNG_AUDIO_TRANSCRIBE_BACKEND: String(c.audio.transcribeBackend || 'auto'),
    XIYOUNG_AUDIO_POSTPROCESS: String(c.audio.postprocess ?? true),
    XIYOUNG_WHISPER_MODEL: String(c.audio.whisperModel || 'medium'),
    // 2026-12-06：Whisper 词级时间戳。默认开——实测能修「整秒占位时间戳」
    // （27/27 段整秒 → 1/28），最长段 21s → 7.96s。代价是 +64% 耗时。
    // 不暴露到配置页：这是草稿级参数，关掉只为极端性能场景。
    XIYOUNG_WHISPER_WORD_TIMESTAMPS: String(c.audio.whisperWordTimestamps ?? '1'),
    XIYOUNG_SKIP_TRANSCRIBE_ON_SILENCE: String(c.audio.skipTranscribeOnSilence ?? '1'),
    XIYOUNG_AUDIO_OVERLAP_SEC: String(c.audio.overlapSec || 0.5),
    XIYOUNG_AUDIO_F0_MIN: String(c.audio.f0Min || 75),
    XIYOUNG_AUDIO_F0_MAX: String(c.audio.f0Max || 400),
    XIYOUNG_AUDIO_LANGUAGE: String(c.audio.language || 'zh'),
    XIYOUNG_AUDIO_HOP: String(c.audio.hop || 0.01),
    // 说话人
    XIYOUNG_SPEAKER_DIARIZE_WINDOW: String(c.speaker.diarizeWindow || 2.0),
    XIYOUNG_SPEAKER_DIARIZE_BACKEND: String(c.speaker.diarizeBackend || 'resemblyzer'),
    XIYOUNG_SPEAKER_DIARIZE_SPEAKERS: String(c.speaker.diarizeSpeakers || 0),
    XIYOUNG_SPEAKER_DIARIZE_MIN_SPEAKERS: String(c.speaker.diarizeMinSpeakers || 0),
    XIYOUNG_SPEAKER_DIARIZE_MAX_SPEAKERS: String(c.speaker.diarizeMaxSpeakers || 0),
    XIYOUNG_SPEAKER_BACKEND: String(c.speaker.backend || 'auto'),
    XIYOUNG_SPEAKER_MODEL: String(c.speaker.modelPath || ''),
    // 变化点
    XIYOUNG_CHANGES_MIN_PAUSE_SEC: String(c.changes.minPauseSec || 0.4),
    XIYOUNG_CHANGES_LOUDNESS_FLOOR_DB: String(c.changes.loudnessFloorDb || 12),
    XIYOUNG_CHANGES_LOUDNESS_CEIL_DB: String(c.changes.loudnessCeilDb || 25),
    // 之前写成了 MINGAP（少一个下划线），prosody.py 读的是 MIN_GAP_SEC，于是这个配置项一直失效
    XIYOUNG_CHANGES_MIN_GAP_SEC: String(c.changes.minGapSec ?? 0.35),
    // 这两项以前是完全没人读的死键，现在 python 侧接了 cfg_num
    XIYOUNG_CHANGES_PITCH_JUMP_SEMITONE: String(c.changes.pitchJumpSemitone || 6.0),
    XIYOUNG_CHANGES_REGISTER_MAX_SEMITONE: String(c.changes.registerMaxSemitone || 12.0),
  })
  // 4) 单次调用覆盖
  return Object.assign(env, extra)
}

function startJob(input, options) {
  const id = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14) + '-' + randomUUID().slice(0, 8)
  const outDir = path.join(WORK_ROOT, id)
  mkdirSync(outDir, { recursive: true })

  const model = String(resolveModel(options.model))
  const logPath = path.join(outDir, 'job.log')
  let logStream = null
  try {
    logStream = createWriteStream(logPath, { flags: 'a' })
    logStream.on('error', () => {})
  } catch {
    logStream = null
  }

  const job = {
    id,
    url: input,
    model,
    summary: options.summary !== false,
    start: options.start !== undefined ? String(options.start) : null,
    end: options.end !== undefined ? String(options.end) : null,
    duration: options.duration !== undefined ? String(options.duration) : null,
    // maxSheets 被 maxSheetsHardCap 夹住时记下来，回执里说明（之前是静默的）
    maxSheetsCapped: options.maxSheetsCapped === true,
    wantSheets: Number(options.wantSheets) || null,
    effectiveMaxSheets: Number(options.effectiveMaxSheets) || null,
    outDir,
    status: 'queued',
    stage: '准备中',
    createdAt: Date.now(),
    startedAt: null,
    endedAt: null,
    error: null,
    code: null,
    log: [],
    done: 0,
    total: null,
    seen: new Set(),
    result: null,
    finalized: false,
    logStream
  }
  jobs.set(id, job)
  pruneJobs()
  writeJobMeta(job)

  const args = [SCRIPT, input, '--outdir', outDir, '--model', model]
  if (job.summary) args.push('--summary')
  const interval = Number(options.interval)
  if (Number.isFinite(interval) && interval > 0) args.push('--interval', String(interval))
  const maxSheets = Number(options.maxSheets)
  if (Number.isFinite(maxSheets) && maxSheets > 0) args.push('--max-sheets', String(maxSheets))
  const minInterval = Number(options.minInterval)
  if (Number.isFinite(minInterval) && minInterval > 0) args.push('--min-interval', String(minInterval))
  if (options.density) args.push('--density', String(options.density))
  if (options.sceneThreshold !== undefined && options.sceneThreshold !== null) {
    args.push('--scene-threshold', String(options.sceneThreshold))
  }
  const framesPerSheet = Number(options.framesPerSheet)
  if (Number.isFinite(framesPerSheet) && framesPerSheet > 0) args.push('--frames-per-sheet', String(framesPerSheet))
  const perRow = Number(options.perRow)
  if (Number.isFinite(perRow) && perRow > 0) args.push('--per-row', String(perRow))
  const height = Number(options.height)
  if (Number.isFinite(height) && height > 0) args.push('--height', String(height))
  // 拼图宽度和单帧宽度：以前只有配置页能调，agent 调用改不了。
  const sheetWidth = Number(options.sheetWidth)
  if (Number.isFinite(sheetWidth) && sheetWidth > 0) args.push('--sheet-width', String(sheetWidth))
  const frameWidth = Number(options.frameWidth)
  if (Number.isFinite(frameWidth) && frameWidth > 0) args.push('--width', String(frameWidth))
  // 并发：默认 1（串行）。显卡够大、模型全进显存时才值得调大。
  const concurrency = Number(options.concurrency)
  if (Number.isFinite(concurrency) && concurrency > 1) args.push('--concurrency', String(Math.min(8, Math.floor(concurrency))))
  // 时间段：start / end / duration，接受 "1:30" 或秒数。
  // 原样传字符串，让 python 那边统一 parse_time —— JS 不重复实现解析。
  if (options.start !== undefined && options.start !== null && String(options.start).trim() !== '') {
    args.push('--start', String(options.start).trim())
  }
  if (options.end !== undefined && options.end !== null && String(options.end).trim() !== '') {
    args.push('--end', String(options.end).trim())
  }
  if (options.duration !== undefined && options.duration !== null && String(options.duration).trim() !== '') {
    args.push('--duration', String(options.duration).trim())
  }
  // 2026-11-27 补丁（社区贡献）：跨任务下载缓存。默认落到 $DSH_HOME/xiyoungtools/cache/video，
  // 同一视频看第二段时按「视频id + 短边 + 时间段」命中，不再重下整条。
  const cacheDir = options.cacheDir
    ? String(options.cacheDir)
    : path.join(TOOLBOX_HOME, 'cache', 'video')
  args.push('--cache-dir', cacheDir)

  appendLog(job, '[toolbox] 启动分析：' + input + '\n[toolbox] 模型：' + model)

  const child = spawn(PYTHON, args, {
    cwd: WORK_ROOT,
    env: pythonEnv(modelEnvOverrides(options)),
    windowsHide: true
  })
  job.child = child
  job.status = 'running'
  job.startedAt = Date.now()
  writeJobMeta(job)

  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => appendLog(job, chunk))
  child.stderr.on('data', (chunk) => appendLog(job, chunk))
  child.on('error', (error) => {
    job.error = String(error && error.message ? error.message : error)
    appendLog(job, '[toolbox] 启动失败：' + job.error)
    finalize(job, 1)
  })
  child.on('close', (code) => finalize(job, code === null ? 1 : code))

  return job
}

function activeJob() {
  return [...jobs.values()].find((job) => job.status === 'running' || job.status === 'queued')
}

function readJobReport(job) {
  const result = job.result || buildJobResult(job)
  return {
    report: existsSync(result.reportPath) ? readFileSync(result.reportPath, 'utf8') : '',
    summary: existsSync(result.summaryPath) ? readFileSync(result.summaryPath, 'utf8') : '',
    outDir: job.outDir,
    sheetFiles: result.sheetFiles || [],
    sheets: result.sheets || 0,
    analyzed: result.analyzed || 0,
    total: result.total || 0
  }
}

async function waitForJob(job, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (job.status === 'done' || job.status === 'error') return job
    await new Promise((resolve) => setTimeout(resolve, 2000))
  }
  return job
}

// 2026-11-27 补丁（社区贡献）：逐格结果只回前 80 条，剩下的给路径。
// 80 条大约 4-6 KB，对上下文友好；要看全的读 entriesPath。
const TOOL_ENTRIES_MAX = 80

function finishedToolResult(job, includeReport) {
  const report = readJobReport(job)
  const titleMatch = report.report.match(/^#\s*《(.+?)》/m)
  const summary = String(report.summary || '').trim()
  const full = String(report.report || '')
  const limit = 12000

  // 从报告里抽元数据（可信，来自 B 站）
  const uploaderMatch = report.report.match(/^- UP 主：(.+)$/m)
  const descMatch = report.report.match(/## 简介\n\n([\s\S]*?)(?=\n## |$)/)

  // OCR 不稳定警告：同一处文字被读成多个写法
  const unstableMatch = report.report.match(/## ⚠ OCR 不稳定[\s\S]*?(?=\n## |$)/)
  const unstableLines = unstableMatch
    ? unstableMatch[0].split('\n').filter((l) => l.startsWith('- 「')).map((l) => l.replace(/^- /, '').trim())
    : []

  // 本次请求的时间段（从请求参数或报告横幅里取）
  const rangeBanner = report.report.match(/^> ⚠ \*\*只看了 (.+?) 这一段\*\*/m)

  // 被 maxSheetsHardCap 夹住时要说清楚，否则用户会以为设的 300 生效了
  const capNote = (job.maxSheetsCapped && job.wantSheets && job.effectiveMaxSheets)
    ? ('maxSheets 给了 ' + job.wantSheets + '，但被 video.maxSheetsHardCap 限制为 '
       + job.effectiveMaxSheets + '。想要更多拼图，调高那个配置项。')
    : null

  return {
    ok: job.status === 'done',
    jobId: job.id,
    status: job.status,
    stage: job.stage || null,
    title: titleMatch ? titleMatch[1] : null,
    requestedRange: job.requestedRange || null,
    watchedRange: rangeBanner ? rangeBanner[1].trim() : null,
    uploader: uploaderMatch ? uploaderMatch[1].trim() : null,
    videoDescription: descMatch ? descMatch[1].trim().slice(0, 500) : null,
    // 摘要由模型生成，人名/书名来自 OCR，不可靠
    summaryIsModelGenerated: Boolean(summary),
    maxSheetsNote: capNote,
    summaryCaveat: summary
      ? '摘要是本地视觉模型根据逐帧画面写的，不是事实核对。画面里的人名、书名、术语来自 OCR，可能读错。'
      : null,
    unstableOcr: unstableLines.length ? unstableLines : [],
    sheets: report.sheets,
    analyzed: report.analyzed,
    total: report.total,
    // maxSheets 的实际生效值。schema 允许到 500，但被 maxSheetsHardCap 夹住，
    // 之前用户传 300 变成 200 是完全静默的。
    maxSheetsCapped: job.maxSheetsCapped === true,
    effectiveMaxSheets: job.effectiveMaxSheets,
    wantedMaxSheets: job.wantSheets,
    // 2026-11-27 补丁（社区贡献）：逐格结构化结果（按时间排序），
    // agent 不必再读 report.md 找时间点。只回前 80 条，剩下的给路径。
    entries: Array.isArray(job.result && job.result.entries)
      ? job.result.entries.slice(0, TOOL_ENTRIES_MAX)
      : [],
    entriesTotal: (job.result && job.result.entriesTotal) || 0,
    entriesOmitted: Math.max(0, ((job.result && job.result.entriesTotal) || 0) - TOOL_ENTRIES_MAX),
    analysisPath: (job.result && job.result.analysisPath) || path.join(job.outDir, 'analysis.json'),
    entriesPath: (job.result && job.result.entriesPath) || path.join(job.outDir, 'entries.json'),
    summary: summary || full.slice(0, 800),
    report: includeReport ? full.slice(0, limit) : '',
    reportTruncated: Boolean(includeReport && full.length > limit),
    outDir: report.outDir,
    reportPath: (job.result && job.result.reportPath) || path.join(job.outDir, 'report.md'),
    error: job.error || null
  }
}

function runningToolResult(job) {
  return {
    ok: false,
    jobId: job.id,
    status: job.status,
    stage: job.stage || null,
    progress: { done: job.done, total: job.total },
    note: '任务仍在后台运行；请调用 toolbox_job({ id }) 查询，不要重复启动。',
    log: job.log.slice(-20),
    outDir: job.outDir
  }
}


// ---------------------------------------------------------------------------
// 统一任务查询
//
// 原来 7 个工具各有一个 _status（video_summary_status、prosody_status、
// batch_status、cluster_status、diarize_status、benchmark_status、
// media_clip_status），接口完全一样都是"给 id 拿结果"，纯冗余。
//
// 合并成一个 toolbox_job：给 id 就自动判断是哪种任务。
// 判断顺序：
//   1. 先查内存里的 map（正在跑的只在内存里）
//   2. 再查磁盘目录（历史任务）
// ---------------------------------------------------------------------------

const JOB_KINDS = [
  { kind: 'video', map: () => jobs, root: () => WORK_ROOT, public: publicJob, result: finishedToolResult },
  { kind: 'clip', map: () => clips, root: () => CLIP_ROOT, public: publicClip, result: clipToolResult },
  { kind: 'prosody', map: () => prosodies, root: () => PROSODY_ROOT, public: publicProsody, result: prosodyToolResult },
  { kind: 'diarize', map: () => diarizeJobs, root: () => DIARIZE_ROOT, public: publicDiarize, result: diarizeToolResult },
  // 一站式分析：toolbox_analyze 的回执里让调用方用 toolbox_job 查，这里必须能被找到
  { kind: 'analyze', map: () => analyzeJobs, root: () => ANALYZE_ROOT, public: publicAnalyze, result: analyzeToolResult },
]

/** 按 id 找任务。返回 {kind, job, source} 或 null。 */
function findJobAnyKind(id) {
  if (!id) return null
  // 1) 内存优先——正在跑的任务只在内存里
  for (const item of JOB_KINDS) {
    let map
    try {
      map = item.map()
    } catch {
      continue
    }
    if (map && typeof map.get === 'function') {
      const job = map.get(id)
      if (job) return { kind: item.kind, job, source: 'memory', spec: item }
    }
  }
  // 2) 磁盘——历史任务
  for (const item of JOB_KINDS) {
    let rootDir
    try {
      rootDir = item.root()
    } catch {
      continue
    }
    if (!rootDir) continue
    const dir = path.join(rootDir, id)
    if (!existsSync(dir)) continue
    const metaPath = path.join(dir, 'job.json')
    let meta = null
    try {
      if (existsSync(metaPath)) meta = JSON.parse(readFileSync(metaPath, 'utf8'))
    } catch {
      meta = null
    }
    if (!meta) continue
    return { kind: item.kind, job: meta, source: 'disk', spec: item }
  }
  return null
}

// ---------------------------------------------------------------------------
// 一站式分析：一个视频/音频文件，同时做画面和声音
//
// 原来的问题：想做视频+音频得调两次工具、传两次同样的路径，
// 还得自己拼两份报告。
//
// 现在一个调用：
//   toolbox_analyze({ source: "D:\\video.mp4" })
//   → 画面：逐帧观看 + 摘要
//   → 声音：转写 + 韵律 + 变化点 + 说话人
//   → 一份合并报告
//
// 只给本地文件或直链；B 站链接仍建议用 video_summary（它有下载和元信息）。
// ---------------------------------------------------------------------------

const ANALYZE_ROOT = process.env.XIYOUNG_ANALYZE_ROOT || path.join(TOOLBOX_HOME, 'analyze')

/** @type {Map<string, any>} */
const analyzeJobs = new Map()

function activeAnalyze() {
  return [...analyzeJobs.values()].find((job) => job.status === 'running' || job.status === 'queued')
}

function publicAnalyze(job) {
  return {
    id: job.id,
    kind: 'analyze',
    source: job.source,
    status: job.status,
    stage: job.stage || null,
    createdAt: job.createdAt,
    endedAt: job.endedAt || null,
    error: job.error || null,
    progress: {
      video: job.videoState || null,
      audio: job.audioState || null,
    },
    audioReused: Boolean(job.audioReused),
    audioReuseKey: job.audioReused ? job.audioReuseKey || null : null,
    audioReuseFromJob: job.audioReused ? job.audioReuseFromJob || null : null,
    outDir: job.outDir,
    log: job.log.slice(-120),
  }
}

function writeAnalyzeMeta(job) {
  try {
    writeFileSync(path.join(job.outDir, 'job.json'), JSON.stringify(publicAnalyze(job), null, 2), 'utf8')
  } catch {
    /* best effort */
  }
}

function appendAnalyzeLog(job, chunk) {
  pumpLog(job, chunk, {
    onLine(text) {
      if (text.startsWith('[prosody]')) {
        job.audioState = text.replace(/^\[prosody\]\s*/, '')
      } else if (text.startsWith('[video]')) {
        job.videoState = text.replace(/^\[video\]\s*/, '')
        // 2026-12-02：画面流水线在干活时，stage 也要跟着走。
        // 之前只有 [analyze] 前缀更新 stage，而抽帧/拼图/逐格推理
        // 阶段只发 [video]，于是那几分钟里页面一直停在「准备中」，
        // 看着像卡死（实测 12 张拼图串行推理要 8-10 分钟）。
        if (job.status === 'running') job.stage = job.videoState
      } else if (text.startsWith('[analyze]')) {
        job.stage = text.replace(/^\[analyze\]\s*/, '')
      }
    },
  })
}

/**
 * 启动一站式分析。
 *
 * 两条流水线并行跑：
 *   - 音频：prosody.py（转写 + 韵律 + 变化点 + 说话人）
 *   - 视频：video_watch.py（抽帧 + 视觉模型）
 *
 * 画面要下载/解码，音频只要文件本身，所以音频通常更快出结果。
 */
/**
 * 启动一站式分析。
 *
 * 2026-11-28：改成 async。
 * 原因：B 站链接需要先预下载（prosody 读不了 http，video_watch 能下），
 * 下载是异步的。改 async 后调用方 await 一下就行，
 * 而且只有一处调用（toolbox_analyze 的 execute，本身是 async）。
 */
async function startAnalyze(source, options = {}) {
  // 下载白名单：非 B 站直链默认拒绝（2026-12-10）。本地路径不受影响。
  assertDownloadHostAllowed(source, options.allowDirectUrl)
  const id = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14) + '-' + randomUUID().slice(0, 8)
  const outDir = path.join(ANALYZE_ROOT, id)
  mkdirSync(outDir, { recursive: true })
  const audioDir = path.join(outDir, 'audio')
  const videoDir = path.join(outDir, 'video')
  mkdirSync(audioDir, { recursive: true })
  mkdirSync(videoDir, { recursive: true })

  let logStream = null
  try {
    // eslint-disable-next-line no-undef
    logStream = createWriteStream(path.join(outDir, 'job.log'), { flags: 'a' })
    logStream.on('error', () => {})
  } catch {
    logStream = null
  }

  const job = {
    id,
    kind: 'analyze',
    source,
    outDir,
    status: 'running',
    stage: '准备中',
    createdAt: Date.now(),
    endedAt: null,
    error: null,
    audioState: null,
    videoState: null,
    log: [],
    children: [],
    logStream,
    finalized: false,
    videoSkipped: options.video === false,
    audioSkipped: options.audio === false,
    audioReused: false,
    audioReuseKey: null,
    audioReuseFromJob: null,
    // 2026-12-07：图片走单独的识图流水线，两条原有流水线都不跑
    isImage: options.isImage === true,
  }
  analyzeJobs.set(id, job)
  pruneMap(analyzeJobs)
  writeAnalyzeMeta(job)

  // ---- B 站链接：先预下载（2026-11-28）----
  //
  // 为什么需要这一步：
  //   video_watch.py 能下 B 站视频，prosody.py 读不了 http。
  //   所以要先把它变成本地文件，两条流水线才能都用。
  //
  // 为什么不用「先完整跑完 video 再跑 audio」：
  //   那样音频要等视频分析完（几分钟），退化。
  //   预下载只做「下载」这一件事，之后就并行。
  //
  // 复用 video_watch.py 而不是自己写下载：
  //   它已经处理了元信息、下载缓存、分段下载。重写是浪费也是风险。
  if (options.biliSource) {
    const dlDir = videoDir
    appendAnalyzeLog(job, '[analyze] B 站链接：先下载（两条流水线都要用这个文件）')
    job.stage = '下载中'
    const dlArgs = [
      SCRIPT, String(options.biliSource),
      '--outdir', dlDir,
      // 只要下载：--download-only 抽帧/分析都不做（2026-12-01 修）。
      // 之前这里传 --max-sheets 1 --frames-per-sheet 1 让它跑完整流程，
      // 会在 frames/ 留下 1 帧；正式分析复用同一 outdir，看到已有帧就跳过抽帧，
      // 结果 B 站链接的整条视频永远只分析 1 帧（验收实测确认）。
      '--download-only',
      '--height', String(options.height || 1080),
    ]
    if (options.start) dlArgs.push('--start', String(options.start))
    if (options.duration) dlArgs.push('--duration', String(options.duration))
    const got = await new Promise((resolve) => {
      let child
      try {
        child = spawn(PYTHON, dlArgs, {
          cwd: ANALYZE_ROOT,
          env: pythonEnv(modelEnvOverrides(options)),
          windowsHide: true,
        })
      } catch (error) {
        appendAnalyzeLog(job, '[analyze] 下载启动失败：' + String(error && error.message ? error.message : error))
        resolve(null)
        return
      }
      job.children.push(child)
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      let buf = ''
      child.stdout.on('data', (chunk) => {
        appendAnalyzeLog(job, chunk)
        buf += String(chunk)
      })
      child.stderr.on('data', (chunk) => appendAnalyzeLog(job, chunk))
      child.on('close', (code) => {
        // 2026-12-02：不能只看 video.mp4。
        //
        // yt-dlp 在没有 ffmpeg 时会退回整条下载，产物名是
        // video.<format_id>.mp4（如 video.f30080.mp4）。
        // 写死查 video.mp4 会把「下载成功 72MB」判成失败。
        // 这里扫一遍 dlDir，取第一个 video.* 的媒体文件。
        let found = null
        try {
          const MEDIA_EXT = new Set(['.mp4', '.mkv', '.flv', '.webm', '.mov', '.m4a', '.mp3', '.wav'])
          const cands = readdirSync(dlDir)
            .filter((f) => f.startsWith('video.') && MEDIA_EXT.has(path.extname(f).toLowerCase()))
            .map((f) => path.join(dlDir, f))
          // 优先精确的 video.mp4，其次任意 media
          found = cands.find((f) => path.basename(f) === 'video.mp4') || cands[0] || null
        } catch {
          found = null
        }
        resolve(code === 0 && found && existsSync(found) ? found : null)
      })
      child.on('error', () => resolve(null))
    })
    if (got) {
      appendAnalyzeLog(job, '[analyze] 下载完成：' + got)
      job.downloadedPath = got
      // 2026-12-02：预下载时 video_watch.py 写了 meta.json（真实标题/UP 主）。
      // 读出来存进 job，正式分析的视频流水线要用它覆盖 video.mp4 推出来的错标题。
      try {
        const metaPath = path.join(dlDir, 'meta.json')
        if (existsSync(metaPath)) {
          const m = JSON.parse(readFileSync(metaPath, 'utf8'))
          job.biliMeta = {
            title: String(m.title || '').trim() || null,
            uploader: String(m.uploader || '').trim() || null,
            duration: Number(m.duration) || 0,
          }
          if (job.biliMeta.title) {
            appendAnalyzeLog(job, '[analyze] 标题：' + job.biliMeta.title)
          }
          if (job.biliMeta.uploader) {
            appendAnalyzeLog(job, '[analyze] UP 主：' + job.biliMeta.uploader)
          }
        }
      } catch (e) {
        appendAnalyzeLog(job, '[analyze] meta.json 读取失败（不影响分析）：' + String(e && e.message ? e.message : e))
      }
    } else {
      appendAnalyzeLog(job, '[analyze] 下载失败，两条流水线都无法继续')
      job.status = 'error'
      job.error = 'B 站视频下载失败（可能是链接失效、需要登录、或网络问题）'
      job.endedAt = Date.now()
      writeAnalyzeMeta(job)
      return job
    }
  }

  // 两条流水线共用的输入：B 站链接用下载好的本地文件，其他直接用
  const actualSource = job.downloadedPath || source

  // ---- 图片：走识图流水线，不跑音频/视频（2026-12-07）----
  //
  // 为什么单开一条分支而不是塞进视频流水线：
  //   图片没有帧、没有时间戳、不需要解码成视频流。
  //   实测直接喂给 video_watch.py / prosody.py 都会被 ffmpeg 判成"没有视频流"而失败。
  //   所以图片用 IIMAGE_SCRIPT 直接原图交给视觉模型。
  if (job.isImage) {
    const imageDir = path.join(outDir, 'image')
    mkdirSync(imageDir, { recursive: true })
    const imageArgs = [IMAGE_SCRIPT, actualSource, '--outdir', imageDir]
    if (options.model) imageArgs.push('--model', String(resolveModel(options.model)))
    if (options.prompt) imageArgs.push('--prompt', String(options.prompt))
    if (options.timeoutSec) imageArgs.push('--timeout', String(options.timeoutSec))
    const child = spawn(PYTHON, imageArgs, {
      cwd: ANALYZE_ROOT,
      env: pythonEnv(modelEnvOverrides(options)),
      windowsHide: true,
    })
    job.children.push(child)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => appendAnalyzeLog(job, chunk))
    child.stderr.on('data', (chunk) => appendAnalyzeLog(job, chunk))
    child.on('error', (error) => {
      job.videoError = String(error && error.message ? error.message : error)
      appendAnalyzeLog(job, '[analyze] 识图启动失败：' + job.videoError)
    })
    child.on('close', (code) => {
      // 2026-12-07：不能只靠 image.json 是否存在判断成败。
      // 子进程写完文件就退出，但文件刷盘和 close 事件之间可能有毫秒级竞态，
      // 实测第一次跑就踩到：日志写着「[image] done」，job 却判成 error。
      // 加一档重试，同时把退出码记下来当兜底判据。
      job.imageExitCode = code
      const imageJsonPath = path.join(outDir, 'image', 'image.json')
      const finish = () => {
        job.videoDone = true
        checkAnalyzeDone(job)
      }
      if (existsSync(imageJsonPath)) {
        finish()
      } else {
        // 给刷盘一点时间（最多等 1.5 秒），仍没有就照常结束，
        // 由 checkAnalyzeDone 用退出码判断。
        let waited = 0
        const timer = setInterval(() => {
          waited += 150
          if (existsSync(imageJsonPath) || waited >= 1500) {
            clearInterval(timer)
            finish()
          }
        }, 150)
        if (timer.unref) timer.unref()
      }
    })
    // 图片不走音频流水线
    job.audioDone = true
    return job
  }

  // ---- 音频流水线 ----
  if (!job.audioSkipped) {
    const audioOptions = canonicalProsodyOptions({
      start: options.start,
      duration: options.duration,
      noTranscribe: options.noTranscribe === true,
      soundMap: options.soundMap === true,
      soundEventQuery: options.soundEventQuery,
    })
    const found = await findProsodyReuse({
      sourcePath: actualSource,
      options: audioOptions,
      allowHit: options.reuse !== false,
    })
    job.audioReuseKeyCandidate = found.key
    let audioReused = false
    if (found.reuse) {
      try {
        const copied = prosodyReuseFiles(found.reuse.outDir, audioDir)
        const copiedData = JSON.parse(readFileSync(path.join(audioDir, 'prosody.json'), 'utf8'))
        if (!copiedData || !copiedData.summary) throw new Error('复用结果没有 summary')
        job.audioReused = true
        job.audioReuseKey = found.key
        job.audioReuseFromJob = found.reuse.job.id || found.reuse.job.outDir || null
        job.audioDone = true
        job.audioState = '复用结果'
        audioReused = true
        appendAnalyzeLog(job, '[analyze] 声音复用已有结果（key ' + found.key + '，复制 ' + copied + ' 个文件）')
      } catch (error) {
        appendAnalyzeLog(job, '[analyze] 声音复用失败，改跑真实分析：' + String(error && error.message ? error.message : error))
        clearProsodyResultFiles(audioDir)
        job.audioReused = false
        job.audioReuseKey = null
        job.audioReuseFromJob = null
      }
    }
    if (!audioReused) {
      const audioArgs = [PROSODY_SCRIPT, actualSource, '--outdir', audioDir]
      if (audioOptions.start !== null) audioArgs.push('--start', String(audioOptions.start))
      if (audioOptions.duration !== null) audioArgs.push('--duration', String(audioOptions.duration))
      if (audioOptions.noTranscribe) audioArgs.push('--no-transcribe')
      if (audioOptions.soundMap) audioArgs.push('--sound-map')
      const child = spawn(PYTHON, audioArgs, {
        cwd: ANALYZE_ROOT,
        env: pythonEnv(modelEnvOverrides(options)),
        windowsHide: true,
      })
      job.children.push(child)
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk) => appendAnalyzeLog(job, chunk))
      child.stderr.on('data', (chunk) => appendAnalyzeLog(job, chunk))
      child.on('error', (error) => {
        job.audioError = String(error && error.message ? error.message : error)
        appendAnalyzeLog(job, '[analyze] 音频流水线启动失败：' + job.audioError)
      })
      child.on('close', () => {
        job.audioDone = true
        try {
          const data = JSON.parse(readFileSync(path.join(audioDir, 'prosody.json'), 'utf8'))
          if (data && data.summary && job.audioReuseKeyCandidate && !job.audioReused) {
            registerProsodyReuse(job.audioReuseKeyCandidate, { id: job.id }, audioDir, job.source)
          }
        } catch { /* 没有成功结果就不入索引 */ }
        checkAnalyzeDone(job)
      })
    }
  } else {
    job.audioDone = true
  }

  // ---- 视频流水线 ----
  if (!job.videoSkipped) {
    const videoArgs = [SCRIPT, actualSource, '--outdir', videoDir, '--model', String(resolveModel(options.model))]
    if (options.summary !== false) videoArgs.push('--summary')
    if (options.start) videoArgs.push('--start', String(options.start))
    if (options.end) videoArgs.push('--end', String(options.end))
    if (options.duration) videoArgs.push('--duration', String(options.duration))
    if (options.maxSheets) videoArgs.push('--max-sheets', String(options.maxSheets))
    if (options.interval) videoArgs.push('--interval', String(options.interval))
    if (options.minInterval) videoArgs.push('--min-interval', String(options.minInterval))
    if (options.density) videoArgs.push('--density', String(options.density))
  if (options.sceneThreshold !== undefined && options.sceneThreshold !== null) {
    videoArgs.push('--scene-threshold', String(options.sceneThreshold))
  }
    if (options.framesPerSheet) videoArgs.push('--frames-per-sheet', String(options.framesPerSheet))
    if (options.perRow) videoArgs.push('--per-row', String(options.perRow))
    if (options.concurrency && options.concurrency > 1) {
      videoArgs.push('--concurrency', String(Math.min(8, Math.floor(options.concurrency))))
    }
    // 2026-12-02：B 站预下载拿到了真实标题/UP 主，传下去覆盖 video.mp4 的错标题。
    if (job.biliMeta && job.biliMeta.title) {
      videoArgs.push('--title', job.biliMeta.title)
    }
    if (job.biliMeta && job.biliMeta.uploader) {
      videoArgs.push('--uploader', job.biliMeta.uploader)
    }
    const child = spawn(PYTHON, videoArgs, {
      cwd: ANALYZE_ROOT,
      env: pythonEnv(modelEnvOverrides(options)),
      windowsHide: true,
    })
    job.children.push(child)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    // video_watch.py 的输出没有 [video] 前缀，加一层标记免得和音频日志混在一起
    child.stdout.on('data', (chunk) => appendAnalyzeLog(job, String(chunk).replace(/^(?=\[)/gm, '[video] ')))
    child.stderr.on('data', (chunk) => appendAnalyzeLog(job, String(chunk).replace(/^(?=\[)/gm, '[video] ')))
    child.on('error', (error) => {
      job.videoError = String(error && error.message ? error.message : error)
      appendAnalyzeLog(job, '[analyze] 视频流水线启动失败：' + job.videoError)
    })
    child.on('close', () => {
      job.videoDone = true
      checkAnalyzeDone(job)
    })
  } else {
    job.videoDone = true
  }
  // 声音复用命中且只做声音时没有子进程 close 事件来收尾，需要主动完成。
  if (job.audioReused && job.videoDone) checkAnalyzeDone(job)

  return job
}

function checkAnalyzeDone(job) {
  if (job.finalized) return
  if (!job.audioDone || !job.videoDone) {
    job.stage = (job.audioDone ? '声音已完成' : '声音分析中') + ' · ' + (job.videoDone ? '画面已完成' : '画面分析中')
    writeAnalyzeMeta(job)
    return
  }
  job.finalized = true
  job.endedAt = Date.now()
  // 合并报告：两个子流程各自有报告，这里只判断有没有产出
  const audioJson = path.join(job.outDir, 'audio', 'prosody.json')
  const videoReport = path.join(job.outDir, 'video', 'report.md')
  // 2026-12-07：图片的产物是 image/image.json（识图流水线）。
  // 不加这一条，跑完的图片任务会被判成「两条流水线都没有产出结果」。
  const imageJson = path.join(job.outDir, 'image', 'image.json')
  const hasAudio = existsSync(audioJson)
  const hasVideo = existsSync(videoReport)
  const hasImage = existsSync(imageJson)
  // 2026-12-07：图片任务用退出码兜底。
  // 文件可能因刷盘时机读不到，但「子进程退出码 0」是确定的事实。
  const imageOkByExit = job.isImage && job.imageExitCode === 0
  if (hasAudio || hasVideo || hasImage || imageOkByExit) {
    job.status = 'done'
    job.stage = '已完成'
  } else {
    job.status = 'error'
    job.stage = '失败'
    job.error = job.audioError || job.videoError || '两条流水线都没有产出结果'
  }
  if (job.logStream) {
    try {
      job.logStream.end()
    } catch {
      /* closed */
    }
    job.logStream = null
  }
  writeAnalyzeMeta(job)
}

function readAnalyzeAudio(job) {
  try {
    return JSON.parse(readFileSync(path.join(job.outDir, 'audio', 'prosody.json'), 'utf8'))
  } catch {
    return null
  }
}

function readAnalyzeVideoReport(job) {
  try {
    return readFileSync(path.join(job.outDir, 'video', 'report.md'), 'utf8')
  } catch {
    return null
  }
}

/**
 * 读识图结果（2026-12-07）。
 * 图片任务只产出 image/image.json，没有音频/视频报告。
 */
function readAnalyzeImage(job) {
  try {
    return JSON.parse(readFileSync(path.join(job.outDir, 'image', 'image.json'), 'utf8'))
  } catch {
    return null
  }
}

/**
 * 读拼图清单（2026-12-02 恢复）。
 *
 * 拼图一直生成在 video/sheets/ 下，manifest 也一直在，但结果里
 * 从来没返回过——等于「眼睛的产物只有文字报告，图被丢在目录里」。
 * 这里把 manifest 转成 [{ file, range, frames:[{time, frame}] }]，
 * 前端和 agent 都能按 file 拼 /xiyoungtools/sheet 的 URL。
 */
/**
 * 读画面活跃度（liveness.json，2026-12-05 起由 video_watch.py 落盘）。
 * 锐评第 3 条：bitrateKbps/staticRatio/sceneP50 之前只写成报告文本，
 * agent 拿不到结构化数字。现在单独落盘，这里读出来进回执。
 */
function readAnalyzeLiveness(job) {
  try {
    const liv = JSON.parse(readFileSync(
      path.join(job.outDir, 'video', 'liveness.json'), 'utf8'))
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
    const out = {
      bitrateKbps: num(liv.bitrateKbps),
      staticRatio: num(liv.staticRatio),
      sceneP50: num(liv.sceneP50),
      sceneP90: num(liv.sceneP90),
      sceneMax: num(liv.sceneMax),
    }
    // 全是 null 等于没量到，返回 null
    return Object.values(out).some((v) => v !== null) ? out : null
  } catch {
    return null
  }
}

function readAnalyzeSheets(job) {
  try {
    const manifest = JSON.parse(readFileSync(
      path.join(job.outDir, 'video', 'sheets_manifest.json'), 'utf8'))
    if (!Array.isArray(manifest)) return []
    return manifest.map((s) => ({
      file: String(s.file || ''),
      range: s.range || null,
      frames: Array.isArray(s.frames)
        ? s.frames.map((f) => ({ time: f.time || null, frame: f.frame || null }))
        : [],
    }))
  } catch {
    return []
  }
}

/**
 * 读每张拼图的逐格文字（analysis.json 里的 items）。
 * 返回 { file: [{time, scene, characters, action, text}] }。
 * 结果可能很大（12 张 × 4 格 × 每格上百字），只给前 N 张。
 */
function readAnalyzeSheetTexts(job, maxSheets = 200) {
  try {
    const analysis = JSON.parse(readFileSync(
      path.join(job.outDir, 'video', 'analysis.json'), 'utf8'))
    const list = Array.isArray(analysis) ? analysis
      : Array.isArray(analysis.value) ? analysis.value : []
    const out = []
    for (const sheet of list.slice(0, maxSheets)) {
      const items = Array.isArray(sheet.items) ? sheet.items : []
      out.push({
        file: String(sheet.file || ''),
        range: sheet.range || null,
        items: items.map((it) => ({
          time: it.time || null,
          scene: it.scene || null,
          characters: it.characters || null,
          action: it.action || null,
          text: it.text || null,
        })),
      })
    }
    return out
  } catch {
    return []
  }
}

async function waitForAnalyze(job, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (job.status === 'done' || job.status === 'error') return job
    await new Promise((resolve) => setTimeout(resolve, 900))
  }
  return job
}

function analyzeToolResult(job) {
  const audio = readAnalyzeAudio(job)
  const videoReport = readAnalyzeVideoReport(job)
  const image = readAnalyzeImage(job)
  const summary = (audio && audio.summary) || null

  // 2026-11-28：从视频报告里提标题和 UP 主。
  // 使用者反馈「回执里标题就是文件名」——因为喂本地文件时没有元信息。
  // 现在支持 B 站链接了，标题该来自视频本身。
  let title = null
  let uploader = null
  if (videoReport) {
    const tm = videoReport.match(/^#\s*《(.+?)》/m)
    if (tm) title = tm[1].trim()
    const um = videoReport.match(/^-\s*UP 主：(.+)$/m)
    if (um) uploader = um[1].trim()
  }
  // 2026-12-02 兜底：B 站预下载的 meta 里有真实标题/UP 主。
  // 报告解析不到（或仍是 video.mp4）时用它兜底。
  if (job.biliMeta) {
    if (job.biliMeta.title && (!title || /^video\./i.test(title))) {
      title = job.biliMeta.title
    }
    if (job.biliMeta.uploader && !uploader) {
      uploader = job.biliMeta.uploader
    }
  }

  const audioPerception = audio && !(summary && summary.soundMap) ? buildPerceptionSummary({
    summary,
    contentClass: audio.contentClass || (summary && summary.contentClass) || null,
    suspectedNonSpeech: Boolean(audio.suspectedNonSpeech || (summary && summary.suspectedNonSpeech)),
    transcript: audio.transcript || null,
    transcriptStatus: audio.transcriptStatus || (summary && summary.transcriptStatus) || null,
    transcriptPostprocess: audio.transcriptPostprocess || (summary && summary.transcriptPostprocess) || null,
    segments: Array.isArray(audio.segments) ? audio.segments : [],
    changes: Array.isArray(audio.changes) ? audio.changes : [],
    changeSummary: audio.changeSummary || null,
  }) : null

  return {
    ok: job.status === 'done',
    analyzeId: job.id,
    status: job.status,
    stage: job.stage || null,
    source: job.source,
    title,
    uploader,
    // 声音侧
    audio: audio ? {
      perceptionSummary: audioPerception,
      soundMap: (summary && summary.soundMap) || null,
      soundEvents: (audio && audio.soundEvents) || (summary && summary.soundEvents) || [],
      soundEventsTotal: (audio && audio.soundEventsTotal) ?? (summary && summary.soundEventsTotal) ?? ((audio && audio.soundEvents) || (summary && summary.soundEvents) || []).length,
      soundEventsTruncated: Boolean((audio && audio.soundEventsTruncated) ?? (summary && summary.soundEventsTruncated)),
      soundEventQuery: (audio && audio.soundEventQuery) || (summary && summary.soundEventQuery) || null,
      transcript: audio.transcript || null,
      transcriptStatus: audio.transcriptStatus || (summary && summary.transcriptStatus) || null,
      segments: Array.isArray(audio.segments) ? audio.segments : [],
      contentClass: audio.contentClass || (summary && summary.contentClass) || null,
      changes: Array.isArray(audio.changes) ? audio.changes : [],
      changeSummary: audio.changeSummary || null,
      duration: summary ? summary.duration : null,
      f0Median: summary ? summary.f0Median : null,
      // 一站式回执只在声音侧露出 f0Median；仍把对应参考基准边界一起交给 Agent。
      metricWarnings: metricWarningsForSummary(summary ? { f0Median: summary.f0Median, ref_hz: summary.ref_hz } : null),
      voicedRatio: summary ? summary.voicedRatio : null,
      singingLike: audio.singingLike || (summary && summary.singingLike) || null,
      musicLike: audio.musicLike || (summary && summary.musicLike) || null,
      reused: Boolean(job.audioReused),
      reuseKey: job.audioReused ? job.audioReuseKey || null : null,
      reuseFromJob: job.audioReused ? job.audioReuseFromJob || null : null,
    } : null,
    // 画面侧
    video: videoReport ? {
      report: videoReport.slice(0, 12000),
      reportTruncated: videoReport.length > 12000,
      reportPath: path.join(job.outDir, 'video', 'report.md'),
    } : null,
    // 图片侧（2026-12-07 识图入口）：图片没有音频/视频，只有这一段
    image: image ? {
      ok: image.ok === true,
      description: image.description || null,
      model: image.model || null,
      attempts: image.attempts || null,
      elapsed: image.elapsed || null,
      error: image.error || null,
      jsonPath: path.join(job.outDir, 'image', 'image.json'),
    } : null,
    // 拼图清单（2026-12-02 恢复）。
    // 之前拼图只在目录里，结果不返回、前端不渲染——图等于丢了。
    // 现在返回 file 列表 + 每张拼图的逐格文字，供前端渲染成
    // 「缩略图 + 时间戳 + 场景/角色/动作/字幕」对照卡。
    sheets: readAnalyzeSheets(job),
    // 逐格文字：拼图几张就给几组，前端按 file 对上号。
    // （以前这里写死 6，后 6 张拼图在页面上没有文字，看着像丢了数据。）
    sheetTexts: readAnalyzeSheetTexts(job),
    // 音视频互相印证（B+C）。默认开——没画面是常态，必须说出来。
    crossCheck: buildCrossCheck(videoReport, audio ? audio.transcript : null),
    // 画面覆盖度（2026-12-02）。用户看到「48 帧」不会自己换算成「只看了 20%」，
    // 必须直接说出来。GDELT 实测建议 1fps 或 0.5fps，我们默认每 5 秒一帧。
    videoCoverage: buildVideoCoverage(videoReport, summary ? summary.duration : null),
    // 画面活跃度（2026-12-05，锐评第 3 条）。之前只在报告文本里，
    // agent 拿不到结构化数字。现在从 liveness.json 读。
    videoLiveness: readAnalyzeLiveness(job),
    outDir: job.outDir,
    log: job.log.slice(-20),
    error: job.error || null,
    note: job.status === 'done' ? null : '分析仍在运行；用 toolbox_job({ id }) 查询。',
    audioReused: Boolean(job.audioReused),
    audioReuseKey: job.audioReused ? job.audioReuseKey || null : null,
    audioReuseFromJob: job.audioReused ? job.audioReuseFromJob || null : null,
  }
}

/**
 * 从画面报告里提取每格的「字幕」行。
 *
 * 报告格式（video_watch.py 产出）：
 *   ### 第 1 张（00:00-00:05）
 *   - **00:00**　场景：...
 *   字幕：无
 *   字幕：清灰、新座子、12V针脚
 *
 * 返回 [{ time: '00:00', text: '清灰、新座子' } | { time, text: null }]
 * text 为 null 表示这格明确写了「无」。
 */
function extractSubtitles(report) {
  if (!report) return []
  const out = []
  // 同时认「- **00:00**」和「### 第 N 张（00:00-...）」两种时间戳
  const lines = String(report).split(/\r?\n/)
  let currentTime = null
  for (const line of lines) {
    const tm = line.match(/\*\*(\d{1,2}:\d{2})\*\*/)
    if (tm) currentTime = tm[1]
    // 字幕行：允许全角/半角冒号，允许前缀 - 或空格
    const sm = line.match(/^[\s\-*]*字幕[：:]\s*(.*)$/)
    if (sm) {
      const raw = String(sm[1] || '').trim()
      // 去掉包裹的括号/引号再判「无」——实测报告里两种写法都有：
      //   字幕：无
      //   字幕：（无）
      // 第二种不剥括号会被当成正文。
      const bare = raw.replace(/^[（(【\["'\s]+|[）)】\]"'\s]+$/g, '').trim()
      const isNone = !bare || /^(无|没有|none|—|-|undefined|null)$/i.test(bare)
      // 去掉可能的「（OCR，可能有误）」之类后缀
      const cleaned = raw.replace(/[（(][^）)]*[）)]\s*$/, '').trim()
      out.push({
        time: currentTime,
        text: isNone ? null : cleaned,
        raw,
      })
    }
  }
  return out
}

/**
 * 音视频印证（B+C）。
 *
 * C（默认开）：明确告诉读者「这段有没有画面佐证」。
 *   实测同一段视频 33 处里 15 处字幕是「无」——没字幕是常态，不是例外。
 *   如果不标注，读者会默认「没提到就是没有」，那是错的。
 *
 * B（列出两边证据，不自动判定一致）：
 *   画面字幕和转写各自可能错，两个可疑来源的「一致」不能当证据。
 *   所以只把两边的候选并列出来，判定交给读者。
 */
/**
 * 画面覆盖度：这次到底看了多大比例的画面。
 *
 * 为什么加（2026-12-02 审计）：用户看到回执里的「48 帧」不会自己换算成
 * 「244 秒的视频只看了 20%」。文档里也没写这个代价。
 *
 * 参照：GDELT 用 1 小时新闻实测，1fps 或 0.5fps 是最佳抽样率，
 * 低于这个密度会漏掉大量画面文字。我们默认 12×4=48 帧，
 * 244 秒视频相当于每 5.09 秒一帧。
 *
 * 返回 null 表示拿不到帧数和时长（比如只看声音）。
 */
function buildVideoCoverage(videoReport, durationSec) {
  if (!videoReport || !durationSec || durationSec <= 0) return null
  // 报告里写着「共 48 帧」
  const m = videoReport.match(/共\s*(\d+)\s*帧/)
  if (!m) return null
  const frames = Number(m[1])
  if (!Number.isFinite(frames) || frames <= 0) return null
  const fps = frames / durationSec          // 每秒看了多少帧
  const secondsPerFrame = durationSec / frames
  // GDELT 的实测区间
  const recommendedFps = 0.5
  const ratio = fps / recommendedFps
  let verdict = null
  if (ratio < 0.6) {
    verdict = '这次抽帧明显偏稀（推荐的 0.5 帧/秒 的 ' + Math.round(ratio * 100)
      + '%）。画面文字很可能漏看。要看更细把 video.maxSheets 调大。'
  } else if (ratio < 1.2) {
    verdict = '抽帧密度接近业界推荐值（0.5 帧/秒）。'
  } else {
    verdict = '抽帧密度高于业界推荐值，画面覆盖充分。'
  }
  return {
    frames,
    durationSec: Math.round(durationSec * 10) / 10,
    secondsPerFrame: Math.round(secondsPerFrame * 100) / 100,
    framesPerSecond: Math.round(fps * 1000) / 1000,
    recommendedFramesPerSecond: recommendedFps,
    note: '这次看了 ' + frames + ' 帧 / ' + Math.round(durationSec) + ' 秒，'
      + '等于每 ' + (Math.round(secondsPerFrame * 100) / 100) + ' 秒一帧。'
      + verdict,
  }
}

function buildCrossCheck(videoReport, transcript) {
  const subs = extractSubtitles(videoReport)
  const hasVideo = Boolean(videoReport && videoReport.trim())
  const hasText = Boolean(transcript && String(transcript).trim())

  // C：没有画面佐证时，明确说出来
  const out = {
    // 有没有画面这一路
    videoAvailable: hasVideo,
    // 有几格画面
    sheetCount: subs.length,
    // 其中几格有字幕、几格明确写「无」
    withSubtitle: subs.filter((s) => s.text).length,
    withoutSubtitle: subs.filter((s) => s.text === null).length,
    // 有字幕的那些格（时间 + 内容），供读者对照
    subtitles: subs.filter((s) => s.text).slice(0, 40),
    // 转写有没有
    transcriptAvailable: hasText,
    // 给读者的提示语（C 的落地）
    note: null,
  }

  if (!hasVideo && !hasText) {
    // 两路都没有：画面对不上、转写也没出来。
    // 不能只说「没有画面」——那会让人以为还有转写可看。
    out.note = '这次既没有画面佐证，也没有转写。'
      + '可能原因：只跑了画面那一路但没抽出字幕，或转写模型不可用、这段没人说话。'
      + '看 status / log 确认是哪一种。'
  } else if (!hasVideo) {
    out.note = '这次没有画面佐证（只做了声音）。下面的文本全部来自转写，没有画面可以对照。'
  } else if (!hasText) {
    // 有画面但没转写：画面有字幕也没法和转写对照，必须说清
    out.note = '这次没有转写（转写模型不可用，或这段没有人声）。'
      + '画面 ' + subs.length + ' 格' + (out.withSubtitle > 0 ? '里 ' + out.withSubtitle + ' 格有字幕' : '全部无字幕')
      + '，但没有文本可以和它对照。'
  } else if (!subs.length) {
    out.note = '画面报告里没有识别到任何字幕。可能是画面没有文字，也可能是 OCR 没读出来——无法区分。'
  } else if (out.withSubtitle === 0) {
    out.note = '画面里 ' + subs.length + ' 格全部标注「无字幕」。'
      + '这意味着这段视频没有可用的画面文字来印证转写，'
      + '转写的可靠性只能靠音频本身。'
  } else {
    out.note = '画面 ' + subs.length + ' 格中，' + out.withSubtitle + ' 格有字幕、'
      + out.withoutSubtitle + ' 格明确无字幕。'
      + '有字幕的部分可以和转写对照——但两边都可能错（画面是 OCR，转写是 ASR），'
      + '不一致时不要直接判定谁对，请看原文。'
  }

  return out
}

const analyzeTool = {
  name: 'toolbox_analyze',
  description:
    '一次问全「这个视频讲了什么、哪里变了、这张图里有什么」时用：视频做画面（逐帧观看 + 摘要）+ 声音（转写 + 韵律 + 变化点 + 说话人）；'
    + '图片直接交给视觉模型识别并返回描述。'
     + '**只想单独测声音用 prosody_analyze，只想截一段用 media_clip，只想比两段是不是同一个人用 speaker_compare。**'
    + '⚠️ 画面与音频会交给所选模型服务：本机 Ollama 不出本机，远端 OpenAI 兼容或 DSH 模型会离开本机（去向见 docs/网络去向.md）。'
    + '适合「这个视频讲了什么、什么语气、哪里变了」「这张图里有什么」这类一次问全的需求。'
    + 'source 支持本地路径、file://、直链，以及 B 站链接（会先自动下载）。'
    + '图片按扩展名识别（png/jpg/webp/bmp/gif/tif 等），走单独的识图流水线，不抽帧、不跑音频。'
    + '两条流水线并行跑，声音通常更快出结果。'
    + '可以用 only 指定只做画面或只做声音；传图片时 only 无意义。'
    + '要整片先找歌/找人声可用 only:"audio", soundMap:true（2 秒/格，跳过转写）。'
    + '声音侧默认给 perceptionSummary（声音类型、转写是否可用、结构/变化、边界）和转写，不铺开全部数字；'
    + '需要完整指标用 prosody_analyze({ source, detail:"full" })。声音侧默认复用同内容、同参数、同脚本/依赖条件的结果；'
    + 'audio.reused=true 会标明来源，传 reuse:false 强制重算。',
  parameters: {
    type: 'object',
    properties: {
      source: {
    type: 'string',
    description: '本地文件路径、file://、直链，或 B 站链接/BV 号；也接受图片路径（png/jpg/webp/bmp/gif/tif）。'
      + 'B 站链接会先自动下载（约几秒到几分钟，看视频长度），然后两条流水线并行。'
  },
      prompt: {
        type: 'string',
        description: '图片识别的提示词（仅图片有效）。默认让模型描述画面内容与关键细节；'
          + '想问特定问题（比如「图里的表格第三行是什么」）就写在这里。',
      },
      only: {
        type: 'string',
        enum: ['both', 'video', 'audio'],
        description: '只做哪一路，默认 both。传图片时此项无意义。',
      },
      soundMap: {
        type: 'boolean',
        description: '只做整条音频的 2 秒声音地图（跳过转写、声纹、MFCC），适合两小时影片先找歌/找人声；配合 only:"audio" 使用。',
      },
      soundEventQuery: {
        type: 'object',
        description: '可选：只返回匹配的声音事件。kind 支持 tone（稳定音调）或 quiet（低电平/静音段）；minHz/maxHz 只过滤 tone；start/end 秒按时间重叠过滤；limit 默认 50（上限 200）。结果仍是候选，不判断声源。',
        properties: {
          kind: { type: 'string', enum: ['tone', 'quiet'] },
          minHz: { type: 'number' },
          maxHz: { type: 'number' },
          start: { type: 'number' },
          end: { type: 'number' },
          limit: { type: 'integer', minimum: 1, maximum: 200 },
        },
        additionalProperties: false,
      },
      // 2026-12-02：去掉写死的 enum ['qwen3.5:4b']。
      // 之前 agent 没法选别的已装视觉模型（用户本机装了 Qwen3-vl:8b-instruct，
      // 只有配置页能选）。schema 是静态的、拿不到运行时模型列表，
      // 所以放宽成 string：不传就用配置里的 model.name。
      model: { type: 'string', description: '本地视觉模型名（默认取配置 model.name）。留空即用配置。' },
      start: { oneOf: [{ type: 'string' }, { type: 'number' }], description: '只看这一段：起点。' },
      end: { oneOf: [{ type: 'string' }, { type: 'number' }], description: '只看这一段：终点。' },
      duration: { oneOf: [{ type: 'string' }, { type: 'number' }], description: '只看这一段：长度。' },
      maxSheets: { type: 'integer', minimum: 1, maximum: 500, description: '画面最多拼图张数，默认 48（约 0.5–1 帧/秒，对齐 GDELT 实测推荐）。想看得更全就调大——本机不怕慢的话给 100 也不过分。' },
      interval: { type: 'number', minimum: 0.05, maximum: 3600, description: '抽帧间隔秒数。给了就严格按它走（不再被 1 秒下限夹住），0.5 表示每半秒看一帧。' },
      minInterval: { type: 'number', minimum: 0.05, maximum: 60, description: '自动规划时的间隔下限，默认取配置（1.0）。配合 density:"max" 用。' },
      density: {
        type: 'string',
        enum: ['budget', 'max', 'smart'],
        description: 'budget=在 maxSheets 预算内均匀铺满（默认）；max=不管预算，抽到 minInterval 那么密；'
          + 'smart=按画面变化抽帧。'
          + '⚠️ smart 会漏字幕：GDELT 用 1 小时新闻实测，场景检测即使 1% 阈值也会丢掉'
          + '滚动字幕的中间部分，且时间间隔不均匀（有的隔 1 帧、有的隔几十帧），'
          + '不利于和转写做时间对照。需要完整字幕时用 budget。'
      },
      framesPerSheet: { type: 'integer', minimum: 1, maximum: 12, description: '每张拼图放几帧，默认 4。9 能一屏看更多但每格更小。' },
      perRow: { type: 'integer', minimum: 1, maximum: 4, description: '拼图每行几格，默认 2。' },
      sheetWidth: { type: 'integer', minimum: 256, maximum: 2400, description: '拼图总宽，默认取配置（1000）。单格宽 = 这个值 ÷ perRow。' },
      frameWidth: { type: 'integer', minimum: 256, maximum: 2400, description: '单帧缩放后的宽度，默认取配置（1000）。' },
      height: { type: 'integer', minimum: 120, maximum: 2160, description: '本地文件不用下载，此项无意义；直链时控制下载短边上限。' },
      concurrency: { type: 'integer', minimum: 1, maximum: 8, description: '画面并发数，默认 1。' },
      allowDirectUrl: { type: 'boolean', description: '下载白名单开关：默认只允许 B 站（bilibili.com / b23.tv）链接；其它 http/https 直链需显式传 true 才下载（避免任意地址被拉取）。' },
      // 模型推理参数（2026-11-30 补）。execute 里一直在传，但 schema 没声明，
      // 导致 agent 调不动，配置项只能靠配置页改。
      numCtx: { type: 'integer', minimum: 512, maximum: 131072, description: '上下文窗口，默认取配置（8192）。调大能塞更多拼图，但更吃显存。' },
      numPredict: { type: 'integer', minimum: 64, maximum: 8192, description: '单次最多生成多少 token，默认取配置（600）。' },
      timeoutSec: { type: 'integer', minimum: 30, maximum: 7200, description: '单次模型调用超时秒数，默认取配置（600）。' },
      summary: { type: 'boolean', description: '画面是否让模型写摘要，默认 true。' },
      waitSeconds: { type: 'integer', minimum: 30, maximum: 3600, description: '最多等多少秒，默认 900。' },
      reuse: { type: 'boolean', description: '默认 true：同一条本地内容、同一组参数/脚本/模型条件可复用声音侧已有结果；传 false 强制重新分析声音。' },
    },
    required: ['source'],
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        ok: { type: 'boolean' },
        analyzeId: { type: 'string' },
        status: { type: 'string' },
        stage: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        source: { type: 'string' },
          // 2026-11-28：视频标题和 UP 主（从报告里提的）
          title: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          uploader: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        audio: { oneOf: [{ type: 'object' }, { type: 'null' }] },
          video: { oneOf: [{ type: 'object' }, { type: 'null' }] },
      // 音视频互相印证：有没有画面佐证、几格有字幕
      crossCheck: { oneOf: [{ type: 'object' }, { type: 'null' }] },
      videoCoverage: { oneOf: [{ type: 'object' }, { type: 'null' }] },
      videoLiveness: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        // 拼图清单（2026-12-02 恢复）：file 列表 + 每张的逐格文字。
        sheets: { type: 'array' },
        sheetTexts: { type: 'array' },
        outDir: { type: 'string' },
        log: { type: 'array' },
        error: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        note: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      },
    },
    render: (_args, value) => {
      if (!value) return [{ type: 'text', text: '没有结果' }]
      if (!value.ok) {
        return [{ type: 'text', text: '分析未完成（' + String(value.status || '') + '）：' + String(value.error || value.note || '') }]
      }
      // 2026-11-28：标题优先用视频本身的，不是文件名。
      // 之前只显示 path.basename(source)，B 站链接就显示成 BV 号，
      // 本地文件显示成 xxx.mp4。
      const shownTitle = value.title
        || (value.source && !/^https?:/i.test(value.source) ? path.basename(value.source) : null)
        || value.analyzeId
      const lines = ['分析完成：' + shownTitle]
      if (value.uploader) lines.push('UP 主：' + value.uploader)

      // 图片侧（2026-12-07 识图入口）。
      // 图片任务没有音频/视频，只有这一段——必须独立渲染，
      // 否则回执会走到下面的 a / v 判断里，什么都不显示。
      if (value.image) {
        const im = value.image
        lines.push('')
        lines.push('【图片】')
        if (im.model) lines.push('  模型 ' + im.model
          + (im.elapsed ? ' · ' + im.elapsed + ' 秒' : '')
          + (im.attempts > 1 ? ' · 第 ' + im.attempts + ' 档' : ''))
        if (im.ok && im.description) {
          lines.push('')
          for (const l of String(im.description).split(/\r?\n/)) lines.push('  ' + l)
        } else if (im.error) {
          lines.push('  识别失败：' + im.error)
        }
        lines.push('')
        lines.push('  注：这是本机视觉模型看到的画面描述，不是原文考证；')
        lines.push('      图里的文字、数字如需准确引用，请对照原图。')
        return [{ type: 'text', text: lines.join('\n') }]
      }

      const a = value.audio
      if (a) {
        lines.push('')
        lines.push('【声音】')
        if (a.reused) lines.push('  ♻ 复用已有声音结果（来源任务 ' + (a.reuseFromJob || '-') + '，key ' + (a.reuseKey || '-') + '）')
        if (a.soundMap) {
          for (const line of soundMapLines(a.soundMap)) lines.push('  ' + line)
        } else if (a.perceptionSummary) {
          for (const line of perceptionSummaryLines(a.perceptionSummary)) lines.push('  ' + line)
        } else {
          if (a.duration) lines.push('  时长 ' + Number(a.duration).toFixed(1) + ' 秒')
          if (a.contentClass && a.contentClass.kind !== 'speech') {
            lines.push('  ⚠ ' + a.contentClass.kind + '：' + (a.contentClass.note || ''))
          }
          if (a.changeSummary && a.changeSummary.count > 0) {
            lines.push('  ' + a.changeSummary.note)
            for (const c of (a.changes || []).slice(0, 4)) lines.push('    ' + c.at.toFixed(2) + 's ' + c.note)
          }
        }
        if (!a.soundMap && Array.isArray(a.soundEvents) && a.soundEvents.length) {
          for (const line of soundEventLines(a.soundEvents, { total: a.soundEventsTotal, truncated: a.soundEventsTruncated, query: a.soundEventQuery })) lines.push('  ' + line)
        }
        if (a.transcript) {
    // 2026-11-28：不再截断到 200 字。
    // 使用者反馈「转写印一句就断了」——截断会让人误以为只说了这些。
          lines.push('  文本：' + String(a.transcript))
          lines.push('  （自动识别，同音字可能错，引用前请核对音频）')
        }
        {
          const singLines = (Array.isArray(a.segments) && a.segments.some((s) => s && s.singingLike === true))
            ? singingSegmentLines(a.segments) : []
          if (singLines.length) lines.push('', ...singLines)
        }
      }
      const v = value.video
      if (v && v.report) {
        lines.push('')
        lines.push('【画面】')
        const body = v.report.split('\n').filter((l) => l.trim() && !l.startsWith('#')).slice(0, 8)
        for (const l of body) lines.push('  ' + l.replace(/^[-*]\s+/, '').slice(0, 100))
      }
      // 音视频互相印证（B+C）。放在画面之后——读者刚看完画面内容，
      // 正好判断「这些画面文字和转写对不对得上」。
      const cc = value.crossCheck
      if (cc) {
        lines.push('')
        lines.push('【文字 vs 画面】')
        lines.push('  ' + cc.note)
        if (Array.isArray(cc.subtitles) && cc.subtitles.length) {
          lines.push('')
          lines.push('  画面字幕（' + cc.withSubtitle + ' 格有字）：')
          for (const sub of cc.subtitles.slice(0, 10)) {
            lines.push('    ' + (sub.time || '?') + '  ' + String(sub.text).slice(0, 50))
          }
          if (cc.subtitles.length > 10) {
            lines.push('    …还有 ' + (cc.subtitles.length - 10) + ' 格，见报告')
          }
          lines.push('')
          lines.push('  注：画面是 OCR、转写是 ASR，两边都可能错。')
          lines.push('      不一致时不要直接判定谁对——看原文。')
        }
      }

      if (Array.isArray(value.sheets) && value.sheets.length) {
        lines.push('')
        lines.push('拼图 ' + value.sheets.length + ' 张已生成（' + value.outDir
          + '\\video\\sheets），逐格文字在 sheetTexts 里。')
      }
      // 画面活跃度（2026-12-05，锐评第 3 条）：结构化数字进回执。
      // 拼图只回答「这一刻有什么」，答不了「这段动没动」。
      const liv = value.videoLiveness
      if (liv && (liv.bitrateKbps != null || liv.sceneP50 != null)) {
        lines.push('')
        lines.push('【画面活跃度】')
        if (liv.bitrateKbps != null) {
          lines.push('  视频流码率：' + liv.bitrateKbps + ' kbps')
        }
        if (liv.sceneP50 != null) {
          lines.push('  帧间差：P50 ' + liv.sceneP50 + ' / P90 ' + (liv.sceneP90 ?? '?')
            + ' / 最大 ' + (liv.sceneMax ?? '?'))
        }
        if (liv.staticRatio != null) {
          lines.push('  几乎不动的帧占比：' + (liv.staticRatio * 100).toFixed(1) + '%'
            + (liv.staticRatio > 0.7
              ? '（⚠ 超过 70%——拼图可能很规整，但这片子本身接近静态）'
              : ''))
        }
      }
      lines.push('')
      lines.push('输出：' + value.outDir)
      return [{ type: 'text', text: lines.join('\n') }]
    },
  },
  async execute(args) {
    const raw = String((args && args.source) || '').trim().replace(/^"(.*)"$/, '$1').trim()
    if (!raw) throw new Error('toolbox_analyze: 需要 source（本地路径或直链）')
    const parsed = normalizeSource(raw)
    if (!parsed) throw new Error('toolbox_analyze: 无法识别的来源：' + raw)
    if (parsed.kind === 'local' && !existsSync(parsed.path)) {
      throw new Error('toolbox_analyze: 找不到文件 ' + parsed.path)
    }
    // 2026-11-28：B 站链接现在直接支持。
    //
    // 之前这里抛错，让人自己去 video_summary 下、再喂本地文件——
    // 使用者反馈：「我跑的六步里，只有这一步是在替两个工具之间的缝付账」。
    //
    // 现在内部先预下载，再跑两条流水线（见 startAnalyze 里的 biliSource 分支）。
    const isBili = parsed.kind === 'url' && /bilibili\.com|b23\.tv/i.test(parsed.url)
    const running = activeAnalyze()
    if (running) throw new Error('toolbox_analyze: 已有分析在跑（' + running.id + '），请用 toolbox_job 查询')

    const only = String((args && args.only) || 'both')
    const job = await startAnalyze(parsed.kind === 'local' ? parsed.path : parsed.url, {
      // B 站链接需要预下载（prosody 读不了 http，video_watch 能下）
      biliSource: isBili ? parsed.url : null,
      // 下载白名单：非 B 站直链需显式放行（2026-12-10）
      allowDirectUrl: args && args.allowDirectUrl === true,
      // 2026-12-07：图片不走音频/视频流水线，走识图流水线
      isImage: parsed.isImage === true,
      video: only !== 'audio',
      audio: only !== 'video',
      model: args && args.model,
      summary: !(args && args.summary === false),
      start: args && args.start,
      end: args && args.end,
      duration: args && args.duration,
      maxSheets: args && args.maxSheets,
      interval: args && args.interval,
      minInterval: args && args.minInterval,
      density: args && args.density,
      framesPerSheet: args && args.framesPerSheet,
      perRow: args && args.perRow,
      sheetWidth: args && args.sheetWidth,
      frameWidth: args && args.frameWidth,
      height: args && args.height,
      numCtx: args && args.numCtx,
      numPredict: args && args.numPredict,
      timeoutSec: args && args.timeoutSec,
      concurrency: args && args.concurrency,
      soundMap: args && args.soundMap === true,
      soundEventQuery: args && args.soundEventQuery,
      reuse: args && args.reuse !== false,
    })
    const waitSeconds = Math.max(30, Math.min(3600, Number(args && args.waitSeconds) || 900))
    const finished = await waitForAnalyze(job, waitSeconds * 1000)
    return analyzeToolResult(finished)
  },
}

const toolboxJobTool = {
  name: 'toolbox_job',
  description:
    '查任意一个工具箱任务的进度或结果。给 id 就行，自动判断任务类型（视频分析 / 截取 / 韵律 / 声纹分离 / 一站式分析）。'
    + '**启动任务用各自的工具（toolbox_analyze / media_clip / prosody_analyze / speaker_diarize），这个只查进度和拿结果，不启动任务。**'
    
    + '正在跑的任务返回进度和日志；已完成返回结果。'
    + '另外可以用 list: true 列出最近的任务。',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string', description: '任务 id（任何类型的都行）。' },
      includeDetail: {
        type: 'boolean',
        description: '是否带完整细节（视频的完整报告、韵律的逐帧曲线），默认 true。',
      },
      detail: {
        type: 'string',
        enum: ['brief', 'full'],
        description: '只对 prosody 任务有效：brief 默认只看感知摘要；full 看完整指标。',
      },
      list: { type: 'boolean', description: 'true 时列出最近的任务，不需要 id。' },
      kind: {
        type: 'string',
        enum: ['video', 'clip', 'prosody', 'diarize', 'analyze'],
        description: '和 list 一起用，只列某一类。',
      },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'list 时最多列几条，默认 20。' },
    },
    required: [],
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        ok: { type: 'boolean' },
        kind: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        id: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        status: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        stage: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        progress: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        // 2026-11-29 修：原来声明 array，但按 id 查询时返回 null，
        // 宿主按 schema 校验直接拦下 -> 这条调用 100% 失败。
        // 而每个工具的回执都写「用 toolbox_job({id}) 查进度」，
        // 等于工具在教用户一个错的用法。
        jobs: { oneOf: [{ type: 'array' }, { type: 'null' }] },
        result: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        error: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        note: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      },
    },
    render: (_args, value) => {
      if (!value) return [{ type: 'text', text: '没有结果' }]
      if (Array.isArray(value.jobs)) {
        if (!value.jobs.length) return [{ type: 'text', text: '没有任务' }]
        const lines = ['最近 ' + value.jobs.length + ' 个任务：']
        for (const j of value.jobs) {
          lines.push('  ' + (j.kind || '?') + '  ' + j.id + '  ' + (j.status || '') + (j.stage ? ' · ' + j.stage : ''))
        }
        return [{ type: 'text', text: lines.join('\n') }]
      }
      if (!value.ok) {
        return [{ type: 'text', text: '任务 ' + (value.id || '') + '（' + (value.kind || '?') + '）未完成：' + String(value.error || value.note || '') }]
      }
      const p = value.progress
      const parts = [value.kind + ' 任务 ' + value.id, String(value.status || '')]
      if (p && p.total) parts.push(p.done + '/' + p.total)
      if (value.stage) parts.push(value.stage)
      return [{ type: 'text', text: parts.join(' · ') }]
    },
  },
  async execute(args) {
    const wantList = Boolean(args && args.list)
    if (wantList) {
      const limit = Math.max(1, Math.min(100, Number(args && args.limit) || 20))
      const onlyKind = args && args.kind ? String(args.kind) : null
      const rows = []
      for (const item of JOB_KINDS) {
        if (onlyKind && item.kind !== onlyKind) continue
        let map
        try {
          map = item.map()
        } catch {
          continue
        }
        if (!map || typeof map.values !== 'function') continue
        for (const job of map.values()) {
          let pub
          try {
            pub = item.public(job)
          } catch {
            continue
          }
          rows.push({
            kind: item.kind,
            id: pub.id,
            status: pub.status,
            stage: pub.stage || null,
            createdAt: pub.createdAt || 0,
          })
        }
      }
      rows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      return { ok: true, jobs: rows.slice(0, limit), kind: onlyKind, id: null, status: null, stage: null, progress: null, result: null, error: null, note: null }
    }

    const id = String((args && args.id) || '').trim()
    if (!id) throw new Error('toolbox_job: 需要 id，或者传 list: true 列任务')
    const found = findJobAnyKind(id)
    if (!found) throw new Error('toolbox_job: 找不到任务 ' + id + '（任何类型都没有这个 id）')

    const includeDetail = !(args && args.includeDetail === false)
    let detail = null
    try {
      detail = found.spec.result(found.job, includeDetail, 1, false,
        args && args.detail === 'full' ? 'full' : 'brief')
    } catch (err) {
      detail = null
    }

    const pub = found.source === 'memory'
      ? (() => {
          try {
            return found.spec.public(found.job)
          } catch {
            return null
          }
        })()
      : found.job

    return {
      ok: Boolean(pub && (pub.status === 'done')),
      kind: found.kind,
      id,
      status: pub ? pub.status : null,
      stage: pub ? pub.stage : null,
      progress: pub && pub.progress ? pub.progress : null,
      result: detail,
      error: pub ? (pub.error || null) : null,
      note: found.source === 'disk'
        ? '这条是从磁盘读的历史任务，进程重启后内存里没有它'
        : null,
      jobs: null,
    }
  },
}

/**
 * 环境体检（2026-11-27）。
 *
 * 和 health 端点的区别：health 是给页面渲染用的（列原始事实），
 * doctor 是给 agent 用的（说清缺什么会导致什么不可用，以及磁盘占多少）。
 */
const toolboxDoctorTool = {
  name: 'toolbox_doctor',
  description:
    '环境出问题、功能用不了、或想确认本机能不能跑某项功能时，先调它体检（**日常正常分析不用调，它只体检不干活**）：依赖是否齐全、哪些功能因此不可用、各部分占多少磁盘。'
    + '遇到「找不到 ffmpeg」「模型不可用」「磁盘满了」这类问题，先调它，不用让用户去翻页面底部。'
    + '返回 dependencies（每项是否可用 + 缺了影响什么）、features（每个功能能不能用）、'
    + 'disk（各目录占用）、suggestion（一句话建议，没有问题时为 null）。',
  parameters: { type: 'object', properties: {} },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        ok: { type: 'boolean' },
        dependencies: { type: 'object' },
        features: { type: 'object' },
        disk: { type: 'object' },
        diskTotalMB: { type: 'number' },
        suggestion: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        paths: { type: 'object' }
      }
    },
    render: (_args, v) => {
      if (!v || !v.ok) return [{ type: 'text', text: '体检失败：' + String((v && v.error) || '') }]
      const lines = []
      const deps = v.dependencies || {}
      // optional 的项缺了不算「必须装」——单独一栏说，免得用户以为全坏了。
      const missing = Object.keys(deps).filter((k) => !deps[k].ok && !deps[k].optional)
      const missingOptional = Object.keys(deps).filter((k) => !deps[k].ok && deps[k].optional)
      if (missing.length === 0) {
        lines.push('依赖齐全')
      } else {
        lines.push('缺 ' + missing.length + ' 项依赖：')
        for (const k of missing) {
          lines.push('  · ' + deps[k].label + ' — ' + (deps[k].blocks || []).join('、') + ' 不可用')
          if (deps[k].fix) lines.push('    装法：' + deps[k].fix)
        }
      }
      // 可选依赖（Ollama 那档、转写模型）缺了不影响主流程，但要说清楚缺什么。
      if (missingOptional.length) {
        lines.push('')
        lines.push('可选组件缺失（不影响别的功能，只少这几样）：')
        for (const k of missingOptional) {
          const d = deps[k]
          lines.push('  · ' + d.label + '：' + (d.value || '不可用'))
          if (d.fix) lines.push('    修法：' + d.fix)
        }
      }
      const feats = v.features || {}
      const off = Object.keys(feats).filter((k) => !feats[k])
      if (off.length) {
        lines.push('')
        lines.push('不可用的功能：' + off.join('、'))
      }
      if (v.disk && Object.keys(v.disk).length) {
        lines.push('')
        lines.push('磁盘占用（合计 ' + Math.round(v.diskTotalMB || 0) + ' MB）：')
        for (const k of Object.keys(v.disk)) {
          const mb = v.disk[k]
          if (mb >= 1) lines.push('  ' + k + ': ' + Math.round(mb) + ' MB')
        }
      }
      if (v.suggestion) {
        lines.push('')
        lines.push('建议：' + v.suggestion)
      }
      return [{ type: 'text', text: lines.join('\n') }]
    }
  },
  async execute() {
    const h = await collectHealth()

    // ---------------------------------------------------------------- 依赖
    const dependencies = {
      ffmpeg: {
        ok: Boolean(h.ffmpegExists),
        label: 'ffmpeg',
        value: h.ffmpeg,
        blocks: ['视频逐帧观看', '片段截取', '韵律分析', '一站式分析'],
        fix: '对 DSH 说一句「帮我装 ffmpeg」，它会用系统包管理器装。'
        + '（手动装：winget install Gyan.FFmpeg）',
        autoInstall: false
      },
      python: {
        ok: Boolean(h.pythonExists),
        label: 'Python 运行时',
        value: h.python,
        blocks: ['韵律分析', '批量导入', '声纹比对', '说话人聚类/分离', '特征评测'],
        fix: '通常随 DSH 自带；确认 DSH 安装完整'
      },
      librosa: (() => {
        const p = probePythonDeps()
        const lib = p.librosa || { ok: false, err: '未探测' }
        return {
          ok: Boolean(lib.ok),
          label: 'librosa',
          value: lib.ok ? '可 import' : (lib.err || null),
          blocks: ['韵律分析', '批量导入'],
          fix: '点下面的按钮自动装（约 400 MB，1-2 分钟）',
        autoInstall: true,
        packages: ['librosa', 'soundfile', 'scipy', 'numpy']
        }
      })(),
      ytdlp: {
        ok: Boolean(h.ytdlpExists),
        label: 'yt-dlp',
        value: h.ytdlp,
        blocks: ['B 站链接下载'],
        fix: '点下面的按钮自动装（约 15 MB）',
        autoInstall: true,
        packages: ['yt-dlp']
      },
      ollama: {
        ok: Boolean(h.ollamaOK),
        label: 'Ollama（省 token 那档）',
        value: h.ollama,
        blocks: ['视频逐帧观看（走本地模型时）'],
        // 2026-11-29：把时间成本写出来。
        // 之前只写「帮我装 Ollama」，用户以为是几分钟，
        // 实测有人装了 1-2 小时还没完，直接放弃。
        fix: '装 Ollama + 拉模型大约要 1-2 小时（安装包约 100 MB，模型约 3 GB），'
          + '网络慢更久。装完要重启一次 DSH。'
          + '——如果不想等，可以改用上面那个「DSH 自带模型」，立刻能用，只是花 token。',
        autoInstall: false,
        // 这一项不是「必须」，是「选这条路才要」
        optional: true
      },
      // 「花 token」那一档：DSH 自带的模型（2026-11-29 新增）
      //
      // 放在 Ollama 前面，因为它是**快的那条路**。
      // doctor 的列表顺序本身就是引导：先说快的，再说慢的。
      dshModel: {
        ok: Boolean(h.dshLlmAvailable && Array.isArray(h.dshModels) && h.dshModels.length > 0),
        label: 'DSH 自带的模型（花 token 那档）',
        value: Array.isArray(h.dshModels) && h.dshModels.length
          ? (h.dshModels.filter((m) => m.canSeeImage).map((m) => m.model).slice(0, 3).join(', ')
             || (h.dshModels.length + ' 个模型，但没有支持图片的'))
          : null,
        blocks: ['视频逐帧观看（走 DSH 模型时）'],
        fix: h.dshLlmAvailable
          ? '在配置页把「模型来源」选成 DSH，然后选一个支持图片的模型。'
            + '不需要装任何东西，立即能用，但会消耗你 DSH 账号的 token。'
          : '这台 DSH 没有模型服务，只能走 Ollama 那一档。',
        autoInstall: false,
        optional: true
      },
      visionModel: {
        ok: Array.isArray(h.models) && h.models.length > 0,
        label: '本地视觉模型',
        value: (h.models || []).slice(0, 3).join(', ') || null,
        blocks: ['视频逐帧观看（走本地模型时）'],
        fix: '对 DSH 说一句「帮我拉 qwen3.5:4b 模型」。'
          + '约 3 GB，下载时间看网速（可能几十分钟到几小时）。'
          + '——不想等就用上面那个「DSH 自带的模型」。',
        autoInstall: false,
        optional: true
      },
      resemblyzer: {
        ok: Boolean(h.speakerModelAvailable),
        label: '声纹模型',
        value: h.speakerModelAvailable ? '可用' : null,
        blocks: ['声纹比对', '说话人聚类/分离'],
        fix: '点下面的按钮自动装（约 20 MB）',
        autoInstall: true,
        packages: ['resemblyzer', 'webrtcvad-wheels']
      },
      // 转写模型（2026-12-16 补，用户反馈）。
      //
      // 之前 doctor 只查 python 包、不查模型文件：包都在 → 不报缺 →
      // 第一次跑 prosody_analyze 才蹦 no_model，部署方无从下手。
      // 这一项同时看两件事（缺哪个说哪个）：
      //   包 sherpa_onnx 不在  → 走 install-deps
      //   包在但模型不在      → 走 download-models（163 MB，有自动按钮）
      transcribeModel: (() => {
        const py = probePythonDeps()
        const pkg = py.sherpa_onnx || { ok: false, err: '未探测' }
        const detail = h.modelFiles && h.modelFiles.sensevoiceDetail ? h.modelFiles.sensevoiceDetail : null
        const modelOK = Boolean(detail && detail.ok)
        const blocked = []
        if (!pkg.ok) blocked.push('sherpa-onnx 包没装')
        if (!modelOK) blocked.push('模型文件不在' + (detail && detail.missing && detail.missing.length
          ? '（缺 ' + detail.missing.join('、') + '）' : ''))
        // 两条路都通才算可用
        const ok = Boolean(pkg.ok) && modelOK
        let value = null
        if (ok) {
          value = '可用' + (detail && detail.dir ? '（' + detail.dir + '）' : '')
        } else {
          value = blocked.join('；')
        }
        return {
          ok,
          label: '转写模型（SenseVoice）',
          value,
          // 缺了这两样，这几件事做不了。转写本身是 prosody_analyze 的可选步骤，
          // 所以不列进 features 的硬门槛，但要在 doctor 里明确说出来。
          blocks: ok ? [] : ['语音转文字（prosody_analyze 的 transcript）', 'toolbox_analyze 的声音部分'],
          fix: ok ? null
            : (!pkg.ok
                ? '点下面的按钮装 sherpa-onnx 包（约 40 MB）；装完如果还报模型缺，再用下面的「下载模型」。'
                : '点下面的按钮下载 SenseVoice 模型（约 163 MB），会自动解包到位：'
                  + (detail && detail.dir ? detail.dir : '~/.dsh/speech-to-text/sensevoice/models/sensevoice-onnx')),
          autoInstall: !pkg.ok,
          packages: pkg.ok ? undefined : ['sherpa-onnx'],
          // 模型可以走 download-models 路由（前端「下载模型」按钮）
          modelKey: ok ? undefined : 'sensevoice',
          optional: true
        }
      })(),
      transcriptPostprocess: (() => {
        const py = probePythonDeps()
        const pkg = Boolean(py.sherpa_onnx && py.sherpa_onnx.ok)
        const convert = Boolean(py.zhconv && py.zhconv.ok)
        const modelOK = Boolean(h.modelFiles && h.modelFiles.punctuation)
        const ok = pkg && convert && modelOK
        return {
          ok,
          label: '转写后处理（简体 + 标点）',
          value: ok ? '可用' : [pkg ? null : 'sherpa-onnx 包', convert ? null : 'zhconv 包', modelOK ? null : 'CT-Transformer 模型'].filter(Boolean).join('；') + '缺失',
          blocks: ok ? [] : ['转写后处理（原转写仍可用；回执会标明降级）'],
          fix: ok ? null : '安装 sherpa-onnx、zhconv，并将 CT-Transformer ONNX 模型放到 '
            + ((h.modelFiles && h.modelFiles.punctuationDir) || '~/.dsh/xiyoungtools/models/punct-ct-transformer') + '（model.onnx 与 tokens.json）。',
          optional: true,
        }
      })()
    }

    // ---------------------------------------------------------------- 功能
    const features = {
      '视频逐帧观看': Boolean(h.ffmpegExists) && Boolean(h.ytdlpExists) && Boolean(h.ollamaOK),
      '片段截取': Boolean(h.ffmpegExists),
      '韵律分析': Boolean(h.ffmpegExists) && Boolean(h.pythonExists),
      '转写后处理': Boolean(h.modelFiles && h.modelFiles.punctuation)
        && Boolean(h.pythonDeps && h.pythonDeps.sherpa_onnx && h.pythonDeps.sherpa_onnx.ok
          && h.pythonDeps.zhconv && h.pythonDeps.zhconv.ok),
      '批量导入': Boolean(h.ffmpegExists) && Boolean(h.pythonExists),
      '声纹比对': Boolean(h.pythonExists) && Boolean(h.speakerModelAvailable),
      '说话人聚类/分离': Boolean(h.pythonExists) && Boolean(h.speakerModelAvailable),
      '特征评测': Boolean(h.pythonExists)
    }

    // ---------------------------------------------------------------- 磁盘
    // 2026-12-02：只统计还在产出的目录。
    // batches / clusters / bench 是已砍工具的目录，h.*Root 已经是 undefined，
    // 留着只会误导（看起来像还有这三类任务）。analyze 之前漏了，补上。
    const roots = {
      runs: h.workRoot,
      clips: h.clipRoot,
      prosody: h.prosodyRoot,
      analyze: h.analyzeRoot,
      diarize: h.diarizeRoot,
      cache: VIDEO_CACHE_ROOT
    }
    const disk = {}
    let diskTotalMB = 0
    for (const [k, p] of Object.entries(roots)) {
      if (!p) continue
      try {
        if (!existsSync(p)) continue
        const mb = dirSize(p) / (1024 * 1024)
        disk[k] = Math.round(mb * 10) / 10
        diskTotalMB += mb
      } catch {
        /* 目录不存在或没权限 */
      }
    }
    diskTotalMB = Math.round(diskTotalMB)

    // ---------------------------------------------------------------- 建议
    let suggestion = null
    const missingDeps = Object.keys(dependencies).filter((k) => !dependencies[k].ok)
    if (missingDeps.includes('ffmpeg')) {
      suggestion = '先装 ffmpeg——没有它所有音视频功能都用不了。'
    } else if (missingDeps.includes('python')) {
      suggestion = 'Python 运行时不可用，DSH 安装可能不完整。'
    } else if (missingDeps.includes('ollama') || missingDeps.includes('visionModel')) {
      suggestion = '视频逐帧观看需要 Ollama + 视觉模型；其他功能不受影响。'
    } else if (missingDeps.includes('ytdlp')) {
      suggestion = '没有 yt-dlp，只能处理本地文件，B 站链接不可用。'
    } else if (missingDeps.includes('resemblyzer')) {
      suggestion = '声纹相关功能需要 resemblyzer；韵律和截取不受影响。'
    } else if (disk.cache && disk.cache > 2048) {
      suggestion = '下载缓存已占 ' + Math.round(disk.cache) + ' MB，'
        + '可以用 toolbox_cache_clean({ kind: "cache" }) 清理。'
    } else if (diskTotalMB > 10240) {
      suggestion = '中间产物累计超过 10 GB，'
        + '可以用 toolbox_cache_clean({ kind: "all", maxAgeDays: 7 }) 清掉 7 天前的。'
    }

    return {
      ok: true,
      dependencies,
      features,
      disk,
      diskTotalMB,
      suggestion,
      paths: {
        toolboxHome: h.toolboxHome,
        labelFile: h.labelFile,
        cache: VIDEO_CACHE_ROOT
      }
    }
  }
}

const cacheCleanTool = {
  name: 'toolbox_cache_clean',
  description:
    '磁盘被中间产物占满、想腾地方时用。**它只删中间产物，报告和成品片段默认保留；别当删除工具乱清。**清理工具箱的中间产物：视频分析只保留报告/摘要/拼图，删掉下载的源视频和抽出的帧；'
    + '截取保留成品片段，删掉下载的源素材；韵律分析保留 prosody.json，删掉解码出来的 wav。'
    + '默认只清中间产物；all=true 连任务目录一起删（includeOutputs=true 时连成品片段也删）。'
    + 'maxAgeDays 可以只清多少天以前的。返回释放的字节数。',
  parameters: {
    type: 'object',
    properties: {
      kind: {
        type: 'string',
        enum: ['all', 'runs', 'clips', 'prosody', 'analyze', 'diarize', 'cache'],
        description: '清哪一类，默认 all。'
      },
      all: { type: 'boolean', description: '连任务目录一起删，默认只清中间产物。' },
      includeOutputs: { type: 'boolean', description: 'all=true 时是否连成品片段（mp4/mp3）也删，默认 false。' },
      maxAgeDays: { type: 'number', description: '只清多少天以前的，默认全部。' }
    }
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        ok: { type: 'boolean' },
        freedBytes: { type: 'number' },
        touched: { type: 'number' },
        removedJobs: { type: 'number' },
        parts: { type: 'array' }
      }
    },
    render: (_args, value) => [{
      type: 'text',
      text: '已清理，释放 ' + Math.max(1, Math.round(((value && value.freedBytes) || 0) / 1024)) + ' KB'
        + (value && value.removedJobs ? '，删除 ' + value.removedJobs + ' 个任务' : '')
    }]
  },
  async execute(args) {
    const kind = String((args && args.kind) || 'all')
    const options = {
      all: args && args.all === true,
      includeOutputs: args && args.includeOutputs === true,
      maxAgeDays: Number(args && args.maxAgeDays) || 0
    }
    return kind === 'all' ? cleanAll(options) : cleanKind(kind, options)
  }
}
// ---------------------------------------------------------------------------
// 片段截取：本地文件 / 直链 / B 站链接 → 截取指定起始与长度的片段
// ---------------------------------------------------------------------------

const CLIP_ROOT = process.env.XIYOUNG_CLIP_ROOT || path.join(TOOLBOX_HOME, 'clips')
const MAX_CLIP_SECONDS = 3600
const MEDIA_EXT = new Set(['.mp4', '.mkv', '.webm', '.mov', '.avi', '.flv', '.ts', '.m4v', '.mp3', '.m4a', '.aac', '.wav', '.flac', '.ogg', '.opus', '.wma'])

/** @type {Map<string, any>} */
const clips = new Map()

const FFPROBE = findCommand('ffprobe', [path.join(process.env.ProgramData || 'C:\\ProgramData', 'chocolatey', 'bin')])

/**
 * 图片后缀（2026-12-07 识图入口）。
 * 只认扩展名——图片和音频/视频靠扩展名区分，这是唯一可靠的判据。
 */
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif', '.tif', '.tiff'])

/** 路径是不是图片文件（按扩展名判断）。 */
function isImagePath(p) {
  if (!p) return false
  return IMAGE_EXTS.has(path.extname(String(p)).toLowerCase())
}

function normalizeSource(raw) {
  const text = String(raw || '').trim().replace(/^"(.*)"$/, '$1').trim()
  if (!text) return null
  if (/^file:\/\//i.test(text)) {
    try {
      const p = fileURLToPath(text)
      // 2026-12-07：图片在 kind 上仍算 local（调用方都按 local 取 path），
      // 但加 isImage 标记，让识图流水线知道该走哪条路。
      return { kind: 'local', path: p, isImage: isImagePath(p) }
    } catch {
      return null
    }
  }
  if (text.startsWith('~')) {
    const p = path.join(homedir(), text.slice(1))
    return { kind: 'local', path: p, isImage: isImagePath(p) }
  }
  if (/^[a-zA-Z]:[\\/]/.test(text) || text.startsWith('\\\\') || text.startsWith('/')) {
    return { kind: 'local', path: text, isImage: isImagePath(text) }
  }
  if (/^BV[0-9A-Za-z]+$/.test(text)) return { kind: 'url', url: 'https://www.bilibili.com/video/' + text }
  try {
    const url = new URL(text)
    if (url.protocol === 'http:' || url.protocol === 'https:') return { kind: 'url', url: url.toString() }
  } catch {
    /* not a URL */
  }
  try {
    const resolved = path.resolve(text)
    if (existsSync(resolved)) return { kind: 'local', path: resolved, isImage: isImagePath(resolved) }
  } catch {
    /* unresolvable */
  }
  return null
}

function parseSeconds(value) {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  const text = String(value).trim()
  if (!text) return null
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text)
  const parts = text.split(':').map((piece) => piece.trim())
  if (parts.length < 2 || parts.length > 3) return null
  const nums = parts.map((piece) => Number(piece))
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null
  return parts.length === 3
    ? nums[0] * 3600 + nums[1] * 60 + nums[2]
    : nums[0] * 60 + nums[1]
}

function formatClock(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0))
  const hh = Math.floor(total / 3600)
  const mm = Math.floor((total % 3600) / 60)
  const ss = total % 60
  const pad = (n) => String(n).padStart(2, '0')
  return (hh > 0 ? pad(hh) + ':' : '') + pad(mm) + ':' + pad(ss)
}

/** 同步探测时长（毫秒级，用于参数校验）。探测失败返回 0。 */
function probeDurationSync(file) {
  if (!FFPROBE) return 0
  try {
    const res = spawnSync(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration',
      '-of', 'default=nw=1:nk=1', file], { timeout: 15000, windowsHide: true, encoding: 'utf8' })
    if (res.status !== 0) return 0
    const value = Number(String(res.stdout || '').trim())
    return Number.isFinite(value) && value > 0 ? value : 0
  } catch {
    return 0
  }
}

function probeMedia(file) {
  return new Promise((resolve) => {
    if (!FFPROBE) return resolve(null)
    let out = ''
    let child
    try {
      child = spawn(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { windowsHide: true })
    } catch {
      return resolve(null)
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { out += chunk })
    child.on('error', () => resolve(null))
    child.on('close', () => {
      try {
        const data = JSON.parse(out || '{}')
        const streams = Array.isArray(data.streams) ? data.streams : []
        const video = streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic))
        const audio = streams.find((s) => s.codec_type === 'audio')
        resolve({
          duration: Number(data.format && data.format.duration) || 0,
          size: Number(data.format && data.format.size) || 0,
          formatName: (data.format && data.format.format_name) || '',
          hasVideo: Boolean(video),
          hasAudio: Boolean(audio),
          width: video ? Number(video.width) || 0 : 0,
          height: video ? Number(video.height) || 0 : 0,
          videoCodec: video ? String(video.codec_name || '') : '',
          audioCodec: audio ? String(audio.codec_name || '') : ''
        })
      } catch {
        resolve(null)
      }
    })
  })
}

function runProcess(command, args, onLine, options = {}) {
  return new Promise((resolve) => {
    let child
    try {
      // ⚠️ 必须显式传 env，否则子进程拿不到 PYTHONIOENCODING。
      // 踩过的坑（2026-11-26）：这里原来只传 windowsHide 和 cwd，
      // python 在 Windows 上就按默认的 GBK 写 stdout/stderr，
      // Node 端 setEncoding('utf8') 去解 GBK 字节 → 中文全成乱码。
      // 表现是「数字能读、文字全废」，因为数字是 ASCII 不受影响。
      //
      // 所有 python 任务（video/prosody/clip/batch/cluster/diarize/bench）
      // 都走 pythonEnv()，那里有 PYTHONIOENCODING=utf-8；只有 runProcess
      // 这条路径（speaker_compare 在用）漏了。现在补上。
      child = spawn(command, args, {
        windowsHide: true,
        cwd: options.cwd,
        env: options.env || pythonEnv(),
      })
    } catch (error) {
      resolve({ code: -1, error: String(error && error.message ? error.message : error) })
      return
    }
    if (options.onChild) options.onChild(child)
    let tail = ''
    const handle = (chunk) => {
      const text = String(chunk).replace(/\r/g, '')
      tail = (tail + text).slice(-4000)
      if (onLine) onLine(text)
    }
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', handle)
    child.stderr.on('data', handle)
    child.on('error', (error) => resolve({ code: -1, error: String(error && error.message ? error.message : error), tail }))
    child.on('close', (code) => resolve({ code: code === null ? -1 : code, tail }))
  })
}

function appendClipLog(clip, chunk) {
  pumpLog(clip, chunk, {
    onLine(text) {
      if (text.startsWith('[clip]')) {
        const stage = text.replace(/^\[clip\]\s*/, '')
        if (stage) clip.stage = stage
      }
    },
  })
}

function publicClip(clip) {
  return {
    id: clip.id,
    kind: 'clip',
    source: clip.source,
    sourceKind: clip.sourceKind,
    status: clip.status,
    stage: clip.stage || null,
    createdAt: clip.createdAt,
    endedAt: clip.endedAt || null,
    error: clip.error || null,
    start: clip.start,
    duration: clip.duration,
    mode: clip.mode,
    outputPath: clip.outputPath || null,
    outputName: clip.outputName || null,
    outputBytes: clip.outputBytes || 0,
    media: clip.media || null,
    analyze: clip.analyze !== false,
    prosodyId: clip.prosodyId || null,
    log: clip.log.slice(-160)
  }
}

function writeClipMeta(clip) {
  try {
    writeFileSync(path.join(clip.outDir, 'clip.json'), JSON.stringify(publicClip(clip), null, 2), 'utf8')
  } catch {
    /* best effort */
  }
}

function activeClip() {
  return [...clips.values()].find((clip) => clip.status === 'running' || clip.status === 'queued')
}

function safeFileName(raw) {
  const base = String(raw || '').trim().replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '')
  return base.slice(0, 80)
}

function startClip(options) {
  const id = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14) + '-' + randomUUID().slice(0, 8)
  const outDir = path.join(CLIP_ROOT, id)
  mkdirSync(outDir, { recursive: true })
  let logStream = null
  try {
    logStream = createWriteStream(path.join(outDir, 'clip.log'), { flags: 'a' })
    logStream.on('error', () => {})
  } catch {
    logStream = null
  }

  const clip = {
    id,
    kind: 'clip',
    source: options.source,
    sourceKind: options.sourceKind,
    sourceUrl: options.sourceUrl || null,
    localPath: options.localPath || null,
    allowDirectUrl: options.allowDirectUrl === true,
    start: options.start,
    duration: options.duration,
    mode: options.mode,
    name: options.name || null,
    analyze: options.analyze !== false,
    prosodyId: null,
    outDir,
    status: 'queued',
    stage: '准备中',
    createdAt: Date.now(),
    endedAt: null,
    error: null,
    log: [],
    outputPath: null,
    outputName: null,
    outputBytes: 0,
    media: null,
    child: null,
    logStream,
    finalized: false
  }
  clips.set(id, clip)
  pruneMap(clips)
  writeClipMeta(clip)

  clip.status = 'running'
  void runClipJob(clip).catch((error) => {
    clip.error = String(error && error.message ? error.message : error)
    finishClip(clip)
  })
  return clip
}

async function runClipJob(clip) {
  appendClipLog(clip, '[clip] 准备素材')
  writeClipMeta(clip)

  let input = clip.localPath
  if (clip.sourceKind === 'url') {
    // 下载白名单：直链默认只放行 B 站，其它主机需显式开开关。
    assertDownloadHostAllowed(clip.sourceUrl, clip.allowDirectUrl)
    if (!YTDLP) throw new Error('找不到 yt-dlp，无法下载链接；可以改用本地文件路径')
    appendClipLog(clip, '[clip] 下载链接素材')
    const downloaded = await runProcess(YTDLP, [
      '-f', 'bv*+ba/b',
      '--no-playlist',
      '--no-warnings',
      '-o', path.join(clip.outDir, 'source.%(ext)s'),
      clip.sourceUrl
    ], (chunk) => appendClipLog(clip, chunk), { onChild: (child) => { clip.child = child } })
    if (downloaded.code !== 0) {
      throw new Error('下载失败：' + (downloaded.tail || '').split('\n').filter(Boolean).slice(-3).join(' '))
    }
    const produced = readdirSync(clip.outDir).filter((file) => file.startsWith('source.') && MEDIA_EXT.has(path.extname(file).toLowerCase()))
    if (!produced.length) throw new Error('下载完成但没找到媒体文件')
    input = path.join(clip.outDir, produced[0])
  }

  if (!input || !existsSync(input)) throw new Error('找不到源文件：' + String(clip.source))

  appendClipLog(clip, '[clip] 读取媒体信息')
  const media = await probeMedia(input)
  clip.media = media
  if (!media || (!media.hasVideo && !media.hasAudio)) {
    throw new Error('这个文件里没有可用的音频或视频轨')
  }
  const total = media.duration
  if (!total || total <= 0) throw new Error('读不出时长，可能不是完整的媒体文件')
  if (clip.start >= total) {
    throw new Error('起始时间 ' + formatClock(clip.start) + ' 超过了素材总长 ' + formatClock(total))
  }
  let duration = clip.duration
  if (duration === null || duration === undefined) duration = total - clip.start
  duration = Math.min(duration, total - clip.start, MAX_CLIP_SECONDS)
  if (!(duration > 0.05)) throw new Error('截取长度太短（至少 0.1 秒）')
  clip.duration = Number(duration.toFixed(3))

  const videoMode = media.hasVideo
  const ext = videoMode ? '.mp4' : '.mp3'
  // 文件名默认格式：clip_<秒数>s_<长度>s。以前用 formatClock 的 mm:ss 去冒号
  // 得「0123」，同一个 83 秒既能写成 83 又能写成 01:23，文件名却只有 0123，
  // 读者分不清是 1 分 23 秒还是 123 秒（2026-12-01 验收提出）。
  // 现在直接写秒数：clip_83s_5s，无歧义。
  const stem = safeFileName(clip.name) || ('clip_' + Math.round(clip.start) + 's_' + Math.round(clip.duration) + 's')
  const outputName = stem.toLowerCase().endsWith(ext) ? stem : stem + ext
  const outputPath = path.join(clip.outDir, outputName)

  const args = ['-hide_banner', '-y', '-ss', String(clip.start), '-i', input, '-t', String(clip.duration)]
  if (videoMode && clip.mode === 'fast') {
    args.push('-c', 'copy', '-avoid_negative_ts', 'make_zero')
  } else if (videoMode) {
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p')
    if (media.hasAudio) args.push('-c:a', 'aac', '-b:a', '192k')
    else args.push('-an')
    args.push('-movflags', '+faststart')
  } else {
    args.push('-vn', '-c:a', 'libmp3lame', '-b:a', '192k')
  }
  args.push(outputPath)

  appendClipLog(clip, '[clip] 截取 ' + formatClock(clip.start) + ' 起 ' + clip.duration.toFixed(2) + ' 秒（' + (clip.mode === 'fast' && videoMode ? '快速流复制' : '精确重编码') + '）')
  const result = await runProcess(FFMPEG, args, (chunk) => appendClipLog(clip, chunk), { onChild: (child) => { clip.child = child } })
  if (result.code !== 0 || !existsSync(outputPath)) {
    throw new Error('ffmpeg 截取失败：' + (result.tail || '').split('\n').filter(Boolean).slice(-3).join(' '))
  }

  clip.outputPath = outputPath
  clip.outputName = outputName
  try {
    clip.outputBytes = statSync(outputPath).size
  } catch {
    clip.outputBytes = 0
  }
  appendClipLog(clip, '[clip] 完成 ' + outputName + '（' + Math.max(1, Math.round(clip.outputBytes / 1024)) + ' KB）')
  finishClip(clip)

  // 截取完直接分析：一段截出来的音频，最有用的下一步就是看它的韵律。
  if (clip.analyze !== false && clip.status === 'done') {
    try {
      const job = startProsody(clip.outputPath, {})
      clip.prosodyId = job.id
      writeClipMeta(clip)
      appendClipLog(clip, '[clip] 已交给韵律分析：' + job.id)
    } catch (error) {
      appendClipLog(clip, '[clip] 自动分析没能启动：' + String(error && error.message ? error.message : error))
    }
  }
}

function finishClip(clip) {
  if (clip.finalized) return
  clip.finalized = true
  clip.endedAt = Date.now()
  if (clip.outputPath && existsSync(clip.outputPath)) {
    clip.status = 'done'
    clip.stage = '已完成'
  } else {
    clip.status = 'error'
    clip.stage = '失败'
    if (!clip.error) clip.error = '没有生成输出文件'
    appendClipLog(clip, '[clip] ' + clip.error)
  }
  if (clip.logStream) {
    try {
      clip.logStream.end()
    } catch {
      /* closed */
    }
    clip.logStream = null
  }
  writeClipMeta(clip)
}

function loadClips() {
  try {
    const entries = readdirSync(CLIP_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        let mtime = 0
        try {
          mtime = statSync(path.join(CLIP_ROOT, entry.name)).mtimeMs
        } catch {
          mtime = 0
        }
        return { name: entry.name, mtime }
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, MAX_JOBS())
    for (const entry of entries) {
      if (clips.has(entry.name)) continue
      const outDir = path.join(CLIP_ROOT, entry.name)
      let meta = {}
      try {
        meta = JSON.parse(readFileSync(path.join(outDir, 'clip.json'), 'utf8'))
      } catch {
        meta = {}
      }
      const outputPath = meta.outputPath || null
      const ok = outputPath && existsSync(outputPath)
      clips.set(entry.name, {
        id: entry.name,
        kind: 'clip',
        source: meta.source || '',
        sourceKind: meta.sourceKind || 'local',
        start: meta.start || 0,
        duration: meta.duration || 0,
        mode: meta.mode || 'precise',
        outDir,
        status: ok ? 'done' : 'error',
        stage: ok ? '已完成' : '失败',
        createdAt: meta.createdAt || entry.mtime,
        endedAt: meta.endedAt || null,
        error: ok ? null : (meta.error || '上次运行被中断'),
        outputPath: ok ? outputPath : null,
        outputName: meta.outputName || (outputPath ? path.basename(outputPath) : null),
        outputBytes: meta.outputBytes || 0,
        media: meta.media || null,
        log: [],
        child: null,
        logStream: null,
        finalized: true
      })
    }
  } catch {
    /* history is best effort */
  }
}

async function waitForClip(clip, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (clip.status === 'done' || clip.status === 'error') return clip
    await new Promise((resolve) => setTimeout(resolve, 700))
  }
  return clip
}

function clipToolResult(clip) {
  const done = clip.status === 'done'
  return {
    ok: done,
    clipId: clip.id,
    status: clip.status,
    stage: clip.stage || null,
    source: clip.source,
    start: clip.start,
    // start 单位始终是「秒」（2026-12-01 验收确认）：接受 mm:ss 输入，
    // 但返回只给秒数，别让读者自己去猜 0123 是 1:23 还是 123 秒。
    startSeconds: clip.start,
    duration: clip.duration,
    mode: clip.mode,
    outputPath: done ? clip.outputPath : null,
    outputName: done ? clip.outputName : null,
    outputBytes: clip.outputBytes || 0,
    media: clip.media || null,
    error: clip.error || null,
    note: done ? null : '任务仍在后台运行；请调用 toolbox_job({ id }) 查询，不要重复提交。',
    log: clip.log.slice(-15)
  }
}

const mediaClipTool = {
  name: 'media_clip',
  description:
    '只想从一段音视频里截出一小段（比如某句话、某个片段）时用。**要完整分析整段用 toolbox_analyze，要测韵律数字用 prosody_analyze。**从一段视频或音频里截取指定起始与长度的片段。source 可以是本地文件路径（如 D:\\\\media\\\\a.mp4，或 file:///...）、直链，或 B 站链接/BV 号。'
    + 'start 必填，支持秒数或 mm:ss / hh:mm:ss；duration 或 end 二选一（都不给就截到结尾）。'
    + 'mode=precise（默认，重编码、帧级精确）或 fast（流复制、秒级但起点会对齐到关键帧）。'
    + '有视频轨输出 mp4，纯音频输出 mp3。默认最多等 300 秒；超时返回 status=running 和 clipId，用 toolbox_job({ id }) 查。',
  parameters: {
    type: 'object',
    properties: {
      source: {
        type: 'string',
        description: '本地文件路径、http(s) 直链，或 B 站链接 / BV 号。'
      },
      start: {
        type: 'string',
        description: '起始时间：秒数（如 83.5）或 mm:ss / hh:mm:ss（如 01:23）。'
      },
      duration: {
        type: 'string',
        description: '截取长度：秒数或 mm:ss；与 end 二选一。'
      },
      end: {
        type: 'string',
        description: '结束时间：秒数或 mm:ss / hh:mm:ss；与 duration 二选一。'
      },
      mode: {
        type: 'string',
        enum: ['precise', 'fast'],
        description: 'precise=重编码帧级精确（默认）；fast=流复制，快但起点对齐关键帧。'
      },
      name: {
        type: 'string',
        description: '输出文件名（不含扩展名），默认按起始时间和长度自动命名。'
      },
      waitSeconds: {
        type: 'integer',
        minimum: 10,
        maximum: 1800,
        description: '本次调用最多等多少秒，默认 300。'
      },
      allowDirectUrl: { type: 'boolean', description: '下载白名单开关：默认只允许 B 站链接；其它 http/https 直链需显式传 true 才下载。' }
    },
    required: ['source', 'start']
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        ok: { type: 'boolean' },
        clipId: { type: 'string' },
        status: { type: 'string' },
        stage: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        source: { type: 'string' },
        start: { type: 'number' },
        startSeconds: { type: 'number' },
        duration: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        mode: { type: 'string' },
        outputPath: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        outputName: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        outputBytes: { type: 'number' },
        media: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        error: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        note: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        log: { type: 'array' }
      }
    },
    render: (_args, value) => [{
      type: 'text',
      text: value && value.ok
        ? ('已截取：' + value.outputName + '（' + Math.max(1, Math.round((value.outputBytes || 0) / 1024)) + ' KB）\n' + value.outputPath)
        : ('截取未完成（' + (value && value.status) + '）：' + String((value && (value.error || value.note)) || ''))
    }]
  },
  async execute(args) {
    const prepared = prepareClipRequest(args)
    if (prepared.error) throw new Error('media_clip: ' + prepared.error)
    const running = activeClip()
    if (running) throw new Error('media_clip: 已有截取任务在运行（' + running.id + '），请用 toolbox_job({ id }) 查询')
    const waitSeconds = Math.max(10, Math.min(1800, Number(args && args.waitSeconds) || 300))
    const clip = startClip(prepared.options)
    const finished = await waitForClip(clip, waitSeconds * 1000)
    return clipToolResult(finished)
  }
}

function prepareClipRequest(body) {
  const source = normalizeSource(body && body.source)
  if (!source) return { error: '需要一个本地文件路径、直链或 B 站链接' }
  const start = parseSeconds(body.start)
  if (start === null || start < 0) return { error: '起始时间无效，请写秒数或 mm:ss' }
  const mode = body.mode === 'fast' ? 'fast' : 'precise'
  let duration = parseSeconds(body.duration)
  const end = parseSeconds(body.end)
  if (duration === null && end !== null) {
    duration = end - start
    if (duration <= 0) return { error: '结束时间必须大于起始时间' }
  }
  if (duration !== null && !(duration > 0.05)) return { error: '截取长度太短（至少 0.1 秒）' }
  if (duration !== null && duration > MAX_CLIP_SECONDS) return { error: '单次最多截取 ' + (MAX_CLIP_SECONDS / 60) + ' 分钟' }
  if (source.kind === 'local' && !existsSync(source.path)) {
    return { error: '找不到本地文件：' + source.path }
  }
  // start 明显超过素材时提前拦下，别让它跑到 ffmpeg 才失败（那时只能报"截取失败"）
  if (source.kind === 'local' && start > 0) {
    const duration = probeDurationSync(source.path)
    if (duration && start >= duration) {
      return {
        error: '起始时间 ' + formatClock(start) + ' 超过了素材总长 ' + formatClock(duration)
      }
    }
  }
  return {
    options: {
      source: source.kind === 'url' ? source.url : source.path,
      sourceKind: source.kind,
      sourceUrl: source.kind === 'url' ? source.url : null,
      localPath: source.kind === 'local' ? source.path : null,
      allowDirectUrl: body.allowDirectUrl === true,
      start,
      duration,
      mode,
      name: body.name ? String(body.name) : null,
      analyze: body.analyze !== false
    }
  }
}


// ---------------------------------------------------------------------------
// 韵律分析（第二层）：响度 + 基频 + 微颤 + 清浊三分类，全部本机算
// ---------------------------------------------------------------------------

const PROSODY_ROOT = process.env.XIYOUNG_PROSODY_ROOT || path.join(TOOLBOX_HOME, 'prosody')
const PROSODY_SCRIPT = fileURLToPath(new URL('./lib/prosody.py', import.meta.url))
// P2：韵律结果复用索引。任务输出目录单独按内容哈希映射，索引本身只存小元数据。
const PROSODY_CACHE_ROOT = process.env.XIYOUNG_PROSODY_CACHE_DIR
  ? path.resolve(String(process.env.XIYOUNG_PROSODY_CACHE_DIR))
  : path.join(TOOLBOX_HOME, 'cache', 'prosody')
const PROSODY_REUSE_INDEX_PATH = path.join(PROSODY_CACHE_ROOT, 'reuse-index.json')
const PROSODY_REUSE_MAX_ENTRIES = 500

/** 固定脚本内容哈希：改算法或修复即让所有历史缓存失效。 */
function prosodyScriptHash() {
  try {
    return createHash('sha256').update(readFileSync(PROSODY_SCRIPT)).digest('hex')
  } catch {
    return null
  }
}

let _prosodyRuntimeInfoCache = { at: 0, value: null }

/**
 * 运行时与依赖版本（60 秒缓存）：换 Python/依赖会让结果 key 改变。
 * 用一次 Python 子进程同时取版本，避免每个包各起一次进程。
 */
function prosodyRuntimeInfo() {
  const now = Date.now()
  if (_prosodyRuntimeInfoCache.value && now - _prosodyRuntimeInfoCache.at < 60000) {
    return _prosodyRuntimeInfoCache.value
  }
  const code = [
    'import sys, json, importlib.metadata as m',
    'mods = ["numpy", "librosa", "soundfile", "scipy", "sherpa_onnx", "zhconv", "onnxruntime", "webrtcvad", "silero_vad"]',
    'out = {}',
    'for name in mods:',
    '    try: out[name] = m.version(name)',
    '    except Exception:',
    '        try: out[name] = getattr(__import__(name), "__version__", None)',
    '        except Exception: out[name] = None',
    'print(json.dumps({"python": sys.version.split()[0], "executable": sys.executable, "packages": out}, sort_keys=True))',
  ].join('\n')
  let value = null
  try {
    const r = spawnSync(PYTHON, ['-c', code], {
      timeout: 20000, windowsHide: true, encoding: 'utf8', env: pythonEnv(),
    })
    if (r.status === 0) value = String(r.stdout || '').trim() || null
  } catch {
    value = null
  }
  _prosodyRuntimeInfoCache = { at: now, value }
  return value
}

function prosodyModelFileState(env) {
  const out = []
  const add = (file) => {
    if (!file) return
    try {
      const st = statSync(file)
      out.push({ file, size: st.size, mtimeMs: Math.round(st.mtimeMs) })
    } catch {
      out.push({ file, missing: true })
    }
  }
  const senseDir = env.XIYOUNG_SENSEVOICE_DIR
    || path.join(homedir(), '.dsh', 'speech-to-text', 'sensevoice', 'models', 'sensevoice-onnx')
  add(path.join(senseDir, 'model.int8.onnx'))
  add(path.join(senseDir, 'tokens.txt'))
  const punctDirs = [env.XIYOUNG_PUNCTUATION_DIR, path.join(TOOLBOX_HOME, 'models', 'punct-ct-transformer')]
    .filter(Boolean)
  for (const dir of [...new Set(punctDirs)]) {
    add(path.join(dir, 'model.onnx'))
    add(path.join(dir, 'tokens.json'))
  }
  if (env.XIYOUNG_SPEAKER_MODEL) add(env.XIYOUNG_SPEAKER_MODEL)
  return out
}

/**
 * 运行时/依赖/模型指纹。只取会影响韵律计算的 XIYOUNG_* 环境项，
 * 不把 API Key 等无关秘密写进指纹；换 Python、依赖版本、模型路径或
 * 已找到的本地模型文件状态都会改变 key。Whisper 只记录模型名（文件由运行时自己解析）。
 */
function prosodyRuntimeFingerprint(extraEnv = {}) {
  const env = pythonEnv(extraEnv)
  const relevant = /^XIYOUNG_(AUDIO_|CHANGES_|SPEAKER_(BACKEND|MODEL)$|WHISPER_|SENSEVOICE_|PUNCTUATION_|SKIP_TRANSCRIBE_ON_SILENCE$|FFMPEG$|FFPROBE$)/
  const picked = Object.fromEntries(
    Object.entries(env).filter(([key]) => relevant.test(key)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
  )
  const runtime = {
    runtime: prosodyRuntimeInfo(),
    env: picked,
    models: prosodyModelFileState(env),
  }
  return createHash('sha256').update(stableJsonStringify(runtime)).digest('hex')
}

function loadProsodyReuseIndex() {
  try {
    const raw = JSON.parse(readFileSync(PROSODY_REUSE_INDEX_PATH, 'utf8'))
    const entries = raw && raw.entries && typeof raw.entries === 'object' ? raw.entries : {}
    const clean = {}
    for (const [key, value] of Object.entries(entries)) {
      if (!value || typeof value.id !== 'string' || typeof value.outDir !== 'string') continue
      const resultPath = path.join(value.outDir, 'prosody.json')
      if (!existsSync(resultPath)) continue
      clean[key] = {
        id: value.id,
        outDir: value.outDir,
        source: value.source || null,
        createdAt: Number(value.createdAt) || Date.now(),
      }
    }
    return clean
  } catch {
    return {}
  }
}

function saveProsodyReuseIndex(entries) {
  try {
    mkdirSync(PROSODY_CACHE_ROOT, { recursive: true })
    writeFileSync(PROSODY_REUSE_INDEX_PATH, JSON.stringify({
      version: 'prosody-reuse-v1',
      entries,
    }, null, 2), 'utf8')
  } catch {
    /* best effort：索引不可写只影响复用，不影响真实分析 */
  }
}

function pruneProsodyReuseIndex() {
  try {
    if (!existsSync(PROSODY_REUSE_INDEX_PATH)) return
    saveProsodyReuseIndex(loadProsodyReuseIndex())
  } catch {
    /* best effort */
  }
}

function registerProsodyReuse(key, sourceJob, sourceOutDir, source) {
  if (!key || !sourceJob || !sourceOutDir) return
  try {
    mkdirSync(PROSODY_CACHE_ROOT, { recursive: true })
    const entries = loadProsodyReuseIndex()
    entries[key] = {
      id: sourceJob.id,
      outDir: sourceOutDir,
      source: source || null,
      createdAt: Date.now(),
    }
    const ordered = Object.entries(entries)
      .sort((a, b) => (b[1].createdAt || 0) - (a[1].createdAt || 0))
      .slice(0, PROSODY_REUSE_MAX_ENTRIES)
    saveProsodyReuseIndex(Object.fromEntries(ordered))
  } catch {
    /* best effort */
  }
}

function prosodyReuseFiles(fromDir, toDir) {
  mkdirSync(toDir, { recursive: true })
  let copied = 0
  for (const name of ['prosody.json', 'prosody.md', 'transcript.raw.json', 'anchors.json', 'sound-map.csv']) {
    const src = path.join(fromDir, name)
    if (existsSync(src)) {
      copyFileSync(src, path.join(toDir, name))
      copied += 1
    }
  }
  return copied
}

function clearProsodyResultFiles(outDir) {
  for (const name of ['prosody.json', 'prosody.md', 'transcript.raw.json', 'anchors.json', 'sound-map.csv']) {
    try { unlinkSync(path.join(outDir, name)) } catch { /* 不存在或无权限时保留原状 */ }
  }
}

/**
 * 把一次调用的参数收成稳定形状。只包含会影响 prosody.py 的字段；
 * 语义分析、曲线采样、是否返回原始 speaker 都不影响底层测量，不进入 key。
 */
function normalizeSoundEventQuery(query) {
  if (!query || typeof query !== 'object' || Array.isArray(query)) return null
  const out = {}
  if (query.kind !== undefined && query.kind !== null && query.kind !== '') out.kind = String(query.kind)
  for (const key of ['minHz', 'maxHz', 'start', 'end', 'limit']) {
    const raw = query[key]
    if (raw === undefined || raw === null || raw === '') continue
    const n = Number(raw)
    if (Number.isFinite(n)) out[key] = n
  }
  return Object.keys(out).length ? out : null
}

function canonicalProsodyOptions(options = {}) {
  const out = {}
  const numeric = ['start', 'duration', 'f0Min', 'f0Max', 'hop', 'minPauseSec',
    'loudnessFloorDb', 'loudnessCeilDb', 'minGapSec', 'pitchJumpSemitone', 'registerMaxSemitone']
  for (const key of numeric) {
    const raw = options[key]
    if (raw === undefined || raw === null || raw === '') { out[key] = null; continue }
    const n = Number(raw)
    out[key] = Number.isFinite(n) ? n : String(raw)
  }
  out.noSpeaker = options.noSpeaker === true
  out.noTranscribe = options.noTranscribe === true
  out.soundMap = options.soundMap === true
  out.soundEventQuery = normalizeSoundEventQuery(options.soundEventQuery)
  out.language = options.language ? String(options.language) : null
  return out
}

/**
 * 返回 { key, reuse }。本地输入才有 key；没有命中时 key 仍返回，供真实分析成功后入索引。
 * URL / B 站链接由调用方下载到本地后传实际文件，不能凭 URL 文本命中。
 * allowHit=false 用于显式强制重算：仍然算 key，重算结果会替换旧条目。
 */
async function findProsodyReuse({ sourcePath, options, comparePath = null, baselinePath = null, allowHit = true }) {
  const canonical = canonicalProsodyOptions(options)
  const extraEnv = Object.assign({}, modelEnvOverrides(options), changesEnvOverrides(options))
  const key = await buildProsodyReuseKey({
    sourcePath,
    options: canonical,
    comparePath,
    baselinePath,
    scriptHash: prosodyScriptHash(),
    runtimeFingerprint: prosodyRuntimeFingerprint(extraEnv),
  })
  if (!key) return { key: null, reuse: null }
  if (!allowHit) return { key, reuse: null }
  const entry = loadProsodyReuseIndex()[key]
  if (!entry) return { key, reuse: null }
  const job = prosodies.get(entry.id)
  if (!job) {
    try {
      let meta = {}
      try {
        meta = JSON.parse(readFileSync(path.join(entry.outDir, 'job.json'), 'utf8'))
      } catch { /* toolbox_analyze 的声音结果目录没有 job.json，从 entry 取来源 */ }
      const summary = JSON.parse(readFileSync(path.join(entry.outDir, 'prosody.json'), 'utf8')).summary
      if (!summary) return { key, reuse: null }
      return {
        key, reuse: {
          job: {
            id: meta.id || entry.id,
            source: meta.source || entry.source || null,
            outDir: entry.outDir,
            summary,
            status: 'done',
          },
          outDir: entry.outDir,
        },
      }
    } catch {
      return { key, reuse: null }
    }
  }
  if (job.status !== 'done') return { key, reuse: null }
  return { key, reuse: { job, outDir: entry.outDir } }
}

/** 工具与 HTTP 路由共用：先查复用，再把命中的只读副本交给 startProsody。 */
async function startProsodyWithReuse(sourcePath, options = {}) {
  const canonical = canonicalProsodyOptions(options)
  const found = await findProsodyReuse({
    sourcePath,
    options: canonical,
    comparePath: options.compare || null,
    baselinePath: options.baseline || null,
    allowHit: options.reuse !== false,
  })
  // 查复用期间会 await；必须在真正入队前复查，避免两个调用同时启动。
  const running = activeProsody()
  if (running) throw new Error('已有韵律分析在运行（' + running.id + '），请用 toolbox_job({ id }) 查询')
  return startProsody(sourcePath, {
    ...options,
    ...canonical,
    reuseMatch: found.reuse,
    reuseKey: found.key,
  })
}

/** @type {Map<string, any>} */
const prosodies = new Map()

function activeProsody() {
  return [...prosodies.values()].find((job) => job.status === 'running' || job.status === 'queued')
}

function publicProsody(job) {
  return {
    id: job.id,
    kind: 'prosody',
    source: job.source,
    status: job.status,
    stage: job.stage || null,
    createdAt: job.createdAt,
    endedAt: job.endedAt || null,
    error: job.error || null,
    summary: job.summary || null,
    reused: Boolean(job.reused),
    reuseKey: job.reused ? job.reuseKey || null : null,
    reuseFromJob: job.reused ? job.reuseFromJob || null : null,
    outDir: job.outDir,
    log: job.log.slice(-120)
  }
}

function writeProsodyMeta(job) {
  try {
    writeFileSync(path.join(job.outDir, 'job.json'), JSON.stringify(publicProsody(job), null, 2), 'utf8')
  } catch {
    /* best effort */
  }
}

function appendProsodyLog(job, chunk) {
  pumpLog(job, chunk, {
    onLine(text) {
      if (text.startsWith('[prosody]')) job.stage = text.replace(/^\[prosody\]\s*/, '')
    },
  })
}

function startProsody(source, options = {}) {
  // 下载白名单：prosody.py 也会用 yt-dlp 拉直链，非 B 站默认拒绝。
  assertDownloadHostAllowed(source, options.allowDirectUrl)
  const id = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14) + '-' + randomUUID().slice(0, 8)
  const outDir = path.join(PROSODY_ROOT, id)
  mkdirSync(outDir, { recursive: true })
  let logStream = null
  try {
    logStream = createWriteStream(path.join(outDir, 'job.log'), { flags: 'a' })
    logStream.on('error', () => {})
  } catch {
    logStream = null
  }

  const job = {
    id,
    kind: 'prosody',
    source,
    outDir,
    status: 'running',
    stage: '准备中',
    createdAt: Date.now(),
    endedAt: null,
    error: null,
    summary: null,
    log: [],
    child: null,
    logStream,
    finalized: false,
    reused: false,
    reuseKey: null,
    reuseKeyCandidate: options.reuseKey || null,
    reuseFromJob: null
  }
  prosodies.set(id, job)
  pruneMap(prosodies)

  // P2：命中复用时不重跑 Python，直接把同键结果复制到新任务目录。
  if (options.reuseMatch && options.reuseMatch.job && options.reuseMatch.outDir) {
    try {
      const copied = prosodyReuseFiles(options.reuseMatch.outDir, outDir)
      const copiedData = JSON.parse(readFileSync(path.join(outDir, 'prosody.json'), 'utf8'))
      if (!copiedData || !copiedData.summary) throw new Error('复用结果没有 summary')
      job.summary = copiedData.summary
      job.reused = true
      job.reuseKey = options.reuseKey || null
      job.reuseFromJob = options.reuseMatch.job.id || options.reuseMatch.job.outDir || null
      job.status = 'done'
      job.stage = '复用结果'
      job.endedAt = Date.now()
      job.finalized = true
      appendProsodyLog(job, '[prosody] 复用结果（key ' + (job.reuseKey || '-') + '，复制 ' + copied + ' 个文件）')
      if (job.logStream) {
        try { job.logStream.end() } catch { /* closed */ }
        job.logStream = null
      }
      writeProsodyMeta(job)
      return job
    } catch (error) {
      // 索引可能过期或复制失败：回退真实分析，绝不把半份缓存当结果。
      appendProsodyLog(job, '[prosody] 复用失败，改跑真实分析：' + String(error && error.message ? error.message : error))
      clearProsodyResultFiles(outDir)
      job.reused = false
      job.reuseKey = null
      job.reuseFromJob = null
      job.summary = null
    }
  }

  writeProsodyMeta(job)

  const args = [PROSODY_SCRIPT, source, '--outdir', outDir]
  const start = Number(options.start)
  if (Number.isFinite(start) && start > 0) args.push('--start', String(start))
  const duration = Number(options.duration)
  if (Number.isFinite(duration) && duration > 0) args.push('--duration', String(duration))
  if (options.compare) args.push('--compare', String(options.compare))
  if (options.noSpeaker) args.push('--no-speaker')
  if (options.soundMap) args.push('--sound-map')
  if (options.soundEventQuery) args.push('--sound-event-query', JSON.stringify(options.soundEventQuery))
  // 基频范围 / 转写语言 / hop：配置里有，但 agent 调用以前改不了。
  // prosody.py 本来就接受 --fmin / --fmax / --lang / --hop，这里只是补上传递。
  const fmin = Number(options.f0Min)
  if (Number.isFinite(fmin) && fmin > 0) args.push('--fmin', String(fmin))
  const fmax = Number(options.f0Max)
  if (Number.isFinite(fmax) && fmax > 0) args.push('--fmax', String(fmax))
  if (options.language) args.push('--lang', String(options.language))
  const hop = Number(options.hop)
  if (Number.isFinite(hop) && hop > 0) args.push('--hop', String(hop))
  if (options.baseline && existsSync(options.baseline)) {
    args.push('--baseline', options.baseline)
  }

  const child = spawn(PYTHON, args, {
    cwd: PROSODY_ROOT,
    env: pythonEnv(Object.assign({}, modelEnvOverrides(options), changesEnvOverrides(options))),
    windowsHide: true
  })
  job.child = child
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => appendProsodyLog(job, chunk))
  child.stderr.on('data', (chunk) => appendProsodyLog(job, chunk))
  child.on('error', (error) => {
    job.error = String(error && error.message ? error.message : error)
    finishProsody(job)
  })
  child.on('close', (code) => finishProsody(job, code === null ? 1 : code))
  return job
}

function finishProsody(job, code) {
  if (job.finalized) return
  job.finalized = true
  job.endedAt = Date.now()
  const jsonPath = path.join(job.outDir, 'prosody.json')
  try {
    if (existsSync(jsonPath)) {
      const data = JSON.parse(readFileSync(jsonPath, 'utf8'))
      job.summary = data.summary || null
    }
  } catch {
    job.summary = null
  }
  if (job.summary && !job.reused && job.reuseKeyCandidate) {
    // 只有完整成功的结果进入复用索引；失败或旧脚本不污染后续命中。
    registerProsodyReuse(job.reuseKeyCandidate, job, job.outDir, job.source)
  }
  if (job.summary) {
    job.status = 'done'
    job.stage = '已完成'
  } else {
    job.status = 'error'
    job.stage = '失败'
    if (!job.error) {
      const reason = pickErrorLine(job.outDir)
      const tail = tailLog(job.outDir, 2)
      job.error = '没有生成 prosody.json'
        + (reason ? '\n原因：' + reason : '')
        + (tail && tail !== reason ? '\n日志末尾：' + tail : '')
    }
    appendProsodyLog(job, '[prosody] ' + job.error)
  }
  if (job.logStream) {
    try {
      job.logStream.end()
    } catch {
      /* closed */
    }
    job.logStream = null
  }
  writeProsodyMeta(job)
}

function loadProsodies() {
  try {
    const entries = readdirSync(PROSODY_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        let mtime = 0
        try {
          mtime = statSync(path.join(PROSODY_ROOT, entry.name)).mtimeMs
        } catch {
          mtime = 0
        }
        return { name: entry.name, mtime }
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, MAX_JOBS())
    for (const entry of entries) {
      if (prosodies.has(entry.name)) continue
      const outDir = path.join(PROSODY_ROOT, entry.name)
      let meta = {}
      try {
        meta = JSON.parse(readFileSync(path.join(outDir, 'job.json'), 'utf8'))
      } catch {
        meta = {}
      }
      let summary = null
      try {
        const data = JSON.parse(readFileSync(path.join(outDir, 'prosody.json'), 'utf8'))
        summary = data.summary || null
      } catch {
        summary = null
      }
      prosodies.set(entry.name, {
        id: entry.name,
        kind: 'prosody',
        source: meta.source || '',
        outDir,
        status: summary ? 'done' : 'error',
        stage: summary ? '已完成' : '失败',
        createdAt: meta.createdAt || entry.mtime,
        endedAt: meta.endedAt || null,
        error: summary ? null : (meta.error || '上次运行被中断'),
        summary,
        reused: meta.reused === true,
        reuseKey: meta.reused === true ? (meta.reuseKey || null) : null,
        reuseFromJob: meta.reused === true ? (meta.reuseFromJob || null) : null,
        log: [],
        child: null,
        logStream: null,
        finalized: true
      })
    }
  } catch {
    /* history is best effort */
  }
}

/**
 * 从磁盘恢复一站式分析任务。
 *
 * 之前 analyze 是唯一没有 load* 的家族：DSH 一重启，它的任务就从内存里消失，
 * 页面「最近任务」看不到，toolbox_job 只能靠磁盘分支按 id 猜到。
 * 判定和 loadHistory 一致：有产出才算 done，否则按"上次被中断"处理。
 */
function loadAnalyzes() {
  try {
    const entries = readdirSync(ANALYZE_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        let mtime = 0
        try {
          mtime = statSync(path.join(ANALYZE_ROOT, entry.name)).mtimeMs
        } catch {
          mtime = 0
        }
        return { name: entry.name, mtime }
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, MAX_JOBS())
    for (const entry of entries) {
      if (analyzeJobs.has(entry.name)) continue
      const outDir = path.join(ANALYZE_ROOT, entry.name)
      let meta = {}
      try {
        meta = JSON.parse(readFileSync(path.join(outDir, 'job.json'), 'utf8'))
      } catch {
        meta = {}
      }
      const ok = existsSync(path.join(outDir, 'audio', 'prosody.json'))
        || existsSync(path.join(outDir, 'video', 'report.md'))
      let log = []
      try {
        log = readFileSync(path.join(outDir, 'job.log'), 'utf8')
          .split(/\r?\n/).filter(Boolean).slice(-MAX_LOG())
      } catch {
        log = []
      }
      analyzeJobs.set(entry.name, {
        id: entry.name,
        kind: 'analyze',
        source: meta.source || '',
        outDir,
        status: ok ? 'done' : 'error',
        stage: ok ? '已完成' : '失败',
        createdAt: meta.createdAt || entry.mtime,
        endedAt: meta.endedAt || null,
        error: ok ? null : (meta.error || '上次运行被中断'),
        audioState: null,
        videoState: null,
        audioReused: meta.audioReused === true,
        audioReuseKey: meta.audioReused === true ? (meta.audioReuseKey || null) : null,
        audioReuseFromJob: meta.audioReused === true ? (meta.audioReuseFromJob || null) : null,
        log,
        children: [],
        child: null,
        logStream: null,
        finalized: true,
      })
    }
  } catch {
    /* history is best effort */
  }
}

function readProsodyCurves(job) {
  // job 可能带显式 prosodyPath（resolveAnchorTarget 给的，或测试 fixture）
  if (job && job.prosodyPath) {
    try {
      return JSON.parse(readFileSync(job.prosodyPath, 'utf8'))
    } catch {
      return null
    }
  }
  try {
    return JSON.parse(readFileSync(path.join(job.outDir, 'prosody.json'), 'utf8'))
  } catch {
    /* 直接路径没有，再试音视频分析的子目录（见下面 readAnalyzeProsody） */
  }
  return readAnalyzeProsody(job)
}

/**
 * 音视频分析（/analyze）的 prosody.json 在 <outDir>/audio/ 下。
 *
 * 2026-12-05 修：/anchors 只查 prosodies Map，而音视频分析的任务在
 * analyzeJobs 里——用户跑 B 站视频时锚点表已经写进 audio/prosody.json，
 * 但 /anchors 找不到任务，等于锚点表拿不出来。
 * 这里让读 prosody.json 的两条路径都试一遍。
 */
function readAnalyzeProsody(job) {
  if (!job || !job.outDir) return null
  try {
    return JSON.parse(readFileSync(path.join(job.outDir, 'audio', 'prosody.json'), 'utf8'))
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// used_flag 回填（2026-12-05，《坚耳方案》3.2 / 4.1 E2 / 4.2 T2）
//
// 锚点表已经在 prosody.py 里落地（commit 850ea8b），但 used_flag 固定 null：
// 没有回填机制，耳朵就不知道「这次生成到底取用了哪几个单元」，
// 于是 T2（锚点错配 / 假听见）永远检测不出来——4.2 要求它「主动报得出」，
// 报不出的原因不是判据不够，而是那份「用了没用」的账根本没人记。
//
// 三条设计约束，都是为了「回填」这两个字不作假：
//
//   1. 回填只发生在生成之后。插件绝不预填（「不要在生成前预填」）——
//      生成前写下的 used_flag 只能是从生成文本里猜的，那是编数据。
//   2. 这份账与锚点表本身分开存。anchors/ 只放「哪几个用上了」，
//      prosody.json 里 build_anchor_table 的字段定义一个字不动（3.2 是规范）。
//   3. 没标记 = null，不是 false。「未判定」和「明确没用上」是两件事：
//      false 会让 T2 把一个从没被核过的单元判成「错配」，那是假故障。
// ---------------------------------------------------------------------------

const ANCHOR_ROOT = process.env.XIYOUNG_ANCHOR_ROOT || path.join(TOOLBOX_HOME, 'anchors')

/**
 * source 可能带引号（agent 常把路径连着引号贴进来），先统一剥掉再比。
 * 只用于「按来源找最近一次分析」，不改变原值的任何语义。
 */
function normalizeAnchorSource(raw) {
  const text = String(raw || '').trim().replace(/^"(.*)"$/, '$1').trim()
  if (!text) return ''
  try {
    return path.resolve(text).replace(/\\/g, '/').toLowerCase()
  } catch {
    return text.replace(/\\/g, '/').toLowerCase()
  }
}

/**
 * 按来源找「最近一次」韵律分析。
 *
 * 为什么按目录 mtime 而不是 createdAt：loadProsodies 会补建内存条目，
 * 但重启后 createdAt 来自 job.json 的可选字段；目录 mtime 每个任务都有。
 * 两个都看，mtime 优先——「最近」的含义是用户最后一次碰它的时间。
 */
function findLatestProsodyBySource(source) {
  const want = normalizeAnchorSource(source)
  if (!want) return null
  const cands = []
  // 2026-12-05：两张任务表都扫——纯音频任务在 prosodies，
  // 音视频任务在 analyzeJobs（锚点在 <outDir>/audio/ 下）。
  const pools = []
  for (const job of prosodies.values()) pools.push(job)
  if (typeof analyzeJobs !== 'undefined' && analyzeJobs) {
    for (const job of analyzeJobs.values()) pools.push(job)
  }
  for (const job of pools) {
    if (!job || !job.source) continue
    // 音视频任务的 source 是下载后的本地文件，但 job.biliSource 记着原始链接；
    // 两个都比一遍，用户贴原始链接也能找到。
    const candidates = [job.source, job.biliSource].filter(Boolean).map(normalizeAnchorSource)
    if (!candidates.includes(want)) continue
    let mtime = job.createdAt || 0
    try {
      mtime = statSync(job.outDir).mtimeMs
    } catch {
      /* 目录没了就按 createdAt 排 */
    }
    cands.push({ job, mtime })
  }
  if (!cands.length) return null
  cands.sort((a, b) => b.mtime - a.mtime)
  return cands[0].job
}

function anchorUsedFile(prosodyId, root = ANCHOR_ROOT) {
  // prosodyId 来自请求体 / query，直接拼进路径会有 `../` 出去的余地。
  // 这里强制只认 id 形状（时间戳-8位十六进制），不合法的一律当「没有」。
  if (!/^[0-9A-Za-z][0-9A-Za-z_-]{0,63}$/.test(String(prosodyId || ''))) return null
  return path.join(root, String(prosodyId) + '.json')
}

/**
 * 读某次分析的 used 映射。文件不存在 = 从没回填过，返回空映射而不是报错——
 * 「还没标」是正常状态，不是故障。
 *
 * 2026-12-05：加 root 参数。原本固定读 ANCHOR_ROOT，测试没法注入临时目录
 * （测试要的是「这条逻辑对不对」，不是「会不会污染真实数据」）。
 */
function readAnchorUsed(prosodyId, root = ANCHOR_ROOT) {
  const file = anchorUsedFile(prosodyId, root)
  if (!file) return {}
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    const used = data && typeof data.used === 'object' && data.used ? data.used : {}
    const out = {}
    for (const [key, value] of Object.entries(used)) {
      // 只认真正的 true。写成字符串 "true"、1、别的值都不算标过——
      // 宁可当作没标，也不能把可疑的值转成「用上了」。
      if (value === true) out[key] = true
    }
    return out
  } catch {
    return {}
  }
}

function writeAnchorUsed(prosodyId, used, root = ANCHOR_ROOT) {
  const file = anchorUsedFile(prosodyId, root)
  if (!file) throw new BadRequestError('prosodyId 形状不对：' + String(prosodyId))
  mkdirSync(root, { recursive: true })
  const payload = {
    prosodyId: String(prosodyId),
    updatedAt: Date.now(),
    used,
  }
  writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8')
  return payload
}

/**
 * 解析一次请求要作用的分析：给了 prosodyId 就用它，否则按 source 找最近的。
 * 两条都缺 / 都对不上时把「缺什么」说清楚——404 光有一句话没法排查。
 */
function resolveAnchorTarget({ prosodyId, source, prosodyPath }) {
  // 先算 id：path 分支和 id 分支都要用
  const id = String(prosodyId || '').trim()

  // 2026-12-05：支持直接给 prosody.json 路径。
  // 两个用处：
  //   1. 分析任务已从任务列表淘汰（重启后 Map 清空），但结果文件还在盘上——
  //      这时按 id 找不到，按路径还能查到。锚点不该因为进程重启就失效。
  //   2. 测试可以直接指向一份 fixture，不必真的跑一遍 prosody.py。
  // 路径必须落到盘上真实存在，否则报错说清是哪个路径。
  const p = String(prosodyPath || '').trim()
  if (p) {
    const abs = path.resolve(p)
    if (!existsSync(abs)) {
      return { error: 'prosodyPath 不存在：' + abs }
    }
    // 用一个最小 job 形状去复用后面的读取逻辑。
    // id 用请求里给的 prosodyId（回填要写 <id>.json，没 id 就没地方存）；
    // 没给 id 时用路径哈希兜一个稳定 id——同一个文件始终对应同一份 used 记录，
    // 不能因为没 id 就让回填失败（按路径查锚点本来就是为「任务已淘汰」准备的）。
    const fallbackId = id || ('path-' + createHash('sha1').update(abs).digest('hex').slice(0, 16))
    return {
      job: { id: fallbackId, outDir: path.dirname(abs), source: null, prosodyPath: abs },
    }
  }

  if (id) {
    // 2026-12-05：两张任务表都查。
    //   prosodies   —— prosody_analyze 纯音频任务
    //   analyzeJobs —— toolbox_analyze 音视频任务（锚点在 <outDir>/audio/ 下）
    // 只查 prosodies 的话，用户跑 B 站视频后锚点表拿不出来。
    const job = prosodies.get(id) || (typeof analyzeJobs !== 'undefined' && analyzeJobs
      ? analyzeJobs.get(id) : null)
    if (!job) {
      return { error: '找不到韵律分析 ' + id + '（prosodyId 不存在或已从任务列表淘汰）' }
    }
    return { job }
  }
  const src = String(source || '').trim()
  if (!src) {
    return { error: '需要 prosodyId 或 source 其中之一：prosodyId 直接用分析编号，source 按音频来源找最近一次分析' }
  }
  const job = findLatestProsodyBySource(src)
  if (!job) {
    return { error: '没有找到来源为 ' + src + ' 的韵律分析（source 必须和分析时传的完全一致）' }
  }
  return { job }
}

/**
 * 读出锚点表 + 用 used 映射覆盖 used_flag。
 *
 * 覆盖规则（为什么这样写）：
 *   - 只有映射里明确是 true 的单元才写 true；
 *   - used 映射里没有它的，保持锚点表原值（build_anchor_table 写的是 null）；
 *   - **不把其余单元改成 false**——「未判定」不是「明确没用上」。
 *     如果这里顺手写 false，T2 会把所有没核过的单元当成错配，报假故障。
 */
function readAnchorsWithUsed(job) {
  const data = readProsodyCurves(job)
  if (!data) return { error: '找不到 ' + path.join(job.outDir, 'prosody.json') + '（这次分析没有产出锚点用的 prosody.json）' }
  const anchors = Array.isArray(data.anchors) ? data.anchors
    : ((data.summary && Array.isArray(data.summary.anchors)) ? data.summary.anchors : null)
  if (!anchors) {
    return {
      error: '这次分析的 prosody.json 里没有 anchors 字段（' + path.join(job.outDir, 'prosody.json')
        + '）——多半是锚点表落地之前跑的旧任务，重新跑一次就有',
    }
  }
  // path 模式下 job.id 是 null——这时不能回填（没有任务身份），
  // 但也别崩：readAnchorUsed 对 null 返回空映射，表照常读出（全是 null）。
  const used = readAnchorUsed(job.id)
  const merged = anchors.map((anchor) => {
    const id = anchor && anchor.unit_id
    if (id && used[id] === true) return Object.assign({}, anchor, { used_flag: true })
    // 没标过的保持原值（null），不默认 false
    return Object.assign({}, anchor)
  })
  const marked = merged.filter((a) => a.used_flag === true).length
  return {
    job,
    anchors: merged,
    total: merged.length,
    marked,
    unjudged: merged.length - marked,
    updatedAt: (() => {
      const file = anchorUsedFile(job.id)
      try {
        return JSON.parse(readFileSync(file, 'utf8')).updatedAt || null
      } catch {
        return null
      }
    })(),
  }
}

/**
 * 逐帧曲线降采样。原数据 0.01 秒一帧，实测 10 分钟音频有 60000 帧、
 * 整个 curves 约 3.2 MB —— 全塞进工具回执会把模型上下文撑爆，而看趋势
 * 根本不需要 10ms 的分辨率。
 *
 * step=10 → 0.1 秒一帧，体积降到 1/10。整段还是逐帧看的话给 1。
 */
function downsampleCurves(curves, step) {
  const stride = Math.max(1, Math.floor(Number(step) || 1))
  if (stride === 1) return curves
  const pick = (arr) => (Array.isArray(arr) ? arr.filter((_, i) => i % stride === 0) : arr)
  const out = { hop: (Number(curves.hop) || 0.01) * stride, refHz: curves.refHz, stride }
  for (const key of ['times', 'f0', 'semitone', 'pitchOscillation',
    'pitchOscillationRate', 'db', 'state']) {
    if (curves[key] !== undefined) out[key] = pick(curves[key])
  }
  return out
}

/**
 * 说话人嵌入的默认呈现方式。
 *
 * 256 维浮点向量对调用方是噪音：模型读不懂，还白占上下文。
 * 默认给维度 + 范数（足以知道"算出来了没有"），原始向量留在 prosody.json。
 * 传 rawSpeaker: true 才原样返回——那是给需要自己做相似度计算的人用的。
 */
function summarizeSpeaker(speaker, wantRaw) {
  if (!speaker) return null
  if (wantRaw) return speaker
  const vec = Array.isArray(speaker) ? speaker : (Array.isArray(speaker.embedding) ? speaker.embedding : null)
  if (!vec) return speaker
  let sumsq = 0
  let finite = 0
  for (const v of vec) {
    if (Number.isFinite(v)) { sumsq += v * v; finite += 1 }
  }
  return {
    dim: vec.length,
    finiteValues: finite,
    norm: Math.sqrt(sumsq),
    note: '原始 256 维向量在 prosody.json 的 speaker 字段；需要时传 rawSpeaker: true'
  }
}

// ---------------------------------------------------------------------------
// 标注：给一段声音打上"催 / 试探 / 随口"之类的标签，攒成第三层的对照样本
// ---------------------------------------------------------------------------

const LABEL_ROOT = process.env.XIYOUNG_LABEL_ROOT || path.join(TOOLBOX_HOME, 'labels')
const LABELS_FILE = path.join(LABEL_ROOT, 'labels.json')

/**
 * 声音笔记（原「语气标注」）。
 *
 * 定位变了，数据不变：
 *
 * 以前这里是为了"攒语气标注 → 训练/对照出「抖」对应什么情绪"。那条路已经
 * 被实测否掉了（qwen3.5:4b 情绪分类 13.9% < 随机 16.7%，置换检验 A=B=C 100%
 * 相同）——不是特征问题，是模型没有韵律→语义的映射能力。所以继续逼用户
 * 选一个预设标签，是在为一个已证伪的目标收集数据。
 *
 * 但用户真正在做的事是有价值的：他记的是
 *   「男声哭腔 7.76 秒里断了 9 次，平均 0.86 秒一次」
 *   「雨声：停顿 0 段，响度标准差 2.01 dB」
 *   「冷得发抖：自相关 6.94 Hz」
 * 那是**对声音本身的观察**，只是当时被包装成了"训练标签"。
 *
 * 所以：
 *   - label 保留（兼容那 1212 条旧数据，也是快速分类的入口）
 *   - note 升为主角（自由文本，不限制必须从预设里选）
 *   - 旧记录的每个字段原样保留，读取时不做任何迁移或改写
 */
function readLabels() {
  // 只有「文件不存在」才等于「还没有笔记」。
  //
  // 这里原来是个 catch-all 返回 []，代价是一次损坏就会静默抹掉全部历史：
  // addLabel 拿到 [] → push 一条 → 覆盖写回，1212 条笔记没了，而且没有任何报错。
  // 所以现在只把 ENOENT 当作空列表，解析失败 / 读不动 / 顶层不是数组一律抛出。
  let raw
  let data
  try {
    raw = readFileSync(LABELS_FILE, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return []
    throw labelsUnreadable('读不出 labels.json：' + (error && error.message ? error.message : error))
  }
  try {
    data = JSON.parse(raw)
  } catch (error) {
    throw labelsUnreadable(
      'labels.json 不是合法 JSON，可能已经损坏：' + (error && error.message ? error.message : error)
    )
  }
  if (!Array.isArray(data)) {
    throw labelsUnreadable('labels.json 的顶层不是数组（读到 ' + (data === null ? 'null' : typeof data) + '）')
  }
  return data
}

/**
 * labels.json 不可用时抛的错误。
 *
 * 用 BadRequestError（→ 400）而不是裸 Error（→ 500）：两者的 message 路由都会回给用户，
 * 但 400 说的是「请求没能处理，你的数据没动」，500 说的是「服务内部崩了」。
 * 这里是前者——没有任何内部状态被写坏，只是拒绝对一个读不动的文件做写操作。
 * 区分开来，页面和调用方才能据此提示「先修文件」而不是「重启插件」。
 */
function labelsUnreadable(detail) {
  return new BadRequestError(
    detail + '。文件：' + LABELS_FILE +
    '。为免覆盖丢失历史，本次不做任何写入；请先备份并手工修好该文件（或挪走它），再重试。'
  )
}

function writeLabels(list) {
  mkdirSync(LABEL_ROOT, { recursive: true })
  // 写之前先留一份，笔记是不可再生数据。
  // 以前这里 catch 后注释「备份失败不该阻止写入」——但读不出原文件正是最该阻止写入的时候：
  // 那种情况下的「备份」是空的，紧接着的覆盖写就把原件抹了。所以现在读不出就抛，不写。
  if (existsSync(LABELS_FILE)) {
    let previous
    try {
      previous = readFileSync(LABELS_FILE)
    } catch (error) {
      throw labelsUnreadable(
        '读不出将要覆盖的 labels.json，拒绝写入：' + (error && error.message ? error.message : error)
      )
    }
    try {
      writeFileSync(labelsBackupPath(), previous)
    } catch {
      /* 备份写不进去不该阻止写入——原文件这时是读得动的，至少还在 */
    }
  }
  writeFileSync(LABELS_FILE, JSON.stringify(list, null, 2), 'utf8')
}

/** 备份文件的路径。读不动它的时候也照样能算出来，用来指路。 */
function labelsBackupPath() {
  return LABELS_FILE.replace(/\.json$/, '') + '.bak.json'
}

function addLabel(entry) {
  const list = readLabels()
  // 标签是给人看的一两个词，5000 字一定是哪里传错了
  if (entry.label && String(entry.label).length > 64) {
    throw new BadRequestError('标签太长（上限 64 字），当前 ' + String(entry.label).length + ' 字')
  }
  const note = entry.note === undefined || entry.note === null ? '' : String(entry.note)
  if (note.length > 4000) {
    throw new BadRequestError('笔记太长（上限 4000 字），当前 ' + note.length + ' 字')
  }
  const record = {
    id: 'lb_' + Date.now().toString(36) + '_' + randomUUID().slice(0, 6),
    createdAt: Date.now(),
    dataset: entry.dataset || 'tone',
    ...entry
  }
  if (!record.dataset) record.dataset = 'tone'
  if (!record.label && note) {
    // 允许"只有笔记没有标签"——这才是主要用法
    record.label = ''
  }
  if (!record.label && !note) {
    throw new BadRequestError('至少要有标签或笔记之一')
  }
  list.push(record)
  writeLabels(list)
  return record
}

/** 按数据集过滤；不传就是全部。 */
function filterByDataset(list, dataset) {
  if (!dataset || dataset === 'all') return list
  return list.filter((item) => String(item.dataset || 'tone') === dataset)
}

/** 各数据集的条数。 */
function datasetTally(list) {
  const out = {}
  for (const item of list) {
    const key = String(item.dataset || 'tone')
    out[key] = (out[key] || 0) + 1
  }
  return out
}

/**
 * 把一条笔记按"有没有笔记正文"分类。
 *
 * 旧数据的 note 字段有些是说明性短句（"CASIA 语料，目录名即情绪标签"），
 * 那些不是用户自己的观察。判断依据：带 features 且 dataset=caisa/batch 的是语料，
 * 其余才算自己的笔记。
 */
function isOwnNote(record) {
  const ds = String(record.dataset || '')
  if (ds === 'caisa') return false
  if (record.features && ds && ds !== 'tone') return false
  return Boolean(String(record.note || '').trim() || String(record.label || '').trim())
}

async function waitForProsody(job, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (job.status === 'done' || job.status === 'error') return job
    await new Promise((resolve) => setTimeout(resolve, 800))
  }
  return job
}

/**
 * 指标口径表（2026-12-11，功能缺口 #5：指标口径随数走）。
 *
 * 每个数字都带「能比什么、不能比什么」的标注。**工具注入，模型不参与**——
 * 口径是写死的工程事实，不靠模型现场解释，避免同一份数字被不同调用方
 * 解读出不同结论（踩过：db 系列被当成跨录音音量比，微颤被当成 Praat jitter）。
 *
 * scope 取值：
 *   '跨录音可比' —— 绝对量，不同录音之间可直接比
 *   '仅本条内'   —— 相对本段自身的形状，只能在同一条音频内部比
 *   '看参考基准' —— 数值相对某个参考（如说话人自己的基频参考 refHz），
 *                   跨条比较前先看两条的基准是否一致
 *
 * 依据见 docs/声音方案.md 的「指标适用边界」。
 */
function prosodyComparability() {
  return {
    // 跨录音可比：唯一行业标准绝对量（ITU-R BS.1770-4）
    lufsIntegrated: '跨录音可比',
    lufsRange: '跨录音可比',
    // 仅本条内：相对本段峰值的形状，整段降 10dB 数值不变
    dbRange: '仅本条内',
    dbStd: '仅本条内',
    dbSwing: '仅本条内',
    dbJitter: '仅本条内',
    dbInterSegStd: '仅本条内',
    dbIntraSegStd: '仅本条内',
    dbMedian: '仅本条内',
    dbMax: '仅本条内',
    // 微颤：单位半音、0.5 秒窗带通 RMS，不是 Praat 的 jitter（周期级 %）
    pitchOscillationMedian: '仅本条内',
    pitchOscillationP90: '仅本条内',
    pitchOscillationRate: '仅本条内',
    // 音域：定义可能与文献不同，不直接比
    semitoneRange: '仅本条内',
    // 相对说话人自己的参考（refHz），跨条先看基准
    f0Median: '看参考基准',
    trendSemitone: '看参考基准',
    // 频谱：受设备与录音条件影响
    spectralCentroid: '仅本条内',
    spectralRolloff: '仅本条内',
    spectralFlatness: '仅本条内',
    hnrMedian: '仅本条内',
    hnrP10: '仅本条内',
    // 清浊 / 占比：本条内
    voicedRatio: '仅本条内',
    unvoicedRatio: '仅本条内',
    silenceRatio: '仅本条内',
    // 语速：依赖转写，本条内
    charsPerSec: '仅本条内',
    speechDensity: '仅本条内',
    segmentCount: '仅本条内',
    avgSegmentSec: '仅本条内'
  }
}

function soundMapClock(sec) {
  const s = Math.max(0, Number(sec) || 0)
  const m = Math.floor(s / 60)
  const r = Math.floor(s % 60)
  return String(m).padStart(2, '0') + ':' + String(r).padStart(2, '0')
}

function soundMapMedian(values) {
  const a = values.filter((x) => Number.isFinite(x)).sort((x, y) => x - y)
  if (!a.length) return null
  const mid = Math.floor(a.length / 2)
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2
}

function soundEventLines(events, meta = {}) {
  const list = Array.isArray(events) ? events : []
  const total = Number.isFinite(Number(meta.total)) ? Number(meta.total) : list.length
  if (!list.length) {
    return [meta.query ? '- 声音事件：没有匹配到过滤条件的事件。' : '- 声音事件：未检测到。']
  }
  const lines = ['- 声音事件：' + list.length + (total > list.length ? ' / ' + total : '') + ' 处']
  for (const e of list.slice(0, 8)) {
    const kind = String(e.kind || 'event')
    const detail = kind === 'quiet'
      ? (Number.isFinite(Number(e.medianDb)) ? '（中位 ' + Number(e.medianDb).toFixed(1) + ' dBFS）' : '')
      : (Number(e.freqHz) ? ' ' + Number(e.freqHz).toFixed(1) + ' Hz' : ' 频率未知')
        + (Number.isFinite(Number(e.peakRatio)) ? '（峰占比 ' + Number(e.peakRatio).toFixed(2) + '）' : '')
    lines.push('  [' + kind + '] ' + Number(e.start || 0).toFixed(2) + '–' + Number(e.end || 0).toFixed(2)
      + 's' + detail + '  ' + (e.note || '可能是候选事件，不能据此判断声源。'))
  }
  if (total > list.length || meta.truncated) lines.push('  …已截断：共 ' + total + ' 处，可加过滤条件或用 limit。')
  else if (list.length > 8) lines.push('  …还有 ' + (list.length - 8) + ' 处，见 soundEvents。')
  return lines
}

function soundMapLines(sm) {
  if (!sm || !Array.isArray(sm.bins)) return []
  const bins = sm.bins
  const runs = Array.isArray(sm.singingRuns) ? sm.singingRuns : []
  const lines = ['【全片声音地图】2 秒/格，共 ' + bins.length + ' 格；完整表在 soundMap.bins'
    + (sm.csvFile ? '（CSV：' + sm.csvFile + '）' : '') + '。']
  const voiceBins = bins.filter((b) => b.hasVoice).length
  const db = bins.map((b) => b.dbFS)
  const f0 = bins.map((b) => b.f0Median)
  const dbMed = soundMapMedian(db)
  const f0Med = soundMapMedian(f0)
  lines.push('- 有人声：' + voiceBins + '/' + bins.length + ' 格'
    + '；响度中位 ' + (dbMed === null ? '—' : dbMed.toFixed(1) + ' dBFS')
    + '；基频中位 ' + (f0Med === null ? '—' : f0Med.toFixed(1) + ' Hz') + '。')
  lines.push(...soundEventLines(sm.events, { total: sm.eventsTotal, truncated: sm.eventsTruncated, query: sm.soundEventQuery }))
  if (!runs.length) {
    lines.push('- 疑似在唱：未发现符合规则的 2 秒格（不等于没有歌，先看完整表或细听候选段）。')
  } else {
    lines.push('- 疑似在唱：' + runs.length + ' 段'
      + (runs.length > 12 ? '（先列前 12 段）' : '') + '：')
    for (const run of runs.slice(0, 12)) {
      const sub = bins.filter((b) => b.start >= run.start && b.end <= run.end)
      const runDb = soundMapMedian(sub.map((b) => b.dbFS))
      const runF0 = soundMapMedian(sub.map((b) => b.f0Median))
      lines.push('  ' + soundMapClock(run.start) + '–' + soundMapClock(run.end)
        + '（' + (run.bins || sub.length) + ' 格）'
        + ' 响度 ' + (runDb === null ? '—' : runDb.toFixed(1) + ' dBFS')
        + ' · 有人声 ' + sub.filter((b) => b.hasVoice).length + '/' + sub.length
        + ' · 基频 ' + (runF0 === null ? '—' : runF0.toFixed(1) + ' Hz'))
    }
  }
  lines.push('- 提示：' + (sm.note || 'singingLike 是规则提示，不是概率；单格只用于定位。'))
  return lines
}

function singingSegmentLines(segments) {
  const flagged = (Array.isArray(segments) ? segments : []).filter((s) => s && s.singingLike === true)
  if (!flagged.length) return []
  const lines = ['【疑似在唱的句子】']
  for (const s of flagged.slice(0, 20)) {
    lines.push('  ' + soundMapClock(s.start) + '–' + soundMapClock(s.end) + '  '
      + String(s.text || '').trim() + '  ⚠ 可能是在唱，不要当台词引用')
  }
  if (flagged.length > 20) lines.push('  …还有 ' + (flagged.length - 20) + ' 句，见 segments')
  lines.push('  提示：句级 singingLike 与整段 singingLike 是规则提示，不是概率；引用前核对原音频。')
  return lines
}

function prosodyToolResult(job, includeCurves, curveStep = 1, includeRawSpeaker = false, detail = 'brief') {
  const data = readProsodyCurves(job)
  const summary = (data && data.summary) || job.summary || null
  const rawCurves = includeCurves && data && data.curves ? data.curves : null
  const curves = rawCurves ? downsampleCurves(rawCurves, curveStep) : null
  const postprocessed = summary && (summary.transcriptPostprocess
    || (data && data.transcriptPostprocess)
    || (summary.transcript ? { status: 'legacy', note: '历史结果未做转写后处理；重新分析可获得默认后处理。' } : null))
  const postprocess = postprocessed ? { ...postprocessed } : null
  if (postprocess) delete postprocess.raw

  // ---- 把交接书里"实测过的不可靠之处"变成回执里的字段 ----
  // 这些限制一直只活在文档里，调用方看不到，于是会把不可靠的数字当真。
  const duration = summary ? Number(summary.duration) || 0 : 0
  const caveats = []

  // 说话人：不足 1 秒区分力明显下降（交接书四·五）
  if (data && data.speaker && duration > 0 && duration < 1.0) {
    caveats.push('这段只有 ' + duration.toFixed(2) + ' 秒：说话人嵌入在不足 1 秒时区分力明显下降，'
      + '不要只凭 similarity 下"是不是同一个人"的结论。')
  }
  if (data && data.speakerCompare) {
    const cmp = data.speakerCompare
    if (typeof cmp.mfccDistance === 'number') {
      // 交接书四·五：MFCC 跨录音设备不可比
      caveats.push('mfccDistance 对录音设备敏感，换了设备就不具可比性；判同人请看 similarity。')
    }
    if (typeof cmp.similarity === 'number' && cmp.similarity >= 0.55 && cmp.similarity < 0.70) {
      caveats.push('similarity 落在 0.55–0.70 这个中间地带，实测同人/异人都可能落进来，说不准。')
    }
  }
  // 疑非人声：数字看着正经但可能是噪声
  if (summary && summary.suspectedNonSpeech) {
    caveats.push('这段疑似不是人声：下面的基频/微颤是跟踪器对噪声的读数，不能当人声数据用。')
  }
  // 是人声但不是说话（哭/笑/打哈欠/咳嗽）：基频数字是真实的，但没有语言内容
  const cc0 = summary && (summary.contentClass || null)
  if (cc0 && cc0.kind === 'nonverbal') {
    caveats.push('这段是人声但不是说话（哭/笑/打哈欠/咳嗽这类）：基频数字可信，'
      + '但没有语言内容，不能拿它当"说话的语气"来分析。')
  }
  if (postprocess && postprocess.status !== 'applied') {
    const note = postprocess.note || '未执行转写后处理'
    if (!caveats.some((x) => String(x).includes(note) || String(x).includes('后处理'))) caveats.push(note)
  }

  const soundMap = (data && data.soundMap) || (summary && summary.soundMap) || null
  const soundEvents = (data && data.soundEvents) || (summary && summary.soundEvents) || []
  const soundEventsTotal = (data && data.soundEventsTotal) ?? (summary && summary.soundEventsTotal) ?? soundEvents.length
  const soundEventsTruncated = Boolean((data && data.soundEventsTruncated) ?? (summary && summary.soundEventsTruncated))
  const soundEventQuery = (data && data.soundEventQuery) || (summary && summary.soundEventQuery) || null
  const perceptionSummary = soundMap ? null : buildPerceptionSummary({
      summary,
      contentClass: (data && (data.contentClass || (data.summary && data.summary.contentClass))) || null,
      suspectedNonSpeech: Boolean(summary && summary.suspectedNonSpeech),
      transcript: data ? (data.transcript || null) : null,
      transcriptStatus: (data && (data.transcriptStatus || (data.summary && data.summary.transcriptStatus))) || null,
      transcriptPostprocess: postprocess,
      segments: data && Array.isArray(data.segments) ? data.segments : [],
      changes: data && Array.isArray(data.changes) ? data.changes : [],
      changeSummary: data ? (data.changeSummary || null) : null,
    })

  return {
    ok: job.status === 'done',
    prosodyId: job.id,
    status: job.status,
    stage: job.stage || null,
    source: job.source,
    outDir: job.outDir,
    summary,
    detail: detail === 'full' ? 'full' : 'brief',
    perceptionSummary,
    soundMap,
    soundEvents,
    soundEventsTotal,
    soundEventsTruncated,
    soundEventQuery,
    // 指标口径随数走（功能缺口 #5）：每个数字的可比范围，工具注入、模型不参与
    comparability: prosodyComparability(),
    // P5：只列本次实际出现的测量字段的易误用红线；render 在数字前展示。
    metricWarnings: metricWarningsForSummary(summary),
    comparabilityNote: '口径随数走：lufsIntegrated/lufsRange 跨录音可比；db 系列与微颤只在同一条音频内可比；'
      + 'f0Median/trendSemitone 相对说话人自己的参考（refHz），跨条先看基准。'
      + '口径为固定工程事实，不由模型解释。',
    // 已知不可靠之处，一句话一条；没有就是空数组
    caveats,
    // 疑似非人声：这类数据的数字看着正经但全是假的，必须显式告诉调用方
    suspectedNonSpeech: Boolean(summary && summary.suspectedNonSpeech),
    nonSpeechWarning: summary ? (summary.nonSpeechWarning || null) : null,
    nonSpeechReasons: summary ? (summary.nonSpeechReasons || []) : [],
    // 转写结果单独提出来：其他会话最常要的就是这段文字
    transcript: data ? (data.transcript || null) : null,
    transcriptPostprocess: postprocess,
    // 转写免责声明（2026-12-03 修）：prosody.py 已经按真实后端写好了
    // （"自动识别（Whisper）" / "（SenseVoice）"），但这里一直没读进来，
    // 渲染只能走写死的兜底，用 Whisper 时也报 SenseVoice。
    transcriptCaveat: data
      ? (data.transcriptCaveat || (data.summary && data.summary.transcriptCaveat) || null)
      : null,
    segments: data && Array.isArray(data.segments) ? data.segments : [],
    // 句级说话人分组（2026-12-05）：每组 {id, segments, seconds, f0Median, f0Range}
    // prosody.py 写在 summary.speakerLabels 里，这里两处都找。
    speakerLabels: (data && Array.isArray(data.speakerLabels) && data.speakerLabels.length)
      ? data.speakerLabels
      : ((summary && Array.isArray(summary.speakerLabels)) ? summary.speakerLabels : []),
    speakerLabelNote: (data && data.speakerLabelNote)
      ? data.speakerLabelNote
      : ((summary && summary.speakerLabelNote) ? summary.speakerLabelNote : null),
    // 锚点表（2026-12-05，《坚耳方案》3.2）。
    // 每个声音单元带：unit_id / audio_ref / t_start / t_end / text_span
    // 加声学字段。t_start/t_end 是**原音频的绝对秒**（已补偿 --start）。
    // 这是插件对外的唯一「可回指」接口：agent 引用某个单元时能挂回原音频。
    //
    // merge_of 固定 null——它要等编码器层做了并帧才有真值。
    // 留空比填假数据好：锚点表里出现假值，整张表就不能当依据用了。
    //
    // used_flag（2026-12-05）：这里**原样透传，不做任何覆盖**。
    // 回填由 POST /anchors-use 在生成后写入，GET /anchors 读取时覆盖。
    // 如果在回执里顺手用 used 映射改写，就等于「读一次分析回执 = 判定一次用没用上」——
    // 分析回执不是回填的时机，生成才是。
    anchors: (data && Array.isArray(data.anchors))
      ? data.anchors
      : ((summary && Array.isArray(summary.anchors)) ? summary.anchors : []),
    // 已回填的单元（只含明确标成 true 的）。给它是为了让调用方知道「核对到哪一步」，
    // 同时 anchors 里的 used_flag 保持原值——两处不冲突，也不互相顶替。
    anchorsUsed: (() => {
      const list = (data && Array.isArray(data.anchors))
        ? data.anchors
        : ((summary && Array.isArray(summary.anchors)) ? summary.anchors : [])
      if (!list.length) return []
      const used = readAnchorUsed(job.id)
      return Object.keys(used).filter(Boolean)
    })(),
    anchorsHint: ((data && Array.isArray(data.anchors) && data.anchors.length)
      || (summary && Array.isArray(summary.anchors) && summary.anchors.length))
      ? '生成后可用 POST /xiyoungtools/anchors-use { prosodyId, unit_ids } 回填 used_flag；'
        + 'GET /xiyoungtools/anchors?id=<prosodyId> 读回带 used_flag 的锚点表（未回填仍是 null）'
      : null,
    // 统一裁决：解决 musicLike / suspectedNonSpeech 指方向相反时谁算数的问题
    contentClass: (data && (data.contentClass || (data.summary && data.summary.contentClass))) || null,
    // 转写状态：区分"模型跑了没出字"和"环境坏了"
    transcriptStatus: (data && (data.transcriptStatus || (data.summary && data.summary.transcriptStatus))) || null,
    // 音乐性 / 唱歌标记
    musicLike: (data && (data.musicLike || (data.summary && data.summary.musicLike))) || null,
    singingLike: (data && (data.singingLike || (data.summary && data.summary.singingLike))) || null,
    // 变化点：可验证的"这里变了没有"
    changes: data && Array.isArray(data.changes) ? data.changes : [],
    changeSummary: data ? (data.changeSummary || null) : null,
    // 人声 / 背景 的时间定位（不是分离，只回答"哪几秒是什么"）
    segmentsByKind: summary && Array.isArray(summary.segmentsByKind) ? summary.segmentsByKind : [],
    segmentSummary: summary ? (summary.segmentSummary || null) : null,
    // 相对基线（需要传 baseline 才有）
    relative: data ? (data.relative || null) : null,
    // 说话人嵌入：256 维浮点向量。原样塞进回执没有意义——模型读不懂 256 个
    // 小数，还白占上下文。默认只给维度摘要，原始向量留在 prosody.json 里；
    // 真要向量时传 rawSpeaker: true。
    speaker: summarizeSpeaker(data ? data.speaker : null, includeRawSpeaker),
    speakerError: data ? (data.speakerError || null) : null,
    speakerCompare: data ? (data.speakerCompare || null) : null,
    refHz: data ? data.refHz : null,
    hop: data ? data.hop : null,
    curves: curves ? {
      hop: curves.hop,
      refHz: curves.refHz,
      stride: curves.stride || 1,
      times: curves.times,
      f0: curves.f0,
      semitone: curves.semitone,
      pitchOscillation: curves.pitchOscillation,
      // 过零率是判据本身，前端也拿得到——藏起来就成黑箱了
      pitchOscillationRate: curves.pitchOscillationRate,
      db: curves.db,
      state: curves.state
    } : null,
    // 逐帧曲线被降采样时，原始数据的位置
    curvesHint: includeCurves
      ? (curves && curves.stride > 1
        ? '曲线已按每 ' + curves.stride + ' 帧取样（0.01s×' + curves.stride + '）。要原始逐帧数据读 ' + path.join(job.outDir, 'prosody.json')
        : null)
      : '未返回逐帧曲线；需要时传 includeCurves: true（可配 curveStep 降采样），或读 ' + path.join(job.outDir, 'prosody.json'),
    error: job.error || null,
    note: job.status === 'done' ? null : '任务仍在运行；用 toolbox_job({ id }) 查询。',
    // P2：复用结果也要明确标出，不能伪装成新分析。
    reused: Boolean(job.reused),
    reuseKey: job.reused ? (job.reuseKey || null) : null,
    reuseFromJob: job.reused ? (job.reuseFromJob || null) : null,
    log: job.log.slice(-12)
  }
}

const prosodyAnalyzeTool = {
  name: 'prosody_analyze',
  description:
    '要测一段音频的客观声学数字（基频、微颤、响度、频谱）和转写时用。**要完整分析含画面的视频用 toolbox_analyze，只想截片段用 media_clip，只想比两段是不是同一个人用 speaker_compare。**在本机分析一段音频的韵律（第二层）：基频曲线（pyin）、相对说话人自己的半音走向、局部微颤、'
    + '响度，以及浊音/清音（气声）/静音三分类。韵律与转写都在本机计算、不上传；'
    + '仅 semantic:true 时会把转写文本交给文字模型（去向见 docs/网络去向.md）。'
    + 'summary 里还有四维频谱特征：spectralCentroid（音色亮度）、spectralRolloff（高频边界）、'
    + 'spectralFlatness（噪声性，已取 log10）、hnrMedian/hnrP10（谐噪比，嗓音沙哑度）。'
    + '这四维对区分情绪比纯韵律更有用（CNEV 实测：5 维韵律 61.3% → 合并 10 维 64.7%，随机 20%）。'
    + '还有音强包络（dbRange/dbStd/dbInterSegStd/dbIntraSegStd，音量怎么起伏；旧名 dbSwing/dbJitter 保留为 alias）和语速（charsPerSec/speechDensity，需要转写）。'
    + '⚠️ dbInterSegStd/dbIntraSegStd 是自研指标，**不是** Praat 的 shimmer/jitter——'
    + 'Praat 那两个是周期级相邻差，我们这两个是窗口间/窗口内的 dB 标准差，尺度差一个量级，不能对照。'
    + '标准响度：lufsIntegrated（ITU-R BS.1770-4 积分响度，LUFS）和 lufsRange（400ms 块 P95-P10，LU）。'
    + '这两个是**跨录音可比的绝对量**；dbRange/dbSwing 是相对本段峰值的形状，只在同一条音频内部可比'
    + '（实测同一段音频降 10dB：LUFS 从 -14.12 到 -24.13，而 dbRange 恒为 11.4）。'
    + '这些口径已随数注入：返回值带 comparability（每个字段标注「跨录音可比 / 仅本条内 / 看参考基准」），'
    + '以及 metricWarnings（只列本次实际返回字段的易误用边界，渲染时排在数字前）；先读边界再用数字。'
    + '工具直接给出，不由模型解释。'
    + '注意：这些数字够用来描述声音，但**不够用来判断情绪**——真实说话的 7 类情绪分类只有 34.3%（随机 14.3%），各类在特征空间里挤在一起。'
    + 'source 支持本地路径、http(s) 直链、B 站链接。detail:"full" 返回汇总和逐帧曲线（0.01 秒一帧）。'
    + '默认 detail:"brief" 先返回 perceptionSummary（声音类型、转写是否可用、结构/变化和边界），不铺开全部数字；'
    + '要完整声学指标传 detail:"full"。'
    + '要整片先找歌/找人声用 soundMap:true（2 秒/格，跳过转写、声纹、MFCC）。'
    + '同时用本机 SenseVoice / Whisper 转写语音，返回 transcript（全文）和 segments（每句的起止时间 + 那段的基频/半音/微颤），'
    + '默认做繁简归一和标点还原（audio.postprocess: false 可关）；后处理状态见 transcriptPostprocess，降级时保留原转写并给 caveat。'
    + '标点由文本模型预测，不是逐字校对或音频对齐，不保证准确；可用原始转写对照。'
    + '这样文本和"抖"能对上。没有 SenseVoice 模型时会跳过转写，不影响分析。'
    + '默认对同一条本地内容、同一组参数、同一脚本/依赖/模型条件的结果做复用；'
    + '回执 reused=true 会标明来源任务和 key，传 reuse:false 可强制重新分析。'
    + '另外会算说话人嵌入（默认 auto：有 CAM++ 用 CAM++，否则 Resemblyzer）：传 compare 参数（另一段音频）就返回两者的余弦相似度，'
    + '用来判断是不是同一个人。判据按后端分开（不能混用）：campplus 同人 ≥0.70、异人 <0.50；'
    + 'resemblyzer 同人 ≥0.78、异人 <0.62；4 秒以下判「不像」不可信，看 caveats。'
    + '注意：韵律数字不给"这句话是催还是试探"的判断（那需要标注样本），也不给"谁是谁"的判断（那需要说话人模型）。',
  parameters: {
    type: 'object',
    properties: {
      semantic: {
        type: 'boolean',
        description: '是否做语义分析（默认 false）。'
          + '用 DSH 的文字模型给每句标「可核对的事实」（疑问句/感叹词/重复等），不判断情绪。'
          + '会消耗 token，所以默认关闭。需要 provider=dsh 或配好文字模型。',
      },
      semanticMaxSentences: {
        type: 'integer',
        minimum: 1,
        maximum: 60,
        description: '语义分析最多处理几句，默认 24。长视频句子多，限制条数省 token。',
      },
      source: { type: 'string', description: '本地文件路径、直链，或 B 站链接 / BV 号。' },
      detail: { type: 'string', enum: ['brief', 'full'], description: '默认 brief：只渲染 perceptionSummary + 转写；full：完整指标与 P5 边界。' },
      soundMap: {
        type: 'boolean',
        description: '整条音频的便宜第一遍：2 秒/格输出响度、有没有人声、基频中位数、像不像在唱；跳过转写/声纹/MFCC，并落 sound-map.csv。',
      },
      soundEventQuery: {
        type: 'object',
        description: '可选：只返回匹配的声音事件。kind 支持 tone（稳定音调）或 quiet（低电平/静音段）；minHz/maxHz 只过滤 tone；start/end 秒按时间重叠过滤；limit 默认 50（上限 200）。事件仍是候选，不判断声源。',
        properties: {
          kind: { type: 'string', enum: ['tone', 'quiet'] },
          minHz: { type: 'number' },
          maxHz: { type: 'number' },
          start: { type: 'number' },
          end: { type: 'number' },
          limit: { type: 'integer', minimum: 1, maximum: 200 },
        },
        additionalProperties: false,
      },
      start: { type: 'number', description: '从第几秒开始分析，默认从头。' },
      duration: { type: 'number', description: '分析多长，默认整段。' },
      includeCurves: { type: 'boolean', description: '是否返回逐帧曲线。默认 false——原数据 0.01 秒一帧，10 分钟音频约 3.2 MB，会撑爆上下文。需要看趋势时再开，并配 curveStep 降采样。' },
      curveStep: { type: 'integer', minimum: 1, maximum: 100, description: 'includeCurves 为 true 时，每隔几帧取一个点。默认 10（0.1 秒一帧）。' },
      rawSpeaker: { type: 'boolean', description: '是否返回完整 256 维说话人向量。默认 false，只给维度/norm 摘要。' },
      compare: { type: 'string', description: '另一段音频的路径。给了就返回两段的说话人相似度（0-1），用来判断是不是同一个人。' },
      f0Min: { type: 'number', minimum: 30, maximum: 300, description: '基频搜索下限 Hz，默认取配置（75）。男声偏低可以给 50-60。' },
      f0Max: { type: 'number', minimum: 100, maximum: 1200, description: '基频搜索上限 Hz，默认取配置（400）。女声/童声可以给 500-600。' },
      language: { type: 'string', description: '转写语言，默认取配置（zh）。SenseVoice 支持 zh/en/ja/ko/yue 等。' },
      hop: { type: 'number', minimum: 0.005, maximum: 0.1, description: '分析帧长（秒），默认 0.01。调小更细但更慢、文件更大。' },
      minPauseSec: { type: 'number', minimum: 0.05, maximum: 5, description: '算作"停顿"的最短静音秒数，默认取配置（0.4）。' },
      loudnessFloorDb: { type: 'number', minimum: 1, maximum: 60, description: '响度变化的下限 dB，默认取配置（12）。低于它不算变化点。' },
      loudnessCeilDb: { type: 'number', minimum: 2, maximum: 80, description: '响度变化的上限 dB，默认取配置（25）。' },
      minGapSec: { type: 'number', minimum: 0, maximum: 60, description: '同类变化点之间至少隔几秒才各算一条，默认取配置（0.35）。' },
      pitchJumpSemitone: { type: 'number', minimum: 1, maximum: 24, description: '判定"音高突变"的最小半音跳变，默认取配置（6.0）。调小更敏感。' },
      registerMaxSemitone: { type: 'number', minimum: 2, maximum: 36, description: '换腔判定的最大偏移半音，默认取配置（12.0）。' },
      noSpeaker: { type: 'boolean', description: '跳过说话人嵌入（默认装了 resemblyzer 就算）。' },
      baseline: { type: 'string', description: '基线文件路径（labels.json 或 batch.json）。给了就算相对量：z 分数和分位数，而不是绝对 Hz。' },
      allowDirectUrl: { type: 'boolean', description: '下载白名单开关：默认只允许 B 站链接；其它 http/https 直链需显式传 true 才下载。' },
      reuse: { type: 'boolean', description: '默认 true：同一条本地文件内容、同一组参数/脚本/模型条件可复用已有结果。传 false 强制重新分析。' }
    },
    required: ['source']
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        ok: { type: 'boolean' },
        prosodyId: { type: 'string' },
        status: { type: 'string' },
        stage: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        source: { type: 'string' },
        outDir: { type: 'string' },
        summary: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        detail: { type: 'string' },
        perceptionSummary: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        soundMap: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        soundEvents: { type: 'array' },
        soundEventsTotal: { type: 'integer' },
        soundEventsTruncated: { type: 'boolean' },
        soundEventQuery: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        metricWarnings: { type: 'array' },
        caveats: { type: 'array' },
        suspectedNonSpeech: { type: 'boolean' },
        nonSpeechWarning: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        nonSpeechReasons: { type: 'array' },
        transcript: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        transcriptPostprocess: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        segments: { type: 'array' },
        // 句级说话人标注（2026-12-05）：segments 里每句多了 speaker/speakerConfidence
        speakerLabels: { type: 'array' },
        speakerLabelNote: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        // 锚点表（2026-12-05）：每个声音单元的 unit_id / 秒区间 / 原句
        anchors: { type: 'array' },
        // 已回填 used_flag=true 的单元编号（2026-12-05）。未回填的不在这里出现，
        // anchors 里的 used_flag 保持原值（null = 未判定，不是没用上）。
        anchorsUsed: { type: 'array' },
        anchorsHint: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        contentClass: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        transcriptStatus: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        musicLike: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        singingLike: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        changes: { type: 'array' },
        changeSummary: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        segmentsByKind: { type: 'array' },
        segmentSummary: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        relative: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        // 2026-11-29 修：实际返回三种形态，原来只声明了 array|null。
        //   null                     没有 speaker
        //   {dim, norm, ...}         默认的摘要对象  ← 这个之前被漏掉，直接报错
        //   [0.12, -0.34, ...]       rawSpeaker: true 时的原始向量
        speaker: {
          oneOf: [
            { type: 'array' },
            { type: 'object', additionalProperties: true },
            { type: 'null' },
          ],
        },
        speakerError: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        speakerCompare: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        refHz: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        hop: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        curves: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        error: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        note: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        reused: { type: 'boolean' },
        reuseKey: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        reuseFromJob: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        log: { type: 'array' }
      }
    },
    render: (_args, value) => {
      const s = value && value.summary
      if (!s) return [{ type: 'text', text: '韵律分析未完成：' + String((value && (value.error || value.note)) || '') }]
      if (value.soundMap) {
        const mapLines = soundMapLines(value.soundMap)
        mapLines.push('', '要细听某段：用 prosody_analyze 传 start/duration（不要 soundMap:true），或 media_clip。')
        return [{ type: 'text', text: mapLines.join('\n') }]
      }
      if (value.detail !== 'full') {
        const brief = []
        if (value.suspectedNonSpeech) {
          brief.push('⚠ 疑似非人声——以下只是诊断摘要，不能当人声数据用')
          for (const r of value.nonSpeechReasons || []) brief.push('  · ' + r)
          brief.push('')
        }
        brief.push('韵律分析完成（' + value.prosodyId + '）：' + (s.duration || 0).toFixed(2) + ' 秒')
        if (value.reused) {
          brief.push('♻ 本次结果由同内容、同条件的已分析结果复用（key：' + (value.reuseKey || '-') + '，来源任务：' + (value.reuseFromJob || '-') + '）')
        }
        brief.push(...perceptionSummaryLines(value.perceptionSummary))
        if (Array.isArray(value.soundEvents) && value.soundEvents.length) {
          brief.push(...soundEventLines(value.soundEvents, { total: value.soundEventsTotal, truncated: value.soundEventsTruncated, query: value.soundEventQuery }))
        }
        if (value.transcript) {
          brief.push('', '【转写】', String(value.transcript))
          brief.push('  ⚠️ ' + (value.transcriptCaveat
            || '转写为自动识别，同音字、人名、专有名词可能错。引用前请核对原始音频。'))
        } else if (value.transcriptStatus && value.transcriptStatus !== 'ok') {
          brief.push('', '转写状态：' + (transcriptStatusLabel(value.transcriptStatus) || value.transcriptStatus))
        }
        {
          const singLines = (Array.isArray(value.segments) && value.segments.some((s) => s && s.singingLike === true))
            ? singingSegmentLines(value.segments) : []
          if (singLines.length) brief.push('', ...singLines)
        }
        if (value.speakerCompare) {
          const sc = value.speakerCompare
          brief.push('', '说话人相似度：' + Number(sc.similarity || 0).toFixed(4) + '（' + (sc.verdict || '') + '）')
        }
        const caveats = (value.caveats || []).filter((c) => !(
          value.suspectedNonSpeech && /疑似不是人声/.test(String(c))
        ))
        if (caveats.length) {
          brief.push('', '⚠ 还要知道：')
          for (const c of caveats) brief.push('  · ' + c)
        }
        return [{ type: 'text', text: brief.join('\n') }]
      }
      const lines = []
      // 疑似非人声时，警告必须在数字前面
      if (value.suspectedNonSpeech) {
        lines.push('⚠ 疑似非人声——下面的数字不可信')
        for (const r of value.nonSpeechReasons || []) lines.push('  · ' + r)
        lines.push('')
      }
      lines.push('韵律分析完成（' + value.prosodyId + '）：' + (s.duration || 0).toFixed(2) + ' 秒')
      if (value.reused) {
        lines.push('♻ 本次结果由同内容、同条件的已分析结果复用（key：' + (value.reuseKey || '-') + '，来源任务：' + (value.reuseFromJob || '-') + '）')
      }
      if (value.perceptionSummary) {
        lines.push(...perceptionSummaryLines(value.perceptionSummary))
      }
      if (Array.isArray(value.soundEvents) && value.soundEvents.length) {
        lines.push(...soundEventLines(value.soundEvents, { total: value.soundEventsTotal, truncated: value.soundEventsTruncated, query: value.soundEventQuery }))
      }
      lines.push(...metricWarningLines(value.metricWarnings))
    // 2026-11-28：一句话概览放最前。
    // 使用者反馈「27 个数字一个没看，只看四五个，但没人告诉我该看哪几个」。
    if (Array.isArray(s.highlights) && s.highlights.length) {
      lines.push('')
      lines.push('值得先看（按偏离参考区间中点的程度排序，不是绝对值最大的；参考区间是启发式，不是诊断阈值）：')
      for (const h of s.highlights) {
        lines.push('  · ' + h.name + ' ' + (h.shown || h.value) + ' —— ' + h.how)
        if (h.why) lines.push('    依据：' + h.why)
        if (h.localPitch) {
          const localText = localPitchLine(h.localPitch)
          if (localText) lines.push('    局部音高：' + localText)
        }
      }
    }
      lines.push('基频中位 ' + (s.f0Median || 0).toFixed(1) + ' Hz，音域 ' + (s.semitoneRange || 0).toFixed(1) + ' 半音')
      lines.push('浊音 ' + Math.round((s.voicedRatio || 0) * 100) + '% · 清音 ' + Math.round((s.unvoicedRatio || 0) * 100)
        + '% · 静音 ' + Math.round((s.silenceRatio || 0) * 100) + '%')

      // 语速（2026-12-02 反馈修正）：
      // 数字早就在 summary 里，prosody.md 也印，但回执从来没印——
      // 反馈者原话「回执不印，等于把唯一能读的那部分藏起来了」。
      // 有就印，没有就把原因写清，不静默省略（省略会被读成「这个指标不存在」）。
      if (typeof s.charsPerSec === 'number' && s.charsPerSec > 0) {
        lines.push('语速 ' + s.charsPerSec.toFixed(1) + ' 字/秒'
          + (typeof s.speechDensity === 'number' ? ' · 说话占 ' + Math.round(s.speechDensity * 100) + '%' : ''))
      } else {
        const _ts = value.transcriptStatus
        const _why = (_ts === 'no_model' || _ts === 'decode_fail')
          ? '（转写没跑成：' + _ts + '）' : '（需要转写，本次未生成）'
        lines.push('语速：未生成 ' + _why)
      }
      // 2026-11-27：jitterPeaks 已删，改成时段 + 过零率。
      // 标签写成「音高振荡」，不写「抖」——数字给现象，判断留给读的人。
      if (s.pitchOscillationMedian !== undefined && s.pitchOscillationMedian !== null) {
        lines.push('音高振荡（3-12 Hz）中位 ' + Number(s.pitchOscillationMedian).toFixed(2) + ' 半音')
        const spans = s.pitchOscillationSpans || []
        for (const sp of spans.slice(0, 4)) {
          lines.push('  ' + sp.start + '–' + sp.end + 's 峰值 ' + sp.peak + ' 半音'
            + (sp.rate ? '（来回 ' + sp.rate + ' 次/秒）' : ''))
        }
      } else if (s.pitchOscillationNote) {
        lines.push('音高振荡：' + s.pitchOscillationNote)
      }
      // 滑音是独立轨道，可以和振荡重叠
      const glides = s.pitchGlides || []
      const glideLimit = 12
      for (const g of glides.slice(0, glideLimit)) {
        lines.push('音高滑移 ' + g.start + '–' + g.end + 's '
          + (g.direction === 'down' ? '↓' : '↑') + g.semitones + ' 半音 / '
          + g.seconds + ' 秒')
      }
      if (glides.length > glideLimit) {
        lines.push('  … 共 ' + glides.length + ' 次滑移，仅显示前 ' + glideLimit + ' 次；完整见 prosody.json')
      }
      // 转写状态：让"没出字"和"环境坏了"可区分
      if (value.transcriptStatus && value.transcriptStatus !== 'ok') {
        const statusText = {
          empty: '模型跑完了但没出字（可能是纯音乐/噪声，也可能是唱歌时吐字不清）',
          punct: '只转出标点或单个语气词（没有可用的说话内容）',
          no_model: 'SenseVoice 模型不可用（环境问题，不是音频问题）',
          decode_fail: '音频解码失败',
          skipped: '按参数跳过了转写',
        }[value.transcriptStatus] || value.transcriptStatus
        lines.push('转写状态：' + statusText)
      }
      if (value.transcript) {
      lines.push('文本：' + value.transcript)
      // 2026-11-28：转写是自动识别的，同音字会错。
      // 使用者反馈「我写东西的时候会直接引用转写」，所以每次都要提醒。
      lines.push('  ⚠️ ' + (value.transcriptCaveat
        || '转写为自动识别，同音字、人名、专有名词可能错。'
           + '不要当作可直接引用的原文——引用前请核对原始音频。'))
    }

      {
        const singLines = (Array.isArray(value.segments) && value.segments.some((s) => s && s.singingLike === true))
          ? singingSegmentLines(value.segments) : []
        if (singLines.length) {
          lines.push('')
          lines.push(...singLines)
        }
      }

      // 句级说话人标注（2026-12-05）。
      // 使用者要「每句话前面配上说话人标识」——这才是能直接读的形式。
      // 依据：每句基频中位数聚类，RAMC 双人对话实测正确率 94%
      // （嵌入聚类只有 60%）。只对基频不同的说话人有效，分不开就明说。
      const spkLabels = Array.isArray(value.speakerLabels) ? value.speakerLabels : []
      const segsWithSpk = Array.isArray(value.segments) ? value.segments : []
      if (spkLabels.length && segsWithSpk.some((s) => s.speaker)) {
        lines.push('')
        lines.push('【按说话人分行】')
        lines.push('  ' + spkLabels.map((s) => 'S' + s.id + ' ' + s.segments + ' 句 / '
          + Math.round(s.seconds) + ' 秒（基频中位 ' + s.f0Median + ' Hz）').join('　·　'))
        lines.push('')
        for (const s of segsWithSpk.slice(0, 40)) {
          const who = s.speaker ? 'S' + s.speaker : '—'
          const flag = s.speakerConfidence === 'borderline' ? '?' : ''
          lines.push('  ' + who + flag + '  ' + s.text)
        }
        if (segsWithSpk.length > 40) {
          lines.push('  …还有 ' + (segsWithSpk.length - 40) + ' 句，见 prosody.json')
        }
        lines.push('')
        lines.push('  注：按基频分组，能分开男女这类音域不同的说话人；'
          + '同性别且音域接近的两人分不开（那种音频所有后端都不行）。')
        lines.push('      带 ? 的句子基频靠近分界线，标注存疑。')
      } else if (value.speakerLabelNote) {
        lines.push('')
        lines.push('【说话人标注】未标注：' + value.speakerLabelNote)
      }

      // 锚点表（2026-12-05，《坚耳方案》3.2）。
      // 每个单元能回指到原音频的第几秒、原句是什么——这是「我说过是哪句」的依据。
      // 回执里只印前几个：完整表在 anchors 字段和 anchors.json 里，
      // 全印会把上下文吃光（10 分钟音频有 400+ 单元）。
      const anchorList = Array.isArray(value.anchors) ? value.anchors : []
      if (anchorList.length) {
        lines.push('')
        lines.push('【锚点】共 ' + anchorList.length + ' 个单元（可回指到原音频秒数）')
        for (const a of anchorList.slice(0, 8)) {
          const mark = a.used_flag === true ? '✓' : (a.used_flag === false ? '✗' : ' ')
          lines.push('  ' + mark + ' ' + a.unit_id + '  ' + a.t_start.toFixed(1) + 's  '
            + String(a.text_span || '').slice(0, 40))
        }
        if (anchorList.length > 8) {
          lines.push('  …还有 ' + (anchorList.length - 8) + ' 个，见 anchors 字段')
        }
        lines.push('  注：unit_id + 秒数可用于回指原音频；used_flag=null 表示还没判定用没用上，')
        lines.push('      不是「没用上」。回填用 POST /xiyoungtools/anchors-use。')
      }

      // 内容类型：一个明确结论，替代两个字段自己猜
      // nonSpeech 的情况上面已经有过详细警告了，这里不重复
      const cls = value.contentClass
      if (cls && cls.kind !== 'speech' && cls.kind !== 'nonSpeech') {
        lines.push('')
        const label = {
          music: '⚠ 更像音乐/旋律，不是说话',
          singing: '⚠ 是人声，但在唱',
          nonverbal: '⚠ 是人声，但不是说话（哭/笑/打哈欠/咳嗽这类）',
        }[cls.kind] || cls.kind
        lines.push(label)
        if (cls.note) lines.push('   ' + cls.note)
        if (cls.kind === 'music') {
          for (const r of ((value.musicLike || {}).reasons || []).slice(0, 3)) lines.push('  · ' + r)
        }
      }
      if (value.singingLike && !(cls && cls.kind === 'singing')) {
        lines.push('')
        lines.push('⚠ ' + value.singingLike.warning)
      }
      if (cls && cls.kind === 'singing' && value.transcriptStatus === 'empty') {
        lines.push('   注：转写没出字是因为在唱，不是因为没人在说话。')
      }

      // 人声 / 背景 的时间轴：这是"分清背景音"能落地的那一半
      if (value.segmentSummary && value.segmentSummary.count > 0) {
        lines.push('')
        lines.push('时间轴：' + value.segmentSummary.note)
        const label = { speech: '人声', background: '背景', mixed: '交织' }
        const segs = value.segmentsByKind || []
        for (const sg of segs.slice(0, 10)) {
          lines.push('  ' + sg.start.toFixed(2) + '–' + sg.end.toFixed(2) + 's  ' + (label[sg.kind] || sg.kind))
        }
        if (segs.length > 10) lines.push('  …还有 ' + (segs.length - 10) + ' 段')
        lines.push('  注：只做时间定位，没有分离出独立音轨')
      }

      // 变化点：可验证的"这里变了没有"，排在情绪类描述前面
      if (value.changeSummary && value.changeSummary.count > 0) {        lines.push('')
        lines.push('变化点：' + value.changeSummary.note)
        for (const c of (value.changes || []).slice(0, 8)) {
          lines.push('  ' + c.at.toFixed(2) + 's  ' + c.note)
        }
        if (value.changes && value.changes.length > 8) {
          lines.push('  …还有 ' + (value.changes.length - 8) + ' 处')
        }
      }

      // 相对基线（传了 baseline 才有）
      if (value.relative && value.relative.intensity) {
        lines.push('')
        lines.push('相对基线（' + (value.relative.baseline.kind || '') + '，n=' + (value.relative.baseline.n || 0) + '）：')
        lines.push('  ' + value.relative.intensity.note)
        for (const n of (value.relative.intensity.notable || []).slice(0, 3)) {
          lines.push('  - ' + n.note)
        }
      }

      // 说话人对比结果
      if (value.speakerCompare) {
        const sc = value.speakerCompare
        lines.push('')
        lines.push('说话人相似度：' + sc.similarity.toFixed(4) + '（' + sc.verdict + '）')
        lines.push('  对比对象：' + sc.source)
        lines.push('  参考：同一人通常 > 0.70，不同人通常 < 0.55')
      } else if (value.speakerError) {
        lines.push('')
        lines.push('说话人嵌入不可用：' + value.speakerError)
      } else if (value.speaker) {
        lines.push('')
        // speaker 现在默认是 {dim, finiteValues, norm} 摘要，也可能是原始数组（rawSpeaker: true）
        const dim = Array.isArray(value.speaker) ? value.speaker.length : value.speaker.dim
        lines.push('说话人嵌入：' + dim + ' 维（可用 compare 参数和另一段比对）')
      }

      // 已知不可靠之处：放在最后一段，但一定要出现——这些限制以前只写在文档里
      if (value.caveats && value.caveats.length) {
        lines.push('')
        lines.push('⚠ 读这些数字前先知道：')
        for (const c of value.caveats) lines.push('  · ' + c)
      }

      lines.push('输出：' + value.outDir)
        // 语义分析（2026-11-29）。
        //
        // 之前数据在 value.semantic 里，但 render 只读 value.summary，
        // 所以「跑成功了也看不见」——这是「算了但没渲染」的第三次
        // （前两次：entries 没进 render、dshModels 前端没读）。
        if (value.semantic) {
          const sem = value.semantic
          lines.push('')
          if (sem.ok && Array.isArray(sem.sentences) && sem.sentences.length) {
              // 时间轴对齐（2026-11-29）：给每句标出它所在时段的声音类型。
              // 读者能同时看到「这句说了什么」和「这段是不是人声」——
              // 策划案 3.5 的核心，信息量比单独任何一半都大。
              const kindLabel = { speech: '人声', background: '背景', mixed: '交织' }
              const acousticSegs = Array.isArray(value.segmentsByKind) ? value.segmentsByKind : []
              const wholeClass = (value.contentClass && value.contentClass.kind) || null

              // 找某一句最匹配的声学段（时间重叠最大）
              function kindOfTime(s0, s1) {
                if (!acousticSegs.length) return null
                let best = null
                let bestOverlap = 0
                for (const sg of acousticSegs) {
                  const a = Math.max(s0, sg.start || 0)
                  const b = Math.min(s1, sg.end || 0)
                  const ov = Math.max(0, b - a)
                  if (ov > bestOverlap) {
                    bestOverlap = ov
                    best = sg.kind
                  }
                }
                return best
              }

              lines.push('【每句说了什么】')
              for (const s2 of sem.sentences.slice(0, 12)) {
                const t0 = (s2.start || 0).toFixed(1)
                const t1 = (s2.end || 0).toFixed(1)
                const segKind = kindOfTime(s2.start || 0, s2.end || 0)
                const voiceTag = segKind
                  ? (kindLabel[segKind] || segKind)
                  : (wholeClass && wholeClass !== 'speech'
                      ? (kindLabel[wholeClass] || wholeClass) : '人声')
                lines.push('  ' + t0 + '-' + t1 + 's [' + voiceTag + ']  '
                  + String(s2.text || '').slice(0, 40))
                if (Array.isArray(s2.facts) && s2.facts.length) {
                  lines.push('       ' + s2.facts.join('；'))
                }
              }
              // 整段不是纯说话时说清楚，否则读者会把音乐/笑声当"说的话"
              if (wholeClass && wholeClass !== 'speech') {
                const clsNote = {
                  nonverbal: '这段是人声但不是说话（哭/笑/咳嗽这类），上面的字可能不是语言',
                  music: '这段更像音乐/旋律，转写出来的字可能不准',
                  singing: '这段是唱，不能当说话语气用',
                  nonSpeech: '这段不像人声，下面的数字不可信',
                }
                lines.push('')
                lines.push('⚠ ' + (clsNote[wholeClass] || ('这段类型：' + wholeClass)))
              }
              if (sem.note) {
                lines.push('')
                lines.push('  ' + sem.note)
              }
          } else if (sem.error) {
            lines.push('⚠️ 语义分析没跑成：' + sem.error)
          }
        }
        if (value.semanticWarning) {
          lines.push('⚠️ ' + value.semanticWarning)
        }

      return [{ type: 'text', text: lines.join('\n') }]
    }
  },
  async execute(args) {
    const raw = String((args && args.source) || '').trim().replace(/^"(.*)"$/, '$1').trim()
    if (!raw) throw new Error('prosody_analyze: 需要一个本地路径、直链或 B 站链接')
    // 必须走 normalizeSource：裸 BV 号要转成完整链接，
    // 否则会被当成文件名丢给 ffmpeg（实测 BV1zu4y1S7nu 就是这样失败的）。
    const parsed = normalizeSource(raw)
    if (!parsed) throw new Error('prosody_analyze: 无法识别的来源：' + raw)
    if (parsed.kind === 'local' && !existsSync(parsed.path)) {
      throw new Error('prosody_analyze: 找不到本地文件 ' + parsed.path)
    }
    const running = activeProsody()
    if (running) throw new Error('prosody_analyze: 已有分析在运行（' + running.id + '），请用 toolbox_job({ id }) 查询')
    // compare 也要归一化：裸 BV 号 / 相对路径都可能传进来
    let comparePath = null
    if (args && args.compare) {
      const parsedCompare = normalizeSource(String(args.compare))
      if (parsedCompare && parsedCompare.kind === 'local') comparePath = parsedCompare.path
      else if (parsedCompare && parsedCompare.kind === 'url') comparePath = parsedCompare.url
    }
    const job = await startProsodyWithReuse(parsed.kind === 'local' ? parsed.path : parsed.url, {
      start: args && args.start,
      duration: args && args.duration,
      compare: comparePath,
      noSpeaker: args && args.noSpeaker === true,
      soundMap: args && args.soundMap === true,
      soundEventQuery: args && args.soundEventQuery,
      f0Min: args && args.f0Min,
      f0Max: args && args.f0Max,
      language: args && args.language,
      hop: args && args.hop,
      minPauseSec: args && args.minPauseSec,
      loudnessFloorDb: args && args.loudnessFloorDb,
      loudnessCeilDb: args && args.loudnessCeilDb,
      minGapSec: args && args.minGapSec,
      pitchJumpSemitone: args && args.pitchJumpSemitone,
      registerMaxSemitone: args && args.registerMaxSemitone,
      baseline: args && args.baseline ? String(args.baseline).trim().replace(/^"(.*)"$/, '$1').trim() : null,
      allowDirectUrl: args && args.allowDirectUrl === true,
      reuse: args && args.reuse !== false
    })
    const finished = await waitForProsody(job, args && args.soundMap === true ? 900000 : 180000)
    const detail = (args && args.detail === 'brief') ? 'brief'
      : ((args && args.detail === 'full') || (args && (args.semantic === true || args.compare
        || args.includeCurves === true || args.rawSpeaker === true || args.baseline))) ? 'full' : 'brief'
    const result = prosodyToolResult(
      finished,
      args && args.includeCurves === true,      // 默认不带曲线：3MB 的回执对模型没用
      Number(args && args.curveStep) || 10,     // 带的时候也默认降采样到 0.1 秒一帧
      args && args.rawSpeaker === true,
      detail
    )

    // 语义分析（2026-11-29）。
    //
    // 默认关闭：它花 token，用户没要求就不该扣钱。
    // 只有显式传 semantic: true 才跑。
    //
    // 为什么不默认开：这是「花 token」那一档的功能，
    // 使用者应该自己决定要不要花。
    if (args && args.semantic === true && result && Array.isArray(result.segments)) {
      try {
        const sem = await analyzeSemantics(result.segments, {
          maxSentences: args && args.semanticMaxSentences,
        })
        result.semantic = sem
        // 2026-11-29：把语义结果写进 prosody.json。
        //
        // 为什么必须写：semantic 原本只存在内存里，回执能看到但文件里没有。
        // 结果就是「facts 全空」时我没法判断是模型没按格式输出、还是解析失败
        // ——因为看不到模型的原话。
        //
        // 写进去之后，排查就有据可查。
        try {
          const semPath = path.join(result.outDir || '', 'prosody.json')
          if (existsSync(semPath)) {
            const j = JSON.parse(readFileSync(semPath, 'utf8'))
            j.semantic = sem
            writeFileSync(semPath, JSON.stringify(j, null, 1), 'utf8')
          }
        } catch (e) {
          result.semanticSaveWarning = '语义结果没写进 prosody.json：'
            + String(e && e.message ? e.message : e)
        }
        if (!sem.ok) {
          result.semanticWarning = '语义分析没跑成：' + sem.error
        }
      } catch (error) {
        result.semanticWarning = '语义分析出错：'
          + String(error && error.message ? error.message : error)
      }
    }
    return result
  }
}
// ---------------------------------------------------------------------------
// 缓存清理：报告生成后，中间产物（源视频、解码 wav、抽出的帧）就没用了
// ---------------------------------------------------------------------------

function dirSize(dir) {
  let total = 0
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      try {
        if (entry.isDirectory()) total += dirSize(full)
        else total += statSync(full).size
      } catch {
        /* skip */
      }
    }
  } catch {
    /* missing */
  }
  return total
}

/**
 * 删掉一个任务目录里指定的文件/子目录；保留清单里的东西。
 *
 * 两件事要小心：
 *  1. "明确要删"必须能盖过 keep 的通配（source.mp4 要盖过 /\.mp4$/）
 *  2. 规则可能指向子目录里的东西（batch 的 _work/decoded.wav、prosody 的 _cmp/），
 *     只扫顶层会漏掉。所以顶层没命中可删项、且该目录本身也不在 drop 里时，
 *     往下走一层。只走一层——再深就是数据而不是中间产物了。
 */
function pruneDir(dir, { keep, drop }, depth = 0) {
  const matches = (patterns, name) => patterns.some(
    (pattern) => (pattern instanceof RegExp ? pattern.test(name) : name === pattern)
  )
  let freed = 0
  let entries = []
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return 0
  }

  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    const isDrop = matches(drop, entry.name)
    const isKeep = matches(keep, entry.name)

    if (isDrop && !isKeep) {
      try {
        const size = entry.isDirectory() ? dirSize(full) : statSync(full).size
        rmSync(full, { recursive: true, force: true })
        freed += size
      } catch {
        /* locked or already gone */
      }
      continue
    }

    // 这个目录本身要留，但里面可能有可删的中间产物
    if (entry.isDirectory() && !isDrop && depth === 0) {
      freed += pruneDir(full, { keep, drop }, depth + 1)
    }
  }
  return freed
}

const CLEAN_KEEP = {
  // ⚠️ 这些文件名全部来自 python 源码里的实际产出，不是猜的。
  // 改任何 python 脚本的写盘名字，必须同步改这里，否则会漏删或误删。
  //
  //    video_watch.py   → report.md summary.md analysis.json sheets_manifest.json
  //                       sheets/sheet_NNN.jpg frames/frame_NNNNN.jpg video.mp4
  //    prosody.py       → prosody.json prosody.md decoded.wav _cmp/（--compare 临时）
  //    batch_import.py  → batch.json batch.md _work/decoded.wav
  //    speaker_cluster.py  → clusters.json clusters.md dec_<tag>.wav
  //    speaker_diarize.py  → diarization.json diarization.md input.wav
  //    benchmark.py     → benchmark.json benchmark.md b_<tag>.wav

  // 视频分析：报告、摘要、拼图、清单都留；源视频和抽出的帧删
  runs: {
    keep: [/\.md$/, /^job\.(json|log)$/, /^analysis\.json$/, /^sheets_manifest\.json$/, /^sheets$/],
    drop: [/^video\./, /^frames$/, /\.(mp4|mkv|webm|flv|ts)$/]
  },
  // 截取：成品片段 + 元数据留；下载的源素材删。
  // 注意成品和源素材都可能是 mp4，所以不能靠扩展名区分——keep 用 clip.* 和成品名，
  // drop 只认 source.* 前缀（pruneDir 里 drop 优先于 keep，这条才能生效）。
  clips: {
    keep: [/^clip\.(json|log)$/],
    drop: [/^source\./]
  },
  // 韵律：结果留；解码 wav 和 compare 临时目录删
  prosody: {
    keep: [/^prosody\.(json|md)$/, /^job\.(json|log)$/],
    drop: [/^decoded\.wav$/, /^source\./, /^_cmp$/]
  },
  // 一站式分析：audio/ 与 video/ 两个子目录，各自一套产物
  analyze: {
    keep: [/\.md$/, /^job\.(json|log)$/, /^sheets$/],
    drop: [/^source\./, /^decoded\.wav$/, /^_cmp$/, /^frames$/, /\.(mp4|mkv|webm)$/]
  },
  // 批量导入：batch.json / batch.md 留；_work 整目录删（里面是逐条 decoded.wav）
  batches: {
    keep: [/^batch\.(json|md)$/, /^job\.(json|log)$/],
    drop: [/^source\./, /^_work$/]
  },
  // 说话人聚类：clusters.json / clusters.md 留；抽出来的 dec_*.wav 删
  clusters: {
    keep: [/^clusters\.(json|md)$/, /^job\.(json|log)$/],
    drop: [/^source\./, /^dec_[^/]*\.wav$/]
  },
  // 说话人分离：diarization.json / diarization.md 留；解码的 input.wav 删
  diarize: {
    keep: [/^diarization\.(json|md)$/, /^job\.(json|log)$/],
    drop: [/^source\./, /^input\.wav$/]
  },
  // 特征评测：benchmark.json / benchmark.md 留；解码的 b_*.wav 删
  bench: {
    keep: [/^benchmark\.(json|md)$/, /^job\.(json|log)$/],
    drop: [/^source\./, /^b_[^/]*\.wav$/]
  }
}

/** kind → 根目录。labels 故意不在这里：标注是唯一不可再生数据，任何清理都不碰它。 */
// 下载缓存（0.21.0 新增）。结构和其他任务目录不同：
// 别的 root/ 下每个子目录是一次任务，这里 root/ 下直接是平铺的 mp4。
// 所以用单独的清理函数，不塞进 cleanKind。
const VIDEO_CACHE_ROOT = process.env.XIYOUNG_VIDEO_CACHE_DIR
  ? path.resolve(String(process.env.XIYOUNG_VIDEO_CACHE_DIR))
  : path.join(TOOLBOX_HOME, 'cache', 'video')

const CLEAN_ROOTS = {
  runs: () => WORK_ROOT,
  clips: () => CLIP_ROOT,
  prosody: () => PROSODY_ROOT,
  analyze: () => ANALYZE_ROOT,
  diarize: () => DIARIZE_ROOT,
}

/**
 * 清下载缓存。和 cleanKind 的区别：这里是平铺文件，不是任务目录。
 *
 * 安全设计：
 *   - 不给 all 也不给 maxAgeDays 时，什么都不删（只报告大小）
 *   - maxAgeDays 按文件 mtime 判断，只删够老的
 *   - 只删 .mp4/.part/.ytdl，不碰其他东西
 */
function cleanCache(options = {}) {
  const maxAgeMs = Number(options.maxAgeDays) > 0
    ? Number(options.maxAgeDays) * 86400000
    : null
  const all = options.all === true
  const now = Date.now()
  let freed = 0
  let removed = 0
  let kept = 0

  let files = []
  try {
    files = readdirSync(VIDEO_CACHE_ROOT, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name)
  } catch {
    return { ok: true, kind: 'cache', freedBytes: 0, removed: 0, kept: 0 }
  }

  for (const name of files) {
    if (!/\.(mp4|part|ytdl)$/i.test(name)) continue
    const full = path.join(VIDEO_CACHE_ROOT, name)
    let mtime = 0
    let size = 0
    try {
      const st = statSync(full)
      mtime = st.mtimeMs
      size = st.size
    } catch {
      continue
    }
    const old = maxAgeMs !== null && (now - mtime) > maxAgeMs
    // 没给 all 也没给 maxAgeDays → 只统计不删
    if (!all && !old) {
      kept += 1
      continue
    }
    try {
      rmSync(full, { force: true })
      freed += size
      removed += 1
    } catch {
      /* locked */
    }
  }

  return { ok: true, kind: 'cache', freedBytes: freed, removed, kept }
}

function cleanKind(kind, options = {}) {
  // cache 的结构和任务目录不同，走自己的清理逻辑
  if (kind === 'cache') return cleanCache(options)
  const rootOf = CLEAN_ROOTS[kind]
  if (!rootOf) return { ok: false, error: '未知类型：' + kind }
  const root = rootOf()
  const rules = CLEAN_KEEP[kind] || { keep: [], drop: [] }
  const maxAgeMs = Number(options.maxAgeDays) > 0 ? Number(options.maxAgeDays) * 86400000 : null
  const all = options.all === true
  let freed = 0
  let touched = 0
  let removedJobs = 0
  const now = Date.now()

  let entries = []
  try {
    entries = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory())
  } catch {
    return { ok: true, kind, freedBytes: 0, touched: 0, removedJobs: 0 }
  }

  for (const entry of entries) {
    const dir = path.join(root, entry.name)
    let mtime = 0
    try {
      mtime = statSync(dir).mtimeMs
    } catch {
      mtime = 0
    }
    const old = maxAgeMs !== null && (now - mtime) > maxAgeMs
    // maxAgeDays 给了就只动够老的任务——不管 all 是不是 true。
    // 之前 all 分支无视 old 直接整目录删，于是「删 7 天前的」变成了「全删」。
    if (maxAgeMs !== null && !old) continue

    if (all) {
      // 整条任务连同中间产物一起删；但成品片段（clips 的 mp4/mp3）默认不动
      if (kind === 'clips' && !options.includeOutputs) {
        freed += pruneDir(dir, rules)
      } else {
        freed += dirSize(dir)
        try {
          rmSync(dir, { recursive: true, force: true })
          removedJobs += 1
        } catch {
          /* locked */
        }
      }
      touched += 1
    } else {
      const before = dirSize(dir)
      pruneDir(dir, rules)
      const after = dirSize(dir)
      const delta = before - after
      if (delta > 0) {
        freed += delta
        touched += 1
      }
      if (old) {
        freed += after
        try {
          rmSync(dir, { recursive: true, force: true })
          removedJobs += 1
        } catch {
          /* locked */
        }
      }
    }
  }

  // 内存里的任务记录也跟着清，避免点开一个已经没有文件的任务
  if (all || removedJobs > 0) {
    const drop = new Set(entries.map((e) => e.name))
    const mapOf = {
      runs: () => jobs,
      clips: () => clips,
      prosody: () => prosodies,
      analyze: () => analyzeJobs,
      diarize: () => diarizeJobs,
    }
    const map = mapOf[kind] ? mapOf[kind]() : null
    if (map) {
      for (const id of [...map.keys()]) {
        if (drop.has(id) && !existsSync(path.join(root, id))) map.delete(id)
      }
    }
  }

  // 结果被清理后同步去掉失效索引，避免日后查复用命中已删任务。
  if ((kind === 'prosody' || kind === 'analyze') && removedJobs > 0) pruneProsodyReuseIndex()
  return { ok: true, kind, freedBytes: freed, touched, removedJobs }
}

function cleanAll(options = {}) {
  const parts = Object.keys(CLEAN_ROOTS).map((kind) => cleanKind(kind, options))
  return {
    ok: true,
    freedBytes: parts.reduce((sum, p) => sum + (p.freedBytes || 0), 0),
    touched: parts.reduce((sum, p) => sum + (p.touched || 0), 0),
    removedJobs: parts.reduce((sum, p) => sum + (p.removedJobs || 0), 0),
    parts
  }
}

function cacheStats() {
  const out = {}
  // 所有任务根目录都统计，否则页面上看不见的目录只增不减
  for (const [kind, rootOf] of Object.entries(CLEAN_ROOTS)) {
    const dir = rootOf()
    out[kind] = { dir, bytes: dirSize(dir), count: safeCount(dir) }
  }
  // 标注永远不清理，只统计。
  // 这里是唯一一处「读失败也不该拖垮页面」的调用：缓存页的全部意义是让人看到磁盘现状
  // 好去修，而 labels.json 损坏恰恰最需要这个页面还能打开。所以不抛出，而是把错误
  // 原文挂到 labels.error 上随响应返回——看得见，但其它统计照常出。
  const labelStats = { dir: LABEL_ROOT, bytes: dirSize(LABEL_ROOT), count: null, error: null }
  try {
    labelStats.count = readLabels().length
  } catch (error) {
    labelStats.error = String(error && error.message ? error.message : error)
  }
  out.labels = labelStats
  return out
}

function safeCount(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).length
  } catch {
    return 0
  }
}


// ---------------------------------------------------------------------------
// 批量导入：一个文件夹的音频 → 逐条韵律分析 → 特征和标签攒成对照表
// ---------------------------------------------------------------------------


/** @type {Map<string, any>} */

function appendBatchLog(job, chunk) {
  pumpLog(job, chunk, {
    onLine(text) {
      if (text.startsWith('[batch]')) {
        job.stage = text.replace(/^\[batch\]\s*/, '')
        const found = text.match(/找到\s*(\d+)\s*个音频/)
        if (found) job.total = Number(found[1])
        const done = text.match(/^\[batch\]\s*(\d+)\/(\d+)\s/)
        if (done) job.analyzed = Number(done[1])
      }
    },
  })
}
/** 把批量结果里的每条写进 labels.json，和手工标注同一个池子。 */
function importBatchLabels(job, payload, dataset) {
  if (!payload || !Array.isArray(payload.records)) return { added: 0 }
  const set = dataset || job.dataset || 'tone'

  // 三类样本不写进标注池：
  //   1) 疑似非人声（雨声、风声、纯噪声）——数字是追踪器猜的
  //   2) 疑似音乐/旋律——有分说明它不像说话，数字不能当语气特征
  //   3) 疑似唱歌——确实是人声，但拿它当「说话语气」标注会污染样本池
  // 之前只查了第 1 类。唱歌样本按设计 suspectedNonSpeech=false，
  // 于是一首歌丢进「语气样本」文件夹也会照样写进去。
  // 样本池本来就小（现在只有 3 条），被搅浑一次就很难洗回来。
  const skipped = []
  const usable = payload.records.filter((record) => {
    const s = record.summary || {}
    if (s.suspectedNonSpeech) {
      skipped.push({ file: record.file, label: record.label, kind: 'nonSpeech', reasons: s.nonSpeechReasons || [] })
      return false
    }
    const music = s.musicLike
    if (music && typeof music.score === 'number' && music.score >= 2) {
      skipped.push({ file: record.file, label: record.label, kind: 'music', reasons: music.reasons || [] })
      return false
    }
    if (s.singingLike) {
      skipped.push({ file: record.file, label: record.label, kind: 'singing', reasons: [s.singingLike.warning] })
      return false
    }
    return true
  })
  const existing = readLabels()
  const seen = new Set(existing.map((item) => String(item.source || '') + '|' + String(item.label || '')))
  let added = 0
  for (const record of usable) {
    const key = job.id + ':' + record.file + '|' + record.label
    if (seen.has(key)) continue
    const s = record.summary || {}
    existing.push({
      id: 'lb_' + Date.now().toString(36) + '_' + randomUUID().slice(0, 6),
      createdAt: Date.now(),
      dataset: set,
      label: record.label,
      prosodyId: job.id,
      source: job.id + ':' + record.file,
      start: 0,
      end: s.duration || null,
      text: s.transcript || null,
      note: null,
      features: {
        f0Median: s.f0Median ?? null,
        semitoneRange: s.semitoneRange ?? null,
        trendSemitone: s.trendSemitone ?? null,
        pitchOscillationMedian: s.pitchOscillationMedian ?? null,
        pitchOscillationP90: s.pitchOscillationP90 ?? null,
        pitchOscillationSpans: s.pitchOscillationSpans ?? [],
        pitchOscillationRateMedian: s.pitchOscillationRateMedian ?? null,
        pitchOscillationNote: s.pitchOscillationNote ?? null,
        // 滑音和振荡是两条独立轨道，可以重叠
        pitchGlides: s.pitchGlides ?? [],
        voicedRatio: s.voicedRatio ?? null,
        silenceRatio: s.silenceRatio ?? null,
        dbMedian: s.dbMedian ?? null,
        duration: s.duration ?? null,
        transcript: s.transcript ?? null
      }
    })
    seen.add(key)
    added += 1
  }
  if (added > 0) writeLabels(existing)
  return { added, skipped: skipped.length ? skipped : undefined }
}
// ---------------------------------------------------------------------------
// 说话人聚类：一批音频 → 嵌入 → 聚类 → "大致有几个人"
// ---------------------------------------------------------------------------


/** @type {Map<string, any>} */

function appendClusterLog(job, chunk) {
  pumpLog(job, chunk, {
    onLine(text) {
      if (text.startsWith('[cluster]')) {
        job.stage = text.replace(/^\[cluster\]\s*/, '')
        const found = text.match(/找到\s*(\d+)\s*个音频/)
        if (found) job.total = Number(found[1])
        const done = text.match(/^\[cluster\]\s*(\d+)\/(\d+)\s/)
        if (done) job.analyzed = Number(done[1])
      }
    },
  })
}
const COMPARE_SCRIPT = fileURLToPath(new URL('./lib/speaker_compare.py', import.meta.url))

/**
 * 两段音频的声纹比对。
 *
 * 这是一个**同步**工具（不走任务队列）：两段音频算嵌入只要几秒，
 * 没有排队/轮询的必要，直接返回结果更好用。
 */
const speakerCompareTool = {
  name: 'speaker_compare',
  description:
    '要判断两段音频是不是同一个人时用（这个可靠）。**要分清一段录音里有几个人各说了哪段，这个做不到，用 speaker_diarize（但要先读它的警告）。**比两段音频是不是同一个人：算说话人嵌入，给原始余弦和去中心化余弦。'
    + '支持两个后端（backend 参数，或配置 speaker.backend）：\n'
    + '  auto（默认）——有 CAM++ 模型就用它，没有就退回 resemblyzer\n'
    + '  campplus——3D-Speaker 中文模型，192 维。实测异人基准低得多（0.26 vs 0.52），'
    + '  同人/异人比值 2.02 vs 1.44，判「不像」时可靠得多。需要 .onnx 模型文件\n'
    + '  resemblyzer——256 维，装了就能用，但有各向异性（raw 普遍虚高）\n'
    + '⚠️ 两个后端的 raw 坐标系完全不同，不能混用阈值：campplus 异人通常 0.1~0.4、'
    + '同人 0.4~0.8；resemblyzer 异人可到 0.5+。跨后端比较会被拒绝。\n'
    + '传 extra 多带几条音频一起比较，会用这批数据的均值做去中心化，判据更稳（rel 排位）。'
    + '只回答「像不像」，不做身份识别；不做男女/年龄判断。',
  parameters: {
    type: 'object',
    properties: {
      a: { type: 'string', description: '第一段音频：本地路径、直链或 B 站链接。' },
      b: { type: 'string', description: '第二段音频。' },
      extra: {
        type: 'array',
        items: { type: 'string' },
        description: '额外加入比较的音频（可选）。给了就用这批数据做去中心化基准，判据更稳；建议至少凑够 3 条。'
      },
      start: { type: 'number', description: '只取 a/b 的这一段：起点秒（可选）。' },
      duration: { type: 'number', description: '只取 a/b 的这一段：长度秒（可选）。' },
      backend: {
        type: 'string',
        enum: ['auto', 'resemblyzer', 'campplus'],
        description: '说话人嵌入用哪个模型，默认跟随配置（auto）。'
          + 'campplus 更准但需要 .onnx 模型文件；resemblyzer 装了就能用。'
          + 'auto = 有 CAM++ 就用，没有退回 resemblyzer。'
      }
    },
    required: ['a', 'b']
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        ok: { type: 'boolean' },
        backend: { type: 'string' },
        raw: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        centered: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        rankPercentile: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        verdictRaw: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        verdictRelative: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        caveats: { type: 'array' },
        baseline: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        error: { oneOf: [{ type: 'string' }, { type: 'null' }] }
      }
    },
    render: (_args, value) => {
      if (!value || !value.ok) {
        return [{ type: 'text', text: '声纹比对失败：' + String((value && value.error) || '未知原因') }]
      }
      const lines = []
      lines.push('原始相似度：' + (value.raw == null ? '—' : value.raw.toFixed(4))
        + (value.verdictRaw ? '（' + value.verdictRaw + '）' : ''))
      if (value.centered != null) {
        lines.push('去中心化：' + value.centered.toFixed(4)
          + (value.rankPercentile != null ? '，本批次排位 ' + Math.round(value.rankPercentile * 100) + '%' : ''))
      }
      if (value.verdictRelative) lines.push('结论：' + value.verdictRelative)
      if (value.relativeNote) lines.push('注：' + value.relativeNote)
      if (value.baseline && value.baseline.n) {
        lines.push('基准：n=' + value.baseline.n
          + '，中位 ' + (value.baseline.centeredMedian == null ? '—' : value.baseline.centeredMedian.toFixed(4))
          + '，P90 ' + (value.baseline.centeredP90 == null ? '—' : value.baseline.centeredP90.toFixed(4)))
      }
      for (const c of (value.caveats || [])) lines.push('! ' + c)
      return [{ type: 'text', text: lines.join('\n') }]
    }
  },
  async execute(args) {
    const a = String((args && args.a) || '').trim()
    const b = String((args && args.b) || '').trim()
    if (!a || !b) throw new Error('speaker_compare: 需要 a 和 b 两段音频')
    if (!existsSync(COMPARE_SCRIPT)) throw new Error('speaker_compare: 找不到 speaker_compare.py')

    const resolveOne = (raw) => {
      const parsed = normalizeSource(raw)
      if (!parsed) throw new Error('speaker_compare: 无法识别的来源：' + raw)
      if (parsed.kind === 'local' && !existsSync(parsed.path)) {
        throw new Error('speaker_compare: 找不到文件 ' + parsed.path)
      }
      return parsed.kind === 'local' ? parsed.path : parsed.url
    }

    const extra = []
    const rawExtra = args && Array.isArray(args.extra) ? args.extra : []
    for (const x of rawExtra) {
      if (x && String(x).trim()) extra.push(resolveOne(String(x).trim()))
    }

    const cmdArgs = [COMPARE_SCRIPT, resolveOne(a), resolveOne(b), '--json-only']
    for (const x of extra) cmdArgs.push('--extra', x)
    if (Number.isFinite(Number(args && args.start)) && args.start) {
      cmdArgs.push('--start', String(Number(args.start)))
    }
    if (Number.isFinite(Number(args && args.duration)) && args.duration) {
      cmdArgs.push('--duration', String(Number(args.duration)))
    }
    // backend：只有明确指定且不是 auto 时才传，auto 交给 python 自己按配置决定
    // （python 那边会看 XIYOUNG_SPEAKER_BACKEND 和模型文件是否存在）。
    const backendArg = args && args.backend ? String(args.backend).trim() : ''
    if (backendArg && backendArg !== 'auto') {
      if (!['resemblyzer', 'campplus'].includes(backendArg)) {
        throw new Error('speaker_compare: backend 只能是 auto / resemblyzer / campplus')
      }
      cmdArgs.push('--backend', backendArg)
    }

    const res = await runProcess(PYTHON, cmdArgs, () => {}, {})
    const text = String(res.tail || '').trim()
    // python 会先打印 "Loaded the voice encoder..."，真正的 JSON 在最后一行
    const lastLine = text.split(/\r?\n/).filter((l) => l.trim().startsWith('{')).pop()
    if (!lastLine) {
      throw new Error('speaker_compare: 没有拿到结果（退出码 ' + res.code + '）' + (text ? '\n' + text.slice(-500) : ''))
    }
    let payload
    try {
      payload = JSON.parse(lastLine)
    } catch (e) {
      throw new Error('speaker_compare: 输出不是 JSON：' + lastLine.slice(0, 200))
    }
    if (!payload.ok) {
      throw new Error('speaker_compare: ' + String(payload.error || '失败'))
    }
    return payload
  }
}
// ---------------------------------------------------------------------------
// 单条音频的说话人分离
// ---------------------------------------------------------------------------

const DIARIZE_SCRIPT = fileURLToPath(new URL('./lib/speaker_diarize.py', import.meta.url))
const DIARIZE_ROOT = process.env.XIYOUNG_DIARIZE_ROOT || path.join(TOOLBOX_HOME, 'diarize')

/** @type {Map<string, any>} */
const diarizeJobs = new Map()

function activeDiarize() {
  return [...diarizeJobs.values()].find((job) => job.status === 'running' || job.status === 'queued')
}

function publicDiarize(job) {
  return {
    id: job.id,
    kind: 'diarize',
    source: job.source,
    status: job.status,
    stage: job.stage || null,
    createdAt: job.createdAt,
    endedAt: job.endedAt || null,
    error: job.error || null,
    speakerCount: job.speakerCount || 0,
    outDir: job.outDir,
    log: job.log.slice(-120)
  }
}

function writeDiarizeMeta(job) {
  try {
    writeFileSync(path.join(job.outDir, 'job.json'), JSON.stringify(publicDiarize(job), null, 2), 'utf8')
  } catch {
    /* best effort */
  }
}

function appendDiarizeLog(job, chunk) {
  pumpLog(job, chunk, {
    onLine(text) {
      if (text.startsWith('[diar]')) job.stage = text.replace(/^\[diar\]\s*/, '')
      const sc = text.match(/聚类:\s*(\d+)\s*组/)
      if (sc) job.speakerCount = Number(sc[1])
    },
  })
}

function startDiarize(source, options = {}) {
  const id = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14) + '-' + randomUUID().slice(0, 8)
  const outDir = path.join(DIARIZE_ROOT, id)
  mkdirSync(outDir, { recursive: true })
  let logStream = null
  try {
    logStream = createWriteStream(path.join(outDir, 'job.log'), { flags: 'a' })
    logStream.on('error', () => {})
  } catch {
    logStream = null
  }

  const job = {
    id,
    kind: 'diarize',
    source,
    outDir,
    status: 'running',
    stage: '准备中',
    createdAt: Date.now(),
    endedAt: null,
    error: null,
    speakerCount: 0,
    log: [],
    child: null,
    logStream,
    finalized: false
  }
  diarizeJobs.set(id, job)
  pruneMap(diarizeJobs)
  writeDiarizeMeta(job)

  const resolvedBackend = String(options.backend || cfg('speaker', 'diarizeBackend', '') || 'resemblyzer').trim().toLowerCase()
  const args = [DIARIZE_SCRIPT, source, '--outdir', outDir]
  const window = Number(options.window)
  if (Number.isFinite(window) && window > 0) args.push('--window', String(window))
  // 2026-12-01：后端可选。不传就用环境变量里的 speaker.diarizeBackend，
  // 默认 resemblyzer——老行为完全不变。
  if (resolvedBackend) args.push('--backend', resolvedBackend)
  if (options.aligned) args.push('--aligned', String(options.aligned))
  // 已知说话人数：调用参数优先，其次读配置，0/不填 = 自动估计。
  // pyannote 后端对人数提示很敏感：自动估计会严重过分割。
  const nspk = Number(options.speakers) || Number(cfg('speaker', 'diarizeSpeakers', 0) || 0)
  if (Number.isFinite(nspk) && nspk > 0) {
    args.push('--speakers', String(nspk))
    job.speakerConstraint = { backend: resolvedBackend, kind: 'exact', value: nspk,
      countSource: options.speakers != null ? 'call' : 'config' }
  } else {
    // 没有确切人数时看范围（pyannote 官方推荐的第二种约束方式）。
    const minSpk = Number(options.minSpeakers) || Number(cfg('speaker', 'diarizeMinSpeakers', 0) || 0)
    const maxSpk = Number(options.maxSpeakers) || Number(cfg('speaker', 'diarizeMaxSpeakers', 0) || 0)
    if (Number.isFinite(minSpk) && minSpk > 0) args.push('--min-speakers', String(minSpk))
    if (Number.isFinite(maxSpk) && maxSpk > 0) args.push('--max-speakers', String(maxSpk))
    job.speakerConstraint = { backend: resolvedBackend, kind: 'config_hint', value: null,
      min: minSpk || null, max: maxSpk || null, countSource: 'unverified_config_or_auto' }
  }

  const child = spawn(PYTHON, args, {
    cwd: DIARIZE_ROOT,
    env: pythonEnv({ XIYOUNG_SPEAKER_DIARIZE_BACKEND: resolvedBackend, XIYOUNG_RESULT_VERIFICATION: 'diarize-v1' }),
    windowsHide: true
  })
  job.child = child
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => appendDiarizeLog(job, chunk))
  child.stderr.on('data', (chunk) => appendDiarizeLog(job, chunk))
  child.on('error', (error) => {
    job.error = String(error && error.message ? error.message : error)
    finishDiarize(job)
  })
  child.on('close', (code) => finishDiarize(job, code === null ? 1 : code))
  return job
}

function finishDiarize(job, code) {
  if (job.finalized) return
  job.finalized = true
  job.endedAt = Date.now()
  const jsonPath = path.join(job.outDir, 'diarization.json')
  let payload = null
  try {
    if (existsSync(jsonPath)) payload = JSON.parse(readFileSync(jsonPath, 'utf8'))
  } catch {
    payload = null
  }
  if (payload) {
    const precision = payload.resultStatus?.version === 'diarize-v1' && payload.resultStatus?.reason === 'raw_candidate'
    job.status = precision ? 'done' : 'unverified'
    job.stage = '已完成'
    job.speakerCount = payload.speakerCount || 0
  } else {
    job.status = 'error'
    job.stage = '失败'
    if (!job.error) {
      const reason = pickErrorLine(job.outDir)
      job.error = '没有生成 diarization.json' + (reason ? '\n原因：' + reason : '')
    }
    appendDiarizeLog(job, '[diar] ' + job.error)
  }
  if (job.logStream) {
    try {
      job.logStream.end()
    } catch {
      /* closed */
    }
    job.logStream = null
  }
  writeDiarizeMeta(job)
}

function readDiarizePayload(job) {
  try {
    return JSON.parse(readFileSync(path.join(job.outDir, 'diarization.json'), 'utf8'))
  } catch {
    return null
  }
}

async function waitForDiarize(job, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (job.status === 'done' || job.status === 'error') return job
    await new Promise((resolve) => setTimeout(resolve, 900))
  }
  return job
}

function diarizeReview(payload, nativeStatus) {
  const constraint = payload?.speakerConstraint
  const raw = payload?.segments
  const limit = constraint?.value
  const status = payload?.resultStatus
  const durationOK = Number.isFinite(payload?.duration) && payload.duration > 0
    && Array.isArray(raw) && raw.every(s => Number.isFinite(s?.start) && Number.isFinite(s?.end)
      && s.start >= 0 && s.end >= s.start && s.end <= payload.duration)
  const verified = durationOK && payload?.backend === 'pyannote' && status?.version === 'diarize-v1'
    && status?.reason === 'raw_candidate' && status?.trustworthy === true
    && constraint?.backend === 'pyannote' && constraint?.kind === 'exact' && constraint?.countSource === 'call'
    && Number.isInteger(limit) && limit > 0 && limit <= 20 && !payload.skippedByPrecheck
    && Array.isArray(payload.groups) && raw.length > 0
    && raw.every(s => Number.isInteger(s.speaker) && s.speaker >= 0 && s.speaker < limit)
  const common = { version: 'diarize-v1', genericUsable: false, nativeStatus, nativeBackend: payload?.backend || null,
    autoCountUnreliable: true, entryAction: 'compare_audio' }
  if (verified) {
    return { ...common, status: 'needs_review', reason: 'raw_candidate', trustworthy: true, enteredWithExactConstraint: true,
      caution: ['实验性候选分组；不是已核对的发言人名单。要比较两个指定的声音，用 speaker_compare。'],
      text: '已返回实验性分组候选，不能当作最终归属或人数结论；请人工核对。' }
  }
  const priorRefusal = payload?.nativeStatus === 'precheck_skipped'
  return { ...common, status: 'unverified', reason: priorRefusal ? 'precheck_skipped' : 'raw_not_verified', trustworthy: false,
    caution: ['⚠ 原始文件未通过核对；不公开或确认分人标签。比较两条明确的音频请用 speaker_compare。'],
    text: priorRefusal
      ? '⚠ 前置判断跳过了分组，没有做真正的分人；相关原始文件标为诊断。已知人数且想尝试，重新调用 speakers:N。'
      : '⚠ 没有得到用于实际分人的候选数据。保留原文和音频，人工复核；要判断两条明确音频是否同一人，请用 speaker_compare。' }
}

function publicDiarizeResult(payload) {
  if (!payload || typeof payload !== 'object') return payload
  const verdict = diarizeReview(payload, payload.nativeStatus || 'ok')
  const candidateMode = verdict.reason === 'raw_candidate'
  const view = { ...payload, resultStatus: verdict.status, resultGuidance: verdict, alternativeTool: 'speaker_compare' }
  view.groups = candidateMode && Array.isArray(payload.groups) ? payload.groups : []
  view.segments = candidateMode && Array.isArray(payload.segments) ? payload.segments : []
  view.speakerCount = null
  view.effectiveSpeakerCount = null
  view.trustworthy = candidateMode
  view.overSplit = false
  view.note = verdict.text
  view.windows = candidateMode && Array.isArray(payload.windows) ? payload.windows : []
  view.overlaps = candidateMode && Array.isArray(payload.overlaps) ? payload.overlaps : []
  view.tracks = candidateMode && Array.isArray(payload.tracks) ? payload.tracks : []
  view.qaPairs = candidateMode && Array.isArray(payload.qaPairs) ? payload.qaPairs : []
  view.qaConflicts = candidateMode && Array.isArray(payload.qaConflicts) ? payload.qaConflicts : []
  view.clusterHints = candidateMode && payload.clusterHints && typeof payload.clusterHints === 'object' ? payload.clusterHints : {}
  // 诊断接口也需要保留原始状态，但此处即使不给分段，也绝不给身份确认。
  return view
}

function diarizeToolResult(job) {
  const payload = readDiarizePayload(job)
  const verdict = job.status === 'error' && !payload
    ? { status: 'error', nativeStatus: 'error', text: '分离失败，没有可用分人结果：' + String(job.error || '') }
    : job.status === 'error' && !payload?.resultStatus?.reason
      ? { status: 'error', nativeStatus: 'error', text: '分离失败，没有可用分人结果：' + String(job.error || payload?.error || '没有生成分离结果') }
      : diarizeReview(payload, job.status)
  const diagnostic = verdict.reason === 'raw_candidate'
  const failed = verdict.status === 'error'
  const waiting = job.status === 'running' || job.status === 'queued'
  const resultStatus = waiting ? 'running' : verdict.status
  return {
    ok: job.status === 'done' && existsSync(path.join(job.outDir, 'diarization.json')) && verdict.status === 'needs_review' && verdict.reason === 'raw_candidate',
    diarizeId: job.id,
    status: job.status,
    stage: job.stage || null,
    source: job.source,
    duration: payload ? payload.duration : null,
    speakerCount: null, // 不把原始分组数当成核实人数。
    groups: diagnostic && payload ? payload.groups : [],
    segments: diagnostic && payload ? payload.segments : [],
    overlaps: diagnostic && payload && Array.isArray(payload.overlaps) ? payload.overlaps : [],
    overlapCount: diagnostic && payload && Array.isArray(payload.overlaps) ? payload.overlaps.length : 0,
    tracks: diagnostic && payload && Array.isArray(payload.tracks) ? payload.tracks : [],
    trackCount: diagnostic && payload && Array.isArray(payload.tracks) ? payload.tracks.length : 0,
    qaPairs: diagnostic && payload && Array.isArray(payload.qaPairs) ? payload.qaPairs : [],
    qaConflicts: diagnostic && payload && Array.isArray(payload.qaConflicts) ? payload.qaConflicts : [],
    clusterHints: diagnostic && payload && payload.clusterHints && typeof payload.clusterHints === 'object' ? payload.clusterHints : {},
    qaError: diagnostic && payload ? (payload.qaError || null) : null,
    // 可信度信号（2026-12-01 补）：python 侧算了 caveats / contrast / pairSpan，
    // 这里之前没捞出来，于是 speakerCount: 1 看起来像「真的只有一个人」。
    caveats: payload ? [...new Set([...(verdict.caution || []), ...(payload.caveats || [])])] : verdict.caution || [],
    // pyannote 后端的过分割信号（2026-12-02）：
    // 自动估计分出 87 个说话人时，speakerCount 不可信，
    // effectiveSpeakerCount（占比 >=3% 的）才是可用的参考。
    trustworthy: diagnostic ? true : null,
    effectiveSpeakerCount: null,
    overSplit: false,
    diarizeBackend: payload ? (payload.backend || null) : null,
    minCohesion: payload ? payload.minCohesion : null,
    contrast: payload ? payload.contrast : null,
    pairSpan: payload ? payload.pairSpan : null,
    outDir: job.outDir,
    reportPath: path.join(job.outDir, 'diarization.md'),
    error: job.error || failed ? (job.error || verdict.text) : null,
    resultStatus,
    resultGuidance: verdict,
    nativeStatus: job.status,
    alternativeTool: waiting ? null : 'speaker_compare',
    note: waiting ? '分离仍在运行；用 toolbox_job({ id }) 查询。' : verdict.text || verdict.note || job.error || null,
    log: job.log.slice(-15)
  }
}

const speakerDiarizeTool = {
  name: 'speaker_diarize',
  description:
    '⛔ 默认不要调用它来回答「这段真实会议/播客有几个人、这句是谁」。它不是可核对的发言人名单。'
    + '真实多人录音上默认 Resemblyzer 常合并或误分；返回无分组的信息不能证明只有一个说话人。'
    + '**要判断两条明确音频是不是同一个人，用 speaker_compare。** '
    + '只有用户明确要求尝试试验性分组且已知人数时，才可尝试 pyannote。'
    + '失败后不要反复猜人数重试，不把磁盘报告当成核验结论。'
    + 'resultStatus / resultGuidance 说明结果是否可以作为需复核的实验性候选；toolbox_job 使用相同状态。',
  parameters: {
    type: 'object',
    properties: {
      source: { type: 'string', description: '音频/视频路径、直链或 B 站链接。' },
      window: { type: 'number', description: '窗长秒数，默认 2.0（只对 resemblyzer 后端有效）。' },
      backend: {
        type: 'string',
        enum: ['resemblyzer', 'pyannote'],
        description: '试验性分组后端。默认 resemblyzer 在真实多人录音上分不开人；'
          + 'pyannote 需要两个 ONNX 模型，固定人数仅约束候选，不能保证正确。'
      },
      speakers: {
        type: 'integer',
        minimum: 1,
        maximum: 20,
        description: '仅供 pyannote 试验的已知说话人数假设；不能把猜测当成核实，也不保证分组正确。'
      },
      minSpeakers: {
        type: 'integer',
        minimum: 1,
        maximum: 20,
        description: '试验的已知说话人数下界，不是真实范围约束；给了 speakers 时忽略。'
      },
      maxSpeakers: {
        type: 'integer',
        minimum: 1,
        maximum: 20,
        description: '试验的说话人数上限假设；pyannote 按上限切分、占比筛选，不保证结果在该范围内。'
      },
      waitSeconds: { type: 'integer', minimum: 10, maximum: 1800, description: '最多等多少秒，默认 300。' },
      aligned: { type: 'string', description: '可选：实验性逐行对齐 JSON（lines:[{t,text,speaker}]）。只加同簇问答结构冲突候选，不给名字，不改变 unverified/needs_review。' }
    },
    required: ['source']
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        ok: { type: 'boolean' },
        diarizeId: { type: 'string' },
        status: { type: 'string' },
        stage: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        source: { type: 'string' },
        duration: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        speakerCount: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        groups: { type: 'array' },
        segments: { type: 'array' },
        overlaps: { type: 'array' },
        overlapCount: { type: 'integer' },
        tracks: { type: 'array' },
        trackCount: { type: 'integer' },
        qaPairs: { type: 'array' },
        qaConflicts: { type: 'array' },
        clusterHints: { type: 'object' },
        qaError: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        // 2026-12-01 补：之前 schema 没写这些字段，宿主校验会剥掉它们
        caveats: { type: 'array' },
        resultStatus: { type: 'string' },
        resultGuidance: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        nativeStatus: { type: 'string' },
        alternativeTool: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        trustworthy: { oneOf: [{ type: 'boolean' }, { type: 'null' }] },
        effectiveSpeakerCount: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        overSplit: { type: 'boolean' },
        diarizeBackend: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        minCohesion: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        contrast: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        pairSpan: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        outDir: { type: 'string' },
        reportPath: { type: 'string' },
        error: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        note: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        log: { type: 'array' }
      }
    },
    render: (_args, value) => {
      if (!value || !value.ok) {
        const hint = value && value.resultGuidance
        const why = String((value && (value.error || value.note)) || '')
        return [{ type: 'text', text: '说话人分离无可用最终结果：' + why + (hint?.entryAction === 'compare_audio' ? '\n替代工具：speaker_compare（比较两条明确音频是否同一人）。' : '') }]
      }
      const lines = ['实验性候选分组（非最终归属，非核实人数）', value.resultGuidance?.text || '']
      lines.push('')
      // 2026-12-01：caveats 必须进渲染正文。之前它们只在 description 里，
      // 结果出来之后读的人只看得到 speakerCount，看不到「可能分不出来」。
      if (value.caveats && value.caveats.length) {
        lines.push('⚠ 解释与限制（不要据此确认真实人数）：')
        for (const c of value.caveats) lines.push('  · ' + c)
        lines.push('')
      }
      if (value.tracks && value.tracks.length) {
        lines.push('匿名候选组摘要（不是身份；编号只在本次运行内有效）：')
        for (const t of value.tracks.slice(0, 12)) {
          lines.push('  候选组 ' + (Number(t.speaker) + 1) + '：' + Number(t.segmentCount || 0)
            + ' 段，共 ' + Number(t.totalSec || 0).toFixed(1) + ' 秒，跨度 '
            + Number(t.start || 0).toFixed(2) + '–' + Number(t.end || 0).toFixed(2) + 's')
        }
        lines.push('')
      }
      for (const seg of value.segments || []) {
        lines.push('  ' + seg.start.toFixed(2) + 's – ' + seg.end.toFixed(2) + 's  候选组 ' + (seg.speaker + 1))
      }
      if (value.overlaps && value.overlaps.length) {
        lines.push('')
        lines.push('重叠候选（只表示匿名候选组在同一时段有发言，不判断身份或谁打断谁）：')
        for (const o of value.overlaps.slice(0, 12)) {
          lines.push('  ' + Number(o.start || 0).toFixed(2) + 's – ' + Number(o.end || 0).toFixed(2)
            + 's  候选组 ' + (o.speakers || []).map((x) => Number(x) + 1).join(' / '))
        }
        if (value.overlaps.length > 12) lines.push('  …还有 ' + (value.overlaps.length - 12) + ' 处，见 overlaps。')
      }
      if (value.qaConflicts && value.qaConflicts.length) {
        lines.push('')
        lines.push('同簇问答结构冲突（实验性提示；可能是混簇，不确认真实身份）：')
        for (const q of value.qaConflicts.slice(0, 8)) {
          lines.push('  行 ' + q.questionId + ' → 行 ' + q.answerId + '（候选组 '
            + (Number(q.questionCluster) + 1) + '）：“' + String(q.questionText || '').slice(0, 40)
            + '” → “' + String(q.answerText || '').slice(0, 40) + '”')
        }
      }
      const hintEntries = Object.entries(value.clusterHints || {})
      if (hintEntries.length) {
        lines.push('')
        lines.push('候选组结构提示（低置信，仅表示可能是混簇，不是身份）：')
        for (const [cid, h] of hintEntries.slice(0, 8)) {
          lines.push('  候选组 ' + (Number(cid) + 1) + ': mixed=true; 行 '
            + (h.lineIds || []).join(' / ') + '; ' + (h.reason || '结构冲突'))
        }
      }
      if (value.qaError) lines.push('  问答结构检查未完成：' + value.qaError)
      lines.push('')
      lines.push('候选时间边界和人数须人工核对，不是确定的说话人名单；要比较两条明确音频，用 speaker_compare。')
      lines.push('原始诊断文件：' + value.reportPath + '（不构成核验结论）')
      return [{ type: 'text', text: lines.join('\n') }]
    }
  },
  async execute(args) {
    const raw = String((args && args.source) || '').trim().replace(/^"(.*)"$/, '$1').trim()
    if (!raw) throw new Error('speaker_diarize: 需要一个音频路径、直链或 B 站链接')
    const parsed = normalizeSource(raw)
    if (!parsed) throw new Error('speaker_diarize: 无法识别的来源：' + raw)
    if (parsed.kind === 'local' && !existsSync(parsed.path)) {
      throw new Error('speaker_diarize: 找不到文件 ' + parsed.path)
    }
    const running = activeDiarize()
    if (running) throw new Error('speaker_diarize: 已有分离在跑（' + running.id + '），请用 toolbox_job({ id }) 查询')
    const waitSeconds = Math.max(10, Math.min(1800, Number(args && args.waitSeconds) || 300))
    const job = startDiarize(parsed.kind === 'local' ? parsed.path : parsed.url, {
      window: args && args.window,
      backend: args && args.backend,
      speakers: args && args.speakers,
      minSpeakers: args && args.minSpeakers,
      maxSpeakers: args && args.maxSpeakers,
      aligned: args && args.aligned,
    })
    const finished = await waitForDiarize(job, waitSeconds * 1000)
    return diarizeToolResult(finished)
  }
}


// ---------------------------------------------------------------------------
// 特征判别力评测：这批数字到底能不能分开人/情绪
// ---------------------------------------------------------------------------


/** @type {Map<string, any>} */

function appendBenchLog(job, chunk) {
  pumpLog(job, chunk, {
    onLine(text) {
      if (text.startsWith('[bench]')) {
        job.stage = text.replace(/^\[bench\]\s*/, '')
        const m = text.match(/采样\s*(\d+)\s*条/)
        if (m) job.samples = Number(m[1])
      }
    },
  })
}
function loadHistory() {
  try {
    const entries = readdirSync(WORK_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        let mtime = 0
        try {
          mtime = statSync(path.join(WORK_ROOT, entry.name)).mtimeMs
        } catch {
          mtime = 0
        }
        return { name: entry.name, mtime }
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, MAX_JOBS())

    for (const entry of entries.reverse()) {
      if (jobs.has(entry.name)) continue
      const outDir = path.join(WORK_ROOT, entry.name)
      const metaPath = path.join(outDir, 'job.json')
      let meta = {}
      try {
        if (existsSync(metaPath)) meta = JSON.parse(readFileSync(metaPath, 'utf8'))
      } catch {
        meta = {}
      }

      const result = buildJobResult({ outDir })
      const reportExists = existsSync(result.reportPath)
      let status = meta.status || (reportExists ? 'done' : 'error')
      if ((status === 'running' || status === 'queued') && reportExists) status = 'done'
      if ((status === 'running' || status === 'queued') && !reportExists) {
        status = 'error'
        if (!meta.error) meta.error = '上次运行被中断'
      }
      if (status === 'done' && !reportExists) status = 'error'
      if (status === 'error' && !meta.error) meta.error = '上次运行未生成报告'

      const logPath = path.join(outDir, 'job.log')
      let log = []
      try {
        if (existsSync(logPath)) log = readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean).slice(-MAX_LOG())
      } catch {
        log = []
      }

      const job = {
        id: entry.name,
        url: meta.url || '',
        model: meta.model || null,
        summary: meta.summary !== false,
        outDir,
        status,
        stage: status === 'done' ? '已完成' : '失败',
        createdAt: meta.createdAt || entry.mtime,
        startedAt: meta.startedAt || null,
        endedAt: meta.endedAt || null,
        error: meta.error || null,
        log,
        done: result.analyzed,
        total: result.total,
        seen: new Set(),
        result,
        finalized: true,
        child: null,
        logStream: null
      }
      jobs.set(entry.name, job)
    }
  } catch {
    /* history is best effort */
  }
}

/**
 * 探测 python 侧的关键依赖能不能 import。
 *
 * 为什么必须真探测：PATH 里可能有多个 python，系统那个往往没装 librosa。
 * 光看"python 不存在"不够，光看"python 存在"也不够——得实际 import 一次。
 *
 * 结果缓存 60 秒：doctor 可能被连续调用，每次起 python 要 1-2 秒。
 */
let _pyDepsCache = { at: 0, value: null }

function probePythonDeps() {
  const now = Date.now()
  if (_pyDepsCache.value && now - _pyDepsCache.at < 60000) {
    return _pyDepsCache.value
  }
  const value = {}
  // 2026-12-02：补上转写（sherpa_onnx）和 VAD（silero_vad/webrtcvad）。
  // 之前环境卡只查 4 个基础包，转写和语音检测缺了也不显示。
  for (const mod of ['numpy', 'librosa', 'soundfile', 'scipy',
                       'sherpa_onnx', 'silero_vad', 'webrtcvad', 'zhconv']) {
    try {
      const r = spawnSync(PYTHON, ['-c', 'import ' + mod], {
        timeout: 20000,
        windowsHide: true,
        encoding: 'utf8',
        env: pythonEnv(),
      })
      value[mod] = { ok: r.status === 0, err: r.status === 0 ? null : String(r.stderr || '').slice(0, 120) }
    } catch (e) {
      value[mod] = { ok: false, err: String(e && e.message ? e.message : e).slice(0, 120) }
    }
  }
  _pyDepsCache = { at: now, value }
  return value
}

/**
 * 模型文件在不在（2026-12-02）。
 *
 * 之前环境卡只查 python 包，模型文件缺了只会在跑任务时报错。
 * 这些文件都在插件目录之外（用户家目录 / 插件 models/），
 * 用 existsSync 直接查最快，不需要起 python。
 */
function probeSenseVoiceModel() {
  const home = DSH_HOME
  const senseVoiceDirs = [
    process.env.XIYOUNG_SENSEVOICE_DIR,
    path.join(home, 'speech-to-text', 'sensevoice', 'models', 'sensevoice-onnx'),
  ].filter(Boolean)
  // 2026-12-16（用户反馈）：doctor 原来只查 python 包、不查模型文件，
  // 部署方要等第一次 prosody_analyze 跑出 no_model 才知道模型没下。
  // 这里把「查了哪、缺哪个文件」一起带回去，doctor 才能说清楚。
  const checked = []
  for (const d of senseVoiceDirs) {
    const hasOnnx = existsSync(path.join(d, 'model.int8.onnx'))
    const hasTokens = existsSync(path.join(d, 'tokens.txt'))
    checked.push({ dir: d, hasOnnx, hasTokens })
    if (hasOnnx && hasTokens) {
      return { ok: true, dir: d, missing: [], checked }
    }
  }
  const missing = []
  const detail = checked.find((c) => c.hasOnnx || c.hasTokens)
  if (detail) {
    if (!detail.hasOnnx) missing.push('model.int8.onnx')
    if (!detail.hasTokens) missing.push('tokens.txt')
  } else {
    missing.push('model.int8.onnx', 'tokens.txt')
  }
  return {
    ok: false,
    dir: detail ? detail.dir : (checked[0] ? checked[0].dir : null),
    missing,
    checked,
  }
}

function probeModelFiles() {
  const pluginModels = fileURLToPath(new URL('./models', import.meta.url))
  const sv = probeSenseVoiceModel()
  const punctDirs = [process.env.XIYOUNG_PUNCTUATION_DIR, path.join(TOOLBOX_HOME, 'models', 'punct-ct-transformer')].filter(Boolean)
  const punct = punctDirs.find((d) => ['model.onnx', 'tokens.json'].every((f) => existsSync(path.join(d, f))))
  // pyannote 分离后端要的两个 ONNX（fp32，不要 int8 版）
  const seg = existsSync(path.join(pluginModels, 'pyannote-segmentation-3-0.onnx'))
  const emb = existsSync(path.join(pluginModels, '3dspeaker-eres2net-en.onnx'))
  // CAM++ 中文模型（speaker_compare 用）
  const campplus = existsSync(path.join(pluginModels, '3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx'))
  return {
    sensevoice: sv.ok,
    punctuation: Boolean(punct),
    punctuationDir: punct || punctDirs[0],
    // 详细状态（doctor 用）：查过哪些目录、缺哪个文件、该放到哪
    sensevoiceDetail: sv,
    pyannoteSeg: seg,
    pyannoteEmb: emb,
    campplus,
  }
}

/**
 * 探测环境：依赖在不在、模型可不可用、各部分占多少磁盘。
 *
 * health 端点和 toolbox_doctor 共用这一份，避免两套逻辑漂移。
 * （之前页面底部显示的和工具能查到的如果不一样，排查会互相矛盾。）
 */
async function collectHealth() {
  let models = []
  let slowModels = []
  let ollamaOK = false
  // 并发建议：靠"模型有多少进了显存"判断。
  // 全进显存 → 并发有意义；GPU/CPU 混合 → 并发会互相争抢。
  let gpuFit = null
  const currentModel = String(resolveModel())
  try {
    const psRes = await fetch(OLLAMA() + '/api/ps', { signal: AbortSignal.timeout(2500) })
    const psData = await psRes.json()
    const loaded = (psData.models || []).find((m) => m.name === currentModel)
    if (loaded && loaded.size > 0) {
      const ratio = (loaded.size_vram || 0) / loaded.size
      gpuFit = {
        model: loaded.name,
        sizeGB: Math.round((loaded.size / 1e9) * 100) / 100,
        vramGB: Math.round(((loaded.size_vram || 0) / 1e9) * 100) / 100,
        vramRatio: Math.round(ratio * 100),
        suggestedConcurrency: ratio >= 0.9 ? 3 : 1,
        note: ratio >= 0.9
          ? '模型基本全在显存里，可以试 2-3 并发'
          : '模型只有部分进显存（GPU/CPU 混合），并发可能反而变慢，建议保持 1',
      }
    }
  } catch {
    gpuFit = null
  }
  try {
    const response = await fetch(OLLAMA() + '/api/tags', { signal: AbortSignal.timeout(2500) })
    const data = await response.json()
    const visionModels = (data.models || [])
      .filter((model) => Array.isArray(model.capabilities) && model.capabilities.includes('vision'))
      .map((model) => model.name)
    slowModels = visionModels.filter((name) => SLOW_MODELS().has(name))
    models = visionModels
      .filter((name) => !SLOW_MODELS().has(name))
      .sort((a, b) => (b === 'qwen3.5:4b') - (a === 'qwen3.5:4b'))
    ollamaOK = true
  } catch {
    ollamaOK = false
  }
  return {
    ok: true,
    python: PYTHON,
    pythonExists: PYTHON.includes('/') || PYTHON.includes('\\') ? existsSync(PYTHON) : true,
    script: SCRIPT,
    scriptExists: existsSync(SCRIPT),
    ffmpeg: FFMPEG,
    ffmpegExists: Boolean(FFMPEG),
    ytdlp: YTDLP,
    ytdlpExists: Boolean(YTDLP),
    dshHome: DSH_HOME,
    toolboxHome: TOOLBOX_HOME,
    workRoot: WORK_ROOT,
    clipRoot: CLIP_ROOT,
    ffprobe: FFPROBE,
    ffprobeExists: Boolean(FFPROBE),
    clipFormats: ['mp4', 'mp3'],
    prosodyRoot: PROSODY_ROOT,
    prosodyScript: PROSODY_SCRIPT,
    prosodyScriptExists: existsSync(PROSODY_SCRIPT),
    labelFile: LABELS_FILE,
    diarizeRoot: DIARIZE_ROOT,
    diarizeScript: DIARIZE_SCRIPT,
    diarizeScriptExists: existsSync(DIARIZE_SCRIPT),
    // 2026-12-02：analyze 目录之前没暴露，导致 doctor 的磁盘统计漏了
    // 分析任务（占比最大的那一类）。
    analyzeRoot: ANALYZE_ROOT,
    // Python 包状态（2026-11-27）：前端据此显示「缺哪些包」并给安装按钮。
    // probePythonDeps 已经缓存 60 秒，不会每次都起 python。
    pythonDeps: probePythonDeps(),
    // DSH 自带模型（2026-11-29）：「花 token」那一档。
    // 前端据此显示下拉，doctor 据此判断这一档可不可用。
    dshLlmAvailable: dshLlmAvailable(),
    dshModels: await cachedDshModels(),
    speakerModelAvailable: probeResemblyzer(),
    modelFiles: probeModelFiles(),
    model: currentModel,
    ollama: OLLAMA(),
    ollamaOK,
    gpuFit,
    models,
    slowModels
  }
}

export function apply(ctx) {
  // DSH 自带的模型服务（可选，2026-11-29）。
  //
  // 取法：ctx.get('llm')——这是 DSH 的可选服务约定，
  // 不需要（也没有）`export const optional` 这种声明。
  // （这个 API 我之前猜错过一次，结果 _dshLlm 一直是 null。）
  //
  // 拿不到就只剩 Ollama / OpenAI 两档。
  const llmFromCtx = (typeof ctx.get === 'function' ? ctx.get('llm') : undefined) || ctx.llm || null
  // attachments 服务（探测要存图片）
  const attachFromCtx = (typeof ctx.get === 'function' ? ctx.get('attachments') : undefined) || ctx.attachments || null
  if (attachFromCtx && typeof attachFromCtx.saveImages === 'function') {
    _attachments = attachFromCtx
  } else {
    console.log('dsh-auris-oculi: 没有 attachments 服务，模型探测功能不可用')
  }

  if (llmFromCtx && typeof llmFromCtx.stream === 'function') {
    _dshLlm = llmFromCtx
    console.log('dsh-auris-oculi: DSH 模型服务可用（可以走「花 token」那档）')
  } else {
    console.log('dsh-auris-oculi: 没有 DSH 模型服务，只能用 Ollama / OpenAI 兼容接口')
  }

  const webServer = ctx.webServer || (typeof ctx.get === 'function' ? ctx.get('webServer') : undefined)
  if (!webServer || typeof webServer.register !== 'function') {
    console.warn('dsh-auris-oculi: this DSH has no webServer service; the toolbox routes stay unmounted')
    return
  }

  migrateLegacyHome()
  fixLegacyPathsInRecords()

  try {
    mkdirSync(WORK_ROOT, { recursive: true })
  } catch (error) {
    console.warn('dsh-auris-oculi: could not create the runs directory', error)
  }
  try {
    mkdirSync(CLIP_ROOT, { recursive: true })
  } catch (error) {
    console.warn('dsh-auris-oculi: could not create the clips directory', error)
  }
  try {
    mkdirSync(PROSODY_ROOT, { recursive: true })
    mkdirSync(LABEL_ROOT, { recursive: true })
        mkdirSync(DIARIZE_ROOT, { recursive: true })
      mkdirSync(ANALYZE_ROOT, { recursive: true })
  } catch (error) {
    console.warn('dsh-auris-oculi: could not create the prosody directory', error)
  }
  loadHistory()
  loadClips()
  loadProsodies()
  loadAnalyzes()

  const register = (routePath, handler, label) => {
    const dispose = webServer.register({ kind: 'exact', path: routePath, handler })
    if (typeof ctx.effect === 'function') ctx.effect(() => dispose, label)
  }



  // 扫描模型后端有哪些可用模型。给配置界面做下拉框用。
  register('/xiyoungtools/models', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    try {
      const script = fileURLToPath(new URL('./lib/list_models.py', import.meta.url))
      if (!existsSync(script)) {
        return sendJson(res, 500, { error: 'list_models.py 不存在' })
      }
      const run = () => {
        const out = spawnSync(PYTHON, [script], {
          cwd: TOOLBOX_HOME,
          env: pythonEnv(),
          timeout: 20000,
          windowsHide: true,
          encoding: 'utf8',
        })
        if (out.error) return { ok: false, models: [], error: String(out.error.message || out.error) }
        const stdout = String(out.stdout || '').trim()
        if (!stdout) {
          return { ok: false, models: [], error: '扫描没有输出' + (out.stderr ? '：' + String(out.stderr).slice(0, 300) : '') }
        }
        try {
          return JSON.parse(stdout.split('\n').pop())
        } catch {
          return { ok: false, models: [], error: '返回不是 JSON：' + stdout.slice(0, 200) }
        }
      }
      const result = run()
      return sendJson(res, 200, result)
    } catch (error) {
      sendJson(res, 500, { ok: false, models: [], error: String(error && error.message ? error.message : error) })
    }
  })

/**
 * 把配置里的敏感字段掩码后再返回（2026-12-10 安全加固）。
 *
 * 之前 GET /config 把 model.apiKey 明文下发——面板输入框虽然是 password 遮蔽，
 * 但响应体里 key 是明文，任何能读到响应的人都能拿到。
 * 现在只回「是否已设置」（apiKeySet），本体不回显；写入仍走 POST。
 *
 * 浅拷贝，不改动传入的缓存对象。
 */
function maskSecretConfig(obj) {
  if (!obj || typeof obj !== 'object') return obj
  const out = Array.isArray(obj) ? obj.slice() : Object.assign({}, obj)
  const model = out.model
  if (model && typeof model === 'object' && !Array.isArray(model)) {
    out.model = Object.assign({}, model, {
      apiKey: null,
      apiKeySet: Boolean(model.apiKey)
    })
  }
  return out
}

  register('/xiyoungtools/config', async (req, res) => {
    if (req.method === 'GET') {
      const current = getConfig(true)
      const file = readConfigFile()
      return sendJson(res, 200, {
        // 敏感字段掩码：apiKey 只回「是否已设置」，不回显明文
        config: maskSecretConfig(current),
        // 只回用户显式设过的值，别把默认值全吐出来
        userOverrides: maskSecretConfig(file.data || {}),
        configPath: CONFIG_PATH,
        configExists: file.exists,
        configError: file.error || null,
        presets: Object.keys(PRESETS).map((k) => ({
          key: k,
          label: PRESETS[k].label,
          note: PRESETS[k].note,
        })),
      })
    }
    if (req.method === 'POST') {
      if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
      if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
      try {
        const body = await readBody(req)
        if (body.reset) {
          // 重置：删掉配置文件
          try {
            if (existsSync(CONFIG_PATH)) unlinkSync(CONFIG_PATH)
          } catch (err) {
            return sendJson(res, 500, { error: '删除配置失败：' + String(err && err.message ? err.message : err) })
          }
          configCache = null
          return sendJson(res, 200, { ok: true, reset: true, config: maskSecretConfig(getConfig(true)) })
        }
        if (body.preset !== undefined) {
          const name = body.preset === null ? null : String(body.preset)
          if (name && !PRESETS[name]) {
            return sendJson(res, 400, { error: '没有这个预设：' + name + '（可选：' + Object.keys(PRESETS).join(' / ') + '）' })
          }
          saveConfig({ preset: name })
          const fileAfter = readConfigFile()
          const shadowed = name ? findPresetShadowed(name, fileAfter.data || {}) : []
          return sendJson(res, 200, {
            ok: true,
            config: maskSecretConfig(getConfig(true)),
            shadowed,
            note: shadowed.length
              ? '预设已应用，但这 ' + shadowed.length + ' 项被你之前的手动设置覆盖了：'
                + shadowed.map((s) => s.path + '=' + s.userValue).join(', ')
                + '。想让预设完全生效，先重置或把这些项改回预设值。'
              : null,
          })
        }
        if (body.patch && typeof body.patch === 'object') {
          // 校验分组 **和字段**：只查分组的话，写错字段名（maxSheet 少个 s）会
          // 顺利写进文件、返回 200、然后无声失效——正是这段注释想防的事。
          for (const [group, values] of Object.entries(body.patch)) {
            const defaults = BUILTIN_DEFAULTS[group]
            if (!defaults) {
              return sendJson(res, 400, { error: '未知配置分组：' + group + '（可选：' + Object.keys(BUILTIN_DEFAULTS).join(' / ') + '）' })
            }
            if (!values || typeof values !== 'object' || Array.isArray(values)) {
              return sendJson(res, 400, { error: '配置分组 ' + group + ' 的值必须是对象' })
            }
            const knownFields = Object.keys(defaults)
            for (const field of Object.keys(values)) {
              if (!knownFields.includes(field)) {
                return sendJson(res, 400, {
                  error: '未知配置项：' + group + '.' + field + '（' + group + ' 可用：' + knownFields.join(' / ') + '）'
                })
              }
            }
          }
          saveConfig(body.patch)
          return sendJson(res, 200, { ok: true, config: maskSecretConfig(getConfig(true)) })
        }
        return sendJson(res, 400, { error: '需要 patch / preset / reset 之一' })
      } catch (error) {
        const status = error instanceof BadRequestError ? 400 : 500
        return sendJson(res, status, { error: String(error && error.message ? error.message : error) })
      }
    }
    sendJson(res, 405, { error: 'method not allowed' })
  })

  /**
   * 临时实验路由（2026-11-29）：用 DSH 的模型识一张图，测耗时和输出质量。
   *
   * 只为回答一个问题：视频侧能不能走 ctx.llm？
   * 跑完实验就删。
   */
  /** 临时：纯文字 prompt，看模型原始输出 */
  /**
   * 自检（2026-11-29）：一次跑完，返回全部诊断数据。
   *
   * 为什么要它：排查「语义正文为空」时，我改一点、重启、看一步，
   * 已经十几次了。这个路由一次把所有可疑点都测出来。
   */
  register('/xiyoungtools/_selfcheck', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' })
    try {
      const body = await readBody(req)
      const prompt = String(body.prompt || '逐句标出语言特征，格式：序号|特征。\n\n1. 你是不知道啊现在在深圳。\n2. 一块钱就没了。')
      const maxTokens = Number(body.maxTokens) || 4000

      if (!dshLlmAvailable()) {
        return sendJson(res, 200, { ok: false, error: '没有 DSH 模型服务' })
      }

      // ---- 1. 配置实际值 ----
      const providerFromCfg = await dshProviderId()
      const modelFromCfg = String(cfg('model', 'dshModel', '') || '')
      const textModelFromCfg = String(cfg('model', 'dshTextModel', '') || '')

      // ---- 2. resolveReasoningEffort 算出来什么 ----
      let resolvedEffort
      let resolveError = null
      try {
        resolvedEffort = await resolveReasoningEffort(providerFromCfg, modelFromCfg)
      } catch (e) {
        resolveError = String(e && e.message ? e.message : e)
      }

      // ---- 3. 跑两次：一次用 resolve 的值，一次硬编码 medium ----
      const runs = []

      async function oneRun(label, effort) {
        const chunks = []
        let blockEndText = ''
        let reasoningText = ''
        const kinds = {}
        let err = ''
        const started = Date.now()
        let finishReason = null
        try {
          const stream = _dshLlm.stream({
            provider: providerFromCfg,
            model: modelFromCfg,
            messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
            maxTokens,
            temperature: 0.1,
            reasoningEffort: effort,
          })
          for await (const chunk of stream) {
            if (!chunk) continue
            kinds[chunk.type] = (kinds[chunk.type] || 0) + 1
            if (chunk.type === 'reasoning-delta' && chunk.text) {
              reasoningText += String(chunk.text)
            }
            if (chunk.type === 'text-delta' && chunk.text) {
              chunks.push(String(chunk.text))
            }
            if (chunk.type === 'block-end' && chunk.block
                && chunk.block.type === 'text' && chunk.block.text) {
              blockEndText = String(chunk.block.text)
            }
            if (chunk.type === 'finish') {
              finishReason = chunk.reason && chunk.reason.kind
              if (chunk.reason && chunk.reason.kind === 'error') {
                err = String((chunk.reason.failure && chunk.reason.failure.message) || 'error')
              }
            }
          }
        } catch (e) {
          err = String(e && e.message ? e.message : e)
        }
        const text = chunks.length ? chunks.join('') : blockEndText
        return {
          label,
          effortParam: effort === undefined ? '(未传)' : effort,
          ms: Date.now() - started,
          kinds,
          finishReason,
          reasoningChars: reasoningText.length,
          reasoningHead: reasoningText.slice(0, 200),
          reasoningTail: reasoningText.length > 200 ? reasoningText.slice(-120) : '',
          textChars: text.length,
          textHead: text.slice(0, 300),
          error: err || null,
        }
      }

      runs.push(await oneRun('用 resolve 算出的值', resolvedEffort))
      runs.push(await oneRun('硬编码 medium', 'medium'))
      runs.push(await oneRun('不传 effort', undefined))

      return sendJson(res, 200, {
        ok: true,
        config: {
          provider: providerFromCfg,
          model: modelFromCfg,
          dshTextModel: textModelFromCfg || '(空)',
        },
        resolvedEffort: resolvedEffort === undefined ? '(未传)' : resolvedEffort,
        resolveError,
        promptChars: prompt.length,
        maxTokens,
        runs,
      })
    } catch (error) {
      return sendJson(res, 500, { ok: false, error: String(error && error.message ? error.message : error) })
    }
  })
  // ---------------------------------------------------------------------
  // 模型能力探测路由（2026-11-29）
  //
  // 三个端点：
  //   GET  /xiyoungtools/model-probe          查缓存 + 进行中的进度
  //   POST /xiyoungtools/model-probe          开始探测
  //        body: { provider?, model? }  给一个 → 只测它；不给 → 测全部
  //   POST /xiyoungtools/model-probe/cancel   停止
  //
  // 「测全部」会消耗 token（171 个 × 约 1400 字），所以前端要二次确认。
  // ---------------------------------------------------------------------

  // 进行中的探测任务（同一时间只允许一个）
  let probeJob = null

  register('/xiyoungtools/model-probe', async (req, res) => {
    // ---- 查 ----
    if (req.method === 'GET') {
      const models = await cachedDshModels()
      const cache = loadProbeCache()
      const fp = probeFingerprint(models)
      const stale = cache.fingerprint !== fp
      return sendJson(res, 200, {
        ok: true,
        llmAvailable: dshLlmAvailable(),
        sheetExists: existsSync(PROBE_SHEET),
        total: models.length,
        tested: Object.keys(cache.results || {}).length,
        stale,
        // 缓存失效时也返回旧结果，前端标成「可能过期」
        results: stale ? {} : (cache.results || {}),
        staleResults: stale ? (cache.results || {}) : {},
        at: cache.at || null,
        running: probeJob ? {
          done: probeJob.done,
          total: probeJob.total,
          current: probeJob.current,
        } : null,
      })
    }

    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })

    if (probeJob) {
      return sendJson(res, 409, { ok: false, error: '已有探测在进行（' + probeJob.done + '/' + probeJob.total + '）' })
    }
    if (!dshLlmAvailable()) {
      return sendJson(res, 200, { ok: false, error: '这台 DSH 没有模型服务' })
    }
    if (!existsSync(PROBE_SHEET)) {
      return sendJson(res, 200, { ok: false, error: '探测图缺失：' + PROBE_SHEET })
    }

    let body = {}
    try {
      body = await readBody(req)
    } catch {
      body = {}
    }

    const all = await cachedDshModels()
    const one = body && body.provider && body.model
    const targets = one
      ? all.filter((m) => m.provider === body.provider && m.model === body.model)
      : all

    if (!targets.length) {
      return sendJson(res, 200, { ok: false, error: '找不到要探测的模型' })
    }

    // 单测：同步返回（约 10 秒）
    if (one) {
      const r = await probeModel(body.provider, body.model)
      const cache = loadProbeCache()
      const fp = probeFingerprint(all)
      cache.results = cache.results || {}
      cache.results[body.provider + '|' + body.model] = {
        ...r, at: Date.now(),
      }
      cache.fingerprint = fp
      cache.at = Date.now()
      saveProbeCache(cache)
      return sendJson(res, 200, { ok: true, result: r, key: body.provider + '|' + body.model })
    }

    // 全部：后台跑，前端轮询进度
    const job = {
      done: 0,
      total: targets.length,
      current: '',
      startedAt: Date.now(),
      cancelled: false,
      results: {},
    }
    probeJob = job

    // 不 await——立刻返回，让前端能拿到进度
    ;(async () => {
      try {
        for (const m of targets) {
          if (job.cancelled) {
            job.current = '已取消'
            break
          }
          job.current = m.provider + ' / ' + m.model
          // 串行：避免并发把额度打爆
          try {
            const r = await probeModel(m.provider, m.model)
            job.results[m.provider + '|' + m.model] = { ...r, at: Date.now() }
          } catch (e) {
            job.results[m.provider + '|' + m.model] = {
              verdict: 'error',
              why: String(e && e.message ? e.message : e).slice(0, 100),
              at: Date.now(),
            }
          }
          job.done += 1
        }
        // 写盘
        const cache = loadProbeCache()
        cache.results = Object.assign({}, cache.results || {}, job.results)
        cache.fingerprint = probeFingerprint(targets.length === all.length ? all : await cachedDshModels())
        cache.at = Date.now()
        saveProbeCache(cache)
      } catch (e) {
        job.current = '出错：' + String(e && e.message ? e.message : e).slice(0, 80)
      } finally {
        job.finished = true
        // 留 60 秒给前端取最终结果
        setTimeout(() => {
          if (probeJob === job) probeJob = null
        }, 60000).unref?.()
      }
    })()

    return sendJson(res, 200, { ok: true, started: true, total: targets.length })
  })

  register('/xiyoungtools/model-probe/cancel', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!probeJob) return sendJson(res, 200, { ok: true, note: '没有进行中的探测' })
    probeJob.cancelled = true
    return sendJson(res, 200, { ok: true })
  })

  register('/xiyoungtools/health', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    sendJson(res, 200, await collectHealth())
  })

  /**
   * 装 Python 依赖（2026-11-27）。
   *
   * 设计依据（都有实测）：
   *   - 装到**全局**解释器，不加 --target：实测往 DSH 的 Python 装包，
   *     0 个已有包被改版本、payloadDigest 不变、DSH 一切正常。
   *     装到插件私有目录会让每个插件各存一份 numpy/scipy（几百 MB 重复）。
   *   - **不锁版本**：实测 numpy 2.3.5 与 2.5.5 在 26-27 个特征上逐位相同。
   *     锁死版本反而和其他插件冲突、丢掉修复。
   *   - 只装缺的。
   *
   * 同步返回（pip 通常 30-90 秒）。前端显示「正在装」再加等待。
   */
/**
 * 可下载的模型清单（2026-12-02）。
 *
 * 给环境卡加「下载」按钮用。每个模型：
 *   url      官方直链
 *   to(dir)  解包/落盘目录（相对 DSH_HOME 或插件目录）
 *   after    下载后的动作：'none'（就是文件）或 'tar'（解包后删包）
 *
 * 来源：
 *   SenseVoice: sherpa-onnx 官方 release（k2-fsa），SHA256 已记录
 *   pyannote 分段 / ERes2Net: 本插件 models/README.md 的下载指引
 */
const DOWNLOADABLE_MODELS = {
  sensevoice: {
    name: 'SenseVoice 转写模型',
    affects: '语音转文字（prosody_analyze 的 transcript）',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2',
    sha256: '7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b952358d83dfd347e',
    sizeMB: 163,
    to: (home) => path.join(home, 'speech-to-text', 'sensevoice', 'models', 'sensevoice-onnx'),
    after: 'tar',
  },
  pyannoteSeg: {
    name: 'pyannote 分段模型',
    affects: '说话人分离的 pyannote 后端',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/pyannote-segmentation-3-0.onnx',
    sha256: null,
    sizeMB: 6,
    to: () => fileURLToPath(new URL('./models', import.meta.url)),
    after: 'none',
  },
  eres2net: {
    name: 'ERes2Net 说话人嵌入',
    affects: '说话人分离的 pyannote 后端',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker-eres2net-en.onnx',
    sha256: null,
    sizeMB: 26,
    to: () => fileURLToPath(new URL('./models', import.meta.url)),
    after: 'none',
  },
}


  /**
   * 下载模型文件（2026-12-02，环境卡「下载」按钮用）。
   *
   * 和 install-deps 分开：pip 包给包名就行，模型是 163 MB 大文件直链，
   * 要落到特定目录。下载用流式写盘，不把整包塞内存。
   */
  register('/xiyoungtools/download-models', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
    try {
      const body = await readBody(req)
      const model = DOWNLOADABLE_MODELS[String(body.model || '')]
      if (!model) return sendJson(res, 400, { error: '未知模型：' + String(body.model || '') })
      const dir = model.to(DSH_HOME)
      mkdirSync(dir, { recursive: true })
      const fileName = model.url.split('/').pop()
      const outFile = path.join(dir, fileName)

      const resp = await fetch(model.url, { redirect: 'follow' })
      if (!resp.ok) {
        return sendJson(res, 502, { ok: false, error: '下载失败 HTTP ' + resp.status + '：' + model.url })
      }
      const out = createWriteStream(outFile)
      let bytes = 0
      if (resp.body && typeof resp.body.getReader === 'function') {
        const reader = resp.body.getReader()
        for (;;) {
          const chunk = await reader.read()
          if (chunk.done) break
          const buf = Buffer.from(chunk.value)
          bytes += buf.length
          if (!out.write(buf)) await new Promise((r) => out.once('drain', r))
        }
      } else if (resp.body && typeof resp.body.pipe === 'function') {
        await new Promise((resolve, reject) => {
          resp.body.on('data', (c) => { bytes += c.length })
          resp.body.pipe(out)
          resp.body.on('error', reject)
          out.on('finish', resolve)
        })
      } else {
        const arr = new Uint8Array(await resp.arrayBuffer())
        bytes = arr.length
        out.end(Buffer.from(arr))
        await new Promise((r) => out.once('finish', r))
      }
      out.end()

      // tar 包解压（用 python 的 tarfile，Windows 上对 bz2 也稳）
      if (model.after === 'tar' && (fileName.endsWith('.tar.bz2') || fileName.endsWith('.tar.gz'))) {
        const pyScript = 'import tarfile,sys\nwith tarfile.open(sys.argv[1],"r:*") as t: t.extractall(sys.argv[2])'
        const p = spawn(PYTHON, ['-c', pyScript, outFile, dir], { windowsHide: true, env: pythonEnv() })
        await new Promise((r) => p.on('close', r))
        try { unlinkSync(outFile) } catch { /* 删不掉就留着 */ }
      }

      sendJson(res, 200, { ok: true, model: body.model, bytes, dir })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String(error && error.message ? error.message : error) })
    }
  })

  register('/xiyoungtools/install-deps', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
    try {
      const body = await readBody(req)
      const want = Array.isArray(body.packages) ? body.packages.map(String) : null
      const script = PROSODY_SCRIPT
      // 交给 python 侧做，因为「缺什么」的判断逻辑在那边，避免两套漂移
      const args = ['--install-deps']
      if (want && want.length) {
        args.push('--packages', want.join(','))
      }
      const result = await new Promise((resolve) => {
        const child = spawn(PYTHON, [script].concat(args), {
          windowsHide: true,
          env: pythonEnv(),
        })
        let out = ''
        let err = ''
        child.stdout.on('data', (d) => { out += String(d) })
        child.stderr.on('data', (d) => { err += String(d) })
        child.on('close', (code) => resolve({ code, out, err }))
        child.on('error', (e) => resolve({ code: -1, out, err: String(e && e.message) }))
      })
      // 装完清缓存，让下次 health 重新探测
      _pyDepsCache = { at: 0, value: null }
      const ok = result.code === 0
      sendJson(res, ok ? 200 : 500, {
        ok,
        installed: ok,
        message: ok ? (result.out.trim() || '装好了').slice(-400) : (result.err || result.out || '').slice(-600),
      })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String(error && error.message ? error.message : error) })
    }
  })

  register('/xiyoungtools/cancel', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
    try {
      const body = await readBody(req)
      const job = jobs.get(body.id || '')
      if (!job) return sendJson(res, 404, { error: 'job not found' })
      if (job.status !== 'running' && job.status !== 'queued') {
        return sendJson(res, 400, { error: '这个任务已经结束' })
      }
      job.error = '已取消'
      job.stage = '取消中'
      appendLog(job, '[toolbox] 用户取消任务')
      try {
        if (job.child && typeof job.child.kill === 'function') job.child.kill()
      } catch {
        /* best effort */
      }
      sendJson(res, 200, { ok: true })
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })

  register('/xiyoungtools/job', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const job = jobs.get(url.searchParams.get('id') || '')
    if (!job) return sendJson(res, 404, { error: 'job not found' })
    sendJson(res, 200, publicJob(job))
  })

  register('/xiyoungtools/jobs', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const list = [...jobs.values()].map(publicJob).sort((a, b) => b.createdAt - a.createdAt)
    sendJson(res, 200, { jobs: list })
  })

  register('/xiyoungtools/report', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const job = jobs.get(url.searchParams.get('id') || '')
    if (!job) return sendJson(res, 404, { error: 'job not found' })
    try {
      sendJson(res, 200, readJobReport(job))
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })

  register('/xiyoungtools/sheet', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const id = url.searchParams.get('id') || ''
    const file = url.searchParams.get('file') || ''
    if (!/^sheet_\d+\.jpg$/.test(file)) return sendJson(res, 400, { error: 'bad file name' })
    // 2026-12-02 修复：以前只查旧任务表 jobs，toolbox_analyze 的任务
    // 存在 analyzeJobs 里、拼图在 video/sheets/ 下——所以访问通道对
    // 视频分析一直是 404。现在两个表、两个目录都认。
    const candidates = []
    const legacy = jobs.get(id)
    if (legacy) candidates.push(path.join(legacy.outDir, 'sheets', file))
    const analyze = analyzeJobs.get(id)
    if (analyze) candidates.push(path.join(analyze.outDir, 'video', 'sheets', file))
    const sheetPath = (candidates.find((p) => existsSync(p))) || null
    if (!sheetPath) return sendJson(res, 404, { error: 'sheet not found (job 不存在或该拼图已被清理)' })
    try {
      const bytes = readFileSync(sheetPath)
      res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store' })
      res.end(bytes)
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })

  register('/xiyoungtools/file', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const job = jobs.get(url.searchParams.get('id') || '')
    const file = url.searchParams.get('name') || ''
    if (!job) return sendJson(res, 404, { error: 'job not found' })
    if (file !== 'report.md' && file !== 'summary.md') return sendJson(res, 400, { error: 'bad file name' })
    const filePath = path.join(job.outDir, file)
    if (!existsSync(filePath)) return sendJson(res, 404, { error: 'file not found' })
    try {
      const text = readFileSync(filePath, 'utf8')
      res.writeHead(200, {
        'content-type': 'text/markdown; charset=utf-8',
        'content-disposition': 'attachment; filename="' + file + '"',
        'cache-control': 'no-store'
      })
      res.end(text)
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })


  register('/xiyoungtools/clip', async (req, res) => {
    if (req.method === 'POST') {
      if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
      if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
      try {
        const body = await readBody(req)
        const prepared = prepareClipRequest(body)
        if (prepared.error) return sendJson(res, 400, { error: prepared.error })
        const clip = startClip(prepared.options)
        return sendJson(res, 200, { clipId: clip.id })
      } catch (error) {
        const status = error instanceof BadRequestError ? 400 : 500
        return sendJson(res, status, { error: String(error && error.message ? error.message : error) })
      }
    }
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const clip = clips.get(url.searchParams.get('id') || '')
    if (!clip) return sendJson(res, 404, { error: 'clip not found' })
    sendJson(res, 200, publicClip(clip))
  })

  register('/xiyoungtools/clips', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const list = [...clips.values()].map(publicClip).sort((a, b) => b.createdAt - a.createdAt)
    sendJson(res, 200, { clips: list })
  })

  register('/xiyoungtools/clip-cancel', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
    try {
      const body = await readBody(req)
      const clip = clips.get(body.id || '')
      if (!clip) return sendJson(res, 404, { error: 'clip not found' })
      if (clip.status !== 'running' && clip.status !== 'queued') {
        return sendJson(res, 400, { error: '这个任务已经结束' })
      }
      clip.error = '已取消'
      clip.stage = '取消中'
      appendClipLog(clip, '[clip] 用户取消任务')
      try {
        if (clip.child && typeof clip.child.kill === 'function') clip.child.kill()
      } catch {
        /* best effort */
      }
      finishClip(clip)
      sendJson(res, 200, { ok: true })
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })

  register('/xiyoungtools/clip-file', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const clip = clips.get(url.searchParams.get('id') || '')
    if (!clip) return sendJson(res, 404, { error: 'clip not found' })
    if (!clip.outputPath || !existsSync(clip.outputPath)) return sendJson(res, 404, { error: 'file not found' })
    const name = clip.outputName || path.basename(clip.outputPath)
    const type = path.extname(name).toLowerCase() === '.mp3' ? 'audio/mpeg' : 'video/mp4'
    try {
      const bytes = readFileSync(clip.outputPath)
      res.writeHead(200, {
        'content-type': type,
        'content-length': String(bytes.length),
        'content-disposition': 'attachment; filename="' + name.replace(/"/g, '') + '"',
        'cache-control': 'no-store'
      })
      res.end(bytes)
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })

  register('/xiyoungtools/clip-preview', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const clip = clips.get(url.searchParams.get('id') || '')
    if (!clip) return sendJson(res, 404, { error: 'clip not found' })
    if (!clip.outputPath || !existsSync(clip.outputPath)) return sendJson(res, 404, { error: 'file not found' })
    try {
      const bytes = readFileSync(clip.outputPath)
      const type = path.extname(clip.outputPath).toLowerCase() === '.mp3' ? 'audio/mpeg' : 'video/mp4'
      res.writeHead(200, {
        'content-type': type,
        'content-length': String(bytes.length),
        'accept-ranges': 'none',
        'cache-control': 'no-store'
      })
      res.end(bytes)
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })


  register('/xiyoungtools/prosody', async (req, res) => {
    if (req.method === 'POST') {
      if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
      if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
      try {
        const body = await readBody(req)
        const raw = String(body.source || '').trim().replace(/^"(.*)"$/, '$1').trim()
        if (!raw) return sendJson(res, 400, { error: '请填写本地文件路径、直链或 B 站链接' })
        const parsed = normalizeSource(raw)
        if (!parsed) return sendJson(res, 400, { error: '无法识别的来源：' + raw })
        if (parsed.kind === 'local' && !existsSync(parsed.path)) {
          return sendJson(res, 400, { error: '找不到本地文件：' + parsed.path })
        }
        const running = activeProsody()
        if (running) return sendJson(res, 409, { error: '已有分析在跑，请等它结束', prosodyId: running.id })
        const job = await startProsodyWithReuse(parsed.kind === 'local' ? parsed.path : parsed.url, {
          start: body.start,
          duration: body.duration,
          reuse: body.reuse !== false
        })
        return sendJson(res, 200, { prosodyId: job.id })
      } catch (error) {
        const status = error instanceof BadRequestError ? 400 : 500
        return sendJson(res, status, { error: String(error && error.message ? error.message : error) })
      }
    }
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const job = prosodies.get(url.searchParams.get('id') || '')
    if (!job) return sendJson(res, 404, { error: 'prosody not found' })
    sendJson(res, 200, publicProsody(job))
  })

  register('/xiyoungtools/prosodies', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const list = [...prosodies.values()].map(publicProsody).sort((a, b) => b.createdAt - a.createdAt)
    sendJson(res, 200, { prosodies: list })
  })

  register('/xiyoungtools/prosody-curves', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const job = prosodies.get(url.searchParams.get('id') || '')
    if (!job) return sendJson(res, 404, { error: 'prosody not found' })
    const data = readProsodyCurves(job)
    if (!data) return sendJson(res, 404, { error: '还没有分析结果' })
    sendJson(res, 200, data)
  })

  register('/xiyoungtools/prosody-cancel', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
    try {
      const body = await readBody(req)
      const job = prosodies.get(body.id || '')
      if (!job) return sendJson(res, 404, { error: 'prosody not found' })
      if (job.status !== 'running' && job.status !== 'queued') return sendJson(res, 400, { error: '已经结束' })
      job.error = '已取消'
      try {
        if (job.child && typeof job.child.kill === 'function') job.child.kill()
      } catch {
        /* best effort */
      }
      finishProsody(job)
      sendJson(res, 200, { ok: true })
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })

  register('/xiyoungtools/labels', async (req, res) => {
    if (req.method === 'GET') {
      const url = new URL(req.url || '/', 'http://localhost')
      const want = url.searchParams.get('label')
      const dataset = url.searchParams.get('dataset')
      const onlyMine = url.searchParams.get('mine') === '1'
      const all = readLabels()
      let scoped = filterByDataset(all, dataset)
      // mine=1 只看自己的观察笔记（排除 CASIA 那类评测语料）
      if (onlyMine) scoped = scoped.filter(isOwnNote)
      const tally = {}
      for (const item of scoped) {
        const key = String(item.label || '未标')
        tally[key] = (tally[key] || 0) + 1
      }
      const labels = want ? scoped.filter((item) => String(item.label) === want) : scoped
      // 按时间倒序：笔记按"最近写的"看最有用
      const sorted = labels.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      return sendJson(res, 200, {
        labels: sorted,
        count: scoped.length,
        total: all.length,
        ownCount: all.filter(isOwnNote).length,
        tally,
        datasets: datasetTally(all),
        file: LABELS_FILE
      })
    }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
    try {
      const body = await readBody(req)
      const label = String(body.label || '').trim()
      const note = String(body.note || '').trim()
      // 笔记为主：只要有一边内容就能存
      if (!label && !note) {
        return sendJson(res, 400, { error: '至少写点东西：笔记正文或一个标签' })
      }
      const record = addLabel({
        dataset: body.dataset ? String(body.dataset) : 'tone',
        label,
        note,
        prosodyId: body.prosodyId ? String(body.prosodyId) : null,
        source: body.source ? String(body.source) : null,
        start: Number.isFinite(Number(body.start)) ? Number(body.start) : null,
        end: Number.isFinite(Number(body.end)) ? Number(body.end) : null,
        text: body.text ? String(body.text) : null
      })
      sendJson(res, 200, { ok: true, label: record })
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })

  /**
   * 页面用的声纹比对入口。逻辑和 speaker_compare 工具同一份 python，
   * 只是走 HTTP 而不是工具调用——页面没法调工具。
   */
  register('/xiyoungtools/speaker-compare', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
    try {
      const body = await readBody(req)
      const resolveOne = (raw) => {
        const parsed = normalizeSource(String(raw || '').trim())
        if (!parsed) throw new BadRequestError('无法识别的来源：' + raw)
        if (parsed.kind === 'local' && !existsSync(parsed.path)) {
          throw new BadRequestError('找不到文件 ' + parsed.path)
        }
        return parsed.kind === 'local' ? parsed.path : parsed.url
      }
      const a = resolveOne(body.a)
      const b = resolveOne(body.b)
      const cmdArgs = [COMPARE_SCRIPT, a, b, '--json-only']
      const extras = Array.isArray(body.extra) ? body.extra : []
      for (const x of extras) {
        if (x && String(x).trim()) cmdArgs.push('--extra', resolveOne(x))
      }
      if (Number.isFinite(Number(body.start)) && body.start) {
        cmdArgs.push('--start', String(Number(body.start)))
      }
      if (Number.isFinite(Number(body.duration)) && body.duration) {
        cmdArgs.push('--duration', String(Number(body.duration)))
      }
      const r = await runProcess(PYTHON, cmdArgs, () => {}, {})
      const text = String(r.tail || '').trim()
      const lastLine = text.split(/\r?\n/).filter((l) => l.trim().startsWith('{')).pop()
      if (!lastLine) {
        return sendJson(res, 500, {
          ok: false,
          error: '没拿到结果（退出码 ' + r.code + '）' + (text ? '：' + text.slice(-300) : '')
        })
      }
      let payload
      try {
        payload = JSON.parse(lastLine)
      } catch {
        return sendJson(res, 500, { ok: false, error: '输出不是 JSON' })
      }
      return sendJson(res, payload.ok ? 200 : 500, payload)
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { ok: false, error: String(error && error.message ? error.message : error) })
    }
  })

  /** 页面用：在已有笔记里找和某次分析相似的几条。 */
  register('/xiyoungtools/label-find-similar', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
    try {
      const body = await readBody(req)
      const id = String(body.prosodyId || '').trim()
      if (!id) return sendJson(res, 400, { error: '需要 prosodyId' })
      const job = prosodies.get(id)
      if (!job) return sendJson(res, 404, { error: '找不到韵律分析 ' + id })
      const data = readProsodyCurves(job)
      const target = data && Array.isArray(data.speaker) ? data.speaker : null
      if (!target) return sendJson(res, 400, { error: '这次分析没有说话人嵌入（可能没装 resemblyzer 或用了 noSpeaker）' })

      const limit = Math.max(1, Math.min(50, Number(body.limit) || 10))
      const all = readLabels().filter((x) => Array.isArray(x.speaker) && x.speaker.length === target.length)
      // 目标本身也在池子里的话跳过，别自己跟自己比出 1.0
      const pool = all.filter((x) => x.prosodyId !== id)

      const cos = (a, b) => {
        let dot = 0, na = 0, nb = 0
        for (let i = 0; i < a.length; i++) {
          dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]
        }
        if (na <= 0 || nb <= 0) return null
        return dot / (Math.sqrt(na) * Math.sqrt(nb))
      }

      const scored = []
      for (const rec of pool) {
        const s = cos(target, rec.speaker)
        if (s === null) continue
        scored.push({
          id: rec.id,
          similarity: Math.round(s * 10000) / 10000,
          label: rec.label || '',
          note: String(rec.note || '').slice(0, 200),
          dataset: rec.dataset || null,
          prosodyId: rec.prosodyId || null,
          source: rec.source || null,
          createdAt: rec.createdAt || null,
        })
      }
      scored.sort((a, b) => b.similarity - a.similarity)

      // 本池子的分布，用来给"像不像"一个相对位置
      const vals = scored.map((x) => x.similarity)
      const median = vals.length ? vals[Math.floor(vals.length / 2)] : null

      return sendJson(res, 200, {
        ok: true,
        total: scored.length,
        median,
        hits: scored.slice(0, limit),
        caveats: [
          '相似度是原始余弦，resemblyzer 嵌入有各向异性，绝对值普遍偏高',
          '只看相对排序更可靠：排最前的那几条才值得深究',
          '跨录音设备 / 跨来源的比较要谨慎；同一批录音之间更可信',
        ],
      })
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })
  register('/xiyoungtools/label-from-prosody', async (req, res) => {
    // 从一次韵律分析里"摘一段"存成笔记。
    // 分析完看着某段曲线觉得有意思，一键把那段连同数字和你的话一起存下来，
    // 比手抄数字有用。顺带存下 256 维嵌入，以后能回查"哪两条像"。
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
    try {
      const body = await readBody(req)
      const id = String(body.prosodyId || '').trim()
      if (!id) return sendJson(res, 400, { error: '需要 prosodyId' })
      const job = prosodies.get(id)
      if (!job) return sendJson(res, 404, { error: '找不到韵律分析 ' + id })

      const start = Number(body.start) || 0
      const end = Number(body.end) || 0
      if (end > 0 && end <= start) {
        return sendJson(res, 400, { error: '结束时间必须晚于起始时间' })
      }

      // 从 prosody.json 里摘这一段的数字，附在笔记上，以后回看得懂
      const data = readProsodyCurves(job)
      const summary = (data && data.summary) || null
      const features = {}
      if (summary) {
        for (const k of ['f0Median', 'semitoneRange', 'trendSemitone',
          'pitchOscillationMedian', 'pitchOscillationP90',
          'voicedRatio', 'silenceRatio', 'dbMedian']) {
          if (summary[k] !== undefined && summary[k] !== null) features[k] = summary[k]
        }
        if (summary.duration) features.duration = summary.duration
      }
      // 段落内的逐句文本（如果时间范围落在某些句子里）
      let segText = ''
      if (data && Array.isArray(data.segments)) {
        const hits = data.segments.filter((sg) => {
          const a = Number(sg.start) || 0
          const b = Number(sg.end) || 0
          return b > start && (end === 0 || a < end)
        })
        segText = hits.map((sg) => String(sg.text || '').trim()).filter(Boolean).join(' ')
      }

      // 说话人指纹：把 256 维嵌入也存进笔记，以后能回查「这些笔记里哪两条像」
      // 只存不展示——256 个小数对人没意义，但能让 speaker_compare 免去重算
      let speaker = null
      if (data && Array.isArray(data.speaker) && data.speaker.length === 256) {
        speaker = data.speaker
      }

      const record = addLabel({
        dataset: 'note',
        label: String(body.label || '').trim(),
        note: String(body.note || '').trim(),
        prosodyId: id,
        source: job.source || null,
        start,
        end: end || null,
        text: segText || null,
        features: Object.keys(features).length ? features : undefined,
        speaker: speaker || undefined
      })
      sendJson(res, 200, { ok: true, label: record })
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })

  register('/xiyoungtools/label-delete', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
    try {
      const body = await readBody(req)
      const id = String(body.id || '')
      const list = readLabels()
      const next = list.filter((item) => item.id !== id)
      if (next.length === list.length) return sendJson(res, 404, { error: '找不到这条标签' })
      writeLabels(next)
      sendJson(res, 200, { ok: true })
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })

  register('/xiyoungtools/prosody-audio', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const job = prosodies.get(url.searchParams.get('id') || '')
    if (!job) return sendJson(res, 404, { error: 'prosody not found' })
    const file = path.join(job.outDir, 'decoded.wav')
    if (!existsSync(file)) return sendJson(res, 404, { error: 'audio not ready' })
    try {
      const bytes = readFileSync(file)
      res.writeHead(200, {
        'content-type': 'audio/wav',
        'content-length': String(bytes.length),
        'cache-control': 'no-store'
      })
      res.end(bytes)
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })


  register('/xiyoungtools/cache', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    try {
      sendJson(res, 200, { ok: true, stats: cacheStats() })
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })

  // -------------------------------------------------------------------------
  // used_flag 回填路由（2026-12-05，《坚耳方案》4.1 E2）
  //
  // 两条路由分工：
  //   POST /anchors-use  生成之后，把「这次用上了哪几个单元」记下来
  //   GET  /anchors      读回锚点表，把 used_flag 按记录覆盖上去
  //
  // 为什么回填要走 POST 而不是让 prosody.py 在跑的时候自己猜：
  //   「用没用上」只有生成这一侧知道；python 侧在生成开始前就结束了，
  //   让它填只能是猜（见 3.2「不把锚点变成事后解释」）。
  // -------------------------------------------------------------------------

  register('/xiyoungtools/anchors-use', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
    try {
      const body = await readBody(req)
      const target = resolveAnchorTarget({
        prosodyId: body.prosodyId || body.id,
        source: body.source,
        prosodyPath: body.prosodyPath,
      })
      if (target.error) return sendJson(res, 404, { error: target.error })
      const job = target.job

      const raw = body.unit_ids
      if (!Array.isArray(raw)) {
        return sendJson(res, 400, { error: 'unit_ids 必须是数组，例如 ["u1","u3"]' })
      }
      // 去重 + 去重空格。传 [] 是合法请求（表示「这次一个也没用上」，
      // 但仍然是明示判定），不该被当成错误。
      const wanted = []
      for (const item of raw) {
        const id = String(item === null || item === undefined ? '' : item).trim()
        if (!id) return sendJson(res, 400, { error: 'unit_ids 里有空值' })
        if (!wanted.includes(id)) wanted.push(id)
      }

      const table = readAnchorsWithUsed(job)
      if (table.error) return sendJson(res, 404, { error: table.error })
      const known = new Set(table.anchors.map((a) => String(a && a.unit_id)))
      // 不存在的 unit_id 必须报出来，而且**一条都不写**。
      // 部分写入会让「哪些标上了、哪些没标」变成一件说不清的事，
      // 回填本来就是用来核对的账，账不能写一半。
      const unknown = wanted.filter((id) => !known.has(id))
      if (unknown.length) {
        return sendJson(res, 400, {
          error: '这些 unit_id 不在本次分析的锚点表里：' + unknown.join(', ')
            + '（本次共 ' + known.size + ' 个单元）',
          unknown,
          total: known.size,
        })
      }

      // 累加而不是覆盖：分两次回填（先 u1，后 u3）应当都算数。
      // 覆盖式写入会让后一次把前一次抹掉，账就少了一半。
      const used = readAnchorUsed(job.id)
      for (const id of wanted) used[id] = true
      writeAnchorUsed(job.id, used)

      sendJson(res, 200, {
        ok: true,
        prosodyId: job.id,
        // marked = 这次请求里被标上的单元数（已存在的也算，因为结果就是它们被标上了）
        marked: wanted.length,
        total: known.size,
        unit_ids: wanted,
        usedTotal: Object.keys(used).length,
      })
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })

  register('/xiyoungtools/anchors', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    try {
      const url = new URL(req.url || '/', 'http://localhost')
      const target = resolveAnchorTarget({
        prosodyId: url.searchParams.get('id') || url.searchParams.get('prosodyId') || '',
        source: url.searchParams.get('source') || '',
        prosodyPath: url.searchParams.get('prosodyPath') || '',
      })
      if (target.error) return sendJson(res, 404, { error: target.error })
      const table = readAnchorsWithUsed(target.job)
      if (table.error) return sendJson(res, 404, { error: table.error })
      sendJson(res, 200, {
        ok: true,
        prosodyId: table.job.id,
        source: table.job.source || null,
        updatedAt: table.updatedAt,
        total: table.total,
        marked: table.marked,
        // 未判定的数量单独给出：调用方据此知道「这张表核了多少」，
        // 而不是把 null 一律读懂成「没用上」。
        unjudged: table.unjudged,
        anchors: table.anchors,
      })
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })

  register('/xiyoungtools/cache-clean', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
    try {
      const body = await readBody(req)
      const options = {
        all: body.all === true,
        includeOutputs: body.includeOutputs === true,
        maxAgeDays: Number(body.maxAgeDays) || 0
      }
      const kind = String(body.kind || 'all')
      const result = kind === 'all' ? cleanAll(options) : cleanKind(kind, options)
      sendJson(res, 200, result)
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })


  register('/xiyoungtools/diarize', async (req, res) => {
    if (req.method === 'POST') {
      if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
      if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
      try {
        const body = await readBody(req)
        const raw = String(body.source || '').trim().replace(/^"(.*)"$/, '$1').trim()
        if (!raw) return sendJson(res, 400, { error: '请填写音频路径或链接' })
        const parsed = normalizeSource(raw)
        if (!parsed) return sendJson(res, 400, { error: '无法识别的来源：' + raw })
        if (parsed.kind === 'local' && !existsSync(parsed.path)) {
          return sendJson(res, 400, { error: '找不到文件：' + parsed.path })
        }
        const running = activeDiarize()
        if (running) return sendJson(res, 409, { error: '已有分离在跑', diarizeId: running.id })
        const job = startDiarize(parsed.kind === 'local' ? parsed.path : parsed.url, {
          window: body.window,
          backend: body.backend,
          speakers: body.speakers,
          minSpeakers: body.minSpeakers,
          maxSpeakers: body.maxSpeakers,
        })
        return sendJson(res, 200, { diarizeId: job.id })
      } catch (error) {
        const status = error instanceof BadRequestError ? 400 : 500
        return sendJson(res, status, { error: String(error && error.message ? error.message : error) })
      }
    }
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const job = diarizeJobs.get(url.searchParams.get('id') || '')
    if (!job) return sendJson(res, 404, { error: 'diarize not found' })
    sendJson(res, 200, publicDiarize(job))
  })

  register('/xiyoungtools/diarizes', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
  const list = [...diarizeJobs.values()].map(publicDiarize).sort((a, b) => b.createdAt - a.createdAt)
    sendJson(res, 200, { diarizes: list })
  })

  register('/xiyoungtools/diarize-result', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const job = diarizeJobs.get(url.searchParams.get('id') || '')
    if (!job) return sendJson(res, 404, { error: 'diarize not found' })
    const payload = readDiarizePayload(job)
    if (!payload) return sendJson(res, 404, { error: '还没有结果' })
    sendJson(res, 200, publicDiarizeResult(payload))
  })



  register('/xiyoungtools/analyze', async (req, res) => {
    if (req.method === 'POST') {
      if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
      if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
      try {
        const body = await readBody(req)
        const raw = String(body.source || '').trim().replace(/^"(.*)"$/, '$1').trim()
        if (!raw) return sendJson(res, 400, { error: '请填写视频/音频文件路径' })
        const parsed = normalizeSource(raw)
        if (!parsed) return sendJson(res, 400, { error: '无法识别的来源：' + raw })
        if (parsed.kind === 'local' && !existsSync(parsed.path)) {
          return sendJson(res, 400, { error: '找不到文件：' + parsed.path })
        }
        const running = activeAnalyze()
        if (running) return sendJson(res, 409, { error: '已有分析在跑', analyzeId: running.id })
        const only = String(body.only || 'both')
        // 2026-12-02：B 站链接要走预下载分支（和工具箱里的
        // toolbox_analyze 一致）。之前这里没传 biliSource，
        // 网页端提交 B 站链接永远进不了 startAnalyze 的下载路径。
        const isBili = parsed.kind === 'url' && /bilibili\.com|b23\.tv/i.test(parsed.url)
        // 2026-12-02：必须 await。startAnalyze 是 async，不等待的话
        // job 是 Promise，job.id 是 undefined，页面拿到 { analyzeId: undefined }
        // 之后轮询 /analyze?id=undefined，表现为 404。
        // 代价：B 站链接会等预下载完才返回 HTTP（几十秒），可接受。
        const job = await startAnalyze(parsed.kind === 'local' ? parsed.path : parsed.url, {
          biliSource: isBili ? parsed.url : null,
          video: only !== 'audio',
          audio: only !== 'video',
          model: body.model,
          summary: body.summary,
          start: body.start,
          end: body.end,
          duration: body.duration,
          maxSheets: body.maxSheets,
          concurrency: body.concurrency,
          reuse: body.reuse !== false,
        })
        return sendJson(res, 200, { analyzeId: job.id })
      } catch (error) {
        const status = error instanceof BadRequestError ? 400 : 500
        return sendJson(res, status, { error: String(error && error.message ? error.message : error) })
      }
    }
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const job = analyzeJobs.get(url.searchParams.get('id') || '')
    if (!job) return sendJson(res, 404, { error: 'analyze not found' })
    sendJson(res, 200, publicAnalyze(job))
  })

  register('/xiyoungtools/analyze-result', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const job = analyzeJobs.get(url.searchParams.get('id') || '')
    if (!job) return sendJson(res, 404, { error: 'analyze not found' })
    sendJson(res, 200, analyzeToolResult(job))
  })

  register('/xiyoungtools/analyzes', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const list = [...analyzeJobs.values()].map(publicAnalyze).sort((a, b) => b.createdAt - a.createdAt)
    sendJson(res, 200, { analyzes: list })
  })

  let toolRegistry = ctx.tools
  if (!toolRegistry && typeof ctx.get === 'function') {
    try {
      toolRegistry = ctx.get('tools')
    } catch {
      toolRegistry = undefined
    }
  }
  if (toolRegistry && typeof toolRegistry.register === 'function') {
    // 精简后的工具表：8 个入口，不再有 7 个重复的 _status。
    // 查任务统一用 toolbox_job({ id })，它按 id 自动判断类型。
    // 2026-11-29 semantic-first：砍掉 5 个工具。
    //
    // 砍的依据（都有实测）：
    //   videoSummaryTool   → 合并进 toolbox_analyze（后者已能吃 BV 号）
    //   prosodyLabelTool   → 为训练情绪模型而建，方向已废（34.3%）
    //   prosodyBatchTool   → 同上
    //   speakerClusterTool → 10 人混情绪聚成 53-75 簇，分离度 0.017
    //   benchTool          → 它评测的是「声学→情绪」判别力，而那个已证伪
    for (const definition of [
      mediaClipTool,
      prosodyAnalyzeTool,
      speakerCompareTool,
      speakerDiarizeTool,
      analyzeTool, toolboxJobTool,
      cacheCleanTool,
      toolboxDoctorTool
    ]) {
      try {
        const dispose = toolRegistry.register(definition)
        if (typeof ctx.effect === 'function' && typeof dispose === 'function') {
          ctx.effect(() => dispose, 'dsh-auris-oculi: ' + definition.name)
        }
      } catch (error) {
        console.error('dsh-auris-oculi: could not register ' + definition.name, error)
      }
    }
  } else {
    console.warn('dsh-auris-oculi: this DSH has no tools service; video_summary stays unmounted')
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const job of jobs.values()) {
        try {
          if (job.child && typeof job.child.kill === 'function') job.child.kill()
        } catch {
          /* best effort */
        }
        try {
          if (job.logStream) job.logStream.end()
        } catch {
          /* already closed */
        }
      }
      for (const clip of clips.values()) {
        try {
          if (clip.child && typeof clip.child.kill === 'function') clip.child.kill()
        } catch {
          /* best effort */
        }
        try {
          if (clip.logStream) clip.logStream.end()
        } catch {
          /* already closed */
        }
      }
      for (const job of prosodies.values()) {
        try {
          if (job.child && typeof job.child.kill === 'function') job.child.kill()
        } catch {
          /* best effort */
        }
        try {
          if (job.logStream) job.logStream.end()
        } catch {
          /* already closed */
        }
      }
      for (const job of batches.values()) {
        try {
          if (job.child && typeof job.child.kill === 'function') job.child.kill()
        } catch {
          /* best effort */
        }
        try {
          if (job.logStream) job.logStream.end()
        } catch {
          /* already closed */
        }
      }
    }, 'dsh-auris-oculi: stop running jobs')
  }
}

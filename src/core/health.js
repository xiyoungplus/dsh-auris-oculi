/**
 * src/core/health.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { ANALYZE_ROOT, CLIP_ROOT, DIARIZE_ROOT, DIARIZE_SCRIPT, DSH_HOME, LABELS_FILE, LEGACY_TOOLBOX_HOME, PROSODY_ROOT, PROSODY_SCRIPT, SCRIPT, TOOLBOX_HOME, WORK_ROOT } from './paths.js'
import { cachedDshModels, dshLlmAvailable } from './models.js'
import { OLLAMA, SLOW_MODELS, resolveModel } from './config.js'
import { FFMPEG, FFPROBE, PYTHON, YTDLP, probeResemblyzer, pythonEnv } from './runtime.js'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import path from 'node:path'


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
    // 1) 显式覆盖最优先（用户自己指定目录）
    process.env.XIYOUNG_SENSEVOICE_DIR,
    // 2) 插件下载路由 / DSH 语音输入插件共用位置
    path.join(home, 'speech-to-text', 'sensevoice', 'models', 'sensevoice-onnx'),
    // 3) 2026-12-30（B4）：用户手动放到数据目录下的常见位置（0.40.0 起是 auris-oculi）。
    //    之前只查 DSH_HOME，手动解压到插件数据目录的模型永远识别不到，
    //    doctor 说缺模型、用户却明明放了文件。
    path.join(TOOLBOX_HOME, 'speech-to-text', 'sensevoice', 'models', 'sensevoice-onnx'),
    // 3b) 0.40.0 命名迁移：旧数据目录 xiyoungtools 里的模型仍要能识别（兼容一个版本）。
    path.join(LEGACY_TOOLBOX_HOME, 'speech-to-text', 'sensevoice', 'models', 'sensevoice-onnx'),
    // 4) 2026-12-30 复核补修：legacy ~/.dsh 位置，与 Python SENSEVOICE_DIRS 对齐。
    //    DSH_HOME 被改到别处时，老位置里已有的模型仍要能识别。
    path.join(homedir(), '.dsh', 'speech-to-text', 'sensevoice', 'models', 'sensevoice-onnx'),
  ].filter(Boolean)
  // 去重：DSH_HOME 可能本身就是 .../xiyoungtools（或用户把环境变量指到同一处）。
  const uniqueDirs = senseVoiceDirs.filter((d, i) => senseVoiceDirs.indexOf(d) === i)
  // 2026-12-16（用户反馈）：doctor 原来只查 python 包、不查模型文件，
  // 部署方要等第一次 prosody_analyze 跑出 no_model 才知道模型没下。
  // 这里把「查了哪、缺哪个文件」一起带回去，doctor 才能说清楚。
  // 2026-12-30 复核：先把所有候选都查一遍再决定用哪个，checked 始终列出全部候选
  //（之前找到就提前 return，后面的 legacy 候选不会出现在 checked 里）。
  const checked = []
  let found = null
  for (const d of uniqueDirs) {
    const hasOnnx = existsSync(path.join(d, 'model.int8.onnx'))
    const hasTokens = existsSync(path.join(d, 'tokens.txt'))
    checked.push({ dir: d, hasOnnx, hasTokens })
    if (!found && hasOnnx && hasTokens) found = d
  }
  if (found) {
    return { ok: true, dir: found, missing: [], checked }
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
  const pluginModels = fileURLToPath(new URL('../../models', import.meta.url))
  const sv = probeSenseVoiceModel()
  // 0.40.0 起数据目录是 auris-oculi；旧 xiyoungtools 里的标点模型仍兜底（与 Python 对齐）。
  const punctDirs = [
    process.env.XIYOUNG_PUNCTUATION_DIR,
    path.join(TOOLBOX_HOME, 'models', 'punct-ct-transformer'),
    path.join(LEGACY_TOOLBOX_HOME, 'models', 'punct-ct-transformer'),
  ].filter(Boolean)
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


/** 装完 Python 依赖后清缓存，让下次 health 重新探测。 */
export function resetPythonDepsCache() {
  _pyDepsCache = { at: 0, value: null }
}

export { _pyDepsCache, probePythonDeps, probeSenseVoiceModel, probeModelFiles, collectHealth }

/**
 * src/core/config.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { BUILTIN_DEFAULTS, PRESETS } from '../contracts/config-schema.js'
import { CONFIG_PATH } from './paths.js'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

// 模型名一律在运行时用 resolveModel() 解析：工具参数 > config.json model.name > 内置默认。
// 这里只保留一个兜底常量，绝不参与判断——之前的 `=== DEFAULT_MODEL` 守卫就是因为
// 它是 null、而模型名是 'qwen3.5:4b'，永远不相等，把 video_summary 整个拦死了。
const FALLBACK_MODEL = 'qwen3.5:4b'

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
    // 2026-12-30（B13）：Windows 记事本/PowerShell 写出的 UTF-8 常带 BOM
    // （\uFEFF）。JSON.parse 不认 BOM 会抛错，随后静默回退默认配置，
    // 用户改的设置全部「消失」。解析前先去掉行首 BOM，错误记录保持不变。
    const data = JSON.parse(raw.replace(/^\uFEFF/, ''))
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

/** 重置配置缓存（配置被删除/改写后由路由调用）。 */
export function resetConfigCache() {
  configCache = null
}

/**
 * 把配置里的敏感字段掩码后再返回（2026-12-10 安全加固）。
 *
 * 之前 GET /config 把 model.apiKey 明文下发——面板输入框虽然是 password 遮蔽，
 * 但响应体里 key 是明文，任何能读到响应的人都能拿到。
 * 现在只回「是否已设置」（apiKeySet），本体不回显；写入仍走 POST。
 *
 * 浅拷贝，不改动传入的缓存对象。
 */
export function maskSecretConfig(obj) {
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
export { FALLBACK_MODEL, configCache, configCacheAt, deepMerge, findPresetShadowed, envOverrides, readConfigFile, getConfig, cfg, saveConfig, MAX_LOG, MAX_JOBS, SLOW_MODELS, OLLAMA, resolveModel }

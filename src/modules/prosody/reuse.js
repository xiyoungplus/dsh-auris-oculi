/**
 * src/modules/prosody/reuse.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { PROSODY_CACHE_ROOT, PROSODY_REUSE_INDEX_PATH, PROSODY_SCRIPT, TOOLBOX_HOME } from '../../core/paths.js'
import { PYTHON, changesEnvOverrides, modelEnvOverrides, pythonEnv } from '../../core/runtime.js'
import { activeProsody, prosodies, startProsody } from './jobs.js'
import { hashPythonSources } from '../../core/python-source-hash.js'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { buildProsodyReuseKey, stableJsonStringify } from '../../../lib/prosody-reuse.mjs'

const PROSODY_REUSE_MAX_ENTRIES = 500

/**
 * 固定脚本内容哈希：改算法或修复即让所有历史缓存失效。
 *
 * 2026-12-29：lib/prosody.py 只是 facade，真正实现拆在 lib/auris/**\/*.py；
 * 只哈希入口会让改内部模块后复用键不变（旧缓存被错误复用）。所以这里哈希
 * 整套 Python 源码（入口 + lib/auris 包，含相对路径）。
 */
function prosodyScriptHash() {
  try {
    return hashPythonSources(PROSODY_SCRIPT)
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
  out.forceTranscribe = options.forceTranscribe === true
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

export { PROSODY_REUSE_MAX_ENTRIES, prosodyScriptHash, _prosodyRuntimeInfoCache, prosodyRuntimeInfo, prosodyModelFileState, prosodyRuntimeFingerprint, loadProsodyReuseIndex, saveProsodyReuseIndex, pruneProsodyReuseIndex, registerProsodyReuse, prosodyReuseFiles, clearProsodyResultFiles, normalizeSoundEventQuery, canonicalProsodyOptions, findProsodyReuse, startProsodyWithReuse }

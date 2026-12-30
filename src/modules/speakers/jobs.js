/**
 * src/modules/speakers/jobs.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { MAX_JOBS, MAX_LOG, cfg } from '../../core/config.js'
import { PYTHON, pythonEnv } from '../../core/runtime.js'
import { pickErrorLine, pruneMap, pumpLog } from '../../core/jobs.js'
import { DIARIZE_ROOT, DIARIZE_SCRIPT } from '../../core/paths.js'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'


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

// M8：人数来源必须显式区分「调用方给的」和「配置给的」。
// 只有调用方显式给的正整数才算可核验候选（countSource=call）；
// 配置人数（config）、配置范围（config_hint）、自动估计（auto）都只是提示，
// 不能因为配置值也被传成 --speakers 就被误标成 call。
function resolveDiarizeCount(options = {}, configured = {}) {
  const positiveInt = (value) => {
    const n = Number(value)
    return Number.isInteger(n) && n > 0 ? n : null
  }
  const callCount = positiveInt(options.speakers)
  if (callCount != null) return { value: callCount, source: 'call', min: null, max: null }
  const configCount = positiveInt(configured.speakers)
  if (configCount != null) return { value: configCount, source: 'config', min: null, max: null }
  const minSpk = positiveInt(options.minSpeakers) || positiveInt(configured.min) || 0
  const maxSpk = positiveInt(options.maxSpeakers) || positiveInt(configured.max) || 0
  return {
    value: null,
    source: (minSpk || maxSpk) ? 'config_hint' : 'auto',
    min: minSpk || null,
    max: maxSpk || null,
  }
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
  // 子进程 cwd 是 DIARIZE_ROOT，相对路径会找不到文件；统一归一化为绝对路径。
  if (options.aligned) args.push('--aligned', path.resolve(String(options.aligned)))
  // 已知说话人数：调用参数优先，其次读配置，0/不填 = 自动估计。
  // pyannote 后端对人数提示很敏感：自动估计会严重过分割。
  // M8：配置值也走 --speakers 做实际聚类，但必须同时把来源传下去，
  // 否则 Python 会把配置人数误判成调用方给的（countSource=call）。
  const count = resolveDiarizeCount(options, {
    speakers: cfg('speaker', 'diarizeSpeakers', 0),
    min: cfg('speaker', 'diarizeMinSpeakers', 0),
    max: cfg('speaker', 'diarizeMaxSpeakers', 0),
  })
  if (count.value != null) {
    args.push('--speakers', String(count.value))
    args.push('--count-source', count.source)
    job.speakerConstraint = { backend: resolvedBackend, kind: 'exact', value: count.value,
      countSource: count.source }
  } else {
    // 没有确切人数时看范围（pyannote 官方推荐的第二种约束方式）。
    if (count.min) args.push('--min-speakers', String(count.min))
    if (count.max) args.push('--max-speakers', String(count.max))
    args.push('--count-source', count.source)
    job.speakerConstraint = { backend: resolvedBackend,
      kind: count.source === 'config_hint' ? 'config_hint' : 'auto', value: null,
      min: count.min, max: count.max, countSource: count.source }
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
    if (job.cancelled || job.finalized) return
    job.error = String(error && error.message ? error.message : error)
    finishDiarize(job)
  })
  child.on('close', (code) => finishDiarize(job, code === null ? 1 : code))
  return job
}

function finishDiarize(job, code) {
  // 取消（cancelJob）会先置 cancelled + finalized；这里不能再把状态改回 done/error/unverified。
  if (job.finalized || job.cancelled) return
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
    // finishDiarize 可能把状态设为 unverified（没有精确人数/协议不满足时），
    // 这也是终态；只等 done/error 会让调用方一直等到 waitSeconds 超时。
    // cancelled 同样是终态（B11）。
    if (job.status !== 'running' && job.status !== 'queued') return job
    await new Promise((resolve) => setTimeout(resolve, 900))
  }
  return job
}

/**
 * 从磁盘恢复说话人分离任务（M4，2026-12-30 审查）。
 *
 * 之前 diarize 是唯一没有 load* 的家族：重启后 diarizeJobs 是空的，
 * GET /diarizes 列不出历史，toolbox_job 也只能靠磁盘分支按 id 猜。
 * 判定和 finishDiarize 对齐：有 diarization.json 才算完成，
 * pyannote 的 raw_candidate 仍是 unverified；取消优先于产物。
 */
function loadDiarizes() {
  try {
    const entries = readdirSync(DIARIZE_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        let mtime = 0
        try {
          mtime = statSync(path.join(DIARIZE_ROOT, entry.name)).mtimeMs
        } catch {
          mtime = 0
        }
        return { name: entry.name, mtime }
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, MAX_JOBS())
    for (const entry of entries) {
      if (diarizeJobs.has(entry.name)) continue
      const outDir = path.join(DIARIZE_ROOT, entry.name)
      let meta = {}
      try {
        meta = JSON.parse(readFileSync(path.join(outDir, 'job.json'), 'utf8'))
      } catch {
        meta = {}
      }
      const payload = readDiarizePayload({ outDir })
      let log = []
      try {
        log = readFileSync(path.join(outDir, 'job.log'), 'utf8')
          .split(/\r?\n/).filter(Boolean).slice(-MAX_LOG())
      } catch {
        log = []
      }
      const cancelled = meta.status === 'cancelled'
      const precision = payload
        && payload.resultStatus?.version === 'diarize-v1'
        && payload.resultStatus?.reason === 'raw_candidate'
      let status = 'error'
      let stage = '失败'
      let error = meta.error || '上次运行被中断'
      if (cancelled) {
        status = 'cancelled'
        stage = '已取消'
        error = meta.error || '用户取消'
      } else if (payload) {
        status = precision ? 'done' : 'unverified'
        stage = '已完成'
        error = null
      }
      diarizeJobs.set(entry.name, {
        id: entry.name,
        kind: 'diarize',
        source: meta.source || '',
        outDir,
        status,
        stage,
        createdAt: meta.createdAt || entry.mtime,
        endedAt: meta.endedAt || null,
        error,
        speakerCount: (payload && payload.speakerCount) || meta.speakerCount || 0,
        log,
        child: null,
        logStream: null,
        finalized: true,
        cancelled,
      })
    }
  } catch {
    /* history is best effort */
  }
}

export { diarizeJobs, activeDiarize, publicDiarize, writeDiarizeMeta, appendDiarizeLog, startDiarize, finishDiarize, readDiarizePayload, waitForDiarize, loadDiarizes, resolveDiarizeCount }

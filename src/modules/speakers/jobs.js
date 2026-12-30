/**
 * src/modules/speakers/jobs.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { cfg } from '../../core/config.js'
import { PYTHON, pythonEnv } from '../../core/runtime.js'
import { pickErrorLine, pruneMap, pumpLog } from '../../core/jobs.js'
import { DIARIZE_ROOT, DIARIZE_SCRIPT } from '../../core/paths.js'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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

export { diarizeJobs, activeDiarize, publicDiarize, writeDiarizeMeta, appendDiarizeLog, startDiarize, finishDiarize, readDiarizePayload, waitForDiarize }

/**
 * src/modules/prosody/jobs.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { MAX_JOBS } from '../../core/config.js'
import { PYTHON, changesEnvOverrides, modelEnvOverrides, pythonEnv } from '../../core/runtime.js'
import { assertDownloadHostAllowed } from '../../core/sources.js'
import { pickErrorLine, pruneMap, pumpLog, tailLog } from '../../core/jobs.js'
import { PROSODY_ROOT, PROSODY_SCRIPT } from '../../core/paths.js'
import { clearProsodyResultFiles, prosodyReuseFiles, registerProsodyReuse } from './reuse.js'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'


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
  if (options.forceTranscribe) args.push('--force-transcribe')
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
    if (job.cancelled || job.finalized) return
    job.error = String(error && error.message ? error.message : error)
    finishProsody(job)
  })
  child.on('close', (code) => finishProsody(job, code === null ? 1 : code))
  return job
}

function finishProsody(job, code) {
  // 取消（cancelJob）会先置 cancelled + finalized；这里不能再把状态改回 done/error。
  if (job.finalized || job.cancelled) return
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
      // M2（2026-12-30 审查）：取消是终态，重启后即使产物已经写出来，
      // 也不能把用户取消的任务重新标成 done/error。
      const cancelled = meta.status === 'cancelled'
      prosodies.set(entry.name, {
        id: entry.name,
        kind: 'prosody',
        source: meta.source || '',
        outDir,
        status: cancelled ? 'cancelled' : (summary ? 'done' : 'error'),
        stage: cancelled ? '已取消' : (summary ? '已完成' : '失败'),
        createdAt: meta.createdAt || entry.mtime,
        endedAt: meta.endedAt || null,
        error: cancelled ? (meta.error || '用户取消') : (summary ? null : (meta.error || '上次运行被中断')),
        summary,
        reused: meta.reused === true,
        reuseKey: meta.reused === true ? (meta.reuseKey || null) : null,
        reuseFromJob: meta.reused === true ? (meta.reuseFromJob || null) : null,
        log: [],
        child: null,
        logStream: null,
        finalized: true,
        cancelled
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

async function waitForProsody(job, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (job.status === 'done' || job.status === 'error' || job.status === 'cancelled') return job
    await new Promise((resolve) => setTimeout(resolve, 800))
  }
  return job
}

export { prosodies, activeProsody, publicProsody, writeProsodyMeta, appendProsodyLog, startProsody, finishProsody, loadProsodies, readProsodyCurves, readAnalyzeProsody, waitForProsody }

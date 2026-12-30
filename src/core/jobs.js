/**
 * src/core/jobs.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { SCRIPT, TOOLBOX_HOME, WORK_ROOT } from './paths.js'
import { MAX_JOBS, MAX_LOG, resolveModel } from './config.js'
import { PYTHON, modelEnvOverrides, pythonEnv } from './runtime.js'
import { TOOL_ENTRIES_MAX } from '../contracts/jobs.js'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'


/** @type {Map<string, any>} */
const jobs = new Map()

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
    // 已取消/已收尾的任务不再让日志行改状态（否则 stage 会被日志覆盖回「抽帧」「逐张识别」）。
    if (opts.onLine && !job.cancelled && !job.finalized) {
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
  // 取消（cancelJob）会先置 cancelled + finalized；这里不能再把状态改回 done/error。
  if (job.finalized || job.cancelled) return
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
    if (job.cancelled || job.finalized) return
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
    if (job.status === 'done' || job.status === 'error' || job.status === 'cancelled') return job
    await new Promise((resolve) => setTimeout(resolve, 2000))
  }
  return job
}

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
      // M2（2026-12-30 审查）：取消是用户意图，重启后不能因为「有/没有报告」
      // 被改写成 done/error；stage 也要和内存里的「已取消」一致。
      if (status === 'cancelled' && !meta.error) meta.error = '用户取消'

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
        stage: status === 'done' ? '已完成' : (status === 'cancelled' ? '已取消' : '失败'),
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

export { jobs, stageOf, tailLog, pickErrorLine, pumpLog, appendLog, estimateEta, publicJob, pruneMap, pruneJobs, buildJobResult, writeJobMeta, finalize, startJob, activeJob, readJobReport, waitForJob, finishedToolResult, runningToolResult, loadHistory }

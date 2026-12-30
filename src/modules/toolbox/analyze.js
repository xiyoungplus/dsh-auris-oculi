/**
 * src/modules/toolbox/analyze.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { ANALYZE_ROOT, IMAGE_SCRIPT, PROSODY_SCRIPT, SCRIPT } from '../../core/paths.js'
import { MAX_JOBS, MAX_LOG, resolveModel } from '../../core/config.js'
import { PYTHON, modelEnvOverrides, pythonEnv } from '../../core/runtime.js'
import { assertDownloadHostAllowed } from '../../core/sources.js'
import { pruneMap, pumpLog } from '../../core/jobs.js'
import { MEDIA_EXT } from '../../contracts/media.js'
import { canonicalProsodyOptions, clearProsodyResultFiles, findProsodyReuse, prosodyReuseFiles, registerProsodyReuse } from '../prosody/reuse.js'
import { readLabels, writeLabels } from '../../core/labels.js'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { metricWarningsForSummary } from '../../../lib/metric-guidance.mjs'
import { buildPerceptionSummary } from '../../../lib/perception-summary.mjs'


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
    // B11：等待下载期间任务可能被取消，取消后不要再往下启动任何子进程。
    if (job.cancelled || job.finalized) return job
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
      job.stage = '失败'
      job.error = 'B 站视频下载失败（可能是链接失效、需要登录、或网络问题）'
      job.endedAt = Date.now()
      // M14（2026-12-30 审查）：预下载失败直接 return 之前要统一收尾，
      // 否则 logStream 一直开着、finalized 还是 false，后续回调还能改状态。
      job.finalized = true
      if (job.logStream) {
        try {
          job.logStream.end()
        } catch {
          /* closed */
        }
        job.logStream = null
      }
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
      if (job.cancelled || job.finalized) return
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
    // B11：查找复用索引是异步的；期间被取消就不要再启动音频/视频子进程。
    if (job.cancelled || job.finalized) return job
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
      if (audioOptions.soundEventQuery) audioArgs.push('--sound-event-query', JSON.stringify(audioOptions.soundEventQuery))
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
        if (job.cancelled || job.finalized) return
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
      if (job.cancelled || job.finalized) return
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
  // 取消（cancelJob）会先置 cancelled + finalized；这里不能再把状态改回 done/error。
  if (job.finalized || job.cancelled) return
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
    if (job.status === 'done' || job.status === 'error' || job.status === 'cancelled') return job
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
    note: job.status === 'done'
      ? null
      : (job.status === 'cancelled' ? '任务已被用户取消' : '分析仍在运行；用 toolbox_job({ id }) 查询。'),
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
        // M3（2026-12-30 审查）：图片任务的产物是 image/image.json，
        // 和 checkAnalyzeDone 的判定保持一致，否则重启后图片任务全被标成失败。
        || existsSync(path.join(outDir, 'image', 'image.json'))
      // M2（2026-12-30 审查）：取消是终态，取消前已经有产物也不能标 done。
      const cancelled = meta.status === 'cancelled'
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
        status: cancelled ? 'cancelled' : (ok ? 'done' : 'error'),
        stage: cancelled ? '已取消' : (ok ? '已完成' : '失败'),
        createdAt: meta.createdAt || entry.mtime,
        endedAt: meta.endedAt || null,
        error: cancelled ? (meta.error || '用户取消') : (ok ? null : (meta.error || '上次运行被中断')),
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
        cancelled,
      })
    }
  } catch {
    /* history is best effort */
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

export { analyzeJobs, activeAnalyze, publicAnalyze, writeAnalyzeMeta, appendAnalyzeLog, startAnalyze, checkAnalyzeDone, readAnalyzeAudio, readAnalyzeVideoReport, readAnalyzeImage, readAnalyzeLiveness, readAnalyzeSheets, readAnalyzeSheetTexts, waitForAnalyze, analyzeToolResult, extractSubtitles, buildVideoCoverage, buildCrossCheck, loadAnalyzes, appendBatchLog, importBatchLabels, appendClusterLog, appendBenchLog }

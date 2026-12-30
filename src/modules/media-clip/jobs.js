/**
 * src/modules/media-clip/jobs.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { MAX_JOBS } from '../../core/config.js'
import { FFMPEG, YTDLP, runProcess } from '../../core/runtime.js'
import { assertDownloadHostAllowed } from '../../core/sources.js'
import { pruneMap, pumpLog } from '../../core/jobs.js'
import { CLIP_ROOT } from '../../core/paths.js'
import { MAX_CLIP_SECONDS, MEDIA_EXT } from '../../contracts/media.js'
import { formatClock, probeMedia, safeFileName } from '../../core/media.js'
import { startProsody } from '../prosody/jobs.js'
import { randomUUID } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'


/** @type {Map<string, any>} */
const clips = new Map()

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
    // B11：任务已被取消时，runClipJob 里被杀掉的子进程会抛错；不能把「用户取消」覆盖成别的错误。
    if (clip.cancelled || clip.finalized) return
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
    if (clip.cancelled || clip.finalized) return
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
  if (clip.cancelled || clip.finalized) return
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
  if (clip.cancelled || clip.finalized) return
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
  // 取消（cancelJob）会先置 cancelled + finalized；这里不能再把状态改回 done/error。
  if (clip.finalized || clip.cancelled) return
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
      // M2（2026-12-30 审查）：取消优先于「有没有产物」。
      const cancelled = meta.status === 'cancelled'
      clips.set(entry.name, {
        id: entry.name,
        kind: 'clip',
        source: meta.source || '',
        sourceKind: meta.sourceKind || 'local',
        start: meta.start || 0,
        duration: meta.duration || 0,
        mode: meta.mode || 'precise',
        outDir,
        status: cancelled ? 'cancelled' : (ok ? 'done' : 'error'),
        stage: cancelled ? '已取消' : (ok ? '已完成' : '失败'),
        createdAt: meta.createdAt || entry.mtime,
        endedAt: meta.endedAt || null,
        error: cancelled ? (meta.error || '用户取消') : (ok ? null : (meta.error || '上次运行被中断')),
        outputPath: ok ? outputPath : null,
        outputName: meta.outputName || (outputPath ? path.basename(outputPath) : null),
        outputBytes: meta.outputBytes || 0,
        media: meta.media || null,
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

async function waitForClip(clip, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (clip.status === 'done' || clip.status === 'error' || clip.status === 'cancelled') return clip
    await new Promise((resolve) => setTimeout(resolve, 700))
  }
  return clip
}

export { clips, appendClipLog, publicClip, writeClipMeta, activeClip, startClip, runClipJob, finishClip, loadClips, waitForClip }

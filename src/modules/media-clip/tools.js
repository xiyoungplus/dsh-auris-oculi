/**
 * src/modules/media-clip/tools.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { MAX_CLIP_SECONDS } from '../../contracts/media.js'
import { normalizeSource } from '../../core/sources.js'
import { formatClock, parseSeconds, probeDurationSync } from '../../core/media.js'
import { activeClip, startClip, waitForClip } from './jobs.js'
import { existsSync } from 'node:fs'
import path from 'node:path'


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

export { clipToolResult, mediaClipTool, prepareClipRequest }

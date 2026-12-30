/**
 * src/host/routes/media-clip.js
 *
 * HTTP 路由（原 apply() 内注册，路径契约见 src/contracts/routes.js）。
 */
import { ROUTES } from '../../contracts/routes.js'
import { BadRequestError, contentTypeOK, originOK, readBody, sendJson } from '../../core/http.js'
import { activeClip, appendClipLog, clips, publicClip, startClip } from '../../modules/media-clip/jobs.js'
import { prepareClipRequest } from '../../modules/media-clip/tools.js'
import { cancelJob } from '../../modules/toolbox/job-kinds.js'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

/** 注册本组路由。register(routePath, handler, label) 由装配层注入。 */
export function registerMediaClipRoutes(register) {
  register(ROUTES.clip, async (req, res) => {
    if (req.method === 'POST') {
      if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
      if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
      try {
        const body = await readBody(req)
        const prepared = prepareClipRequest(body)
        if (prepared.error) return sendJson(res, 400, { error: prepared.error })
        // M8（2026-12-30 审查）：HTTP 入口补并发守卫，和 media_clip 工具一致。
        // 之前页面可以连点提交多个截取任务，工具侧却拒绝——两边行为不一致。
        const running = activeClip()
        if (running) return sendJson(res, 409, { error: '已有截取任务在运行，请等它结束', clipId: running.id })
        const clip = startClip(prepared.options)
        return sendJson(res, 200, { clipId: clip.id })
      } catch (error) {
        const status = error instanceof BadRequestError ? 400 : 500
        return sendJson(res, status, { error: String(error && error.message ? error.message : error) })
      }
    }
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const clip = clips.get(url.searchParams.get('id') || '')
    if (!clip) return sendJson(res, 404, { error: 'clip not found' })
    sendJson(res, 200, publicClip(clip))
  })

  register(ROUTES.clips, async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const list = [...clips.values()].map(publicClip).sort((a, b) => b.createdAt - a.createdAt)
    sendJson(res, 200, { clips: list })
  })

  register(ROUTES.clipCancel, async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
    try {
      const body = await readBody(req)
      const clip = clips.get(body.id || '')
      if (!clip) return sendJson(res, 404, { error: 'clip not found' })
      if (clip.status !== 'running' && clip.status !== 'queued') {
        return sendJson(res, 400, { error: '这个任务已经结束' })
      }
      // M1（2026-12-30 审查）：复用 cancelJob，统一 cancelled/finalized/status 与 meta 写入。
      appendClipLog(clip, '[clip] 用户取消任务')
      const outcome = cancelJob({ kind: 'clip', job: clip, source: 'memory' })
      if (!outcome.ok) return sendJson(res, 400, { error: outcome.error })
      sendJson(res, 200, {
        ok: true,
        cancelled: true,
        kind: 'clip',
        id: clip.id,
        status: 'cancelled',
        stage: '已取消',
      })
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })

  register(ROUTES.clipFile, async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const clip = clips.get(url.searchParams.get('id') || '')
    if (!clip) return sendJson(res, 404, { error: 'clip not found' })
    if (!clip.outputPath || !existsSync(clip.outputPath)) return sendJson(res, 404, { error: 'file not found' })
    const name = clip.outputName || path.basename(clip.outputPath)
    const type = path.extname(name).toLowerCase() === '.mp3' ? 'audio/mpeg' : 'video/mp4'
    try {
      const bytes = readFileSync(clip.outputPath)
      res.writeHead(200, {
        'content-type': type,
        'content-length': String(bytes.length),
        'content-disposition': 'attachment; filename="' + name.replace(/"/g, '') + '"',
        'cache-control': 'no-store'
      })
      res.end(bytes)
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })

  register(ROUTES.clipPreview, async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const clip = clips.get(url.searchParams.get('id') || '')
    if (!clip) return sendJson(res, 404, { error: 'clip not found' })
    if (!clip.outputPath || !existsSync(clip.outputPath)) return sendJson(res, 404, { error: 'file not found' })
    try {
      const bytes = readFileSync(clip.outputPath)
      const type = path.extname(clip.outputPath).toLowerCase() === '.mp3' ? 'audio/mpeg' : 'video/mp4'
      res.writeHead(200, {
        'content-type': type,
        'content-length': String(bytes.length),
        'accept-ranges': 'none',
        'cache-control': 'no-store'
      })
      res.end(bytes)
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })
}

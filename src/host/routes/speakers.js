/**
 * src/host/routes/speakers.js
 *
 * HTTP 路由（原 apply() 内注册，路径契约见 src/contracts/routes.js）。
 */
import { ROUTES } from '../../contracts/routes.js'
import { PYTHON, runProcess } from '../../core/runtime.js'
import { BadRequestError, contentTypeOK, originOK, readBody, sendJson } from '../../core/http.js'
import { normalizeSource, assertDownloadHostAllowed } from '../../core/sources.js'
import { COMPARE_SCRIPT } from '../../core/paths.js'
import { activeDiarize, diarizeJobs, publicDiarize, readDiarizePayload, startDiarize } from '../../modules/speakers/jobs.js'
import { publicDiarizeResult } from '../../modules/speakers/render.js'
import { existsSync } from 'node:fs'
import path from 'node:path'

/** 注册本组路由。register(routePath, handler, label) 由装配层注入。 */
export function registerSpeakersRoutes(register) {
  /**
   * 页面用的声纹比对入口。逻辑和 speaker_compare 工具同一份 python，
   * 只是走 HTTP 而不是工具调用——页面没法调工具。
   */

  register(ROUTES.speakerCompare, async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
    try {
      const body = await readBody(req)
      const allowDirect = body && body.allowDirectUrl === true
      const resolveOne = (raw) => {
        const text = String(raw || '').trim()
        // 下载白名单：a/b/extra 都可能走 yt-dlp，非 B 站直链默认拒绝。
        try {
          assertDownloadHostAllowed(text, allowDirect)
        } catch (error) {
          throw new BadRequestError(String(error && error.message ? error.message : error))
        }
        const parsed = normalizeSource(text)
        if (!parsed) throw new BadRequestError('无法识别的来源：' + raw)
        if (parsed.kind === 'local' && !existsSync(parsed.path)) {
          throw new BadRequestError('找不到文件 ' + parsed.path)
        }
        return parsed.kind === 'local' ? parsed.path : parsed.url
      }
      const a = resolveOne(body.a)
      const b = resolveOne(body.b)
      const cmdArgs = [COMPARE_SCRIPT, a, b, '--json-only']
      const extras = Array.isArray(body.extra) ? body.extra : []
      for (const x of extras) {
        if (x && String(x).trim()) cmdArgs.push('--extra', resolveOne(x))
      }
      if (Number.isFinite(Number(body.start)) && body.start) {
        cmdArgs.push('--start', String(Number(body.start)))
      }
      if (Number.isFinite(Number(body.duration)) && body.duration) {
        cmdArgs.push('--duration', String(Number(body.duration)))
      }
      const r = await runProcess(PYTHON, cmdArgs, () => {}, {})
      const text = String(r.tail || '').trim()
      const lastLine = text.split(/\r?\n/).filter((l) => l.trim().startsWith('{')).pop()
      if (!lastLine) {
        return sendJson(res, 500, {
          ok: false,
          error: '没拿到结果（退出码 ' + r.code + '）' + (text ? '：' + text.slice(-300) : '')
        })
      }
      let payload
      try {
        payload = JSON.parse(lastLine)
      } catch {
        return sendJson(res, 500, { ok: false, error: '输出不是 JSON' })
      }
      return sendJson(res, payload.ok ? 200 : 500, payload)
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { ok: false, error: String(error && error.message ? error.message : error) })
    }
  })

  register(ROUTES.diarize, async (req, res) => {
    if (req.method === 'POST') {
      if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
      if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
      try {
        const body = await readBody(req)
        const raw = String(body.source || '').trim().replace(/^"(.*)"$/, '$1').trim()
        if (!raw) return sendJson(res, 400, { error: '请填写音频路径或链接' })
        // 下载白名单：非 B 站直链默认拒绝。
        try {
          assertDownloadHostAllowed(raw, body && body.allowDirectUrl === true)
        } catch (error) {
          throw new BadRequestError(String(error && error.message ? error.message : error))
        }
        const parsed = normalizeSource(raw)
        if (!parsed) return sendJson(res, 400, { error: '无法识别的来源：' + raw })
        if (parsed.kind === 'local' && !existsSync(parsed.path)) {
          return sendJson(res, 400, { error: '找不到文件：' + parsed.path })
        }
        const running = activeDiarize()
        if (running) return sendJson(res, 409, { error: '已有分离在跑', diarizeId: running.id })
        const job = startDiarize(parsed.kind === 'local' ? parsed.path : parsed.url, {
          window: body.window,
          backend: body.backend,
          speakers: body.speakers,
          minSpeakers: body.minSpeakers,
          maxSpeakers: body.maxSpeakers,
        })
        return sendJson(res, 200, { diarizeId: job.id })
      } catch (error) {
        const status = error instanceof BadRequestError ? 400 : 500
        return sendJson(res, status, { error: String(error && error.message ? error.message : error) })
      }
    }
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const job = diarizeJobs.get(url.searchParams.get('id') || '')
    if (!job) return sendJson(res, 404, { error: 'diarize not found' })
    sendJson(res, 200, publicDiarize(job))
  })

  register(ROUTES.diarizes, async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
  const list = [...diarizeJobs.values()].map(publicDiarize).sort((a, b) => b.createdAt - a.createdAt)
    sendJson(res, 200, { diarizes: list })
  })

  register(ROUTES.diarizeResult, async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const job = diarizeJobs.get(url.searchParams.get('id') || '')
    if (!job) return sendJson(res, 404, { error: 'diarize not found' })
    const payload = readDiarizePayload(job)
    if (!payload) return sendJson(res, 404, { error: '还没有结果' })
    sendJson(res, 200, publicDiarizeResult(payload))
  })
}

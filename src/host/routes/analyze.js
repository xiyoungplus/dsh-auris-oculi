/**
 * src/host/routes/analyze.js
 *
 * HTTP 路由（原 apply() 内注册，路径契约见 src/contracts/routes.js）。
 */
import { ROUTES } from '../../contracts/routes.js'
import { BadRequestError, contentTypeOK, originOK, readBody, sendJson } from '../../core/http.js'
import { activeAnalyze, analyzeJobs, analyzeToolResult, publicAnalyze, startAnalyze } from '../../modules/toolbox/analyze.js'
import { normalizeSource } from '../../core/sources.js'
import { existsSync } from 'node:fs'
import path from 'node:path'

/** 注册本组路由。register(routePath, handler, label) 由装配层注入。 */
export function registerAnalyzeRoutes(register) {
  register(ROUTES.analyze, async (req, res) => {
    if (req.method === 'POST') {
      if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
      if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
      try {
        const body = await readBody(req)
        const raw = String(body.source || '').trim().replace(/^"(.*)"$/, '$1').trim()
        if (!raw) return sendJson(res, 400, { error: '请填写视频/音频文件路径' })
        const parsed = normalizeSource(raw)
        if (!parsed) return sendJson(res, 400, { error: '无法识别的来源：' + raw })
        if (parsed.kind === 'local' && !existsSync(parsed.path)) {
          return sendJson(res, 400, { error: '找不到文件：' + parsed.path })
        }
        const running = activeAnalyze()
        if (running) return sendJson(res, 409, { error: '已有分析在跑', analyzeId: running.id })
        const only = String(body.only || 'both')
        // 2026-12-02：B 站链接要走预下载分支（和工具箱里的
        // toolbox_analyze 一致）。之前这里没传 biliSource，
        // 网页端提交 B 站链接永远进不了 startAnalyze 的下载路径。
        const isBili = parsed.kind === 'url' && /bilibili\.com|b23\.tv/i.test(parsed.url)
        // 2026-12-02：必须 await。startAnalyze 是 async，不等待的话
        // job 是 Promise，job.id 是 undefined，页面拿到 { analyzeId: undefined }
        // 之后轮询 /analyze?id=undefined，表现为 404。
        // 代价：B 站链接会等预下载完才返回 HTTP（几十秒），可接受。
        const job = await startAnalyze(parsed.kind === 'local' ? parsed.path : parsed.url, {
          biliSource: isBili ? parsed.url : null,
          video: only !== 'audio',
          audio: only !== 'video',
          model: body.model,
          summary: body.summary,
          start: body.start,
          end: body.end,
          duration: body.duration,
          maxSheets: body.maxSheets,
          concurrency: body.concurrency,
          reuse: body.reuse !== false,
        })
        return sendJson(res, 200, { analyzeId: job.id })
      } catch (error) {
        const status = error instanceof BadRequestError ? 400 : 500
        return sendJson(res, status, { error: String(error && error.message ? error.message : error) })
      }
    }
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const job = analyzeJobs.get(url.searchParams.get('id') || '')
    if (!job) return sendJson(res, 404, { error: 'analyze not found' })
    sendJson(res, 200, publicAnalyze(job))
  })

  register(ROUTES.analyzeResult, async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const job = analyzeJobs.get(url.searchParams.get('id') || '')
    if (!job) return sendJson(res, 404, { error: 'analyze not found' })
    sendJson(res, 200, analyzeToolResult(job))
  })

  register(ROUTES.analyzes, async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const list = [...analyzeJobs.values()].map(publicAnalyze).sort((a, b) => b.createdAt - a.createdAt)
    sendJson(res, 200, { analyzes: list })
  })
}

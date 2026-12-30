/**
 * src/host/routes/jobs.js
 *
 * HTTP 路由（原 apply() 内注册，路径契约见 src/contracts/routes.js）。
 */
import { ROUTES } from '../../contracts/routes.js'
import { appendLog, jobs, publicJob, readJobReport } from '../../core/jobs.js'
import { BadRequestError, contentTypeOK, originOK, readBody, sendJson } from '../../core/http.js'
import { analyzeJobs } from '../../modules/toolbox/analyze.js'
import { cancelJob } from '../../modules/toolbox/job-kinds.js'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

/** 注册本组路由。register(routePath, handler, label) 由装配层注入。 */
export function registerJobsRoutes(register) {
  register(ROUTES.cancel, async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
    try {
      const body = await readBody(req)
      const job = jobs.get(body.id || '')
      if (!job) return sendJson(res, 404, { error: 'job not found' })
      if (job.status !== 'running' && job.status !== 'queued') {
        return sendJson(res, 400, { error: '这个任务已经结束' })
      }
      // M1（2026-12-30 审查）：和 toolbox_job 的 cancel 共用 cancelJob。
      // 以前这里只把 error 写成「已取消」、杀掉子进程，但 finalize 仍会把
      // 状态判成 error（有 report.md 时甚至是 done）；现在统一钉 cancelled。
      appendLog(job, '[toolbox] 用户取消任务')
      const outcome = cancelJob({ kind: 'video', job, source: 'memory' })
      if (!outcome.ok) return sendJson(res, 400, { error: outcome.error })
      sendJson(res, 200, {
        ok: true,
        cancelled: true,
        kind: 'video',
        id: job.id,
        status: 'cancelled',
        stage: '已取消',
      })
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })

  register(ROUTES.job, async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const job = jobs.get(url.searchParams.get('id') || '')
    if (!job) return sendJson(res, 404, { error: 'job not found' })
    sendJson(res, 200, publicJob(job))
  })

  register(ROUTES.jobs, async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const list = [...jobs.values()].map(publicJob).sort((a, b) => b.createdAt - a.createdAt)
    sendJson(res, 200, { jobs: list })
  })

  register(ROUTES.report, async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const job = jobs.get(url.searchParams.get('id') || '')
    if (!job) return sendJson(res, 404, { error: 'job not found' })
    try {
      sendJson(res, 200, readJobReport(job))
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })

  register(ROUTES.sheet, async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const id = url.searchParams.get('id') || ''
    const file = url.searchParams.get('file') || ''
    if (!/^sheet_\d+\.jpg$/.test(file)) return sendJson(res, 400, { error: 'bad file name' })
    // 2026-12-02 修复：以前只查旧任务表 jobs，toolbox_analyze 的任务
    // 存在 analyzeJobs 里、拼图在 video/sheets/ 下——所以访问通道对
    // 视频分析一直是 404。现在两个表、两个目录都认。
    const candidates = []
    const legacy = jobs.get(id)
    if (legacy) candidates.push(path.join(legacy.outDir, 'sheets', file))
    const analyze = analyzeJobs.get(id)
    if (analyze) candidates.push(path.join(analyze.outDir, 'video', 'sheets', file))
    const sheetPath = (candidates.find((p) => existsSync(p))) || null
    if (!sheetPath) return sendJson(res, 404, { error: 'sheet not found (job 不存在或该拼图已被清理)' })
    try {
      const bytes = readFileSync(sheetPath)
      res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store' })
      res.end(bytes)
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })

  register(ROUTES.file, async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const job = jobs.get(url.searchParams.get('id') || '')
    const file = url.searchParams.get('name') || ''
    if (!job) return sendJson(res, 404, { error: 'job not found' })
    if (file !== 'report.md' && file !== 'summary.md') return sendJson(res, 400, { error: 'bad file name' })
    const filePath = path.join(job.outDir, file)
    if (!existsSync(filePath)) return sendJson(res, 404, { error: 'file not found' })
    try {
      const text = readFileSync(filePath, 'utf8')
      res.writeHead(200, {
        'content-type': 'text/markdown; charset=utf-8',
        'content-disposition': 'attachment; filename="' + file + '"',
        'cache-control': 'no-store'
      })
      res.end(text)
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })
}

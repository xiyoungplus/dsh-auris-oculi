/**
 * src/host/routes/prosody.js
 *
 * HTTP 路由（原 apply() 内注册，路径契约见 src/contracts/routes.js）。
 */
import { ROUTES } from '../../contracts/routes.js'
import { BadRequestError, contentTypeOK, originOK, readBody, sendJson } from '../../core/http.js'
import { normalizeSource } from '../../core/sources.js'
import { startProsodyWithReuse } from '../../modules/prosody/reuse.js'
import { activeProsody, prosodies, publicProsody, readProsodyCurves } from '../../modules/prosody/jobs.js'
import { cancelJob } from '../../modules/toolbox/job-kinds.js'
import { readAnchorUsed, readAnchorsWithUsed, resolveAnchorTarget, writeAnchorUsed } from '../../modules/prosody/anchors.js'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

/** 注册本组路由。register(routePath, handler, label) 由装配层注入。 */
export function registerProsodyRoutes(register) {
  register(ROUTES.prosody, async (req, res) => {
    if (req.method === 'POST') {
      if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
      if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
      try {
        const body = await readBody(req)
        const raw = String(body.source || '').trim().replace(/^"(.*)"$/, '$1').trim()
        if (!raw) return sendJson(res, 400, { error: '请填写本地文件路径、直链或 B 站链接' })
        const parsed = normalizeSource(raw)
        if (!parsed) return sendJson(res, 400, { error: '无法识别的来源：' + raw })
        if (parsed.kind === 'local' && !existsSync(parsed.path)) {
          return sendJson(res, 400, { error: '找不到本地文件：' + parsed.path })
        }
        const running = activeProsody()
        if (running) return sendJson(res, 409, { error: '已有分析在跑，请等它结束', prosodyId: running.id })
        const job = await startProsodyWithReuse(parsed.kind === 'local' ? parsed.path : parsed.url, {
          start: body.start,
          duration: body.duration,
          reuse: body.reuse !== false
        })
        return sendJson(res, 200, { prosodyId: job.id })
      } catch (error) {
        const status = error instanceof BadRequestError ? 400 : 500
        return sendJson(res, status, { error: String(error && error.message ? error.message : error) })
      }
    }
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const job = prosodies.get(url.searchParams.get('id') || '')
    if (!job) return sendJson(res, 404, { error: 'prosody not found' })
    sendJson(res, 200, publicProsody(job))
  })

  register(ROUTES.prosodies, async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const list = [...prosodies.values()].map(publicProsody).sort((a, b) => b.createdAt - a.createdAt)
    sendJson(res, 200, { prosodies: list })
  })

  register(ROUTES.prosodyCurves, async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const job = prosodies.get(url.searchParams.get('id') || '')
    if (!job) return sendJson(res, 404, { error: 'prosody not found' })
    const data = readProsodyCurves(job)
    if (!data) return sendJson(res, 404, { error: '还没有分析结果' })
    sendJson(res, 200, data)
  })

  register(ROUTES.prosodyCancel, async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
    try {
      const body = await readBody(req)
      const job = prosodies.get(body.id || '')
      if (!job) return sendJson(res, 404, { error: 'prosody not found' })
      if (job.status !== 'running' && job.status !== 'queued') return sendJson(res, 400, { error: '已经结束' })
      // M1（2026-12-30 审查）：和 toolbox_job 的 cancel 走同一条路径。
      // 以前这里只置 error 再调 finishProsody，而 finishProsody 看的是有没有
      // prosody.json：产物已经写出来的话会把状态判成 done，客户端还在等取消。
      // cancelJob 统一钉 cancelled/finalized/status、杀子进程、结束日志流并写 meta。
      const outcome = cancelJob({ kind: 'prosody', job, source: 'memory' })
      if (!outcome.ok) return sendJson(res, 400, { error: outcome.error })
      sendJson(res, 200, {
        ok: true,
        cancelled: true,
        kind: 'prosody',
        id: job.id,
        status: 'cancelled',
        stage: '已取消',
      })
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })

  register(ROUTES.prosodyAudio, async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url || '/', 'http://localhost')
    const job = prosodies.get(url.searchParams.get('id') || '')
    if (!job) return sendJson(res, 404, { error: 'prosody not found' })
    const file = path.join(job.outDir, 'decoded.wav')
    if (!existsSync(file)) return sendJson(res, 404, { error: 'audio not ready' })
    try {
      const bytes = readFileSync(file)
      res.writeHead(200, {
        'content-type': 'audio/wav',
        'content-length': String(bytes.length),
        'cache-control': 'no-store'
      })
      res.end(bytes)
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })

  // -------------------------------------------------------------------------
  // used_flag 回填路由（2026-12-05，《坚耳方案》4.1 E2）
  //
  // 两条路由分工：
  //   POST /anchors-use  生成之后，把「这次用上了哪几个单元」记下来
  //   GET  /anchors      读回锚点表，把 used_flag 按记录覆盖上去
  //
  // 为什么回填要走 POST 而不是让 prosody.py 在跑的时候自己猜：
  //   「用没用上」只有生成这一侧知道；python 侧在生成开始前就结束了，
  //   让它填只能是猜（见 3.2「不把锚点变成事后解释」）。
  // -------------------------------------------------------------------------


  register(ROUTES.anchorsUse, async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
    try {
      const body = await readBody(req)
      const target = resolveAnchorTarget({
        prosodyId: body.prosodyId || body.id,
        source: body.source,
        prosodyPath: body.prosodyPath,
      })
      if (target.error) return sendJson(res, 404, { error: target.error })
      const job = target.job

      const raw = body.unit_ids
      if (!Array.isArray(raw)) {
        return sendJson(res, 400, { error: 'unit_ids 必须是数组，例如 ["u1","u3"]' })
      }
      // 去重 + 去重空格。传 [] 是合法请求（表示「这次一个也没用上」，
      // 但仍然是明示判定），不该被当成错误。
      const wanted = []
      for (const item of raw) {
        const id = String(item === null || item === undefined ? '' : item).trim()
        if (!id) return sendJson(res, 400, { error: 'unit_ids 里有空值' })
        if (!wanted.includes(id)) wanted.push(id)
      }

      const table = readAnchorsWithUsed(job)
      if (table.error) return sendJson(res, 404, { error: table.error })
      const known = new Set(table.anchors.map((a) => String(a && a.unit_id)))
      // 不存在的 unit_id 必须报出来，而且**一条都不写**。
      // 部分写入会让「哪些标上了、哪些没标」变成一件说不清的事，
      // 回填本来就是用来核对的账，账不能写一半。
      const unknown = wanted.filter((id) => !known.has(id))
      if (unknown.length) {
        return sendJson(res, 400, {
          error: '这些 unit_id 不在本次分析的锚点表里：' + unknown.join(', ')
            + '（本次共 ' + known.size + ' 个单元）',
          unknown,
          total: known.size,
        })
      }

      // 累加而不是覆盖：分两次回填（先 u1，后 u3）应当都算数。
      // 覆盖式写入会让后一次把前一次抹掉，账就少了一半。
      const used = readAnchorUsed(job.id)
      for (const id of wanted) used[id] = true
      writeAnchorUsed(job.id, used)

      sendJson(res, 200, {
        ok: true,
        prosodyId: job.id,
        // marked = 这次请求里被标上的单元数（已存在的也算，因为结果就是它们被标上了）
        marked: wanted.length,
        total: known.size,
        unit_ids: wanted,
        usedTotal: Object.keys(used).length,
      })
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })

  register(ROUTES.anchors, async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    try {
      const url = new URL(req.url || '/', 'http://localhost')
      const target = resolveAnchorTarget({
        prosodyId: url.searchParams.get('id') || url.searchParams.get('prosodyId') || '',
        source: url.searchParams.get('source') || '',
        prosodyPath: url.searchParams.get('prosodyPath') || '',
      })
      if (target.error) return sendJson(res, 404, { error: target.error })
      const table = readAnchorsWithUsed(target.job)
      if (table.error) return sendJson(res, 404, { error: table.error })
      sendJson(res, 200, {
        ok: true,
        prosodyId: table.job.id,
        source: table.job.source || null,
        updatedAt: table.updatedAt,
        total: table.total,
        marked: table.marked,
        // 未判定的数量单独给出：调用方据此知道「这张表核了多少」，
        // 而不是把 null 一律读懂成「没用上」。
        unjudged: table.unjudged,
        anchors: table.anchors,
      })
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })
}

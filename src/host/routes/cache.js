/**
 * src/host/routes/cache.js
 *
 * HTTP 路由（原 apply() 内注册，路径契约见 src/contracts/routes.js）。
 */
import { ROUTES } from '../../contracts/routes.js'
import { BadRequestError, contentTypeOK, originOK, readBody, sendJson } from '../../core/http.js'
import { cacheStats, cleanAll, cleanKind } from '../../modules/maintenance/cache.js'

/** 注册本组路由。register(routePath, handler, label) 由装配层注入。 */
export function registerCacheRoutes(register) {
  register(ROUTES.cache, async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    try {
      sendJson(res, 200, { ok: true, stats: cacheStats() })
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })

  register(ROUTES.cacheClean, async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
    try {
      const body = await readBody(req)
      const options = {
        all: body.all === true,
        includeOutputs: body.includeOutputs === true,
        maxAgeDays: Number(body.maxAgeDays) || 0
      }
      const kind = String(body.kind || 'all')
      const result = kind === 'all' ? cleanAll(options) : cleanKind(kind, options)
      sendJson(res, 200, result)
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })
}

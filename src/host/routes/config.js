/**
 * src/host/routes/config.js
 *
 * HTTP 路由（原 apply() 内注册，路径契约见 src/contracts/routes.js）。
 */
import { ROUTES } from '../../contracts/routes.js'
import { maskSecretConfig, resetConfigCache } from '../../core/config.js'
import { getDshLlm } from '../../core/models.js'
import { CONFIG_PATH, PROBE_SHEET, TOOLBOX_HOME } from '../../core/paths.js'
import { cachedDshModels, dshLlmAvailable, dshProviderId, loadProbeCache, probeFingerprint, probeModel, resolveReasoningEffort, saveProbeCache } from '../../core/models.js'
import { BUILTIN_DEFAULTS, PRESETS } from '../../contracts/config-schema.js'
import { cfg, findPresetShadowed, getConfig, readConfigFile, saveConfig } from '../../core/config.js'
import { PYTHON, pythonEnv } from '../../core/runtime.js'
import { BadRequestError, contentTypeOK, originOK, readBody, sendJson } from '../../core/http.js'
import { spawnSync } from 'node:child_process'
import { existsSync, unlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

/** 注册本组路由。register(routePath, handler, label) 由装配层注入。 */
export function registerConfigRoutes(register) {
  // 扫描模型后端有哪些可用模型。给配置界面做下拉框用。
  register(ROUTES.models, async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    try {
      const script = fileURLToPath(new URL('../../../lib/list_models.py', import.meta.url))
      if (!existsSync(script)) {
        return sendJson(res, 500, { error: 'list_models.py 不存在' })
      }
      const run = () => {
        const out = spawnSync(PYTHON, [script], {
          cwd: TOOLBOX_HOME,
          env: pythonEnv(),
          timeout: 20000,
          windowsHide: true,
          encoding: 'utf8',
        })
        if (out.error) return { ok: false, models: [], error: String(out.error.message || out.error) }
        const stdout = String(out.stdout || '').trim()
        if (!stdout) {
          return { ok: false, models: [], error: '扫描没有输出' + (out.stderr ? '：' + String(out.stderr).slice(0, 300) : '') }
        }
        try {
          return JSON.parse(stdout.split('\n').pop())
        } catch {
          return { ok: false, models: [], error: '返回不是 JSON：' + stdout.slice(0, 200) }
        }
      }
      const result = run()
      return sendJson(res, 200, result)
    } catch (error) {
      sendJson(res, 500, { ok: false, models: [], error: String(error && error.message ? error.message : error) })
    }
  })

  register(ROUTES.config, async (req, res) => {
    if (req.method === 'GET') {
      const current = getConfig(true)
      const file = readConfigFile()
      return sendJson(res, 200, {
        // 敏感字段掩码：apiKey 只回「是否已设置」，不回显明文
        config: maskSecretConfig(current),
        // 只回用户显式设过的值，别把默认值全吐出来
        userOverrides: maskSecretConfig(file.data || {}),
        configPath: CONFIG_PATH,
        configExists: file.exists,
        configError: file.error || null,
        presets: Object.keys(PRESETS).map((k) => ({
          key: k,
          label: PRESETS[k].label,
          note: PRESETS[k].note,
        })),
      })
    }
    if (req.method === 'POST') {
      if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
      if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
      try {
        const body = await readBody(req)
        if (body.reset) {
          // 重置：删掉配置文件
          try {
            if (existsSync(CONFIG_PATH)) unlinkSync(CONFIG_PATH)
          } catch (err) {
            return sendJson(res, 500, { error: '删除配置失败：' + String(err && err.message ? err.message : err) })
          }
          resetConfigCache()
          return sendJson(res, 200, { ok: true, reset: true, config: maskSecretConfig(getConfig(true)) })
        }
        if (body.preset !== undefined) {
          const name = body.preset === null ? null : String(body.preset)
          if (name && !PRESETS[name]) {
            return sendJson(res, 400, { error: '没有这个预设：' + name + '（可选：' + Object.keys(PRESETS).join(' / ') + '）' })
          }
          saveConfig({ preset: name })
          const fileAfter = readConfigFile()
          const shadowed = name ? findPresetShadowed(name, fileAfter.data || {}) : []
          return sendJson(res, 200, {
            ok: true,
            config: maskSecretConfig(getConfig(true)),
            shadowed,
            note: shadowed.length
              ? '预设已应用，但这 ' + shadowed.length + ' 项被你之前的手动设置覆盖了：'
                + shadowed.map((s) => s.path + '=' + s.userValue).join(', ')
                + '。想让预设完全生效，先重置或把这些项改回预设值。'
              : null,
          })
        }
        if (body.patch && typeof body.patch === 'object') {
          // 校验分组 **和字段**：只查分组的话，写错字段名（maxSheet 少个 s）会
          // 顺利写进文件、返回 200、然后无声失效——正是这段注释想防的事。
          for (const [group, values] of Object.entries(body.patch)) {
            const defaults = BUILTIN_DEFAULTS[group]
            if (!defaults) {
              return sendJson(res, 400, { error: '未知配置分组：' + group + '（可选：' + Object.keys(BUILTIN_DEFAULTS).join(' / ') + '）' })
            }
            if (!values || typeof values !== 'object' || Array.isArray(values)) {
              return sendJson(res, 400, { error: '配置分组 ' + group + ' 的值必须是对象' })
            }
            const knownFields = Object.keys(defaults)
            for (const field of Object.keys(values)) {
              if (!knownFields.includes(field)) {
                return sendJson(res, 400, {
                  error: '未知配置项：' + group + '.' + field + '（' + group + ' 可用：' + knownFields.join(' / ') + '）'
                })
              }
            }
          }
          saveConfig(body.patch)
          return sendJson(res, 200, { ok: true, config: maskSecretConfig(getConfig(true)) })
        }
        return sendJson(res, 400, { error: '需要 patch / preset / reset 之一' })
      } catch (error) {
        const status = error instanceof BadRequestError ? 400 : 500
        return sendJson(res, status, { error: String(error && error.message ? error.message : error) })
      }
    }
    sendJson(res, 405, { error: 'method not allowed' })
  })

  /**
   * 临时实验路由（2026-11-29）：用 DSH 的模型识一张图，测耗时和输出质量。
   *
   * 只为回答一个问题：视频侧能不能走 ctx.llm？
   * 跑完实验就删。
   */
  /** 临时：纯文字 prompt，看模型原始输出 */
  /**
   * 自检（2026-11-29）：一次跑完，返回全部诊断数据。
   *
   * 为什么要它：排查「语义正文为空」时，我改一点、重启、看一步，
   * 已经十几次了。这个路由一次把所有可疑点都测出来。
   */
  register(ROUTES.selfcheck, async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' })
    // M7（2026-12-30 审查）：和其它 POST 路由一致，校验来源与 Content-Type；
    // 这条路由会真调模型、烧 token，不能让任意页面/文本请求触发。
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
    try {
      const body = await readBody(req)
      const prompt = String(body.prompt || '逐句标出语言特征，格式：序号|特征。\n\n1. 你是不知道啊现在在深圳。\n2. 一块钱就没了。')
      // maxTokens 上限：一次自检会跑 3 次模型调用，不设上限等于放大 token 消耗。
      const requestedMaxTokens = Number(body.maxTokens)
      const maxTokens = Number.isFinite(requestedMaxTokens) && requestedMaxTokens > 0
        ? Math.max(1, Math.min(8000, Math.floor(requestedMaxTokens)))
        : 4000

      if (!dshLlmAvailable()) {
        return sendJson(res, 200, { ok: false, error: '没有 DSH 模型服务' })
      }

      // ---- 1. 配置实际值 ----
      const providerFromCfg = await dshProviderId()
      const modelFromCfg = String(cfg('model', 'dshModel', '') || '')
      const textModelFromCfg = String(cfg('model', 'dshTextModel', '') || '')

      // ---- 2. resolveReasoningEffort 算出来什么 ----
      let resolvedEffort
      let resolveError = null
      try {
        resolvedEffort = await resolveReasoningEffort(providerFromCfg, modelFromCfg)
      } catch (e) {
        resolveError = String(e && e.message ? e.message : e)
      }

      // ---- 3. 跑两次：一次用 resolve 的值，一次硬编码 medium ----
      const runs = []

      async function oneRun(label, effort) {
        const chunks = []
        let blockEndText = ''
        let reasoningText = ''
        const kinds = {}
        let err = ''
        const started = Date.now()
        let finishReason = null
        try {
          const stream = getDshLlm().stream({
            provider: providerFromCfg,
            model: modelFromCfg,
            messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
            maxTokens,
            temperature: 0.1,
            reasoningEffort: effort,
          })
          for await (const chunk of stream) {
            if (!chunk) continue
            kinds[chunk.type] = (kinds[chunk.type] || 0) + 1
            if (chunk.type === 'reasoning-delta' && chunk.text) {
              reasoningText += String(chunk.text)
            }
            if (chunk.type === 'text-delta' && chunk.text) {
              chunks.push(String(chunk.text))
            }
            if (chunk.type === 'block-end' && chunk.block
                && chunk.block.type === 'text' && chunk.block.text) {
              blockEndText = String(chunk.block.text)
            }
            if (chunk.type === 'finish') {
              finishReason = chunk.reason && chunk.reason.kind
              if (chunk.reason && chunk.reason.kind === 'error') {
                err = String((chunk.reason.failure && chunk.reason.failure.message) || 'error')
              }
            }
          }
        } catch (e) {
          err = String(e && e.message ? e.message : e)
        }
        const text = chunks.length ? chunks.join('') : blockEndText
        return {
          label,
          effortParam: effort === undefined ? '(未传)' : effort,
          ms: Date.now() - started,
          kinds,
          finishReason,
          reasoningChars: reasoningText.length,
          reasoningHead: reasoningText.slice(0, 200),
          reasoningTail: reasoningText.length > 200 ? reasoningText.slice(-120) : '',
          textChars: text.length,
          textHead: text.slice(0, 300),
          error: err || null,
        }
      }

      runs.push(await oneRun('用 resolve 算出的值', resolvedEffort))
      runs.push(await oneRun('硬编码 medium', 'medium'))
      runs.push(await oneRun('不传 effort', undefined))

      return sendJson(res, 200, {
        ok: true,
        config: {
          provider: providerFromCfg,
          model: modelFromCfg,
          dshTextModel: textModelFromCfg || '(空)',
        },
        resolvedEffort: resolvedEffort === undefined ? '(未传)' : resolvedEffort,
        resolveError,
        promptChars: prompt.length,
        maxTokens,
        runs,
      })
    } catch (error) {
      return sendJson(res, 500, { ok: false, error: String(error && error.message ? error.message : error) })
    }
  })

  // ---------------------------------------------------------------------
  // 模型能力探测路由（2026-11-29）
  //
  // 三个端点：
  //   GET  /xiyoungtools/model-probe          查缓存 + 进行中的进度
  //   POST /xiyoungtools/model-probe          开始探测
  //        body: { provider?, model? }  给一个 → 只测它；不给 → 测全部
  //   POST /xiyoungtools/model-probe/cancel   停止
  //
  // 「测全部」会消耗 token（171 个 × 约 1400 字），所以前端要二次确认。
  // ---------------------------------------------------------------------

  // 进行中的探测任务（同一时间只允许一个）
  let probeJob = null

  register(ROUTES.modelProbe, async (req, res) => {
    // ---- 查 ----
    if (req.method === 'GET') {
      const models = await cachedDshModels()
      const cache = loadProbeCache()
      const fp = probeFingerprint(models)
      const stale = cache.fingerprint !== fp
      return sendJson(res, 200, {
        ok: true,
        llmAvailable: dshLlmAvailable(),
        sheetExists: existsSync(PROBE_SHEET),
        total: models.length,
        tested: Object.keys(cache.results || {}).length,
        stale,
        // 缓存失效时也返回旧结果，前端标成「可能过期」
        results: stale ? {} : (cache.results || {}),
        staleResults: stale ? (cache.results || {}) : {},
        at: cache.at || null,
        running: probeJob ? {
          done: probeJob.done,
          total: probeJob.total,
          current: probeJob.current,
        } : null,
      })
    }

    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })

    if (probeJob) {
      return sendJson(res, 409, { ok: false, error: '已有探测在进行（' + probeJob.done + '/' + probeJob.total + '）' })
    }
    if (!dshLlmAvailable()) {
      return sendJson(res, 200, { ok: false, error: '这台 DSH 没有模型服务' })
    }
    if (!existsSync(PROBE_SHEET)) {
      return sendJson(res, 200, { ok: false, error: '探测图缺失：' + PROBE_SHEET })
    }

    let body = {}
    try {
      body = await readBody(req)
    } catch {
      body = {}
    }

    const all = await cachedDshModels()
    const one = body && body.provider && body.model
    const targets = one
      ? all.filter((m) => m.provider === body.provider && m.model === body.model)
      : all

    if (!targets.length) {
      return sendJson(res, 200, { ok: false, error: '找不到要探测的模型' })
    }

    // 单测：同步返回（约 10 秒）
    if (one) {
      const r = await probeModel(body.provider, body.model)
      const cache = loadProbeCache()
      const fp = probeFingerprint(all)
      cache.results = cache.results || {}
      cache.results[body.provider + '|' + body.model] = {
        ...r, at: Date.now(),
      }
      cache.fingerprint = fp
      cache.at = Date.now()
      saveProbeCache(cache)
      return sendJson(res, 200, { ok: true, result: r, key: body.provider + '|' + body.model })
    }

    // 全部：后台跑，前端轮询进度
    const job = {
      done: 0,
      total: targets.length,
      current: '',
      startedAt: Date.now(),
      cancelled: false,
      results: {},
    }
    probeJob = job

    // 不 await——立刻返回，让前端能拿到进度
    ;(async () => {
      try {
        for (const m of targets) {
          if (job.cancelled) {
            job.current = '已取消'
            break
          }
          job.current = m.provider + ' / ' + m.model
          // 串行：避免并发把额度打爆
          try {
            const r = await probeModel(m.provider, m.model)
            job.results[m.provider + '|' + m.model] = { ...r, at: Date.now() }
          } catch (e) {
            job.results[m.provider + '|' + m.model] = {
              verdict: 'error',
              why: String(e && e.message ? e.message : e).slice(0, 100),
              at: Date.now(),
            }
          }
          job.done += 1
        }
        // 写盘
        const cache = loadProbeCache()
        cache.results = Object.assign({}, cache.results || {}, job.results)
        cache.fingerprint = probeFingerprint(targets.length === all.length ? all : await cachedDshModels())
        cache.at = Date.now()
        saveProbeCache(cache)
      } catch (e) {
        job.current = '出错：' + String(e && e.message ? e.message : e).slice(0, 80)
      } finally {
        job.finished = true
        // 留 60 秒给前端取最终结果
        setTimeout(() => {
          if (probeJob === job) probeJob = null
        }, 60000).unref?.()
      }
    })()

    return sendJson(res, 200, { ok: true, started: true, total: targets.length })
  })

  register(ROUTES.modelProbeCancel, async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!probeJob) return sendJson(res, 200, { ok: true, note: '没有进行中的探测' })
    probeJob.cancelled = true
    return sendJson(res, 200, { ok: true })
  })
}

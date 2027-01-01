/**
 * Auris Oculi 感知工具箱 — Host half 装配入口。
 *
 * 只做装配/注册：注入 DSH 服务、建目录、恢复历史任务、注册 HTTP 路由与工具、
 * 挂清理副作用。业务实现分别在 src/core（服务）与 src/modules（业务域）。
 */
import { mkdirSync } from 'node:fs'
import { name, inject } from '../contracts/plugin.js'
import { CANONICAL_ROUTE_PREFIX, LEGACY_ROUTE_PREFIX } from '../contracts/routes.js'
import { configureModelServices } from '../core/models.js'
import { migrateLegacyHome, fixLegacyPathsInRecords } from '../core/migrate.js'
import { WORK_ROOT, CLIP_ROOT, PROSODY_ROOT, LABEL_ROOT, DIARIZE_ROOT, ANALYZE_ROOT } from '../core/paths.js'
import { jobs, loadHistory } from '../core/jobs.js'
import { clips, loadClips } from '../modules/media-clip/index.js'
import { prosodies, loadProsodies } from '../modules/prosody/index.js'
import { analyzeJobs, loadAnalyzes } from '../modules/toolbox/index.js'
import { diarizeJobs, loadDiarizes } from '../modules/speakers/index.js'
import { registerConfigRoutes } from './routes/config.js'
import { registerHealthRoutes } from './routes/health.js'
import { registerJobsRoutes } from './routes/jobs.js'
import { registerMediaClipRoutes } from './routes/media-clip.js'
import { registerProsodyRoutes } from './routes/prosody.js'
import { registerLabelsRoutes } from './routes/labels.js'
import { registerSpeakersRoutes } from './routes/speakers.js'
import { registerAnalyzeRoutes } from './routes/analyze.js'
import { registerCacheRoutes } from './routes/cache.js'
import { registerTools } from './tools.js'

export { name, inject }

export function apply(ctx) {
  // DSH 自带的模型服务（可选，2026-11-29）。
  //
  // 取法：ctx.get('llm')——这是 DSH 的可选服务约定，
  // 不需要（也没有）`export const optional` 这种声明。
  // （这个 API 我之前猜错过一次，结果 _dshLlm 一直是 null。）
  //
  // 拿不到就只剩 Ollama / OpenAI 两档。
  const llmFromCtx = (typeof ctx.get === 'function' ? ctx.get('llm') : undefined) || ctx.llm || null
  // attachments 服务（探测要存图片）
  const attachFromCtx = (typeof ctx.get === 'function' ? ctx.get('attachments') : undefined) || ctx.attachments || null
  if (attachFromCtx && typeof attachFromCtx.saveImages === 'function') {
    configureModelServices({ attachments: attachFromCtx })
  } else {
    console.log('dsh-auris-oculi: 没有 attachments 服务，模型探测功能不可用')
  }

  if (llmFromCtx && typeof llmFromCtx.stream === 'function') {
    configureModelServices({ llm: llmFromCtx })
    console.log('dsh-auris-oculi: DSH 模型服务可用（可以走「花 token」那档）')
  } else {
    console.log('dsh-auris-oculi: 没有 DSH 模型服务，只能用 Ollama / OpenAI 兼容接口')
  }

  const webServer = ctx.webServer || (typeof ctx.get === 'function' ? ctx.get('webServer') : undefined)
  if (!webServer || typeof webServer.register !== 'function') {
    console.warn('dsh-auris-oculi: this DSH has no webServer service; the toolbox routes stay unmounted')
    return
  }

  migrateLegacyHome()
  fixLegacyPathsInRecords()

  try {
    mkdirSync(WORK_ROOT, { recursive: true })
  } catch (error) {
    console.warn('dsh-auris-oculi: could not create the runs directory', error)
  }
  try {
    mkdirSync(CLIP_ROOT, { recursive: true })
  } catch (error) {
    console.warn('dsh-auris-oculi: could not create the clips directory', error)
  }
  try {
    mkdirSync(PROSODY_ROOT, { recursive: true })
    mkdirSync(LABEL_ROOT, { recursive: true })
    mkdirSync(DIARIZE_ROOT, { recursive: true })
    mkdirSync(ANALYZE_ROOT, { recursive: true })
  } catch (error) {
    console.warn('dsh-auris-oculi: could not create the prosody directory', error)
  }
  loadHistory()
  loadClips()
  loadProsodies()
  loadAnalyzes()
  loadDiarizes()

  // 0.40.0 起路由前缀从 /xiyoungtools 改为 /auris-oculi。旧前缀保留一个版本的
  // 兼容别名：每条 canonical 路由都额外挂一条 exact 的旧路径，新路径优先，
  // 旧路径仍可调用（deprecated，下个版本移除）。两条都由 ctx.effect 清理。
  const register = (routePath, handler, label) => {
    const mount = (p, mountedHandler, effectLabel) => {
      const dispose = webServer.register({ kind: 'exact', path: p, handler: mountedHandler })
      if (typeof ctx.effect === 'function') ctx.effect(() => dispose, effectLabel)
    }
    mount(routePath, handler, label)
    if (typeof routePath === 'string' && routePath.startsWith(CANONICAL_ROUTE_PREFIX + '/')) {
      const legacyPath = LEGACY_ROUTE_PREFIX + routePath.slice(CANONICAL_ROUTE_PREFIX.length)
      // 旧别名响应带 deprecation 头，提示调用方迁到新前缀；
      // 只有 legacy 路径设置，新路由响应不加。mock res 没有 setHeader 时跳过。
      const legacyHandler = (req, res) => {
        try {
          if (res && typeof res.setHeader === 'function') {
            res.setHeader('Deprecation', 'true')
            res.setHeader('X-Auris-Deprecated', 'use /auris-oculi/*')
          }
        } catch {
          /* 头只是提示，失败不影响路由本身 */
        }
        return handler(req, res)
      }
      mount(legacyPath, legacyHandler, (label || 'route') + ' (legacy alias)')
    }
  }

  registerConfigRoutes(register)
  registerHealthRoutes(register)
  registerJobsRoutes(register)
  registerMediaClipRoutes(register)
  registerProsodyRoutes(register)
  registerLabelsRoutes(register)
  registerSpeakersRoutes(register)
  registerAnalyzeRoutes(register)
  registerCacheRoutes(register)

  registerTools(ctx)

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const job of jobs.values()) {
        try {
          if (job.child && typeof job.child.kill === 'function') job.child.kill()
        } catch {
          /* best effort */
        }
        try {
          if (job.logStream) job.logStream.end()
        } catch {
          /* already closed */
        }
      }
      for (const clip of clips.values()) {
        try {
          if (clip.child && typeof clip.child.kill === 'function') clip.child.kill()
        } catch {
          /* best effort */
        }
        try {
          if (clip.logStream) clip.logStream.end()
        } catch {
          /* already closed */
        }
      }
      for (const job of prosodies.values()) {
        try {
          if (job.child && typeof job.child.kill === 'function') job.child.kill()
        } catch {
          /* best effort */
        }
        try {
          if (job.logStream) job.logStream.end()
        } catch {
          /* already closed */
        }
      }
      // analyzeJobs 的子进程挂在 job.children 数组里（一站式分析同时跑
      // 音频/视频两条流水线），不是单个 job.child，所以单独处理。
      for (const job of analyzeJobs.values()) {
        for (const child of Array.isArray(job.children) ? job.children : []) {
          try {
            if (child && typeof child.kill === 'function') child.kill()
          } catch {
            /* best effort */
          }
        }
        try {
          if (job.logStream) job.logStream.end()
        } catch {
          /* already closed */
        }
      }
      // 说话人分离任务也是独立子进程，之前漏在清理之外。
      for (const job of diarizeJobs.values()) {
        try {
          if (job.child && typeof job.child.kill === 'function') job.child.kill()
        } catch {
          /* best effort */
        }
        try {
          if (job.logStream) job.logStream.end()
        } catch {
          /* already closed */
        }
      }
    }, 'dsh-auris-oculi: stop running jobs')
  }
}

/**
 * src/modules/toolbox/job-kinds.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { ANALYZE_ROOT, CLIP_ROOT, DIARIZE_ROOT, PROSODY_ROOT, WORK_ROOT } from '../../core/paths.js'
import { finishedToolResult, jobs, publicJob, writeJobMeta } from '../../core/jobs.js'
import { analyzeJobs, analyzeToolResult, publicAnalyze, writeAnalyzeMeta } from './analyze.js'
import { clips, publicClip, writeClipMeta } from '../media-clip/jobs.js'
import { clipToolResult } from '../media-clip/tools.js'
import { prosodies, publicProsody, writeProsodyMeta } from '../prosody/jobs.js'
import { prosodyToolResult } from '../prosody/render.js'
import { diarizeJobs, publicDiarize, writeDiarizeMeta } from '../speakers/jobs.js'
import { diarizeToolResult } from '../speakers/render.js'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'



// ---------------------------------------------------------------------------
// 统一任务查询
//
// 原来 7 个工具各有一个 _status（video_summary_status、prosody_status、
// batch_status、cluster_status、diarize_status、benchmark_status、
// media_clip_status），接口完全一样都是"给 id 拿结果"，纯冗余。
//
// 合并成一个 toolbox_job：给 id 就自动判断是哪种任务。
// 判断顺序：
//   1. 先查内存里的 map（正在跑的只在内存里）
//   2. 再查磁盘目录（历史任务）
// ---------------------------------------------------------------------------

const JOB_KINDS = [
  { kind: 'video', map: () => jobs, root: () => WORK_ROOT, public: publicJob, result: finishedToolResult },
  { kind: 'clip', map: () => clips, root: () => CLIP_ROOT, public: publicClip, result: clipToolResult },
  { kind: 'prosody', map: () => prosodies, root: () => PROSODY_ROOT, public: publicProsody, result: prosodyToolResult },
  { kind: 'diarize', map: () => diarizeJobs, root: () => DIARIZE_ROOT, public: publicDiarize, result: diarizeToolResult },
  // 一站式分析：toolbox_analyze 的回执里让调用方用 toolbox_job 查，这里必须能被找到
  { kind: 'analyze', map: () => analyzeJobs, root: () => ANALYZE_ROOT, public: publicAnalyze, result: analyzeToolResult },
]

/** 按 id 找任务。返回 {kind, job, source} 或 null。 */
function findJobAnyKind(id) {
  if (!id) return null
  // 1) 内存优先——正在跑的任务只在内存里
  for (const item of JOB_KINDS) {
    let map
    try {
      map = item.map()
    } catch {
      continue
    }
    if (map && typeof map.get === 'function') {
      const job = map.get(id)
      if (job) return { kind: item.kind, job, source: 'memory', spec: item }
    }
  }
  // 2) 磁盘——历史任务
  for (const item of JOB_KINDS) {
    let rootDir
    try {
      rootDir = item.root()
    } catch {
      continue
    }
    if (!rootDir) continue
    const dir = path.join(rootDir, id)
    if (!existsSync(dir)) continue
    const metaPath = path.join(dir, 'job.json')
    let meta = null
    try {
      if (existsSync(metaPath)) meta = JSON.parse(readFileSync(metaPath, 'utf8'))
    } catch {
      meta = null
    }
    if (!meta) continue
    return { kind: item.kind, job: meta, source: 'disk', spec: item }
  }
  return null
}

/**
 * 取消一个仍在内存中运行/排队的任务（B11，2026-12-30）。
 *
 * 限制：
 *   - 只认内存里的任务（source === 'memory'）；磁盘上的历史任务没有进程可杀。
 *   - 只认 status 为 running / queued 的任务；已结束的（done / error / unverified /
 *     cancelled）不能取消。
 *   - 取消立即生效：先把状态钉成 cancelled 并 finalized=true，再杀子进程。
 *     这样子进程 close/error 回调和各家族的 finish*() 走到时都会因为
 *     finalized/cancelled 直接返回，不会把状态改回 done/error。
 *
 * 返回 { ok, kind, id, killed?, error? }。
 */
function cancelJob(found) {
  if (!found || !found.job) return { ok: false, kind: null, id: null, error: '没有可取消的任务' }
  const { kind, job, source } = found
  const id = job.id ? String(job.id) : null
  if (source !== 'memory') {
    return {
      ok: false, kind, id,
      error: '只能取消内存中正在运行的任务；这是从磁盘读到的历史任务，无法取消',
    }
  }
  if (job.status !== 'running' && job.status !== 'queued') {
    return {
      ok: false, kind, id,
      error: '任务已结束（status=' + String(job.status || '?') + '），无法取消',
    }
  }
  if (job.finalized) {
    return { ok: false, kind, id, error: '任务已经收尾（finalized），无法取消' }
  }

  // 1) 先钉状态，避免杀进程后的 close/error 回调抢先写成 error/done。
  job.cancelled = true
  job.status = 'cancelled'
  job.stage = '已取消'
  job.error = '用户取消'
  job.endedAt = Date.now()
  job.finalized = true

  // 2) 杀子进程。video/prosody/diarize/clip 用 job.child；analyze 用 job.children。
  const targets = []
  if (Array.isArray(job.children)) for (const child of job.children) targets.push(child)
  if (job.child) targets.push(job.child)
  let killed = 0
  for (const child of targets) {
    if (!child || typeof child.kill !== 'function') continue
    try {
      child.kill()
      killed += 1
    } catch {
      /* best effort：杀不掉也保持 cancelled，调用方看 killed 数量 */
    }
  }

  // 3) 结束日志流（尽力而为）。
  if (job.logStream) {
    try {
      job.logStream.end()
    } catch {
      /* already closed */
    }
    job.logStream = null
  }

  // 4) 把取消状态写回该家族的 meta（尽力而为）。
  try {
    if (kind === 'video') writeJobMeta(job)
    else if (kind === 'clip') writeClipMeta(job)
    else if (kind === 'prosody') writeProsodyMeta(job)
    else if (kind === 'diarize') writeDiarizeMeta(job)
    else if (kind === 'analyze') writeAnalyzeMeta(job)
  } catch {
    /* meta 是尽力而为 */
  }

  return { ok: true, kind, id, killed }
}

export { JOB_KINDS, findJobAnyKind, cancelJob }

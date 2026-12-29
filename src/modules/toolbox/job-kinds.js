/**
 * src/modules/toolbox/job-kinds.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { ANALYZE_ROOT, CLIP_ROOT, DIARIZE_ROOT, PROSODY_ROOT, WORK_ROOT } from '../../core/paths.js'
import { finishedToolResult, jobs, publicJob } from '../../core/jobs.js'
import { analyzeJobs, analyzeToolResult, publicAnalyze } from './analyze.js'
import { clips, publicClip } from '../media-clip/jobs.js'
import { clipToolResult } from '../media-clip/tools.js'
import { prosodies, publicProsody } from '../prosody/jobs.js'
import { prosodyToolResult } from '../prosody/render.js'
import { diarizeJobs, publicDiarize } from '../speakers/jobs.js'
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

export { JOB_KINDS, findJobAnyKind }

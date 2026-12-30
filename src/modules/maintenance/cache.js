/**
 * src/modules/maintenance/cache.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { ANALYZE_ROOT, CLIP_ROOT, DIARIZE_ROOT, LABEL_ROOT, PROSODY_ROOT, VIDEO_CACHE_ROOT, WORK_ROOT } from '../../core/paths.js'
import { jobs } from '../../core/jobs.js'
import { analyzeJobs } from '../toolbox/analyze.js'
import { clips } from '../media-clip/jobs.js'
import { pruneProsodyReuseIndex } from '../prosody/reuse.js'
import { prosodies } from '../prosody/jobs.js'
import { readLabels } from '../../core/labels.js'
import { dirSize, safeCount } from '../../core/fs.js'
import { CLEAN_KEEP } from '../../contracts/cache.js'
import { diarizeJobs } from '../speakers/jobs.js'
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'


/**
 * 删掉一个任务目录里指定的文件/子目录；保留清单里的东西。
 *
 * 两件事要小心：
 *  1. "明确要删"必须能盖过 keep 的通配（source.mp4 要盖过 /\.mp4$/）
 *  2. 规则可能指向子目录里的东西（batch 的 _work/decoded.wav、prosody 的 _cmp/），
 *     只扫顶层会漏掉。所以顶层没命中可删项、且该目录本身也不在 drop 里时，
 *     往下走一层。只走一层——再深就是数据而不是中间产物了。
 */
function pruneDir(dir, { keep, drop }, depth = 0) {
  const matches = (patterns, name) => patterns.some(
    (pattern) => (pattern instanceof RegExp ? pattern.test(name) : name === pattern)
  )
  let freed = 0
  let entries = []
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return 0
  }

  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    const isDrop = matches(drop, entry.name)
    const isKeep = matches(keep, entry.name)

    if (isDrop && !isKeep) {
      try {
        const size = entry.isDirectory() ? dirSize(full) : statSync(full).size
        rmSync(full, { recursive: true, force: true })
        freed += size
      } catch {
        /* locked or already gone */
      }
      continue
    }

    // 这个目录本身要留，但里面可能有可删的中间产物
    if (entry.isDirectory() && !isDrop && depth === 0) {
      freed += pruneDir(full, { keep, drop }, depth + 1)
    }
  }
  return freed
}

const CLEAN_ROOTS = {
  runs: () => WORK_ROOT,
  clips: () => CLIP_ROOT,
  prosody: () => PROSODY_ROOT,
  analyze: () => ANALYZE_ROOT,
  diarize: () => DIARIZE_ROOT,
}

/**
 * 清下载缓存。和 cleanKind 的区别：这里是平铺文件，不是任务目录。
 *
 * 安全设计：
 *   - 不给 all 也不给 maxAgeDays 时，什么都不删（只报告大小）
 *   - maxAgeDays 按文件 mtime 判断，只删够老的
 *   - 只删 .mp4/.part/.ytdl，不碰其他东西
 */
function cleanCache(options = {}) {
  const maxAgeMs = Number(options.maxAgeDays) > 0
    ? Number(options.maxAgeDays) * 86400000
    : null
  const all = options.all === true
  const now = Date.now()
  let freed = 0
  let removed = 0
  let kept = 0

  let files = []
  try {
    files = readdirSync(VIDEO_CACHE_ROOT, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name)
  } catch {
    return { ok: true, kind: 'cache', freedBytes: 0, removed: 0, kept: 0 }
  }

  for (const name of files) {
    if (!/\.(mp4|part|ytdl)$/i.test(name)) continue
    const full = path.join(VIDEO_CACHE_ROOT, name)
    let mtime = 0
    let size = 0
    try {
      const st = statSync(full)
      mtime = st.mtimeMs
      size = st.size
    } catch {
      continue
    }
    const old = maxAgeMs !== null && (now - mtime) > maxAgeMs
    // 没给 all 也没给 maxAgeDays → 只统计不删
    if (!all && !old) {
      kept += 1
      continue
    }
    try {
      rmSync(full, { force: true })
      freed += size
      removed += 1
    } catch {
      /* locked */
    }
  }

  return { ok: true, kind: 'cache', freedBytes: freed, removed, kept }
}

function cleanKind(kind, options = {}) {
  // cache 的结构和任务目录不同，走自己的清理逻辑
  if (kind === 'cache') return cleanCache(options)
  const rootOf = CLEAN_ROOTS[kind]
  if (!rootOf) return { ok: false, error: '未知类型：' + kind }
  const root = rootOf()
  const rules = CLEAN_KEEP[kind] || { keep: [], drop: [] }
  const maxAgeMs = Number(options.maxAgeDays) > 0 ? Number(options.maxAgeDays) * 86400000 : null
  const all = options.all === true
  let freed = 0
  let touched = 0
  let removedJobs = 0
  const now = Date.now()

  let entries = []
  try {
    entries = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory())
  } catch {
    return { ok: true, kind, freedBytes: 0, touched: 0, removedJobs: 0 }
  }

  for (const entry of entries) {
    const dir = path.join(root, entry.name)
    let mtime = 0
    try {
      mtime = statSync(dir).mtimeMs
    } catch {
      mtime = 0
    }
    const old = maxAgeMs !== null && (now - mtime) > maxAgeMs
    // maxAgeDays 给了就只动够老的任务——不管 all 是不是 true。
    // 之前 all 分支无视 old 直接整目录删，于是「删 7 天前的」变成了「全删」。
    if (maxAgeMs !== null && !old) continue

    if (all) {
      // 整条任务连同中间产物一起删；但成品片段（clips 的 mp4/mp3）默认不动
      if (kind === 'clips' && !options.includeOutputs) {
        freed += pruneDir(dir, rules)
      } else {
        freed += dirSize(dir)
        try {
          rmSync(dir, { recursive: true, force: true })
          removedJobs += 1
        } catch {
          /* locked */
        }
      }
      touched += 1
    } else {
      const before = dirSize(dir)
      pruneDir(dir, rules)
      const after = dirSize(dir)
      const delta = before - after
      if (delta > 0) {
        freed += delta
        touched += 1
      }
      if (old) {
        // M10（2026-12-30 审查）：clips 的成品（mp4/mp3）默认保留，
        // 和 all:true 分支一致；以前 maxAgeDays 会把整个目录删掉，成品跟着没了。
        if (kind === 'clips' && !options.includeOutputs) {
          // 中间产物已在上面 pruneDir 清掉；成品目录留着
        } else {
          freed += after
          try {
            rmSync(dir, { recursive: true, force: true })
            removedJobs += 1
          } catch {
            /* locked */
          }
        }
      }
    }
  }

  // 内存里的任务记录也跟着清，避免点开一个已经没有文件的任务
  if (all || removedJobs > 0) {
    const drop = new Set(entries.map((e) => e.name))
    const mapOf = {
      runs: () => jobs,
      clips: () => clips,
      prosody: () => prosodies,
      analyze: () => analyzeJobs,
      diarize: () => diarizeJobs,
    }
    const map = mapOf[kind] ? mapOf[kind]() : null
    if (map) {
      for (const id of [...map.keys()]) {
        if (drop.has(id) && !existsSync(path.join(root, id))) map.delete(id)
      }
    }
  }

  // 结果被清理后同步去掉失效索引，避免日后查复用命中已删任务。
  if ((kind === 'prosody' || kind === 'analyze') && removedJobs > 0) pruneProsodyReuseIndex()
  return { ok: true, kind, freedBytes: freed, touched, removedJobs }
}

function cleanAll(options = {}) {
  const parts = Object.keys(CLEAN_ROOTS).map((kind) => cleanKind(kind, options))
  return {
    ok: true,
    freedBytes: parts.reduce((sum, p) => sum + (p.freedBytes || 0), 0),
    touched: parts.reduce((sum, p) => sum + (p.touched || 0), 0),
    removedJobs: parts.reduce((sum, p) => sum + (p.removedJobs || 0), 0),
    parts
  }
}

function cacheStats() {
  const out = {}
  // 所有任务根目录都统计，否则页面上看不见的目录只增不减
  for (const [kind, rootOf] of Object.entries(CLEAN_ROOTS)) {
    const dir = rootOf()
    out[kind] = { dir, bytes: dirSize(dir), count: safeCount(dir) }
  }
  // 标注永远不清理，只统计。
  // 这里是唯一一处「读失败也不该拖垮页面」的调用：缓存页的全部意义是让人看到磁盘现状
  // 好去修，而 labels.json 损坏恰恰最需要这个页面还能打开。所以不抛出，而是把错误
  // 原文挂到 labels.error 上随响应返回——看得见，但其它统计照常出。
  const labelStats = { dir: LABEL_ROOT, bytes: dirSize(LABEL_ROOT), count: null, error: null }
  try {
    labelStats.count = readLabels().length
  } catch (error) {
    labelStats.error = String(error && error.message ? error.message : error)
  }
  out.labels = labelStats
  return out
}

export { pruneDir, CLEAN_ROOTS, cleanCache, cleanKind, cleanAll, cacheStats }

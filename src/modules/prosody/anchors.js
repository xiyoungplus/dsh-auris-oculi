/**
 * src/modules/prosody/anchors.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { BadRequestError } from '../../core/http.js'
import { analyzeJobs } from '../toolbox/analyze.js'
import { prosodies, readProsodyCurves } from './jobs.js'
import { ANCHOR_ROOT } from '../../core/paths.js'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'


/**
 * source 可能带引号（agent 常把路径连着引号贴进来），先统一剥掉再比。
 * 只用于「按来源找最近一次分析」，不改变原值的任何语义。
 */
function normalizeAnchorSource(raw) {
  const text = String(raw || '').trim().replace(/^"(.*)"$/, '$1').trim()
  if (!text) return ''
  try {
    return path.resolve(text).replace(/\\/g, '/').toLowerCase()
  } catch {
    return text.replace(/\\/g, '/').toLowerCase()
  }
}

/**
 * 按来源找「最近一次」韵律分析。
 *
 * 为什么按目录 mtime 而不是 createdAt：loadProsodies 会补建内存条目，
 * 但重启后 createdAt 来自 job.json 的可选字段；目录 mtime 每个任务都有。
 * 两个都看，mtime 优先——「最近」的含义是用户最后一次碰它的时间。
 */
function findLatestProsodyBySource(source) {
  const want = normalizeAnchorSource(source)
  if (!want) return null
  const cands = []
  // 2026-12-05：两张任务表都扫——纯音频任务在 prosodies，
  // 音视频任务在 analyzeJobs（锚点在 <outDir>/audio/ 下）。
  const pools = []
  for (const job of prosodies.values()) pools.push(job)
  if (typeof analyzeJobs !== 'undefined' && analyzeJobs) {
    for (const job of analyzeJobs.values()) pools.push(job)
  }
  for (const job of pools) {
    if (!job || !job.source) continue
    // 音视频任务的 source 是下载后的本地文件，但 job.biliSource 记着原始链接；
    // 两个都比一遍，用户贴原始链接也能找到。
    const candidates = [job.source, job.biliSource].filter(Boolean).map(normalizeAnchorSource)
    if (!candidates.includes(want)) continue
    let mtime = job.createdAt || 0
    try {
      mtime = statSync(job.outDir).mtimeMs
    } catch {
      /* 目录没了就按 createdAt 排 */
    }
    cands.push({ job, mtime })
  }
  if (!cands.length) return null
  cands.sort((a, b) => b.mtime - a.mtime)
  return cands[0].job
}

function anchorUsedFile(prosodyId, root = ANCHOR_ROOT) {
  // prosodyId 来自请求体 / query，直接拼进路径会有 `../` 出去的余地。
  // 这里强制只认 id 形状（时间戳-8位十六进制），不合法的一律当「没有」。
  if (!/^[0-9A-Za-z][0-9A-Za-z_-]{0,63}$/.test(String(prosodyId || ''))) return null
  return path.join(root, String(prosodyId) + '.json')
}

/**
 * 读某次分析的 used 映射。文件不存在 = 从没回填过，返回空映射而不是报错——
 * 「还没标」是正常状态，不是故障。
 *
 * 2026-12-05：加 root 参数。原本固定读 ANCHOR_ROOT，测试没法注入临时目录
 * （测试要的是「这条逻辑对不对」，不是「会不会污染真实数据」）。
 */
function readAnchorUsed(prosodyId, root = ANCHOR_ROOT) {
  const file = anchorUsedFile(prosodyId, root)
  if (!file) return {}
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    const used = data && typeof data.used === 'object' && data.used ? data.used : {}
    const out = {}
    for (const [key, value] of Object.entries(used)) {
      // 只认真正的 true。写成字符串 "true"、1、别的值都不算标过——
      // 宁可当作没标，也不能把可疑的值转成「用上了」。
      if (value === true) out[key] = true
    }
    return out
  } catch {
    return {}
  }
}

function writeAnchorUsed(prosodyId, used, root = ANCHOR_ROOT) {
  const file = anchorUsedFile(prosodyId, root)
  if (!file) throw new BadRequestError('prosodyId 形状不对：' + String(prosodyId))
  mkdirSync(root, { recursive: true })
  const payload = {
    prosodyId: String(prosodyId),
    updatedAt: Date.now(),
    used,
  }
  writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8')
  return payload
}

/**
 * 解析一次请求要作用的分析：给了 prosodyId 就用它，否则按 source 找最近的。
 * 两条都缺 / 都对不上时把「缺什么」说清楚——404 光有一句话没法排查。
 */
function resolveAnchorTarget({ prosodyId, source, prosodyPath }) {
  // 先算 id：path 分支和 id 分支都要用
  const id = String(prosodyId || '').trim()

  // 2026-12-05：支持直接给 prosody.json 路径。
  // 两个用处：
  //   1. 分析任务已从任务列表淘汰（重启后 Map 清空），但结果文件还在盘上——
  //      这时按 id 找不到，按路径还能查到。锚点不该因为进程重启就失效。
  //   2. 测试可以直接指向一份 fixture，不必真的跑一遍 prosody.py。
  // 路径必须落到盘上真实存在，否则报错说清是哪个路径。
  const p = String(prosodyPath || '').trim()
  if (p) {
    const abs = path.resolve(p)
    if (!existsSync(abs)) {
      return { error: 'prosodyPath 不存在：' + abs }
    }
    // 用一个最小 job 形状去复用后面的读取逻辑。
    // id 用请求里给的 prosodyId（回填要写 <id>.json，没 id 就没地方存）；
    // 没给 id 时用路径哈希兜一个稳定 id——同一个文件始终对应同一份 used 记录，
    // 不能因为没 id 就让回填失败（按路径查锚点本来就是为「任务已淘汰」准备的）。
    const fallbackId = id || ('path-' + createHash('sha1').update(abs).digest('hex').slice(0, 16))
    return {
      job: { id: fallbackId, outDir: path.dirname(abs), source: null, prosodyPath: abs },
    }
  }

  if (id) {
    // 2026-12-05：两张任务表都查。
    //   prosodies   —— prosody_analyze 纯音频任务
    //   analyzeJobs —— toolbox_analyze 音视频任务（锚点在 <outDir>/audio/ 下）
    // 只查 prosodies 的话，用户跑 B 站视频后锚点表拿不出来。
    const job = prosodies.get(id) || (typeof analyzeJobs !== 'undefined' && analyzeJobs
      ? analyzeJobs.get(id) : null)
    if (!job) {
      return { error: '找不到韵律分析 ' + id + '（prosodyId 不存在或已从任务列表淘汰）' }
    }
    return { job }
  }
  const src = String(source || '').trim()
  if (!src) {
    return { error: '需要 prosodyId 或 source 其中之一：prosodyId 直接用分析编号，source 按音频来源找最近一次分析' }
  }
  const job = findLatestProsodyBySource(src)
  if (!job) {
    return { error: '没有找到来源为 ' + src + ' 的韵律分析（source 必须和分析时传的完全一致）' }
  }
  return { job }
}

/**
 * 读出锚点表 + 用 used 映射覆盖 used_flag。
 *
 * 覆盖规则（为什么这样写）：
 *   - 只有映射里明确是 true 的单元才写 true；
 *   - used 映射里没有它的，保持锚点表原值（build_anchor_table 写的是 null）；
 *   - **不把其余单元改成 false**——「未判定」不是「明确没用上」。
 *     如果这里顺手写 false，T2 会把所有没核过的单元当成错配，报假故障。
 */
function readAnchorsWithUsed(job) {
  const data = readProsodyCurves(job)
  if (!data) return { error: '找不到 ' + path.join(job.outDir, 'prosody.json') + '（这次分析没有产出锚点用的 prosody.json）' }
  const anchors = Array.isArray(data.anchors) ? data.anchors
    : ((data.summary && Array.isArray(data.summary.anchors)) ? data.summary.anchors : null)
  if (!anchors) {
    return {
      error: '这次分析的 prosody.json 里没有 anchors 字段（' + path.join(job.outDir, 'prosody.json')
        + '）——多半是锚点表落地之前跑的旧任务，重新跑一次就有',
    }
  }
  // path 模式下 job.id 是 null——这时不能回填（没有任务身份），
  // 但也别崩：readAnchorUsed 对 null 返回空映射，表照常读出（全是 null）。
  const used = readAnchorUsed(job.id)
  const merged = anchors.map((anchor) => {
    const id = anchor && anchor.unit_id
    if (id && used[id] === true) return Object.assign({}, anchor, { used_flag: true })
    // 没标过的保持原值（null），不默认 false
    return Object.assign({}, anchor)
  })
  const marked = merged.filter((a) => a.used_flag === true).length
  return {
    job,
    anchors: merged,
    total: merged.length,
    marked,
    unjudged: merged.length - marked,
    updatedAt: (() => {
      const file = anchorUsedFile(job.id)
      try {
        return JSON.parse(readFileSync(file, 'utf8')).updatedAt || null
      } catch {
        return null
      }
    })(),
  }
}

export { normalizeAnchorSource, findLatestProsodyBySource, anchorUsedFile, readAnchorUsed, writeAnchorUsed, resolveAnchorTarget, readAnchorsWithUsed }

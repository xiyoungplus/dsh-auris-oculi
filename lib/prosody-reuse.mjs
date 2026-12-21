/**
 * 2026-12-20 · P2（结果复用 / 缺口 #3）：给韵律结果建内容级安全键。
 *
 * 复用不是「同一条 source 路径命中」，必须同时核对：
 *   - 输入文件的实际内容（路径相同但改了文件，哈希不同即失效）
 *   - compare / baseline 输入
 *   - 影响分析结果的参数
 *   - prosody.py 脚本内容
 *   - Python 运行时、依赖版本与模型文件状态
 *
 * 任何一项变化都生成不同 key，缓存自动不命中。这里只提供可测试的纯函数，
 * 索引读写和任务接管放在 index.js。
 */

import { createHash } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'

export const PROSODY_REUSE_VERSION = 'prosody-reuse-v1'

const fileFingerprints = new Map()

/**
 * 稳定序列化：对象键排序，数组保序。避免同一输入因键顺序不同生成不同 key。
 * undefined / function / symbol 不参与（对 JSON 化的关键集无效）。
 */
export function stableJsonStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return '[' + value.map(stableJsonStringify).join(',') + ']'
  const entries = Object.entries(value)
    .filter((([, v]) => v !== undefined && typeof v !== 'function' && typeof v !== 'symbol'))
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  return '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + stableJsonStringify(v)).join(',') + '}'
}

/** 清内存中的文件指纹缓存（测试或显式重置用）。 */
export function clearFileFingerprintCache() {
  fileFingerprints.clear()
}

/**
 * 同一路径 + 大小 + mtime 不变时复用已算出的哈希，避免每次分析都重读长文件；
 * 任何文件元数据变化都重算，内容相同但 mtime/大小变化也会得到正确哈希。
 */
export async function fileFingerprint(filePath) {
  if (!filePath) return null
  try {
    const st = statSync(filePath)
    const cacheKey = filePath + '\0' + st.size + '\0' + st.mtimeMs + '\0' + st.ctimeMs
    if (fileFingerprints.has(cacheKey)) return fileFingerprints.get(cacheKey)
    const hash = createHash('sha256')
    const stream = createReadStream(filePath, { highWaterMark: 1024 * 1024 })
    await new Promise((resolve, reject) => {
      stream.on('data', (chunk) => hash.update(chunk))
      stream.on('end', resolve)
      stream.on('error', reject)
    })
    const after = statSync(filePath)
    if (after.size !== st.size || after.mtimeMs !== st.mtimeMs) return null
    const value = { path: filePath, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, hash: hash.digest('hex') }
    fileFingerprints.set(cacheKey, value)
    return value
  } catch {
    return null
  }
}

/**
 * 返回 null 表示没有可复用的本地输入（不存在、读不了，或远程来源）；
 * 调用方据此不查缓存、直接跑真实分析。
 */
export async function buildProsodyReuseKey({
  sourcePath, options = {}, comparePath = null, baselinePath = null,
  scriptHash = null, runtimeFingerprint = null,
}) {
  const source = await fileFingerprint(sourcePath)
  if (!source) return null
  const compare = comparePath ? await fileFingerprint(comparePath) : null
  const baseline = baselinePath ? await fileFingerprint(baselinePath) : null
  // 远程 compare 或读不到的 baseline 没有内容指纹：宁可不复用，也不按路径猜。
  if (comparePath && !compare) return null
  if (baselinePath && !baseline) return null
  return createHash('sha256')
    .update(stableJsonStringify({
      version: PROSODY_REUSE_VERSION,
      source,
      // 路径也进入 key：相同内容放在不同 compare/baseline 路径上也不冒险合并。
      compare: comparePath ? { path: comparePath, fingerprint: compare } : null,
      baseline: baselinePath ? { path: baselinePath, fingerprint: baseline } : null,
      options, scriptHash, runtimeFingerprint,
    }))
    .digest('hex')
}

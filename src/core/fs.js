/**
 * src/core/fs.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { readdirSync, statSync } from 'node:fs'
import path from 'node:path'

// ---------------------------------------------------------------------------
// 缓存清理：报告生成后，中间产物（源视频、解码 wav、抽出的帧）就没用了
// ---------------------------------------------------------------------------

function dirSize(dir) {
  let total = 0
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      try {
        if (entry.isDirectory()) total += dirSize(full)
        else total += statSync(full).size
      } catch {
        /* skip */
      }
    }
  } catch {
    /* missing */
  }
  return total
}

function safeCount(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).length
  } catch {
    return 0
  }
}

export { dirSize, safeCount }

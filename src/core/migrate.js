/**
 * src/core/migrate.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 *
 * 0.40.0 命名迁移：数据目录 ~/.dsh/xiyoungtools → ~/.dsh/auris-oculi。
 */
import { AURIS_HOME, LEGACY_HOMES, LEGACY_HOME, LEGACY_TOOLBOX_HOME, TOOLBOX_HOME } from './paths.js'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'


/**
 * 首次启动把旧数据目录整个搬到新目录。
 *
 * 迁移链：~/.dsh/xiyoungtools（0.2.0 起的名字）→ ~/.dsh/xiyoung-toolbox（更早）
 * → ~/.dsh/auris-oculi（0.40.0 起的新名字）。只搬一次：
 *   - 新目录不存在：取第一个存在的旧目录 rename 过去（labels 等数据原样保留）。
 *   - 新目录已存在：保留新旧两者，不删旧数据，只 warn（用户可能已经在用新目录）。
 */
function migrateLegacyHome() {
  try {
    if (existsSync(TOOLBOX_HOME)) {
      const leftovers = LEGACY_HOMES.filter((d) => d && d !== TOOLBOX_HOME && existsSync(d))
      if (leftovers.length) {
        console.warn('dsh-auris-oculi: data directory ' + TOOLBOX_HOME
          + ' already exists; legacy data kept untouched at ' + leftovers.join(', '))
      }
      return
    }
    const source = LEGACY_HOMES.find((d) => d && d !== TOOLBOX_HOME && existsSync(d))
    if (!source) return
    mkdirSync(path.dirname(TOOLBOX_HOME), { recursive: true })
    renameSync(source, TOOLBOX_HOME)
    console.log('dsh-auris-oculi: migrated data from ' + source + ' to ' + TOOLBOX_HOME)
  } catch (error) {
    console.warn('dsh-auris-oculi: could not migrate the legacy data directory', error)
  }
}
/**
 * 修正记录里写死的旧路径。
 *
 * 改名时目录前缀变了，但 clip.json / job.json 里存的绝对路径是当时写下的，
 * 搬家后仍然指向旧位置——文件其实在，只是记录说错了。这里把记录里的
 * 旧前缀（xiyoungtools 与更早的 xiyoung-toolbox）替换成 AURIS_HOME，只改文本，不动文件。
 */
function fixLegacyPathsInRecords() {
  if (!existsSync(TOOLBOX_HOME)) return
  // JSON 文件里反斜杠是转义过的（\\\\），按原文匹配会一个都匹配不上。
  const oldPrefixes = [LEGACY_TOOLBOX_HOME, LEGACY_HOME]
    .filter((d) => d && d !== TOOLBOX_HOME)
    .map((d) => d.replace(/\\/g, '\\\\'))
  if (!oldPrefixes.length) return
  const newPrefix = AURIS_HOME.replace(/\\/g, '\\\\')
  let fixed = 0
  const visit = (dir, depth = 0) => {
    if (depth > 3) return
    let entries = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        visit(full, depth + 1)
        continue
      }
      if (!/^(clip|job)\.json$/.test(entry.name)) continue
      try {
        const raw = readFileSync(full, 'utf8')
        let next = raw
        for (const oldPrefix of oldPrefixes) {
          if (next.includes(oldPrefix)) next = next.split(oldPrefix).join(newPrefix)
        }
        if (next === raw) continue
        writeFileSync(full, next, 'utf8')
        fixed += 1
      } catch {
        /* 单个文件失败不影响别的 */
      }
    }
  }
  for (const kind of ['clips', 'prosody', 'runs', 'analyze', 'diarize']) {
    const dir = path.join(TOOLBOX_HOME, kind)
    if (existsSync(dir)) visit(dir)
  }
  if (fixed > 0) {
    console.log('dsh-auris-oculi: fixed legacy paths in ' + fixed + ' record file(s)')
  }
}

export { migrateLegacyHome, fixLegacyPathsInRecords }

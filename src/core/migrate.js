/**
 * src/core/migrate.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { LEGACY_HOME, TOOLBOX_HOME } from './paths.js'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'


/**
 * 0.2.0 起数据目录从 ~/.dsh/xiyoung-toolbox 改成 ~/.dsh/xiyoungtools。
 * 老用户升级后如果只新建目录，会看不到之前的任务和标注池——所以第一次启动时
 * 把旧目录整个搬过来。只搬一次：新目录已经存在就跳过，不会覆盖新数据。
 */
function migrateLegacyHome() {
  try {
    if (!existsSync(LEGACY_HOME)) return
    if (existsSync(TOOLBOX_HOME)) return
    mkdirSync(path.dirname(TOOLBOX_HOME), { recursive: true })
    renameSync(LEGACY_HOME, TOOLBOX_HOME)
    console.log('dsh-auris-oculi: migrated data from ' + LEGACY_HOME + ' to ' + TOOLBOX_HOME)
  } catch (error) {
    console.warn('dsh-auris-oculi: could not migrate the legacy data directory', error)
  }
}
/**
 * 修正记录里写死的旧路径。
 *
 * 0.2.0 改名时目录从 xiyoung-toolbox 变成 xiyoungtools，但 clip.json / job.json 里
 * 存的绝对路径是当时写下的，搬家后仍然指向旧位置——文件其实在，只是记录说错了。
 * 这里把记录里的旧前缀替换成新前缀，只改文本，不动文件。
 */
function fixLegacyPathsInRecords() {
  if (!existsSync(TOOLBOX_HOME)) return
  if (!LEGACY_HOME || LEGACY_HOME === TOOLBOX_HOME) return
  // JSON 文件里反斜杠是转义过的（\\\\），按原文匹配会一个都匹配不上。
  const oldPrefix = LEGACY_HOME.replace(/\\/g, '\\\\')
  const newPrefix = TOOLBOX_HOME.replace(/\\/g, '\\\\')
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
        if (!raw.includes(oldPrefix)) continue
        const next = raw.split(oldPrefix).join(newPrefix)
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

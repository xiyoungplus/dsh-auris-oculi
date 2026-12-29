/**
 * 对 prosody Python 入口 + lib/auris/** 做稳定内容指纹。
 * 拆包后只 hash lib/prosody.py（薄 facade）会让内部模块改动不失效缓存。
 */
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

export function listPythonSources(rootScript) {
  const libDir = path.dirname(rootScript)
  const files = [rootScript]
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === '__pycache__' || entry.name.startsWith('.')) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && entry.name.endsWith('.py')) files.push(full)
    }
  }
  walk(path.join(libDir, 'auris'))
  return files
}

export function hashPythonSources(rootScript, files = listPythonSources(rootScript)) {
  const libDir = path.dirname(rootScript)
  const hash = createHash('sha256')
  // 按相对路径排序（码点比较，不依赖 locale），并把路径与内容一起喂进哈希：
  // 新增/删除/改名/改内容都会改变指纹。
  const ordered = [...new Set(files)].map((file) => ({
    file,
    rel: path.relative(libDir, file).split(path.sep).join('/'),
  })).sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  for (const { file, rel } of ordered) {
    hash.update(rel)
    hash.update('\0')
    hash.update(readFileSync(file))
    hash.update('\0')
  }
  return hash.digest('hex')
}

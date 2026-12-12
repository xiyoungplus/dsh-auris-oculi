#!/usr/bin/env node
/**
 * 从 npm 刷新 site/index.json 的版本列表。
 *
 * 为什么有它：
 *   插件索引里每个版本都要写精确的 version、publishTimestamp 和 engines.dsh，
 *   手填一定出错（时戳、范围、漏版本）。这里直接问 npm 要，写完顺手校验。
 *
 * 用法：
 *   node scripts/sync-index.mjs            # 刷新并写入
 *   node scripts/sync-index.mjs --dry-run  # 只看结果，不写文件
 *
 * 只处理 source.type === 'npm' 的插件；git 来源的版本原样保留。
 */

import { execFileSync, execSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const INDEX = path.join(ROOT, 'site', 'index.json')
const dryRun = process.argv.includes('--dry-run')

/** 跑 npm，返回解析后的 JSON */
function npmJson(argv) {
  // Windows 上 npm 是 .cmd，Node 不能直接 execFile 它。
  // 用 shell 时把整条命令拼成一个字符串传——传参数数组会触发 DEP0190（且不转义）。
  const isWin = process.platform === 'win32'
  const out = isWin
    ? execSync('npm ' + argv.map((a) => JSON.stringify(a)).join(' '), { cwd: ROOT, encoding: 'utf8' })
    : execFileSync('npm', argv, { cwd: ROOT, encoding: 'utf8' })
  return JSON.parse(out)
}

if (!existsSync(INDEX)) {
  console.error('找不到 site/index.json')
  process.exit(1)
}

const index = JSON.parse(readFileSync(INDEX, 'utf8'))
let changed = 0

for (const plugin of index.plugins || []) {
  // 只看有 npm 来源版本的插件
  const hasNpm = (plugin.versions || []).some((v) => v.source && v.source.type === 'npm')
  if (!hasNpm) {
    console.log('跳过（无 npm 来源）：' + plugin.name)
    continue
  }

  const name = plugin.name
  const meta = npmJson(['view', name, 'versions', 'time', 'engines', '--json'])
  const versions = Array.isArray(meta.versions) ? meta.versions : [meta.versions]
  const time = meta.time || {}
  const enginesDsh = (meta.engines && meta.engines.dsh) || null

  // 预发布版本不进索引推荐位，但这里全保留——DSH 会自己按兼容性挑
  const built = []
  for (const v of versions) {
    if (!v || v === 'created' || v === 'modified') continue
    const iso = time[v]
    if (!iso) continue
    const entry = {
      version: v,
      publishTimestamp: Math.floor(new Date(iso).getTime() / 1000),
      source: { type: 'npm' }
    }
    if (enginesDsh) entry.engines = { dsh: enginesDsh }
    built.push(entry)
  }

  // 按版本号倒序（新的在前）
  built.sort((a, b) => {
    const pa = a.version.split('.').map(Number)
    const pb = b.version.split('.').map(Number)
    for (let i = 0; i < 3; i++) {
      if ((pa[i] || 0) !== (pb[i] || 0)) return (pb[i] || 0) - (pa[i] || 0)
    }
    return 0
  })

  const before = JSON.stringify(plugin.versions)
  plugin.versions = built
  if (JSON.stringify(built) !== before) changed += 1
  console.log(name + '：' + built.length + ' 个版本（最新 ' + (built[0] && built[0].version) + '）')
}

// 校验
const errs = []
if (index.format !== 1) errs.push('format 必须是 1')
if (!index.title || !index.title.en) errs.push('title.en 必填')
for (const p of index.plugins || []) {
  if (!p.name) errs.push('plugin.name 必填')
  if (!Array.isArray(p.versions) || !p.versions.length) errs.push(p.name + ': versions 至少一个')
  for (const v of p.versions || []) {
    if (!/^\d+\.\d+\.\d+/.test(v.version || '')) errs.push(p.name + ' ' + v.version + ': 非法 SemVer')
    if (typeof v.publishTimestamp !== 'number') errs.push(p.name + ' ' + v.version + ': publishTimestamp 需数字')
  }
  if (p.icon && !String(p.icon).startsWith('data:')) {
    const fp = path.join(ROOT, 'site', p.icon)
    if (!existsSync(fp)) errs.push('icon 不存在: ' + fp)
    else if (readFileSync(fp).length > 32768) errs.push('icon 超过 32 KiB: ' + fp)
  }
}

if (errs.length) {
  console.error('\n校验失败：\n  ' + errs.join('\n  '))
  process.exit(1)
}

if (dryRun) {
  console.log('\n演练：' + changed + ' 个插件有变化（未写文件）')
  process.exit(0)
}

writeFileSync(INDEX, JSON.stringify(index, null, 2) + '\n', 'utf8')
console.log('\n已写入 site/index.json（' + changed + ' 个插件有变化）')

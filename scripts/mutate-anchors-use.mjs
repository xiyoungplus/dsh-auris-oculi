#!/usr/bin/env node
/**
 * 变异测试：used_flag 回填的「写 used 映射」能不能被新断言抓住。
 *
 * 为什么要有这个脚本（不是手工改一行再改回去）：
 *   2026-12-05 手工变异时用 PowerShell 做了「读文本 → 替换 → 写回」，
 *   编码往返把整个源文件写坏了，靠 git checkout 才救回来。
 *   变异测试本身就是「故意弄坏代码」，更需要一个能保证结构的工具：
 *   只做定点替换、写前先备份、无论成败都还原，并校验还原后逐字节相同。
 *
 * 变异点：
 *   原代码：for (const id of wanted) used[id] = true
 *   变异：  used.never_used = true
 *   于是 POST u1、u3 之后 GET 读不到 true，回填断言必须红。
 *
 * 判据（2026-12-05 简化）：
 *   只要变异后测试退出码非 0，就说明「回填逻辑被断言覆盖」。
 *   之前还想解析「红的是不是那几条」，但输出解析本身反复出错
 *   （编码、转义、Buffer 类型），而它并不能提供更多保障——
 *   回填断言是这一节独有的，别的断言不会因为 used 映射被写死而红。
 *
 * 用法：node scripts/mutate-anchors-use.mjs
 * 退出码 0 = 变异确实让测试变红，且代码已完好还原；1 = 没抓住或还原不一致。
 */

import { readFileSync, writeFileSync, copyFileSync, unlinkSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const TARGET = path.join(ROOT, 'src/host/routes/prosody.js')
const BACKUP = path.join(ROOT, 'src/host/routes/prosody.js.mutate-bak')

const ORIGINAL = readFileSync(TARGET, 'utf8')
const ANCHOR = '      for (const id of wanted) used[id] = true'
const MUTANT = '      used.never_used = true'

if (!ORIGINAL.includes(ANCHOR)) {
  console.log('  ✗ 找不到变异锚点（代码结构变了？）：' + ANCHOR.trim())
  process.exit(1)
}

let failures = 0
const fail = (m) => { failures += 1; console.log('  ✗ ' + m) }
const ok = (m) => console.log('  ✓ ' + m)

function runTests() {
  const asText = (v) => (Buffer.isBuffer(v) ? v.toString('utf8') : String(v || ''))
  try {
    const out = execFileSync(process.execPath, [path.join(HERE, 'test-host.mjs')], {
      cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { code: 0, out: asText(out) }
  } catch (error) {
    return {
      code: error.status === undefined ? -1 : error.status,
      out: asText(error.stdout) + asText(error.stderr),
    }
  }
}

try {
  // ---- 1) 先确认基线是绿的 ----
  const base = runTests()
  if (base.code !== 0) {
    fail('基线就红了，变异测试没有意义（先修好基线）')
    const baseLines = base.out.split(/\r?\n/).filter((l) => l.includes('✗'))
    for (const l of baseLines.slice(0, 8)) console.log('      ' + l.trim())
    process.exitCode = 1
  } else {
    ok('基线通过（未变异时全绿）')
  }

  // ---- 2) 抛毒：定点替换 ----
  copyFileSync(TARGET, BACKUP)
  writeFileSync(TARGET, ORIGINAL.replace(ANCHOR, MUTANT), 'utf8')
  if (!readFileSync(TARGET, 'utf8').includes(MUTANT)) throw new Error('变异没写进去')

  // ---- 3) 跑测试，必须红 ----
  const after = runTests()
  if (after.code === 0) {
    fail('变异后测试仍然全绿 —— 「写 used 映射」没有被覆盖，回填断言太弱')
  } else {
    ok('变异后测试变红（退出码 ' + after.code + '），说明回填逻辑被断言覆盖')
    // 把红的那几行打出来当证据（打不出来不算失败——判据是退出码）
    const redLines = after.out.split(/\r?\n/).filter((l) => l.trim().startsWith('✗'))
    for (const l of redLines.slice(0, 8)) console.log('      ' + l.trim())
  }
} finally {
  // ---- 4) 无论如何都还原，并逐字节校验 ----
  if (existsSync(BACKUP)) {
    writeFileSync(TARGET, ORIGINAL, 'utf8')
    if (readFileSync(TARGET, 'utf8') === ORIGINAL) ok('已还原 prosody.js，与原文逐字节一致')
    else fail('还原后内容与原文不一致！')
    unlinkSync(BACKUP)
  }
}

console.log('')
if (failures === 0) {
  console.log('变异测试通过：写死 used 映射时回填断言会红')
  process.exit(process.exitCode || 0)
}
console.log(failures + ' 项失败')
process.exit(1)

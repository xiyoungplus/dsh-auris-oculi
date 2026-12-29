#!/usr/bin/env node
/**
 * 配置覆盖审计：每个配置项到底能不能从 agent 调用时覆盖？
 *
 * 这个问题人工核对很容易漏。所以用程序对一遍：
 *   1. 从 BUILTIN_DEFAULTS 抽出全部配置项
 *   2. 从各工具 definition 抽出全部参数名
 *   3. 检查每个配置项有没有一条「配置 → 工具参数 → 命令行/环境变量」的通路
 *   4. 检查每个配置项有没有对应的环境变量注入（这是最底层的兜底）
 *
 * 用法：node scripts/audit-config.mjs
 * 退出码 0 = 没有无法覆盖的配置项。
 */

import { readFileSync, globSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
// Host 已拆分到 src/：配置/工具/环境变量审计读全部 Host 源码。
const SRC = ['index.js', ...globSync('src/{contracts,core,modules,host}/**/*.js', { cwd: ROOT }).sort()]
  .map((f) => readFileSync(path.join(ROOT, f), 'utf8')).join('\n')
const PROSODY = readFileSync(path.join(ROOT, 'lib', 'prosody.py'), 'utf8')
// Python 侧已按模块拆到 lib/auris/ 包：环境变量读取分布在包内各模块。
const PY_PACKAGE = globSync('lib/auris/**/*.py', { cwd: ROOT }).sort()
  .map((f) => readFileSync(path.join(ROOT, f), 'utf8')).join('\n')
const CLIENT = readFileSync(path.join(ROOT, 'client.js'), 'utf8')

let failures = 0
const fail = (m) => { failures += 1; console.log('  ✗ ' + m) }
const ok = (m) => console.log('  ✓ ' + m)

// ---------------------------------------------------------------------------
// 1) 抽出全部配置项
// ---------------------------------------------------------------------------
const defaultsBody = SRC.match(/const BUILTIN_DEFAULTS = \{[\s\S]*?\n\}\n/)[0]
const cfgGroups = {}
for (const g of defaultsBody.matchAll(/\n  "(\w+)": \{([\s\S]*?)\n  \}/g)) {
  cfgGroups[g[1]] = [...g[2].matchAll(/"(\w+)":/g)].map((x) => x[1])
}
const allCfg = Object.entries(cfgGroups).flatMap(([g, ks]) => ks.map((k) => g + '.' + k))

// ---------------------------------------------------------------------------
// 2) 抽出全部工具参数
// ---------------------------------------------------------------------------
const toolStarts = [...SRC.matchAll(/const (\w+) = \{\n  name: '([a-z_]+)',/g)]
const toolParams = {}
for (let i = 0; i < toolStarts.length; i++) {
  const end = i + 1 < toolStarts.length ? toolStarts[i + 1].index : SRC.length
  const block = SRC.slice(toolStarts[i].index, end)
  const pm = block.match(/parameters: \{[\s\S]*?properties: \{([\s\S]*?)\n    \},/)
  toolParams[toolStarts[i][2]] = pm
    ? [...pm[1].matchAll(/\n      (\w+): \{/g)].map((x) => x[1])
    : []
}
const everyToolParam = new Set(Object.values(toolParams).flat())

// ---------------------------------------------------------------------------
// 3) 环境变量注入表（pythonEnv 里的 key）
// ---------------------------------------------------------------------------
const envInjected = new Set([...SRC.matchAll(/(XIYOUNG_[A-Z0-9_]+):/g)].map((x) => x[1]))
const envOverridable = new Set(
  [...SRC.matchAll(/\['(XIYOUNG_[A-Z0-9_]+)', '/g)].map((x) => x[1])
)

// ---------------------------------------------------------------------------
// 4) 配置项 → 它对应的 env 名（按 XXX_YYY 命名规则推）
// ---------------------------------------------------------------------------
const toEnvName = (key) => 'XIYOUNG_' + key.replace(/\./g, '_')
  .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
  .toUpperCase()

// 不符合 XIYOUNG_<组>_<字段> 约定的 env 名，必须显式列出。
// 否则按约定推出来的名字在 envInjected 里找不到，会被误判成「无通路」。
// audio.whisperModel → XIYOUNG_WHISPER_MODEL（少了 AUDIO_ 段，2026-11-30 加）。
// 不改名是为了不破坏已写进用户 config / 环境变量的键；要改名得走双读过渡。
const ENV_ALIAS = {
  'audio.whisperModel': 'XIYOUNG_WHISPER_MODEL',
}

// 配置页是否暴露（client.js 里有没有 save({ group: { key: ... } }）。
// 允许跨行（slowModels 的 save 里 key 和值不在一行）。
const uiExposed = (group, key) =>
  new RegExp('save\\(\\{\\s*' + group + ':\\s*\\{[\\s\\S]{0,200}' + key).test(CLIENT)

console.log('\n=== 配置覆盖审计 ===')
console.log('配置项总数: ' + allCfg.length + '，工具参数总数: ' + everyToolParam.size + '\n')

// 已知的例外：这些配置项只影响服务端行为，不该也不需要对 agent 暴露
const SERVER_ONLY = new Set([
  'model.provider', 'model.apiKey', 'model.host',
  'limits.maxLogLines', 'limits.maxJobs',
  'ui.language',
  'video.maxSheetsHardCap', 'audio.overlapSec',
])

const rows = []
for (const full of allCfg) {
  const [group, key] = full.split('.')
  const envName = toEnvName(full)
  // 判定：agent 能覆盖 = 有工具参数 或 (有 env 注入 且 能通过别的工具参数间接设)
  // 注意：配置项名和工具参数名不同时，必须显式列在这里，
  // 否则审计会把"有通路"误判成"无通路"。
  const ALIAS = {
    'speaker.diarizeWindow': 'window',
  }
  const paramName = ALIAS[full] || key
  const inTool = everyToolParam.has(paramName)
  const hasEnv = envInjected.has(ENV_ALIAS[full] || envName)
  const inUi = uiExposed(group, key)
  const serverOnly = SERVER_ONLY.has(full)

  // 判定：agent 能覆盖 = 有工具参数 或 (有 env 注入 且 能通过别的工具参数间接设)
  // 这里只做「存在性」检查，具体通路由下面的专项断言验证
  let verdict
  if (serverOnly) verdict = '服务端专用（无需暴露）'
  else if (inTool) verdict = 'agent 参数'
  else if (hasEnv && inUi) verdict = '配置页 + 环境变量'
  else if (hasEnv) verdict = '仅环境变量'
  else if (inUi) verdict = '仅配置页'
  else verdict = '**无通路**'

  rows.push({ full, inTool, hasEnv, inUi, serverOnly, verdict, envName })
}

// 「无通路」必须计入失败——否则表格里标着「← 需处理」，
// 结尾却打印「全部通过」，结论不可信（F2）。
// 放在表格之后报，避免失败信息插在表头前面。
const noPathway = rows.filter((r) => r.verdict === '**无通路**').map((r) => r.full)

const width = Math.max(...rows.map((r) => r.full.length))
console.log('配置项'.padEnd(width) + '  agent参数  环境变量  配置页   通路')
console.log('-'.repeat(width + 42))
for (const r of rows) {
  const flag = r.verdict === '**无通路**' ? '  ← 需处理' : ''
  console.log(
    r.full.padEnd(width) +
    '  ' + (r.inTool ? '是' : '—').padEnd(10) +
    '  ' + (r.hasEnv ? '是' : '—').padEnd(8) +
    '  ' + (r.inUi ? '是' : '—').padEnd(6) +
    '  ' + r.verdict + flag
  )
}

// ---------------------------------------------------------------------------
// 5) 专项断言
// ---------------------------------------------------------------------------
// 「无通路」上报（表格已打印完）
if (noPathway.length) {
  console.log('')
  for (const f of noPathway) {
    fail(f + ' 没有任何通路（agent 参数 / 环境变量 / 配置页 全无）')
  }
}

console.log('\n=== 关键通路断言 ===')

const expectInTool = [
  ['video.maxSheets', 'maxSheets'],
  ['video.framesPerSheet', 'framesPerSheet'],
  ['video.perRow', 'perRow'],
  ['video.sheetWidth', 'sheetWidth'],
  ['video.frameWidth', 'frameWidth'],
  ['video.minInterval', 'minInterval'],
  ['video.density', 'density'],
  ['video.height', 'height'],
  ['video.concurrency', 'concurrency'],
  ['audio.f0Min', 'f0Min'],
  ['audio.f0Max', 'f0Max'],
  ['audio.language', 'language'],
  ['model.numCtx', 'numCtx'],
  ['model.numPredict', 'numPredict'],
  ['model.timeoutSec', 'timeoutSec'],
  ['speaker.diarizeWindow', 'window'],
  ['changes.minPauseSec', 'minPauseSec'],
  ['changes.loudnessFloorDb', 'loudnessFloorDb'],
  ['changes.loudnessCeilDb', 'loudnessCeilDb'],
  ['changes.minGapSec', 'minGapSec'],
  ['changes.pitchJumpSemitone', 'pitchJumpSemitone'],
  ['changes.registerMaxSemitone', 'registerMaxSemitone'],
]
for (const [cfg, param] of expectInTool) {
  if (everyToolParam.has(param)) ok(cfg + ' → 工具参数 ' + param)
  else fail(cfg + ' 没有对应的工具参数（期望 ' + param + '）')
}

console.log('\n=== 环境变量名一致性 ===')
// 检查 index.js 注入的 env 名，python 侧真的在读
const pyEnvRead = new Set([...(PROSODY + '\n' + PY_PACKAGE).matchAll(/XIYOUNG_[A-Z0-9_]+/g)].map((x) => x[0]))
const videoRead = new Set(
  [...readFileSync(path.join(ROOT, 'lib', 'video_watch.py'), 'utf8').matchAll(/XIYOUNG_[A-Z0-9_]+/g)].map((x) => x[0])
)
for (const name of ['XIYOUNG_CHANGES_MIN_GAP_SEC', 'XIYOUNG_CHANGES_PITCH_JUMP_SEMITONE',
  'XIYOUNG_CHANGES_REGISTER_MAX_SEMITONE']) {
  if (pyEnvRead.has(name)) ok(name + ' python 侧在读')
  else fail(name + ' python 侧没读（拼写不一致？）')
}
for (const name of ['XIYOUNG_VIDEO_MIN_INTERVAL', 'XIYOUNG_VIDEO_DENSITY', 'XIYOUNG_VIDEO_PER_ROW']) {
  if (videoRead.has(name)) ok(name + ' video_watch.py 在读')
  else fail(name + ' video_watch.py 没读')
}

// 死键检查：index 注入但 python 完全没人读的
console.log('\n=== 死键检查（注入但无人读）===')
const allPy = PROSODY + PY_PACKAGE + readFileSync(path.join(ROOT, 'lib', 'video_watch.py'), 'utf8')
      + readFileSync(path.join(ROOT, 'lib', 'speaker_diarize.py'), 'utf8')
      + readFileSync(path.join(ROOT, 'lib', 'speaker_compare.py'), 'utf8')
const dead = [...envInjected].filter((n) => !allPy.includes(n) && n.startsWith('XIYOUNG_'))
if (dead.length === 0) ok('没有死键')
else for (const d of dead) fail(d + ' 注入但所有 python 脚本都没读')

console.log('')
if (failures === 0) {
  console.log('全部通过：' + allCfg.length + ' 个配置项都有明确通路')
  process.exit(0)
}
console.log(failures + ' 项失败')
process.exit(1)

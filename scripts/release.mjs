#!/usr/bin/env node
/**
 * 一键发版：跑测试 → 改版本 → 提交 → 推送 → 打 tag → 建 Release → npm publish
 *
 * 为什么有它：
 *   发版这一步我每次都手动做十几条命令，漏过东西：
 *   - 忘了改 package.json 版本
 *   - tag 推了但 GitHub Release 没建
 *   - 测试没跑就发出去
 *
 * 用法：
 *   node scripts/release.mjs 0.31.0            # 完整发版
 *   node scripts/release.mjs 0.31.0 --dry-run  # 只检查，什么都不改
 *   node scripts/release.mjs --notes-only      # 只从 CHANGELOG 生成 Release 说明
 *
 * 前置要求：
 *   - gh CLI 已登录（gh auth status）
 *   - npm 已登录（npm whoami）
 *   - 工作区干净（git status 无改动）
 */

import { execFileSync, execSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const REPO = 'xiyoungplus/dsh-auris-oculi'

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const notesOnly = args.includes('--notes-only')
const version = args.find((a) => /^\d+\.\d+\.\d+$/.test(a))

// ---- 工具 ----
const C = {
  ok: (m) => console.log('  \x1b[32m✓\x1b[0m ' + m),
  bad: (m) => console.log('  \x1b[31m✗\x1b[0m ' + m),
  info: (m) => console.log('  ' + m),
  step: (m) => console.log('\n\x1b[1m' + m + '\x1b[0m'),
}

let failed = 0
function fail(m) {
  failed += 1
  C.bad(m)
}

/** 找 gh（可能不在 PATH） */
function findGh() {
  const cands = [
    'gh',
    path.join(process.env.TEMP || '', 'gh-install', 'bin', 'gh.exe'),
    'C:\\ProgramData\\chocolatey\\bin\\gh.exe',
  ]
  for (const c of cands) {
    try {
      execFileSync(c, ['--version'], { stdio: 'ignore' })
      return c
    } catch {
      /* 下一个 */
    }
  }
  return null
}

function run(cmd, argv, opts = {}) {
  return execFileSync(cmd, argv, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: opts.stdio || ['ignore', 'pipe', 'pipe'],
    timeout: opts.timeout || 900000,
  })
}

function git(...argv) {
  return execFileSync('git', argv, { cwd: ROOT, encoding: 'utf8' }).trim()
}

/** 从 CHANGELOG 提取某版本正文 */
function changelogBody(v) {
  const t = readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8')
  const re = new RegExp('^## ' + v.replace(/\./g, '\\.') + '\\s*$', 'm')
  const m = re.exec(t)
  if (!m) return null
  const rest = t.slice(m.index + m[0].length)
  const next = /^## \d+\.\d+\.\d+\s*$/m.exec(rest)
  const body = next ? rest.slice(0, next.index) : rest
  return body.replace(/^\s*---\s*$/gm, '').trim()
}

// ---- 只生成说明 ----
if (notesOnly) {
  if (!version) {
    C.bad('用法：node scripts/release.mjs <版本> --notes-only')
    process.exit(1)
  }
  const body = changelogBody(version)
  if (!body) {
    C.bad('CHANGELOG 里找不到 ' + version)
    process.exit(1)
  }
  console.log(body)
  process.exit(0)
}

// ---- 发版 ----
if (!version) {
  C.bad('用法：node scripts/release.mjs <版本> [--dry-run]')
  C.info('例：node scripts/release.mjs 0.31.0')
  process.exit(1)
}

console.log('\n\x1b[1m发版 ' + version + (dryRun ? '（演练）' : '') + '\x1b[0m')

const gh = findGh()

// 1. 工作区必须干净
C.step('1. 检查工作区')
let dirty = ''
try {
  dirty = git('status', '--short')
} catch (e) {
  fail('git status 失败')
}
if (dirty) {
  fail('工作区有未提交改动，先提交再发版：')
  for (const l of dirty.split('\n').slice(0, 10)) C.info('    ' + l)
} else {
  C.ok('工作区干净')
}

// 2. 版本号必须一致且未发布过
C.step('2. 检查版本号')
const cur = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version
C.info('当前 package.json: ' + cur)
if (cur === version) {
  C.ok('已经是 ' + version)
} else {
  C.info('将改为 ' + version)
}
const tags = git('tag').split('\n').filter(Boolean)
if (tags.includes('v' + version)) {
  fail('tag v' + version + ' 已存在')
} else {
  C.ok('tag v' + version + ' 未占用')
}

// 3. CHANGELOG 必须有对应章节
C.step('3. 检查 CHANGELOG')
const body = changelogBody(version)
if (!body) {
  fail('CHANGELOG.md 里没有 "## ' + version + '" 章节——先写更新说明')
} else {
  C.ok('CHANGELOG 有 ' + version + '（' + body.length + ' 字）')
}

// 4. 跑测试
C.step('4. 跑测试')
const TESTS = [
  ['node', ['scripts/test-host.mjs'], 'Host 单元测试'],
  ['node', ['scripts/audit-config.mjs'], '配置项三处齐'],
  ['node', ['scripts/smoke.mjs'], 'smoke'],
  ['python', ['scripts/test_requirements.py'], '验收条件'],
  ['python', ['scripts/test_oscillation.py'], '振荡回归'],
]
for (const [cmd, argv, label] of TESTS) {
  if (dryRun) {
    C.info('- ' + label + '（演练跳过）')
    continue
  }
  try {
    const out = run(cmd, argv, { stdio: ['ignore', 'pipe', 'pipe'] })
    const last = (out || '').trim().split('\n').filter(Boolean).pop() || ''
    C.ok(label + (last ? ' — ' + last.slice(0, 60) : ''))
  } catch (e) {
    const out = String(e.stdout || '') + String(e.stderr || '')
    const badLines = out.split('\n').filter((l) => l.includes('✗') || l.includes('FAIL'))
    fail(label + ' 失败')
    for (const l of badLines.slice(0, 5)) C.info('    ' + l.trim().slice(0, 100))
  }
}

// 5. 检查 gh / npm 登录
C.step('5. 检查发布工具')
if (!gh) {
  fail('找不到 gh CLI（GitHub Release 需要它）')
} else {
  try {
    execFileSync(gh, ['auth', 'status'], { stdio: 'ignore' })
    C.ok('gh 已登录')
  } catch {
    fail('gh 未登录：运行 gh auth login')
  }
}
try {
  const who = execSync('npm whoami', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  C.ok('npm 已登录：' + who)
} catch {
  fail('npm 未登录或 token 失效：运行 npm login')
}

// 6. 汇总
if (failed) {
  C.step('检查未通过：' + failed + ' 项')
  C.info('修完再跑。' + (dryRun ? '' : ' 什么都没改。'))
  process.exit(1)
}
if (dryRun) {
  C.step('演练完成——一切就绪，去掉 --dry-run 真正执行')
  process.exit(0)
}

// 7. 真正执行
C.step('6. 改版本号')
const pkgPath = path.join(ROOT, 'package.json')
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
pkg.version = version
writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
C.ok('package.json → ' + version)

C.step('7. 提交并推送')
git('add', '-A')
git('commit', '-m', 'release: ' + version)
C.ok('已提交')
git('push', 'origin', 'semantic-first')
C.ok('已推 semantic-first')
// main 也跟上
try {
  git('checkout', 'main')
  git('merge', '--ff-only', 'semantic-first')
  git('push', 'origin', 'main')
  git('checkout', 'semantic-first')
  C.ok('已推 main')
} catch (e) {
  try { git('checkout', 'semantic-first') } catch { /* 已在那 */ }
  fail('main 合并失败（分支可能分叉了，手动处理）')
}

C.step('8. 打 tag 并推')
git('tag', '-a', 'v' + version, '-m', version + '：' + (body.split('\n')[0] || '').replace(/^\*\*|\*\*$/g, '').slice(0, 60))
git('push', 'origin', 'v' + version)
C.ok('tag v' + version + ' 已推')

C.step('9. 建 GitHub Release')
const tmp = mkdtempSync(path.join(tmpdir(), 'rel-'))
const notesFile = path.join(tmp, 'notes.md')
writeFileSync(notesFile, body + '\n', 'utf8')
try {
  const url = execFileSync(gh, ['release', 'create', 'v' + version,
    '--repo', REPO, '--title', version, '--notes-file', notesFile],
  { cwd: ROOT, encoding: 'utf8' }).trim()
  C.ok('Release: ' + url)
} catch (e) {
  fail('Release 创建失败：' + String(e.stderr || e.message).slice(0, 200))
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

C.step('10. npm publish')
try {
  run('npm', ['publish'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 600000 })
  C.ok('已发布到 npm')
} catch (e) {
  const out = String(e.stderr || e.message)
  fail('npm publish 失败')
  if (out.includes('EOTP')) {
    C.info('需要两步验证码，手动跑：npm publish --otp=<六位码>')
    C.info('（GitHub Release 和 tag 已经建好了，只差这一步）')
  } else if (out.includes('401') || out.includes('E404')) {
    C.info('token 失效，运行 npm login 后手动 npm publish')
  } else {
    C.info(out.slice(0, 300))
  }
}

C.step(failed ? '完成，但有 ' + failed + ' 项失败' : '发版完成')
process.exit(failed ? 1 : 0)

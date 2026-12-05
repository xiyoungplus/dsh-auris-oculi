#!/usr/bin/env node
/**
 * 切换 dsh-auris-oculi 的安装方式：本地 link ↔ npm 正式包。
 *
 * 为什么需要这个脚本：
 *   profile 里 `link:E:/.../xiyoung-toolbox` 让 DSH 加载开发目录的活代码，
 *   不是发布出去的包。这样「离开开发目录，别人装到的是更旧的版本」。
 *   切到 `^<version>` 后，DSH 装的就是 npm 上的包，和别的机器一模一样。
 *
 * 用法：
 *   node scripts/switch-mode.mjs status   只看状态
 *   node scripts/switch-mode.mjs dev      切回本地 link（开发模式）
 *   node scripts/switch-mode.mjs npm      切到 npm 正式包
 *
 * ⚠ 切换前必须关掉 DSH——脚本会检查，在跑就拒绝执行。
 */
import { execSync, spawnSync } from 'node:child_process'
import {
  copyFileSync, existsSync, lstatSync, readFileSync, realpathSync,
  readlinkSync, rmSync, writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = path.resolve(HERE, '..')
const PKG_NAME = 'dsh-auris-oculi'
const PROFILE = path.join(os.homedir(), '.dsh', 'profiles', 'desktop')
const PROFILE_PKG = path.join(PROFILE, 'package.json')
const INSTALLED = path.join(PROFILE, 'node_modules', PKG_NAME)

const MODE = (process.argv[2] || 'status').toLowerCase()

// ---------------------------------------------------------------- 工具

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'))
const writeJson = (p, obj) => writeFileSync(p, JSON.stringify(obj, null, 2) + '\n', 'utf8')

function dshRunning() {
  // Windows: tasklist；POSIX: pgrep
  try {
    if (process.platform === 'win32') {
      const out = spawnSync('tasklist', ['/FI', 'IMAGENAME eq DeepSeek Harness.exe'],
        { encoding: 'utf8', windowsHide: true }).stdout || ''
      return /DeepSeek Harness\.exe/i.test(out)
    }
    const r = spawnSync('pgrep', ['-f', 'deepseek.?harness'], { encoding: 'utf8' })
    return r.status === 0
  } catch {
    return false
  }
}

function installedInfo() {
  if (!existsSync(INSTALLED)) return { kind: 'missing' }
  try {
    const st = lstatSync(INSTALLED)
    if (st.isSymbolicLink()) {
      return { kind: 'link', target: readlinkSync(INSTALLED) }
    }
    // Windows junction：lstat 可能报 directory，但 realpath 会指到别处
    const real = realpathSync(INSTALLED)
    const self = path.join(PROFILE, 'node_modules', PKG_NAME)
    if (real !== self) return { kind: 'link', target: real }
    const pj = path.join(INSTALLED, 'package.json')
    const version = existsSync(pj) ? readJson(pj).version : null
    return { kind: 'npm', version }
  } catch (error) {
    return { kind: 'error', error: String(error.message || error) }
  }
}

function showStatus() {
  const d = readJson(PROFILE_PKG)
  const dep = ((d.dependencies || {})[PKG_NAME]) || '(缺失)'
  const inst = installedInfo()
  const localVersion = readJson(path.join(PKG_ROOT, 'package.json')).version

  console.log('=== dsh-auris-oculi 安装状态 ===')
  console.log('  profile:', PROFILE)
  console.log('  声明依赖:', dep)
  console.log('  实际安装:', inst.kind === 'npm'
    ? 'npm 包 v' + inst.version
    : inst.kind === 'link' ? 'link -> ' + inst.target
      : inst.kind === 'missing' ? '(未安装)' : '(读取失败) ' + (inst.error || ''))
  console.log('  开发目录版本:', localVersion)
  console.log('  DSH 进程:', dshRunning() ? '运行中 ⚠' : '未运行')

  // 一致性检查——这是本次要解决的问题
  const declaredLink = String(dep).startsWith('link:')
  const actualLink = inst.kind === 'link'
  if (declaredLink === actualLink && inst.kind !== 'missing') {
    console.log('\n  ✓ 声明与实际一致')
  } else {
    console.log('\n  ✗ 声明与实际不一致——需要重新 install')
  }
}

function backupProfile() {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const bak = PROFILE_PKG + '.bak-switch-' + stamp
  copyFileSync(PROFILE_PKG, bak)
  console.log('  已备份:', path.basename(bak))
  return bak
}

// ---------------------------------------------------------------- 主流程

if (MODE === 'status') {
  showStatus()
  process.exit(0)
}

if (MODE !== 'dev' && MODE !== 'npm') {
  console.error('用法: node scripts/switch-mode.mjs [status|dev|npm]')
  process.exit(2)
}

console.log('=== 切换到 ' + (MODE === 'dev' ? '本地开发' : 'npm 正式包') + ' ===')

if (dshRunning()) {
  console.error('\n✗ DSH 正在运行，不能切换。')
  console.error('  重装 node_modules 时 DSH 正在读这个目录，可能装到一半失败。')
  console.error('  请先完全退出 DSH（包括托盘图标），再运行。')
  process.exit(1)
}
console.log('  ✓ DSH 未运行')

const d = readJson(PROFILE_PKG)
const deps = d.dependencies || {}
const localVersion = readJson(path.join(PKG_ROOT, 'package.json')).version
const oldDep = deps[PKG_NAME]

if (MODE === 'dev') {
  // 用正斜杠，和 pnpm 自己写的格式一致
  deps[PKG_NAME] = 'link:' + PKG_ROOT.replace(/\\/g, '/')
} else {
  // 先确认 npm 上真有这个版本，否则装出来是旧包
  const probe = spawnSync('npm', ['view', PKG_NAME + '@' + localVersion, 'version'],
    { encoding: 'utf8', shell: true, timeout: 120000 })
  const seen = String(probe.stdout || '').trim()
  if (seen !== localVersion) {
    console.error('\n✗ npm 上没有 ' + PKG_NAME + '@' + localVersion)
    console.error('  先 npm publish，再切换。')
    console.error('  npm view 输出:', seen || String(probe.stderr || '').slice(0, 120))
    process.exit(1)
  }
  console.log('  ✓ npm 上有 v' + localVersion)
  deps[PKG_NAME] = '^' + localVersion
}

// 备份统一在这里做一次：备份的是「改动前」的 profile，install 失败就靠它回滚
let rollbackBak = null
if (oldDep === deps[PKG_NAME]) {
  console.log('  声明已是 ' + deps[PKG_NAME] + '，不需要改')
} else {
  rollbackBak = backupProfile()
  d.dependencies = deps
  writeJson(PROFILE_PKG, d)
  console.log('  ✓ 声明改为:', deps[PKG_NAME])
}

// 2026-12-04 修的 bug：上面只在「声明变了」时安装。
// 但本次的真实场景是声明已经改成 ^0.28.2、node_modules 里的 junction
// 还指着开发目录——声明没变，安装被跳过，于是永远不一致。
// 正确逻辑：声明匹配后，还要比对实际安装是什么；不一致就重装。
{
  const inst = installedInfo()
  const wantLink = MODE === 'dev'
  const actualLink = inst.kind === 'link'
  const wantNpm = !wantLink
  const actualNpm = inst.kind === 'npm'

  if ((wantLink && actualLink) || (wantNpm && actualNpm && inst.version === localVersion)) {
    console.log('  ✓ 实际安装已是目标状态，跳过 install')
  } else {
    // 关键：pnpm 对已存在的 link 目录会保持原样。
    // 必须先把旧目录删掉，install 才会按新的声明（npm 包）安装。
    try {
      rmSync(INSTALLED, { recursive: true, force: true })
      console.log('  已删除旧安装目录（junction），让 pnpm 按新声明重装')
    } catch (error) {
      console.error('\n✗ 删除旧目录失败:', String(error && error.message ? error.message : error))
      console.error('  可能还有程序占用该目录。确认 DSH 完全退出后重试。')
      process.exit(1)
    }
    const instRun = spawnSync('pnpm', ['install'], {
      cwd: PROFILE, encoding: 'utf8', shell: true, timeout: 900000,
    })
    if (instRun.status !== 0) {
      console.error('\n✗ pnpm install 失败，正在回滚 ...')
      // 回滚的是「改动前」的 profile（声明没变时 rollbackBak 是 null，不用回滚声明）
      if (rollbackBak) copyFileSync(rollbackBak, PROFILE_PKG)
      const back = spawnSync('pnpm', ['install'], {
        cwd: PROFILE, encoding: 'utf8', shell: true, timeout: 900000,
      })
      console.error('  回滚 install:', back.status === 0 ? '成功' : '也失败了，请手动处理')
      console.error('  输出:', String(instRun.stderr || instRun.stdout || '').slice(-400))
      process.exit(1)
    }
    console.log('  ✓ pnpm install 完成')
  }
}

console.log()
showStatus()

// 最终校验：模式和实际安装必须一致
const inst = installedInfo()
const ok = MODE === 'dev'
  ? inst.kind === 'link'
  : (inst.kind === 'npm' && inst.version === localVersion)
console.log()
if (ok) {
  console.log('✓ 切换成功')
} else {
  console.log('✗ 切换后状态不对，请检查上面的「声明依赖」和「实际安装」')
  process.exit(1)
}

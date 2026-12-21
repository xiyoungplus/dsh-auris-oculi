#!/usr/bin/env node
// 2026-12-20 · P2 可选端到端验证（需要本机 librosa / ffmpeg，约 30-50 秒）。
// 默认 npm test 不跑它；用 `npm run test:reuse-e2e` 单独验证真实命中与失效。
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

const ROOT = process.cwd()
const realHome = process.env.DSH_HOME || path.join(homedir(), '.dsh')
const pythonCandidates = [
  process.env.XIYOUNG_PYTHON,
  path.join(realHome, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'),
  path.join(realHome, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'bin', 'python3'),
  'python', 'python3',
].filter(Boolean)
const python = pythonCandidates.find((p) => spawnSync(p, ['-c', 'import librosa, numpy'], { timeout: 20000 }).status === 0)
if (!python) {
  console.log('SKIP: 没找到带 librosa 的 Python；P2 端到端复用需要它')
  process.exit(0)
}

const SANDBOX = mkdtempSync(path.join(tmpdir(), 'auris-p2-e2e-'))
process.env.DSH_HOME = SANDBOX
process.env.XIYOUNG_CONFIG = path.join(SANDBOX, 'config.json')
process.env.XIYOUNG_PYTHON = python
process.env.XIYOUNG_PROSODY_ROOT = path.join(SANDBOX, 'prosody')
process.env.XIYOUNG_ANALYZE_ROOT = path.join(SANDBOX, 'analyze')
process.env.XIYOUNG_PROSODY_CACHE_DIR = path.join(SANDBOX, 'cache-prosody')

const tools = []
const routes = new Map()
const fakeCtx = {
  webServer: { register({ path: p, handler }) { routes.set(p, handler); return () => routes.delete(p) } },
  tools: { register(def) { tools.push(def); return () => {} } },
  effect() {},
  get(name) { return name === 'webServer' ? this.webServer : name === 'tools' ? this.tools : undefined },
}
const host = await import(pathToFileURL(path.join(ROOT, 'index.js')).href)
host.apply(fakeCtx)

function writeWav(file, freq, seconds = 2) {
  const sr = 16000, n = Math.floor(sr * seconds)
  const b = Buffer.alloc(44 + n * 2)
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8)
  b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22)
  b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34)
  b.write('data', 36); b.writeUInt32LE(n * 2, 40)
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(2 * Math.PI * freq * i / sr) * 8000), 44 + i * 2)
  writeFileSync(file, b)
}
const audio = path.join(SANDBOX, 'tone.wav')
writeWav(audio, 220)
const prosody = tools.find((t) => t.name === 'prosody_analyze')
const analyze = tools.find((t) => t.name === 'toolbox_analyze')
assert(prosody && analyze)

const first = await prosody.execute({ source: audio })
assert.equal(first.ok, true, first.error)
assert.equal(first.reused, false)
assert.ok(first.summary)
const second = await prosody.execute({ source: audio })
assert.equal(second.ok, true, second.error)
assert.equal(second.reused, true, '同内容同条件应命中复用')
assert.equal(second.reuseFromJob, first.prosodyId)
assert.match(second.reuseKey, /^[0-9a-f]{64}$/)
assert.notEqual(second.prosodyId, first.prosodyId, '复用仍生成独立任务目录')
assert.deepEqual(second.summary, first.summary, '复用的摘要与原分析一致')

const forced = await prosody.execute({ source: audio, reuse: false })
assert.equal(forced.ok, true, forced.error)
assert.equal(forced.reused, false, 'reuse:false 必须重新分析')

const analyzed = await analyze.execute({ source: audio, only: 'audio', waitSeconds: 300 })
assert.equal(analyzed.ok, true, analyzed.error)
assert.equal(analyzed.audioReused, true, 'toolbox_analyze 声音侧应复用同键结果')
assert.equal(analyzed.audio.reused, true)
assert.match(analyzed.audio.reuseKey, /^[0-9a-f]{64}$/)

writeWav(audio, 330)
const changed = await prosody.execute({ source: audio })
assert.equal(changed.ok, true, changed.error)
assert.equal(changed.reused, false, '同路径改内容必须失效')
const changedAgain = await prosody.execute({ source: audio })
assert.equal(changedAgain.reused, true, '新内容重新分析后可以再次复用')
assert.notEqual(changedAgain.reuseKey, second.reuseKey, '新内容应有新 key')

// 反过来：toolbox_analyze 声音侧先真实跑完并入索引，随后 prosody_analyze 应能读到它。
writeWav(audio, 440)
const analyzeFresh = await analyze.execute({ source: audio, only: 'audio', waitSeconds: 300 })
assert.equal(analyzeFresh.ok, true, analyzeFresh.error)
assert.equal(analyzeFresh.audioReused, false, '新内容应由 toolbox_analyze 真实分析')
const fromAnalyze = await prosody.execute({ source: audio })
assert.equal(fromAnalyze.ok, true, fromAnalyze.error)
assert.equal(fromAnalyze.reused, true, 'prosody_analyze 应能复用 toolbox_analyze 的声音结果')
assert.equal(fromAnalyze.reuseFromJob, analyzeFresh.analyzeId)
assert.ok(existsSync(path.join(SANDBOX, 'cache-prosody', 'reuse-index.json')))
rmSync(SANDBOX, { recursive: true, force: true })
console.log('P2 end-to-end reuse checks passed')

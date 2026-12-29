// 2026-12-20 · P2：内容级复用键的纯函数回归（不启动模型）。
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import {
  buildProsodyReuseKey, clearFileFingerprintCache, fileFingerprint, stableJsonStringify,
} from '../lib/prosody-reuse.mjs'
import { hashPythonSources } from '../src/core/python-source-hash.js'

const dir = mkdtempSync(path.join(tmpdir(), 'auris-reuse-'))
const a = path.join(dir, 'a.wav')
const b = path.join(dir, 'b.wav')
const baseFile = path.join(dir, 'base.json')
writeFileSync(a, Buffer.from('alpha-content-001'))
writeFileSync(b, Buffer.from('compare-content-002'))
writeFileSync(baseFile, Buffer.from('{"x":1}'))

const base = {
  sourcePath: a,
  options: { duration: 10, noSpeaker: false, language: 'zh' },
  scriptHash: 'script-1',
  runtimeFingerprint: 'runtime-1',
}
const k1 = await buildProsodyReuseKey(base)
assert.ok(k1 && /^[0-9a-f]{64}$/.test(k1))
assert.equal(k1, await buildProsodyReuseKey({ ...base }))
assert.equal(k1, await buildProsodyReuseKey({
  ...base,
  options: { language: 'zh', noSpeaker: false, duration: 10 },
}), '对象键顺序不能改变 key')
assert.equal(k1, await buildProsodyReuseKey({ ...base, sourcePath: a }), '同路径同内容应稳定')

assert.notEqual(k1, await buildProsodyReuseKey({ ...base, options: { ...base.options, duration: 11 } }), '时长变化必须失效')
assert.notEqual(k1, await buildProsodyReuseKey({ ...base, options: { ...base.options, hop: 0.02 } }), 'hop 变化必须失效')
assert.notEqual(k1, await buildProsodyReuseKey({ ...base, options: { ...base.options, language: 'en' } }), '语言变化必须失效')
assert.notEqual(k1, await buildProsodyReuseKey({ ...base, options: { ...base.options, noSpeaker: true } }), 'noSpeaker 变化必须失效')
assert.notEqual(k1, await buildProsodyReuseKey({ ...base, scriptHash: 'script-2' }), '脚本内容变化必须失效')
assert.notEqual(k1, await buildProsodyReuseKey({ ...base, runtimeFingerprint: 'runtime-2' }), '运行时指纹变化必须失效')
assert.notEqual(k1, await buildProsodyReuseKey({ ...base, comparePath: b }), 'compare 不能与无 compare 混用')
assert.notEqual(k1, await buildProsodyReuseKey({ ...base, baselinePath: baseFile }), 'baseline 不能与无 baseline 混用')
assert.equal(await buildProsodyReuseKey({ ...base, sourcePath: path.join(dir, 'missing.wav') }), null)
assert.equal(await buildProsodyReuseKey({ ...base, comparePath: path.join(dir, 'missing-compare.wav') }), null,
  '没有 compare 内容指纹时宁可不复用')
assert.equal(await buildProsodyReuseKey({ ...base, baselinePath: path.join(dir, 'missing-baseline.json') }), null,
  '没有 baseline 内容指纹时宁可不复用')

// 同一路径、同大小，但 mtime 变了也要重新算并得到不同 key（真实内容变化场景）。
const before = await fileFingerprint(a)
writeFileSync(a, Buffer.from('ALPHA-content-001')) // 同长度，内容不同
const later = new Date(Date.now() + 2000)
utimesSync(a, later, later)
const after = await fileFingerprint(a)
assert.notEqual(before.hash, after.hash, '同长度内容变化必须产生新指纹')
assert.notEqual(k1, await buildProsodyReuseKey(base), '同路径内容变化必须失效')

// 显式清缓存也不能让旧值回来。
clearFileFingerprintCache()
assert.equal((await fileFingerprint(a)).hash, after.hash)
assert.equal(stableJsonStringify({ b: 1, a: 2 }), stableJsonStringify({ a: 2, b: 1 }))
assert.equal(stableJsonStringify({ a: 2, b: undefined }), '{"a":2}')
rmSync(dir, { recursive: true, force: true })

// P2 规范化曾把未传的阈值写成 null；Number(null)=0 会把默认阈值覆盖成 0。
// Host 已拆分：changesEnvOverrides 位于 src/core/runtime.js。
const indexSource = readFileSync(new URL('../src/core/runtime.js', import.meta.url), 'utf8')
const changesFn = indexSource.match(/^function changesEnvOverrides\(options = \{\}\) \{[\s\S]*?^\}$/m)
assert(changesFn, '找不到 changesEnvOverrides 源码')
const ctx = {}
vm.createContext(ctx)
vm.runInContext(changesFn[0] + '\nthis.fn = changesEnvOverrides', ctx)
const envOf = (options) => JSON.parse(JSON.stringify(ctx.fn(options)))
assert.deepEqual(envOf({ pitchJumpSemitone: null, minGapSec: null, loudnessFloorDb: undefined }),
  {}, '未传的阈值不能变成 0 覆盖默认配置')
assert.deepEqual(envOf({ pitchJumpSemitone: 6 }), { XIYOUNG_CHANGES_PITCH_JUMP_SEMITONE: '6' })
assert.deepEqual(envOf({ minGapSec: 0 }), { XIYOUNG_CHANGES_MIN_GAP_SEC: '0' }, '显式 0 仍应生效')

// Python 拆包后：入口或 lib/auris/** 任一文件变化都必须改变缓存脚本哈希。
// 用独立临时目录造 fixture（上面的 dir 已清理，不能复用）。
const pyRoot = mkdtempSync(path.join(tmpdir(), 'auris-pyhash-'))
const pyDir = path.join(pyRoot, 'lib')
const pyEntry = path.join(pyDir, 'prosody.py')
const pyPkg = path.join(pyDir, 'auris')
const pyA = path.join(pyPkg, 'a.py')
mkdirSync(pyDir, { recursive: true })
mkdirSync(pyPkg, { recursive: true })
writeFileSync(pyEntry, 'import auris.a\n')
writeFileSync(pyA, 'VALUE = 1\n')
const pyHash1 = hashPythonSources(pyEntry)
writeFileSync(pyA, 'VALUE = 2\n')
assert.notEqual(hashPythonSources(pyEntry), pyHash1, 'lib/auris 内部模块内容变化必须改变脚本哈希')
writeFileSync(path.join(pyPkg, 'b.py'), 'VALUE = 3\n')
assert.notEqual(hashPythonSources(pyEntry), pyHash1, '新增 lib/auris 模块必须改变脚本哈希')
assert.match(hashPythonSources(pyEntry), /^[0-9a-f]{64}$/)
// 相对路径也进哈希：内容一样、路径不同，指纹也必须不同。
writeFileSync(path.join(pyPkg, 'renamed.py'), 'VALUE = 2\n')
assert.notEqual(
  hashPythonSources(pyEntry, [pyEntry, pyA]),
  hashPythonSources(pyEntry, [pyEntry, path.join(pyPkg, 'renamed.py')]),
  '相对路径必须进入脚本哈希'
)
rmSync(pyRoot, { recursive: true, force: true })

// 接线回归：reuse.js 的 prosodyScriptHash() 必须真的哈希整套源码，不能只哈希 facade。
const { prosodyScriptHash } = await import('../src/modules/prosody/reuse.js')
const { PROSODY_SCRIPT } = await import('../src/core/paths.js')
const realFullHash = hashPythonSources(PROSODY_SCRIPT)
const realFacadeOnly = hashPythonSources(PROSODY_SCRIPT, [PROSODY_SCRIPT])
assert.equal(prosodyScriptHash(), realFullHash, 'prosodyScriptHash 必须哈希 prosody.py + lib/auris/** 整套源码')
assert.notEqual(realFullHash, realFacadeOnly, '默认指纹必须覆盖 lib/auris 模块（不能只哈希 facade）')
console.log('P2 prosody reuse key checks passed')

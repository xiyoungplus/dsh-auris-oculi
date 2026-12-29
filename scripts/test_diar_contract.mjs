// P1：实际后处理函数（从 index.js 提取，不复制改写）。只在临时目录造数据。
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import vm from 'node:vm'
import { waitForDiarize } from '../src/modules/speakers/jobs.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// Host 已拆分：说话人相关实现位于 src/modules/speakers/（每个函数从所在模块原样提取）。
const SPEAKERS = path.join(ROOT, 'src', 'modules', 'speakers')
const jobsSrc = readFileSync(path.join(SPEAKERS, 'jobs.js'), 'utf8')
const renderSrc = readFileSync(path.join(SPEAKERS, 'render.js'), 'utf8')
const toolsSrc = readFileSync(path.join(SPEAKERS, 'tools.js'), 'utf8')
const scope = {
  readFileSync, existsSync, path, toolHandlers: {}, jobs: [],
  grant: () => {},
}
vm.createContext(scope)
for (const [fileSrc, start, stop] of [
  [renderSrc, 'function diarizeReview(', '\nfunction publicDiarizeResult('],
  [renderSrc, 'function publicDiarizeResult(', '\nfunction diarizeToolResult('],
  [jobsSrc, 'function readDiarizePayload(', '\nasync function waitForDiarize('],
  [renderSrc, 'function diarizeToolResult(', '\nexport {'],
  [toolsSrc, 'const speakerDiarizeTool =', '\nexport {'],
]) {
  const at = fileSrc.indexOf(start)
  assert(at >= 0, 'missing ' + start)
  const end = fileSrc.indexOf(stop, at)
  assert(end > at, 'missing delimiter after ' + start)
  vm.runInContext(fileSrc.slice(at, end) + '\nthis.toolHandlers.' + (start.startsWith('function') ? start.slice(9, -1) : 'tool') + ' = ' + (start.startsWith('const') ? 'speakerDiarizeTool' : start.slice(9, -1)), scope)
}
const { tool: tool, publicDiarizeResult: rawView, diarizeToolResult: resultView, readDiarizePayload } = scope.toolHandlers
const root = mkdtempSync(path.join(tmpdir(), 'auris-p1-'))
function job(payload, status = 'done') {
  const id = 'p1-' + (jobCount++)
  const outDir = path.join(root, id)
  mkdirSync(outDir)
  writeFileSync(path.join(outDir, 'diarization.json'), JSON.stringify(payload))
  return { id, status, source: 'synthetic.wav', outDir, log: [] }
}
let jobCount = 0
const input = (extra = {}) => ({ duration: 30, backend: 'resemblyzer', speakerCount: 1, trustworthy: true,
  segments: [{ speaker: 0, start: 0, end: 30 }], groups: [{ speaker: 0 }], caveats: ['non-speaker diagnostic'], ...extra })
for (const [name, view] of [['tool', resultView], ['public', rawView]]) {
  const original = input()
  const x = view(job(original))
  assert.equal(x.resultStatus, 'unverified', name)
  if (name === 'tool') assert.equal(x.ok, false, name)
  assert.equal(x.speakerCount, null, name)
  assert.deepEqual(JSON.parse(JSON.stringify(x.segments)), [], name); assert.deepEqual(JSON.parse(JSON.stringify(x.groups)), [], name)
  assert.equal(x.alternativeTool, 'speaker_compare', name)
  assert.match(name === 'tool' ? x.note : x.resultGuidance.text, /speaker_compare/, name)
  assert.equal(original.segments.length, 1, '只降级公开视图，不改候选原记录')
  const raw = rawView(job(original)); assert.equal(raw.resultStatus, 'unverified')
  const model = tool.output.render({}, x)[0].text
  assert.match(model, /speaker_compare|已返回实验性分组候选/); assert.doesNotMatch(model, /分出 \d+ 个声音|说话人 1/); assert.doesNotMatch(model, /已验证|身份已确认/)
}
const py = { backend: 'pyannote', trustworthy: true, skippedByPrecheck: false, groups: [{ speaker: 0 }, { speaker: 1 }],
  segments: [{ speaker: 0, start: 1, end: 3 }, { speaker: 1, start: 3, end: 5 }], duration: 10,
  speakerConstraint: { backend: 'pyannote', kind: 'exact', value: 2, countSource: 'call' },
  resultStatus: { version: 'diarize-v1', reason: 'raw_candidate', trustworthy: true } }
{
  const x = resultView(job(structuredClone(py)))
  assert.equal(x.resultStatus, 'needs_review'); assert.equal(x.resultGuidance.reason, 'raw_candidate')
  assert.equal(x.segments.length, 2); assert.equal(x.speakerCount, null); assert.equal(x.trustworthy, true)
  const rendered = tool.output.render({}, x)[0].text
  assert.match(rendered, /实验性候选分组/); assert.doesNotMatch(rendered, /说话人 1/)
  const http = rawView(structuredClone(py)); assert.equal(http.resultStatus, 'needs_review'); assert.equal(http.speakerCount, null)
  const same = resultView({ id: 'unloaded', status: 'done', outDir: path.join(root, 'unloaded'), source: 'synthetic.wav', log: [] })
  assert.equal(same.ok, false, '无法读取磁盘时不得给成功或确认结论')
}
for (const variation of [
  { skippedByPrecheck: true, skippedByForced: false, resultStatus: undefined }, { resultStatus: { version: 'diarize-v1', reason: 'raw_candidate' } },
  { resultStatus: { version: 'diarize-v1', reason: 'raw_candidate', trustworthy: false } },
  { speakerConstraint: { backend: 'pyannote', kind: 'exact', value: 2, countSource: 'config' } },
  { segments: [{ speaker: 0, start: 1, end: 50 }, { speaker: 1, start: 3, end: 5 }] },
  { speakerConstraint: { backend: 'pyannote', kind: 'auto', value: 2 } }, { segments: [{ speaker: 3, start: 0, end: 1 }] },
  { segments: [] }, { duration: 0 }, { resultStatus: { version: 'diarize-v1', reason: 'raw_candidate', trustworthy: true }, backend: 'resemblyzer' },
]) {
  const x = JSON.parse(JSON.stringify(rawView({ ...structuredClone(py), ...variation })))
  assert.equal(x.resultStatus, 'unverified'); assert.deepEqual(x.groups, []); assert.deepEqual(x.segments, []); assert.equal(x.speakerCount, null)
}
assert.equal(resultView(job({}, 'running')).resultStatus, 'running')
assert.equal(resultView(job({ error: 'decode bad' }, 'error')).resultStatus, 'error')
assert.equal(resultView(job({}, 'error')).ok, false)
assert.equal(tool.name, 'speaker_diarize')
assert.match(tool.description, /默认不要调用/); assert.match(tool.description, /speaker_compare/)
assert.equal(tool.parameters.properties.backend.default, undefined, '不改默认后端')
assert.equal(tool.parameters.properties.maxSpeakers.type, 'integer')
// 存储层的兼容检查：已有诊断仍是原文，没有新协议的 Pyannote 证据不得升级成候选。
{
  const other = resultView(job({ ...structuredClone(py), resultStatus: undefined }))
  assert.equal(other.resultStatus, 'unverified'); assert.deepEqual(JSON.parse(JSON.stringify(other.segments)), [])
  const noend = resultView(job({ ...structuredClone(py), segments: [{ speaker: 0, start: 1 }, { speaker: 1, start: 3, end: 5 }] }))
  assert.equal(noend.resultStatus, 'unverified')
  assert.match(tool.output.render({}, noend)[0].text, /speaker_compare|无可用最终结果/)
}
rmSync(root, { recursive: true, force: true })
{
  const started = Date.now()
  const done = await waitForDiarize({ status: 'unverified' }, 5000)
  assert.equal(done.status, 'unverified')
  assert.ok(Date.now() - started < 1000, 'unverified 是终态，waitForDiarize 不应等到超时')
}
console.log('P1 contract checks passed')

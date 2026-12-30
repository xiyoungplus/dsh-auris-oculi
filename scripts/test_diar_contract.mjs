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
// 0.40：逐行对齐提示参数与新字段 schema（都只是候选，不改 unverified/needs_review）。
assert.equal(tool.parameters.properties.aligned.type, 'string')
assert.match(tool.parameters.properties.aligned.description, /不改变 unverified\/needs_review/)
for (const [key, type] of [['overlaps', 'array'], ['overlapCount', 'integer'], ['tracks', 'array'],
  ['trackCount', 'integer'], ['qaPairs', 'array'], ['qaConflicts', 'array'], ['clusterHints', 'object']]) {
  assert.equal(tool.output.schema.properties[key].type, type, key)
}
assert.ok(tool.output.schema.properties.qaError.oneOf, 'qaError 允许 string|null')
// aligned 相对路径：tools.js 在 execute 里先 trim/去引号并 path.resolve，文件不存在时抛清晰错误；
// jobs.js 在 startDiarize 里也做 path.resolve，避免子进程 cwd=DIARIZE_ROOT 时找不到相对路径。
assert.match(toolsSrc, /aligned:\s*alignedPath,/, 'execute 应把归一化后的 aligned 绝对路径传给 startDiarize')
assert.match(toolsSrc, /alignedPath\s*=\s*path\.resolve\(alignedRaw\)/, 'execute 应 path.resolve aligned')
assert.match(toolsSrc, /if\s*\(!existsSync\(alignedPath\)\)/, 'execute 应检查 aligned 文件存在')
assert.match(toolsSrc, /speaker_diarize: 找不到 aligned JSON 文件/, 'aligned 缺失应有清晰错误文案')
assert.match(toolsSrc, /String\(args\.aligned\)\.trim\(\)\.replace\(\/\^"\(\.\*\)"\$\/, '\$1'\)\.trim\(\)/, 'aligned 应先 trim/去引号')
assert.match(jobsSrc, /args\.push\('--aligned', path\.resolve\(String\(options\.aligned\)\)\)/, 'startDiarize 应把 --aligned 归一化为绝对路径')
// 0.40：候选模式才透传 overlaps/tracks/qaPairs/qaConflicts/clusterHints，渲染带上新摘要。
{
  const overlap = { start: 1, end: 2, duration: 1, speakers: [0, 1], segmentIds: [0, 1], note: '候选组重叠；只表示两个匿名候选组在同一时段有发言，不判断真实身份或谁打断谁。' }
  const track = (speaker, start, end) => ({ speaker, start, end, totalSec: 2, segmentCount: 1, segmentIds: [0], note: '匿名候选组；编号只在本文件本次运行内有效，不是身份。' })
  const qa = { questionId: 0, answerId: 1, questionText: '你听清了吗？', answerText: '对的',
    questionCluster: 0, answerCluster: 0, sameCluster: true, reason: 'qa_adjacency_same_cluster' }
  const hints = { '0': { acousticCluster: '0', mixed: true, reason: 'qa_adjacency_same_cluster', lineIds: [0, 1], note: '同一匿名候选簇内出现疑问句→肯定回答；可能是混簇，不确认真实身份。' } }
  const extra = { overlaps: [overlap], tracks: [track(0, 1, 3), track(1, 3, 5)],
    qaPairs: [qa], qaConflicts: [qa], clusterHints: hints }
  const cand = { ...structuredClone(py), ...structuredClone(extra) }
  const x = resultView(job(cand))
  assert.equal(x.resultStatus, 'needs_review')
  assert.equal(x.overlaps.length, 1); assert.equal(x.overlapCount, 1)
  assert.equal(x.tracks.length, 2); assert.equal(x.trackCount, 2)
  assert.equal(x.qaPairs.length, 1); assert.equal(x.qaConflicts.length, 1)
  assert.equal(x.clusterHints['0'].mixed, true); assert.equal(x.qaError, null)
  const rendered = tool.output.render({}, x)[0].text
  for (const needle of ['匿名候选组摘要', '重叠候选', '同簇问答结构冲突', '候选组结构提示']) {
    assert.ok(rendered.includes(needle), '渲染缺少：' + needle)
  }
  assert.match(rendered, /候选组 1：1 段，共 2\.0 秒，跨度 1\.00–3\.00s/)
  assert.match(rendered, /候选组 1 \/ 2/)
  assert.match(rendered, /行 0 → 行 1/)
  assert.match(rendered, /mixed=true; 行 0 \/ 1/)
  assert.match(rendered, /不是身份/)
  assert.match(rendered, /不判断身份或谁打断谁/)
  assert.doesNotMatch(rendered, /说话人 1|身份已确认|已验证|就是同一个人/)
  const view = rawView(structuredClone(cand))
  assert.equal(view.resultStatus, 'needs_review')
  assert.equal(view.overlaps.length, 1); assert.equal(view.tracks.length, 2)
  assert.equal(view.qaPairs.length, 1); assert.equal(view.qaConflicts.length, 1)
  assert.equal(view.clusterHints['0'].mixed, true)
  // 非候选模式：新字段一律为空，不把候选结构当证据放出去。
  const non = resultView(job({ ...input(), ...structuredClone(extra) }))
  assert.equal(non.resultStatus, 'unverified')
  for (const key of ['overlaps', 'tracks', 'qaPairs', 'qaConflicts']) assert.deepEqual(JSON.parse(JSON.stringify(non[key])), [], key)
  assert.equal(non.overlapCount, 0); assert.equal(non.trackCount, 0)
  assert.deepEqual(JSON.parse(JSON.stringify(non.clusterHints)), {})
  assert.equal(non.qaError, null)
  const nonView = rawView(job({ ...input(), ...structuredClone(extra) }))
  for (const key of ['overlaps', 'tracks', 'qaPairs', 'qaConflicts']) assert.deepEqual(JSON.parse(JSON.stringify(nonView[key])), [], key)
  assert.deepEqual(JSON.parse(JSON.stringify(nonView.clusterHints)), {})
  // qaError 只提示检查未完成，不产生问答候选。
  const err = resultView(job({ ...structuredClone(py), qaError: 'aligned JSON 解析失败' }))
  assert.equal(err.qaError, 'aligned JSON 解析失败')
  assert.deepEqual(JSON.parse(JSON.stringify(err.qaPairs)), [])
  assert.match(tool.output.render({}, err)[0].text, /问答结构检查未完成：aligned JSON 解析失败/)
  // 截断提示：overlaps/tracks 最多 12 条，qaConflicts/clusterHints 最多 8 条。
  const many = { ...structuredClone(py),
    overlaps: Array.from({ length: 13 }, () => structuredClone(overlap)),
    tracks: Array.from({ length: 13 }, (_, i) => track(i, i, i + 1)),
    qaConflicts: Array.from({ length: 9 }, (_, i) => ({ ...structuredClone(qa), questionId: i, answerId: i + 1 })),
    clusterHints: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [String(i), structuredClone(hints['0'])])),
  }
  const capped = tool.output.render({}, resultView(job(many)))[0].text
  assert.match(capped, /…还有 1 处，见 overlaps。/)
  assert.doesNotMatch(capped, /候选组 13：/)
  assert.doesNotMatch(capped, /行 8 → 行 9/)
  assert.doesNotMatch(capped, /候选组 9: mixed=true/)
}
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

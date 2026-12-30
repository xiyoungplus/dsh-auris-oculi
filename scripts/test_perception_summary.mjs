// 2026-12-21 · perceptionSummary：摘要字段与默认/详细回执的契约回归。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import vm from 'node:vm'
import { buildPerceptionSummary, perceptionSummaryLines, transcriptStatusLabel, localPitchLine } from '../lib/perception-summary.mjs'
import { metricWarningLines, metricWarningsForSummary } from '../lib/metric-guidance.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const summary = {
  duration: 19.92, charsPerSec: 3.49, speechDensity: 0.78, silenceRatio: 0.18,
  f0Median: 242.27, semitoneRange: 12.35, voicedRatio: 0.70, unvoicedRatio: 0.12,
  highlights: [{
    name: '音域', shown: '7.2 半音', value: 7.2, how: '位于参考区间内、偏低侧',
    why: '参考区间 6–16（启发式，不是诊断阈值），实际 7.2 半音',
    localPitch: {
      glideCount: 4, upCount: 2, downCount: 2, maxSemitones: 3.9,
      first: { start: 2.12, end: 2.48, direction: 'down', semitones: 3.9 },
    },
  }],
  metricWarnings: [],
}
const glides = [
  { start: 2.12, end: 2.48, direction: 'down', semitones: 3.9, seconds: 0.36 },
  { start: 2.77, end: 3.01, direction: 'up', semitones: 3.1, seconds: 0.24 },
  { start: 5.21, end: 5.38, direction: 'up', semitones: 3.4, seconds: 0.17 },
  { start: 5.68, end: 5.87, direction: 'down', semitones: 3.9, seconds: 0.19 },
]
const changeSummary = { count: 2, byKind: { silence: 2 }, note: '共 2 处变化：停顿 2 次' }
const base = {
  summary,
  contentClass: { kind: 'speech', trustworthy: true },
  suspectedNonSpeech: false,
  transcript: '这是测试转写。',
  transcriptStatus: 'ok',
  transcriptPostprocess: { status: 'applied' },
  segments: [{}, {}],
  changes: [{ at: 8.47, kind: 'silence', note: '停顿 1.1 秒' }, { at: 14.94, kind: 'silence', note: '停顿 0.6 秒' }],
  changeSummary,
}
const ps = buildPerceptionSummary(base)
assert.equal(ps.version, 'perception-v1')
assert.equal(ps.kind, 'speech')
assert.equal(ps.kindLabel, '人声说话')
assert.equal(ps.durationSec, 19.92)
assert.equal(ps.transcript.usable, true)
assert.equal(ps.transcript.postprocessStatus, 'applied')
assert.equal(ps.transcriptSegments, 2)
assert.equal(ps.changes.count, 2)
assert.equal(ps.changes.first.at, 8.47)
assert.equal(ps.speechRateCharsPerSec, 3.49)
assert.equal(ps.silenceRatio, 0.18)
assert.equal(ps.localPitch, null)
assert(ps.limits.some((x) => /情绪/.test(x)) && ps.limits.some((x) => /身份/.test(x)))
assert.deepEqual(ps.followUp.map((x) => x.id), ['detailed_metrics', 'speaker_compare', 'review_range'])
assert.equal(buildPerceptionSummary({ ...base, contentClass: { kind: 'nonSpeech' }, suspectedNonSpeech: true }).kind, 'nonSpeech')
assert.deepEqual(buildPerceptionSummary({ ...base, contentClass: { kind: 'nonSpeech' }, suspectedNonSpeech: true }).followUp.map((x) => x.id),
  ['detailed_metrics', 'review_range'])
assert.equal(buildPerceptionSummary({ ...base, transcript: '', transcriptStatus: 'empty' }).transcript.usable, false)
assert.equal(buildPerceptionSummary({}).kind, 'unknown')

const text = perceptionSummaryLines(ps).join('\n')
assert.match(text, /【感知摘要】[\s\S]*声音类型：人声说话/)
assert.match(text, /转写：可用/)
assert.match(text, /变化点：共 2 处/)
assert.match(text, /首个变化点：8\.47 秒/)
assert.match(text, /本段语速：约 3\.5 字\/秒/)
assert.match(text, /本段静音占比：约 18%/)
assert.match(text, /不能据此判断.*情绪.*身份/)
assert.match(text, /静音占比.*不等于录音质量差或背景噪音多/)
assert.doesNotMatch(text, /较快|语气|愤怒/)
assert.match(text, /下一步可核对：.*detail:"full".*speaker_compare.*start, duration/)
assert.doesNotMatch(text, /需要转写/)
assert.match(text, /文字后处理：已完成/)
assert.doesNotMatch(text, /applied/)
assert.doesNotMatch(text, /局部音高/)
const glidePs = buildPerceptionSummary({ ...base, summary: { ...summary, pitchGlides: glides } })
assert.equal(glidePs.localPitch.glideCount, 4)
assert.equal(glidePs.localPitch.upCount, 2)
assert.equal(glidePs.localPitch.downCount, 2)
assert.equal(glidePs.localPitch.maxSemitones, 3.9)
const glideText = perceptionSummaryLines(glidePs).join('\n')
assert.match(glideText, /局部音高：4 次 ≥3 半音滑移/)
assert.match(glideText, /↑2\/↓2/)
assert.match(glideText, /最大 3\.9 半音/)
assert.match(glideText, /2\.12–2\.48s ↓3\.9/)
assert.match(glideText, /detail:"full"/)
assert.doesNotMatch(glideText, /语调平/)
const emptyGlides = buildPerceptionSummary({ ...base, summary: { ...summary, pitchGlides: [] } })
assert.equal(emptyGlides.localPitch.glideCount, 0)
assert.match(perceptionSummaryLines(emptyGlides).join('\n'), /未检测到 ≥3 半音滑移/)
assert.equal(transcriptStatusLabel('punct'), '只有标点或语气词')
assert.equal(transcriptStatusLabel('no_model'), '未安装或不可用语音模型')
assert.equal(transcriptStatusLabel('no_speech_detected'), '未检测到可转写语音（预检跳过）')
const punct = buildPerceptionSummary({ ...base, transcript: '。', transcriptStatus: 'punct' })
assert.equal(punct.transcript.usable, false)
assert.match(perceptionSummaryLines(punct).join('\n'), /只有标点或语气词/)
assert.doesNotMatch(perceptionSummaryLines(punct).join('\n'), /\bpunct\b/)

// 取真实 prosody render，确认默认 brief 不铺开数字，detail full 仍保留完整指标与 P5 边界。
// Host 已拆分：工具定义位于 src/modules/prosody/tools.js。
const source = readFileSync(path.join(ROOT, 'src', 'modules', 'prosody', 'tools.js'), 'utf8')
const start = source.indexOf('const prosodyAnalyzeTool = {')
const end = source.indexOf('\nexport {', start)
assert(start > 0 && end > start)
const sandbox = { metricWarningLines, perceptionSummaryLines, localPitchLine }
vm.createContext(sandbox)
vm.runInContext(source.slice(start, end) + '\nthis.tool = prosodyAnalyzeTool', sandbox)
const { tool } = sandbox
const value = {
  ok: true, status: 'done', prosodyId: 'perception-fixture', detail: 'brief',
  summary, perceptionSummary: ps, transcript: base.transcript, transcriptStatus: 'ok',
  transcriptCaveat: '自动识别，引用前核对。', transcriptPostprocess: { status: 'applied' },
  suspectedNonSpeech: false, nonSpeechReasons: [], caveats: ['示例 caveat：只在本段成立。'], metricWarnings: metricWarningsForSummary(summary),
}
const brief = tool.output.render({ detail: 'brief' }, value).map((x) => x.text).join('\n')
assert.match(brief, /【感知摘要】/)
assert.match(brief, /声音类型：人声说话/)
assert.match(brief, /【转写】/)
assert.match(brief, /detail:"full"/)
assert.match(brief, /示例 caveat/)
assert.doesNotMatch(brief, /值得先看|基频中位|浊音 .*清音|metricWarnings/)
assert.doesNotMatch(brief, /较快|语气|愤怒/)

const full = tool.output.render({ detail: 'full' }, { ...value, detail: 'full' }).map((x) => x.text).join('\n')
assert.match(full, /值得先看/)
assert.match(full, /按偏离参考区间中点/)
assert.match(full, /基频中位/)
assert.match(full, /metricWarnings|读数字前看边界/)
assert.match(full, /【感知摘要】/)
assert.match(full, /示例 caveat/)
assert.match(full, /依据：参考区间 6–16/)
assert.match(full, /局部音高：4 次 ≥3 半音滑移/)
assert.doesNotMatch(full, /语调平/)

const warned = tool.output.render({}, { ...value, suspectedNonSpeech: true, nonSpeechReasons: ['像噪声'], perceptionSummary: buildPerceptionSummary({ ...base, suspectedNonSpeech: true, contentClass: { kind: 'nonSpeech' } }) }).map((x) => x.text).join('\n')
assert.match(warned, /疑似非人声/)
// 2026-12-21：停顿不再推测“换人说话”。
assert.doesNotMatch(readFileSync(path.join(ROOT, 'lib', 'prosody.py'), 'utf8'), /可能是换段、换人或换气/)
console.log('perception summary checks passed')

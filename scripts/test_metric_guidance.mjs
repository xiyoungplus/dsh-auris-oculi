// 2026-12-20 · P5：不跑模型，直接验证给定摘要生成的内联边界与真实渲染顺序。
import assert from 'node:assert/strict'
import { readFileSync, globSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { metricWarningsForSummary, metricWarningLines } from '../lib/metric-guidance.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const full = {
  lufsIntegrated: -18.2, lufsRange: 7.2, dbRange: 11.4, dbStd: 2.8, dbMedian: -17,
  dbMax: -3, dbInterSegStd: 1.4, dbIntraSegStd: 0.6, dbSwing: 1.4, dbJitter: 0.6,
  pitchOscillationMedian: 0.31, pitchOscillationP90: 0.56, pitchOscillationRate: 8.2,
  f0Median: 160, ref_hz: 154, trendSemitone: 0.4, semitoneRange: 8.1,
  spectralCentroid: 1320, spectralRolloff: 2800, spectralFlatness: -3.2,
  hnrMedian: 15.1, hnrP10: 9.4,
}
assert.deepEqual(metricWarningsForSummary(null), [])
assert.deepEqual(metricWarningsForSummary({}), [])
assert.deepEqual(metricWarningsForSummary({ duration: 30, voicedRatio: 0.5 }), [])
assert.deepEqual(metricWarningLines([]), [])
const notice = metricWarningsForSummary(full)
assert.deepEqual(notice.map((w) => w.id), [
  'loudness_scope', 'pitch_oscillation_not_jitter', 'vocal_reference_is_local', 'spectral_is_condition_dependent',
])
assert.match(notice[0].message, /lufsIntegrated[\s\S]*lufsRange[\s\S]*dbRange[\s\S]*同一条音频内/)
assert.match(notice[0].message, /不能跨录音比较[\s\S]*Praat shimmer/)
assert.match(notice[1].message, /3–12 Hz[\s\S]*jitter[\s\S]*百分比[\s\S]*不.*诊断|3–12 Hz[\s\S]*jitter[\s\S]*百分比/)
assert.match(notice[2].message, /ref_hz[\s\S]*基准[\s\S]*semitoneRange/)
assert.match(notice[3].message, /频谱[\s\S]*跨设备[\s\S]*未验证/)
assert(notice[0].fields.includes('dbIntraSegStd') && notice[0].fields.includes('dbSwing'))
assert(notice.every((w) => w.message.length < 340))

// 只给实际返回的指标，不贴不相关的警告；数值本身不被改动。
const given = { duration: 6, pitchOscillationMedian: null, semantic: { note: 'not a metric' } }
Object.freeze(given)
assert.deepEqual(metricWarningsForSummary(given), [])
const onlyDb = { dbRange: 12.3, hnrMedian: 11 }
const mixed = metricWarningsForSummary(onlyDb)
assert.deepEqual(mixed.map((w) => w.id), ['loudness_scope', 'spectral_is_condition_dependent'])
assert.deepEqual(mixed[0].fields, ['dbRange'])
assert.equal(onlyDb.dbRange, 12.3)
const analyzerOnly = metricWarningsForSummary({ f0Median: 147.2, ref_hz: 141.8 })
assert.deepEqual(analyzerOnly.map((w) => w.id), ['vocal_reference_is_local'])
assert.deepEqual(analyzerOnly[0].fields, ['f0Median', 'ref_hz'])
assert.match(analyzerOnly[0].message, /不能把基频差异直接当作同一个人或不同人的判定/)

// 从真实工具定义取 render（依赖工具自身，不用复制文案）。
// Host 已拆分：源码级断言读全部 Host 文件；工具定义在 src/modules/prosody/tools.js。
const source = ['index.js', ...globSync('src/{contracts,core,modules,host}/**/*.js', { cwd: ROOT }).sort()]
  .map((f) => readFileSync(path.join(ROOT, f), 'utf8')).join('\n')
assert.match(source, /metricWarnings:\s*metricWarningsForSummary\(summary\)/)
assert.match(source, /audio:\s*audio\s*\?\s*\{[\s\S]{0,1800}metricWarnings:\s*metricWarningsForSummary\(summary \? \{ f0Median: summary\.f0Median, ref_hz: summary\.ref_hz \} : null\)[\s\S]{0,800}voicedRatio:/)
assert.match(source, /metricWarnings:\s*\{\s*type:\s*'array'\s*\}/)
const toolSource = readFileSync(path.join(ROOT, 'src', 'modules', 'prosody', 'tools.js'), 'utf8')
const start = toolSource.indexOf('const prosodyAnalyzeTool = {')
const end = toolSource.indexOf('\nexport {', start)
assert(start > 0 && end > start)
const sandbox = { metricWarningLines }
vm.createContext(sandbox)
vm.runInContext(toolSource.slice(start, end) + '\nthis.tool = prosodyAnalyzeTool', sandbox)
const { tool } = sandbox
const sample = {
  prosodyId: 'p5-fixture', status: 'done', detail: 'full', transcriptStatus: 'ok',
  metricWarnings: metricWarningsForSummary({ ...full, duration: 6 }),
  caveats: [],
  summary: {
    ...full, duration: 6, voicedRatio: 0.5, unvoicedRatio: 0.2, silenceRatio: 0.3,
    charsPerSec: 2.4, speechDensity: 0.7,
    highlights: [{ name: '响度', value: 11.4, how: '同条内相对本段峰值' }],
  },
}
const rendered = tool.output.render({}, sample).map((x) => x.text).join('\n')
const boundary = rendered.indexOf('⚠ 读数字前看边界')
const highlight = rendered.indexOf('值得先看')
const numbers = rendered.indexOf('基频中位')
assert(boundary >= 0 && boundary < highlight && highlight < numbers)
assert.match(rendered, /dbIntraSegStd[\s\S]*Praat shimmer/)
assert.match(rendered, /pitchOscillationMedian\/P90[\s\S]*Praat／MDVP 的 jitter/)
assert.match(rendered, /f0Median[\s\S]*ref_hz[\s\S]*semitoneRange/)
assert.match(rendered, /麦克风、环境[\s\S]*跨设备.*未验证/)
// 未完成的摘要不伪造测量警告；旧摘要仍按字段给边界，无需重算录音。
const empty = tool.output.render({}, { prosodyId: 'empty', detail: 'full', summary: { duration: 1 }, metricWarnings: [] })[0].text
assert.doesNotMatch(empty, /⚠ 读数字前看边界/)
const legacy = { prosodyId: 'legacy', detail: 'full', summary: { dbRange: 9.2, duration: 2, voicedRatio: 0, unvoicedRatio: 0, silenceRatio: 1 } }
assert.match(tool.output.render({}, { ...legacy, metricWarnings: metricWarningsForSummary(legacy.summary) })[0].text, /dbRange[\s\S]*跨录音/)
console.log('P5 metric guidance checks passed')

// 2026-12-30 · 0.40 P1：声音事件（soundEvents / soundEventQuery）JS 侧契约回归。
// 不启动 Python、不联网、不写用户目录：纯函数用 vm 从源码抽取，避免 import
// core/runtime.js 时触发 detectPython() 的子进程探测。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8')
// vm 里创建的对象/数组原型来自另一个 realm，比较前先落回普通 JSON。
const plain = (v) => JSON.parse(JSON.stringify(v))

// ---- normalizeSoundEventQuery / canonicalProsodyOptions -------------------
// Host 已拆分：两者位于 src/modules/prosody/reuse.js。
const reuseSource = read('src/modules/prosody/reuse.js')
const normSrc = reuseSource.match(/^function normalizeSoundEventQuery\(query\) \{[\s\S]*?^\}$/m)
const canonSrc = reuseSource.match(/^function canonicalProsodyOptions\(options = \{\}\) \{[\s\S]*?^\}$/m)
assert(normSrc, '找不到 normalizeSoundEventQuery 源码')
assert(canonSrc, '找不到 canonicalProsodyOptions 源码')
const reuseCtx = {}
vm.createContext(reuseCtx)
vm.runInContext(
  normSrc[0] + '\n' + canonSrc[0]
    + '\nthis.normalizeSoundEventQuery = normalizeSoundEventQuery'
    + '\nthis.canonicalProsodyOptions = canonicalProsodyOptions',
  reuseCtx,
)
const { normalizeSoundEventQuery, canonicalProsodyOptions } = reuseCtx

// 空 / 非对象 / 没有合法字段 → null。
for (const bad of [undefined, null, '', 'tone', 42, true, [], {}]) {
  assert.equal(normalizeSoundEventQuery(bad), null, '应归一化为 null：' + JSON.stringify(bad))
}
assert.equal(normalizeSoundEventQuery({ kind: '' }), null, '空 kind 不能留下空对象')
assert.equal(normalizeSoundEventQuery({ minHz: 'abc', maxHz: NaN }), null, '非法数字应被丢弃')

// 合法字段保留；数值字符串按 Number 归一；kind 字符串保留。
const fullQuery = { kind: 'tone', minHz: 200, maxHz: 2000, start: 1.5, end: 9.25, limit: 10 }
assert.deepEqual(plain(normalizeSoundEventQuery(fullQuery)), fullQuery)
assert.deepEqual(plain(normalizeSoundEventQuery({ kind: 'quiet' })), { kind: 'quiet' })
assert.deepEqual(plain(normalizeSoundEventQuery({ kind: 'tone' })), { kind: 'tone' })
assert.deepEqual(plain(normalizeSoundEventQuery({ minHz: '300', limit: '5' })), { minHz: 300, limit: 5 })

// 非法数字被丢弃，合法字段保留。
assert.deepEqual(
  plain(normalizeSoundEventQuery({
    kind: 'quiet', minHz: 'abc', maxHz: NaN, start: Infinity, end: {}, limit: undefined,
  })),
  { kind: 'quiet' },
)
assert.deepEqual(plain(normalizeSoundEventQuery({ minHz: '', maxHz: null, start: undefined })), null)

// canonicalProsodyOptions 纳入归一化后的 soundEventQuery。
assert.equal(canonicalProsodyOptions({}).soundEventQuery, null, '无查询时 soundEventQuery 必须是 null')
assert.equal(canonicalProsodyOptions({ soundEventQuery: { kind: '', minHz: 'x' } }).soundEventQuery, null)
const q1 = { kind: 'tone', minHz: 100, limit: 5 }
const q2 = { kind: 'quiet', start: 2 }
const c1 = canonicalProsodyOptions({ soundEventQuery: q1 })
const c2 = canonicalProsodyOptions({ soundEventQuery: q2 })
assert.deepEqual(plain(c1.soundEventQuery), plain(normalizeSoundEventQuery(q1)))
assert.deepEqual(plain(c2.soundEventQuery), plain(normalizeSoundEventQuery(q2)))
assert.notDeepEqual(plain(c1.soundEventQuery), plain(c2.soundEventQuery), '不同查询必须得到不同规范对象')
assert.notEqual(JSON.stringify(c1), JSON.stringify(c2), '不同查询必须进不同的复用键')
assert.notEqual(
  JSON.stringify(canonicalProsodyOptions({})),
  JSON.stringify(canonicalProsodyOptions({ soundEventQuery: q1 })),
  '有查询与无查询不能共用同一个复用键',
)
assert.equal(canonicalProsodyOptions({ soundMap: true, soundEventQuery: q1 }).soundMap, true)
assert.deepEqual(
  plain(canonicalProsodyOptions({ soundMap: true, soundEventQuery: q1 }).soundEventQuery),
  plain(normalizeSoundEventQuery(q1)),
)

// forceTranscribe 影响底层结果（是否跳过转写），必须进复用键。
assert.equal(canonicalProsodyOptions({}).forceTranscribe, false)
assert.equal(canonicalProsodyOptions({ forceTranscribe: true }).forceTranscribe, true)
assert.equal(canonicalProsodyOptions({ forceTranscribe: 1 }).forceTranscribe, false)
assert.notEqual(
  JSON.stringify(canonicalProsodyOptions({})),
  JSON.stringify(canonicalProsodyOptions({ forceTranscribe: true })),
  'forceTranscribe 必须进不同的复用键',
)

// ---- soundEventLines ------------------------------------------------------
// Host 已拆分：位于 src/modules/prosody/render.js。
const renderSource = read('src/modules/prosody/render.js')
const eventLinesSrc = renderSource.match(/^function soundEventLines\(events, meta = \{\}\) \{[\s\S]*?^\}$/m)
assert(eventLinesSrc, '找不到 soundEventLines 源码')
const renderCtx = {}
vm.createContext(renderCtx)
vm.runInContext(eventLinesSrc[0] + '\nthis.soundEventLines = soundEventLines', renderCtx)
const { soundEventLines } = renderCtx

// tone：Hz + 峰占比 + note。
const tone = {
  kind: 'tone', start: 1.2, end: 2.4, freqHz: 440, peakRatio: 0.35,
  note: '可能是持续音调，不是声源判定',
}
const toneText = soundEventLines([tone], { total: 1 }).join('\n')
assert.match(toneText, /- 声音事件：1 处/)
assert.match(toneText, /\[tone\] 1\.20–2\.40s/)
assert.match(toneText, /440\.0 Hz/)
assert.match(toneText, /峰占比 0\.35/)
assert.match(toneText, /可能是持续音调，不是声源判定/)

// quiet：中位 dBFS；没给 note 时用「候选、不判断声源」的兜底。
const quiet = { kind: 'quiet', start: 0, end: 1.5, medianDb: -52.34 }
const quietText = soundEventLines([quiet], { total: 1 }).join('\n')
assert.match(quietText, /\[quiet\] 0\.00–1\.50s/)
assert.match(quietText, /中位 -52\.3 dBFS/)
assert.match(quietText, /可能是候选事件，不能据此判断声源。/)

// 空结果：有 query 与无 query 文案不同。
const emptyNoQuery = soundEventLines([], {})
const emptyWithQuery = soundEventLines([], { query: { kind: 'tone' } })
assert.deepEqual(plain(emptyNoQuery), ['- 声音事件：未检测到。'])
assert.deepEqual(plain(emptyWithQuery), ['- 声音事件：没有匹配到过滤条件的事件。'])
assert.notEqual(emptyNoQuery[0], emptyWithQuery[0])

// 截断提示：total > list，或显式 truncated。
const two = [
  { kind: 'tone', start: 0, end: 1, freqHz: 300, peakRatio: 0.2 },
  { kind: 'tone', start: 1, end: 2, freqHz: 500, peakRatio: 0.4 },
]
const totalMore = soundEventLines(two, { total: 5 }).join('\n')
assert.match(totalMore, /声音事件：2 \/ 5 处/)
assert.match(totalMore, /已截断：共 5 处/)
const truncated = soundEventLines(two, { total: 2, truncated: true }).join('\n')
assert.match(truncated, /已截断：共 2 处/)
const nine = Array.from({ length: 9 }, (_, i) => ({
  kind: 'tone', start: i, end: i + 0.5, freqHz: 300 + i, peakRatio: 0.2,
}))
assert.match(soundEventLines(nine, { total: 9 }).join('\n'), /还有 1 处，见 soundEvents/)

// ---- soundMapLines：RMS 兜底时不能声称「未发现疑似在唱」 -------------------
const clockSrc = renderSource.match(/^function soundMapClock\(sec\) \{[\s\S]*?^\}$/m)
const medianSrc = renderSource.match(/^function soundMapMedian\(values\) \{[\s\S]*?^\}$/m)
const mapLinesSrc = renderSource.match(/^function soundMapLines\(sm\) \{[\s\S]*?^\}$/m)
assert(clockSrc && medianSrc && mapLinesSrc, '找不到 soundMapLines 源码')
vm.runInContext(
  clockSrc[0] + '\n' + medianSrc[0] + '\n' + mapLinesSrc[0]
    + '\nthis.soundMapLines = soundMapLines',
  renderCtx,
)
const { soundMapLines } = renderCtx
const rmsMap = {
  bins: [{ start: 0, end: 2, dbFS: -28.5, voiceRatio: 1, hasVoice: true, f0Median: 180, singingLike: false }],
  singingRuns: [], singingUnavailable: true, vadBackend: 'rms',
  note: '当前 VAD 为 rms 能量阈值兜底，singingLike 不可用；安装 webrtcvad-wheels 后恢复。',
}
const rmsText = soundMapLines(rmsMap).join('\n')
assert.match(rmsText, /非静音\/VAD 活动：1\/1 格/)
assert.match(rmsText, /hasVoice 只表示该格有非静音帧/)
assert.match(rmsText, /rms/)
assert.match(rmsText, /singingLike 不可用/)
assert.match(rmsText, /webrtcvad-wheels/)
assert.doesNotMatch(rmsText, /未发现符合规则的 2 秒格/, 'RMS 下不能给肯定句')
// 仅 vadBackend='rms'（没有 singingUnavailable）也必须走不可用文案。
assert.match(soundMapLines({ ...rmsMap, singingUnavailable: false }).join('\n'), /singingLike 不可用/)
// 非 RMS 的旧结果保持原渲染。
const normalMap = { bins: rmsMap.bins, singingRuns: [], vadBackend: 'webrtcvad', note: 'x' }
const normalText = soundMapLines(normalMap).join('\n')
assert.match(normalText, /疑似在唱：未发现符合规则的 2 秒格/)
assert.doesNotMatch(normalText, /singingLike 不可用/)

// ---- 工具 schema / render 接线 -------------------------------------------
// Host 已拆分：prosody 工具定义位于 src/modules/prosody/tools.js。
const prosodyToolsSource = read('src/modules/prosody/tools.js')
const pStart = prosodyToolsSource.indexOf('const prosodyAnalyzeTool = {')
const pEnd = prosodyToolsSource.indexOf('\nexport {', pStart)
assert(pStart > 0 && pEnd > pStart, '找不到 prosodyAnalyzeTool 定义')
const prosodyCtx = {
  soundEventLines,
  soundMapLines: () => [],
  singingSegmentLines: () => [],
  perceptionSummaryLines: () => [],
  metricWarningLines: () => [],
  transcriptStatusLabel: () => '',
  localPitchLine: () => '',
}
vm.createContext(prosodyCtx)
vm.runInContext(prosodyToolsSource.slice(pStart, pEnd) + '\nthis.tool = prosodyAnalyzeTool', prosodyCtx)
const prosodyTool = prosodyCtx.tool

const pSchema = prosodyTool.parameters.properties.soundEventQuery
assert(pSchema, 'prosody_analyze.parameters 缺少 soundEventQuery')
assert.equal(pSchema.type, 'object')
assert.deepEqual(plain(pSchema.properties.kind.enum), ['tone', 'quiet'])
assert.equal(pSchema.properties.kind.type, 'string')
for (const key of ['minHz', 'maxHz', 'start', 'end']) {
  assert.equal(pSchema.properties[key].type, 'number', 'soundEventQuery.' + key + ' 应为 number')
}
assert.equal(pSchema.properties.limit.type, 'integer')
assert.equal(pSchema.properties.limit.minimum, 1)
assert.equal(pSchema.properties.limit.maximum, 200)
assert.equal(pSchema.additionalProperties, false)
assert.match(pSchema.description, /tone/)
assert.match(pSchema.description, /quiet/)
assert.match(pSchema.description, /候选/)
assert.match(pSchema.description, /声源/)

const pOut = prosodyTool.output.schema.properties
assert.equal(pOut.soundEvents.type, 'array')
assert.equal(pOut.soundEventsTotal.type, 'integer')
assert.equal(pOut.soundEventsTruncated.type, 'boolean')
assert.deepEqual(plain(pOut.soundEventQuery), { oneOf: [{ type: 'object' }, { type: 'null' }] })

// forceTranscribe：schema + execute + CLI 传参 + 复用键四处都要接上。
const pForce = prosodyTool.parameters.properties.forceTranscribe
assert(pForce, 'prosody_analyze.parameters 缺少 forceTranscribe')
assert.equal(pForce.type, 'boolean')
assert.match(prosodyToolsSource, /forceTranscribe:\s*args && args\.forceTranscribe === true/)
assert.match(
  read('src/modules/prosody/jobs.js'),
  /if \(options\.forceTranscribe\) args\.push\('--force-transcribe'\)/,
  'jobs.js 必须把 forceTranscribe 传给 prosody.py（否则 schema 收了也没用）',
)
assert.match(read('src/modules/prosody/reuse.js'), /out\.forceTranscribe = options\.forceTranscribe === true/)

// brief 与 full 回执都要渲染事件行。
const brief = prosodyTool.output.render({ detail: 'brief' }, {
  ok: true, prosodyId: 'p1-fixture', detail: 'brief', summary: { duration: 3 },
  perceptionSummary: null, soundEvents: [tone], soundEventsTotal: 1,
  soundEventsTruncated: false, soundEventQuery: { kind: 'tone' },
  transcriptStatus: 'ok', caveats: [],
}).map((x) => x.text).join('\n')
assert.match(brief, /\[tone\] 1\.20–2\.40s/)
const full = prosodyTool.output.render({ detail: 'full' }, {
  ok: true, prosodyId: 'p1-fixture', detail: 'full',
  summary: {
    duration: 3, f0Median: 120, semitoneRange: 5, voicedRatio: 0.5,
    unvoicedRatio: 0.2, silenceRatio: 0.3,
  },
  perceptionSummary: null, soundEvents: [tone], soundEventsTotal: 1,
  soundEventsTruncated: false, soundEventQuery: { kind: 'tone' },
  metricWarnings: [], caveats: [], transcriptStatus: 'ok',
}).map((x) => x.text).join('\n')
assert.match(full, /\[tone\] 1\.20–2\.40s/)

// Host 已拆分：一站式工具定义位于 src/modules/toolbox/tools.js。
const toolboxToolsSource = read('src/modules/toolbox/tools.js')
const tStart = toolboxToolsSource.indexOf('const analyzeTool = {')
const tEnd = toolboxToolsSource.indexOf('\nexport {', tStart)
assert(tStart > 0 && tEnd > tStart, '找不到 analyzeTool 定义')
const toolboxCtx = {
  path,
  soundEventLines,
  soundMapLines: () => [],
  singingSegmentLines: () => [],
  perceptionSummaryLines: () => [],
  existsSync: () => false,
  normalizeSource: () => null,
  activeAnalyze: () => null,
  analyzeToolResult: () => ({}),
  startAnalyze: async () => ({}),
  waitForAnalyze: async () => ({}),
  dshLlmAvailable: () => false,
  jobs: new Map(),
  JOB_KINDS: [],
  findJobAnyKind: () => null,
  clips: new Map(),
  dirSize: () => 0,
  VIDEO_CACHE_ROOT: '',
  cleanAll: () => ({}),
  cleanKind: () => ({}),
  collectHealth: async () => ({}),
  probePythonDeps: () => ({}),
}
vm.createContext(toolboxCtx)
vm.runInContext(toolboxToolsSource.slice(tStart, tEnd) + '\nthis.tool = analyzeTool', toolboxCtx)
const toolboxTool = toolboxCtx.tool

const tSchema = toolboxTool.parameters.properties.soundEventQuery
assert(tSchema, 'toolbox_analyze.parameters 缺少 soundEventQuery')
assert.equal(tSchema.type, 'object')
assert.deepEqual(plain(tSchema.properties.kind.enum), ['tone', 'quiet'])
for (const key of ['minHz', 'maxHz', 'start', 'end']) {
  assert.equal(tSchema.properties[key].type, 'number', 'toolbox soundEventQuery.' + key + ' 应为 number')
}
assert.equal(tSchema.properties.limit.type, 'integer')
assert.equal(tSchema.properties.limit.minimum, 1)
assert.equal(tSchema.properties.limit.maximum, 200)
assert.equal(tSchema.additionalProperties, false)
assert.match(tSchema.description, /候选/)
assert.match(tSchema.description, /声源/)

// 声音段渲染事件行；soundMap 分支由 soundMapLines 自己渲染，不能重复。
const toolboxRendered = toolboxTool.output.render({}, {
  ok: true, analyzeId: 'p1-fixture', status: 'done', title: 'fixture.mp4',
  audio: {
    duration: 3, segments: [], soundEvents: [tone], soundEventsTotal: 1,
    soundEventsTruncated: false, soundEventQuery: { kind: 'tone' },
  },
  sheets: [], video: null, crossCheck: null,
}).map((x) => x.text).join('\n')
assert.match(toolboxRendered, /【声音】/)
assert.match(toolboxRendered, /\[tone\] 1\.20–2\.40s/)
const soundMapRendered = toolboxTool.output.render({}, {
  ok: true, analyzeId: 'p1-fixture', status: 'done', title: 'fixture.mp4',
  audio: {
    soundMap: { bins: [] }, segments: [], soundEvents: [tone], soundEventsTotal: 1,
    soundEventsTruncated: false, soundEventQuery: { kind: 'tone' },
  },
  sheets: [], video: null, crossCheck: null,
}).map((x) => x.text).join('\n')
assert.doesNotMatch(soundMapRendered, /\[tone\]/, 'soundMap 分支不应重复渲染事件行')

// ---- 源码级接线回归（防漏传） ---------------------------------------------
const analyzeSource = read('src/modules/toolbox/analyze.js')
assert(analyzeSource.includes('--sound-event-query'),
  'toolbox 分析必须把过滤条件传给 prosody.py（0.40 原分支曾漏传）')
assert(analyzeSource.includes(
  "if (audioOptions.soundEventQuery) audioArgs.push('--sound-event-query', JSON.stringify(audioOptions.soundEventQuery))"),
  'analyze.js 必须把归一化后的 soundEventQuery 拼进 audioArgs')
assert.match(analyzeSource, /soundEventQuery:\s*options\.soundEventQuery/,
  'startAnalyze 必须把 soundEventQuery 交给 canonicalProsodyOptions')
assert.match(analyzeSource, /soundEvents:\s*\(audio && audio\.soundEvents\) \|\| \(summary && summary\.soundEvents\) \|\| \[\]/)
assert.match(analyzeSource, /soundEventQuery:\s*\(audio && audio\.soundEventQuery\) \|\| \(summary && summary\.soundEventQuery\) \|\| null/)

assert.match(prosodyToolsSource, /import \{[^}]*soundEventLines[^}]*\} from '\.\/render\.js'/)
assert.match(prosodyToolsSource, /soundEventQuery:\s*args && args\.soundEventQuery/)
assert.match(toolboxToolsSource, /import \{[^}]*soundEventLines[^}]*\} from '\.\.\/prosody\/render\.js'/)
assert.match(toolboxToolsSource, /soundEventQuery:\s*args && args\.soundEventQuery/)
assert.match(toolboxToolsSource, /if \(!a\.soundMap && Array\.isArray\(a\.soundEvents\) && a\.soundEvents\.length\)/)
// soundEventLines 必须是 render.js 的导出，index.js 的 facade 也要继续导出。
assert.match(renderSource, /export \{[^}]*\bsoundEventLines\b[^}]*\}/)
assert.match(read('src/modules/prosody/index.js'), /export \{[^}]*\bsoundEventLines\b[^}]*\} from '\.\/render\.js'/)

console.log('0.40 P1 sound event checks passed')

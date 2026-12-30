/**
 * src/modules/prosody/render.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { readProsodyCurves } from './jobs.js'
import { readAnchorUsed } from './anchors.js'
import path from 'node:path'
import { metricWarningsForSummary } from '../../../lib/metric-guidance.mjs'
import { buildPerceptionSummary } from '../../../lib/perception-summary.mjs'


/**
 * 逐帧曲线降采样。原数据 0.01 秒一帧，实测 10 分钟音频有 60000 帧、
 * 整个 curves 约 3.2 MB —— 全塞进工具回执会把模型上下文撑爆，而看趋势
 * 根本不需要 10ms 的分辨率。
 *
 * step=10 → 0.1 秒一帧，体积降到 1/10。整段还是逐帧看的话给 1。
 */
function downsampleCurves(curves, step) {
  const stride = Math.max(1, Math.floor(Number(step) || 1))
  if (stride === 1) return curves
  const pick = (arr) => (Array.isArray(arr) ? arr.filter((_, i) => i % stride === 0) : arr)
  const out = { hop: (Number(curves.hop) || 0.01) * stride, refHz: curves.refHz, stride }
  for (const key of ['times', 'f0', 'semitone', 'pitchOscillation',
    'pitchOscillationRate', 'db', 'state']) {
    if (curves[key] !== undefined) out[key] = pick(curves[key])
  }
  return out
}

/**
 * 说话人嵌入的默认呈现方式。
 *
 * 256 维浮点向量对调用方是噪音：模型读不懂，还白占上下文。
 * 默认给维度 + 范数（足以知道"算出来了没有"），原始向量留在 prosody.json。
 * 传 rawSpeaker: true 才原样返回——那是给需要自己做相似度计算的人用的。
 */
function summarizeSpeaker(speaker, wantRaw) {
  if (!speaker) return null
  if (wantRaw) return speaker
  const vec = Array.isArray(speaker) ? speaker : (Array.isArray(speaker.embedding) ? speaker.embedding : null)
  if (!vec) return speaker
  let sumsq = 0
  let finite = 0
  for (const v of vec) {
    if (Number.isFinite(v)) { sumsq += v * v; finite += 1 }
  }
  return {
    dim: vec.length,
    finiteValues: finite,
    norm: Math.sqrt(sumsq),
    note: '原始 256 维向量在 prosody.json 的 speaker 字段；需要时传 rawSpeaker: true'
  }
}

/**
 * 指标口径表（2026-12-11，功能缺口 #5：指标口径随数走）。
 *
 * 每个数字都带「能比什么、不能比什么」的标注。**工具注入，模型不参与**——
 * 口径是写死的工程事实，不靠模型现场解释，避免同一份数字被不同调用方
 * 解读出不同结论（踩过：db 系列被当成跨录音音量比，微颤被当成 Praat jitter）。
 *
 * scope 取值：
 *   '跨录音可比' —— 绝对量，不同录音之间可直接比
 *   '仅本条内'   —— 相对本段自身的形状，只能在同一条音频内部比
 *   '看参考基准' —— 数值相对某个参考（如说话人自己的基频参考 refHz），
 *                   跨条比较前先看两条的基准是否一致
 *
 * 依据见 docs/声音方案.md 的「指标适用边界」。
 */
function prosodyComparability() {
  return {
    // 跨录音可比：唯一行业标准绝对量（ITU-R BS.1770-4）
    lufsIntegrated: '跨录音可比',
    lufsRange: '跨录音可比',
    // 仅本条内：相对本段峰值的形状，整段降 10dB 数值不变
    dbRange: '仅本条内',
    dbStd: '仅本条内',
    dbSwing: '仅本条内',
    dbJitter: '仅本条内',
    dbInterSegStd: '仅本条内',
    dbIntraSegStd: '仅本条内',
    dbMedian: '仅本条内',
    dbMax: '仅本条内',
    // 微颤：单位半音、0.5 秒窗带通 RMS，不是 Praat 的 jitter（周期级 %）
    pitchOscillationMedian: '仅本条内',
    pitchOscillationP90: '仅本条内',
    pitchOscillationRate: '仅本条内',
    // 音域：定义可能与文献不同，不直接比
    semitoneRange: '仅本条内',
    // 相对说话人自己的参考（refHz），跨条先看基准
    f0Median: '看参考基准',
    trendSemitone: '看参考基准',
    // 频谱：受设备与录音条件影响
    spectralCentroid: '仅本条内',
    spectralRolloff: '仅本条内',
    spectralFlatness: '仅本条内',
    hnrMedian: '仅本条内',
    hnrP10: '仅本条内',
    // 清浊 / 占比：本条内
    voicedRatio: '仅本条内',
    unvoicedRatio: '仅本条内',
    silenceRatio: '仅本条内',
    // 语速：依赖转写，本条内
    charsPerSec: '仅本条内',
    speechDensity: '仅本条内',
    segmentCount: '仅本条内',
    avgSegmentSec: '仅本条内'
  }
}

function soundMapClock(sec) {
  const s = Math.max(0, Number(sec) || 0)
  const m = Math.floor(s / 60)
  const r = Math.floor(s % 60)
  return String(m).padStart(2, '0') + ':' + String(r).padStart(2, '0')
}

function soundMapMedian(values) {
  const a = values.filter((x) => Number.isFinite(x)).sort((x, y) => x - y)
  if (!a.length) return null
  const mid = Math.floor(a.length / 2)
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2
}

function soundEventLines(events, meta = {}) {
  const list = Array.isArray(events) ? events : []
  const total = Number.isFinite(Number(meta.total)) ? Number(meta.total) : list.length
  if (!list.length) {
    return [meta.query ? '- 声音事件：没有匹配到过滤条件的事件。' : '- 声音事件：未检测到。']
  }
  const lines = ['- 声音事件：' + list.length + (total > list.length ? ' / ' + total : '') + ' 处']
  for (const e of list.slice(0, 8)) {
    const kind = String(e.kind || 'event')
    const detail = kind === 'quiet'
      ? (Number.isFinite(Number(e.medianDb)) ? '（中位 ' + Number(e.medianDb).toFixed(1) + ' dBFS）' : '')
      : (Number(e.freqHz) ? ' ' + Number(e.freqHz).toFixed(1) + ' Hz' : ' 频率未知')
        + (Number.isFinite(Number(e.peakRatio)) ? '（峰占比 ' + Number(e.peakRatio).toFixed(2) + '）' : '')
    lines.push('  [' + kind + '] ' + Number(e.start || 0).toFixed(2) + '–' + Number(e.end || 0).toFixed(2)
      + 's' + detail + '  ' + (e.note || '可能是候选事件，不能据此判断声源。'))
  }
  if (total > list.length || meta.truncated) lines.push('  …已截断：共 ' + total + ' 处，可加过滤条件或用 limit。')
  else if (list.length > 8) lines.push('  …还有 ' + (list.length - 8) + ' 处，见 soundEvents。')
  return lines
}

function soundMapLines(sm) {
  if (!sm || !Array.isArray(sm.bins)) return []
  const bins = sm.bins
  const runs = Array.isArray(sm.singingRuns) ? sm.singingRuns : []
  const lines = ['【全片声音地图】2 秒/格，共 ' + bins.length + ' 格；完整表在 soundMap.bins'
    + (sm.csvFile ? '（CSV：' + sm.csvFile + '）' : '') + '。']
  const voiceBins = bins.filter((b) => b.hasVoice).length
  const singingUnavailable = sm.singingUnavailable === true || sm.vadBackend === 'rms'
  const db = bins.map((b) => b.dbFS)
  const f0 = bins.map((b) => b.f0Median)
  const dbMed = soundMapMedian(db)
  const f0Med = soundMapMedian(f0)
  lines.push('- 非静音/VAD 活动：' + voiceBins + '/' + bins.length + ' 格'
    + '（hasVoice 只表示该格有非静音帧，不等于有人在说话）'
    + '；响度中位 ' + (dbMed === null ? '—' : dbMed.toFixed(1) + ' dBFS')
    + '；基频中位 ' + (f0Med === null ? '—' : f0Med.toFixed(1) + ' Hz') + '。')
  lines.push(...soundEventLines(sm.events, { total: sm.eventsTotal, truncated: sm.eventsTruncated, query: sm.soundEventQuery }))
  if (singingUnavailable) {
    lines.push('- 疑似在唱：当前 VAD 为 rms（能量阈值兜底），singingLike 不可用；安装 webrtcvad-wheels 后恢复。')
  } else if (!runs.length) {
    lines.push('- 疑似在唱：未发现符合规则的 2 秒格（不等于没有歌，先看完整表或细听候选段）。')
  } else {
    lines.push('- 疑似在唱：' + runs.length + ' 段'
      + (runs.length > 12 ? '（先列前 12 段）' : '') + '：')
    for (const run of runs.slice(0, 12)) {
      const sub = bins.filter((b) => b.start >= run.start && b.end <= run.end)
      const runDb = soundMapMedian(sub.map((b) => b.dbFS))
      const runF0 = soundMapMedian(sub.map((b) => b.f0Median))
      lines.push('  ' + soundMapClock(run.start) + '–' + soundMapClock(run.end)
        + '（' + (run.bins || sub.length) + ' 格）'
        + ' 响度 ' + (runDb === null ? '—' : runDb.toFixed(1) + ' dBFS')
        + ' · 非静音 ' + sub.filter((b) => b.hasVoice).length + '/' + sub.length
        + ' · 基频 ' + (runF0 === null ? '—' : runF0.toFixed(1) + ' Hz'))
    }
  }
  lines.push('- 提示：' + (sm.note || 'singingLike 是规则提示，不是概率；单格只用于定位。'))
  return lines
}

function singingSegmentLines(segments) {
  const flagged = (Array.isArray(segments) ? segments : []).filter((s) => s && s.singingLike === true)
  if (!flagged.length) return []
  const lines = ['【疑似在唱的句子】']
  for (const s of flagged.slice(0, 20)) {
    lines.push('  ' + soundMapClock(s.start) + '–' + soundMapClock(s.end) + '  '
      + String(s.text || '').trim() + '  ⚠ 可能是在唱，不要当台词引用')
  }
  if (flagged.length > 20) lines.push('  …还有 ' + (flagged.length - 20) + ' 句，见 segments')
  lines.push('  提示：句级 singingLike 与整段 singingLike 是规则提示，不是概率；引用前核对原音频。')
  return lines
}

function prosodyToolResult(job, includeCurves, curveStep = 1, includeRawSpeaker = false, detail = 'brief') {
  const data = readProsodyCurves(job)
  const summary = (data && data.summary) || job.summary || null
  const rawCurves = includeCurves && data && data.curves ? data.curves : null
  const curves = rawCurves ? downsampleCurves(rawCurves, curveStep) : null
  const postprocessed = summary && (summary.transcriptPostprocess
    || (data && data.transcriptPostprocess)
    || (summary.transcript ? { status: 'legacy', note: '历史结果未做转写后处理；重新分析可获得默认后处理。' } : null))
  const postprocess = postprocessed ? { ...postprocessed } : null
  if (postprocess) delete postprocess.raw

  // ---- 把交接书里"实测过的不可靠之处"变成回执里的字段 ----
  // 这些限制一直只活在文档里，调用方看不到，于是会把不可靠的数字当真。
  const duration = summary ? Number(summary.duration) || 0 : 0
  const caveats = []

  // 说话人：不足 1 秒区分力明显下降（交接书四·五）
  if (data && data.speaker && duration > 0 && duration < 1.0) {
    caveats.push('这段只有 ' + duration.toFixed(2) + ' 秒：说话人嵌入在不足 1 秒时区分力明显下降，'
      + '不要只凭 similarity 下"是不是同一个人"的结论。')
  }
  if (data && data.speakerCompare) {
    const cmp = data.speakerCompare
    if (typeof cmp.mfccDistance === 'number') {
      // 交接书四·五：MFCC 跨录音设备不可比
      caveats.push('mfccDistance 对录音设备敏感，换了设备就不具可比性；判同人请看 similarity。')
    }
    if (typeof cmp.similarity === 'number' && cmp.similarity >= 0.55 && cmp.similarity < 0.70) {
      caveats.push('similarity 落在 0.55–0.70 这个中间地带，实测同人/异人都可能落进来，说不准。')
    }
  }
  // 疑非人声：数字看着正经但可能是噪声
  if (summary && summary.suspectedNonSpeech) {
    caveats.push('这段疑似不是人声：下面的基频/微颤是跟踪器对噪声的读数，不能当人声数据用。')
  }
  // 是人声但不是说话（哭/笑/打哈欠/咳嗽）：基频数字是真实的，但没有语言内容
  const cc0 = summary && (summary.contentClass || null)
  if (cc0 && cc0.kind === 'nonverbal') {
    caveats.push('这段是人声但不是说话（哭/笑/打哈欠/咳嗽这类）：基频数字可信，'
      + '但没有语言内容，不能拿它当"说话的语气"来分析。')
  }
  if (postprocess && postprocess.status !== 'applied') {
    const note = postprocess.note || '未执行转写后处理'
    if (!caveats.some((x) => String(x).includes(note) || String(x).includes('后处理'))) caveats.push(note)
  }

  const soundMap = (data && data.soundMap) || (summary && summary.soundMap) || null
  const soundEvents = (data && data.soundEvents) || (summary && summary.soundEvents) || []
  const soundEventsTotal = (data && data.soundEventsTotal) ?? (summary && summary.soundEventsTotal) ?? soundEvents.length
  const soundEventsTruncated = Boolean((data && data.soundEventsTruncated) ?? (summary && summary.soundEventsTruncated))
  const soundEventQuery = (data && data.soundEventQuery) || (summary && summary.soundEventQuery) || null
  const perceptionSummary = soundMap ? null : buildPerceptionSummary({
      summary,
      contentClass: (data && (data.contentClass || (data.summary && data.summary.contentClass))) || null,
      suspectedNonSpeech: Boolean(summary && summary.suspectedNonSpeech),
      transcript: data ? (data.transcript || null) : null,
      transcriptStatus: (data && (data.transcriptStatus || (data.summary && data.summary.transcriptStatus))) || null,
      transcriptPostprocess: postprocess,
      segments: data && Array.isArray(data.segments) ? data.segments : [],
      changes: data && Array.isArray(data.changes) ? data.changes : [],
      changeSummary: data ? (data.changeSummary || null) : null,
    })

  return {
    ok: job.status === 'done',
    prosodyId: job.id,
    status: job.status,
    stage: job.stage || null,
    source: job.source,
    outDir: job.outDir,
    summary,
    detail: detail === 'full' ? 'full' : 'brief',
    perceptionSummary,
    soundMap,
    soundEvents,
    soundEventsTotal,
    soundEventsTruncated,
    soundEventQuery,
    // 指标口径随数走（功能缺口 #5）：每个数字的可比范围，工具注入、模型不参与
    comparability: prosodyComparability(),
    // P5：只列本次实际出现的测量字段的易误用红线；render 在数字前展示。
    metricWarnings: metricWarningsForSummary(summary),
    comparabilityNote: '口径随数走：lufsIntegrated/lufsRange 跨录音可比；db 系列与微颤只在同一条音频内可比；'
      + 'f0Median/trendSemitone 相对说话人自己的参考（refHz），跨条先看基准。'
      + '口径为固定工程事实，不由模型解释。',
    // 已知不可靠之处，一句话一条；没有就是空数组
    caveats,
    // 疑似非人声：这类数据的数字看着正经但全是假的，必须显式告诉调用方
    suspectedNonSpeech: Boolean(summary && summary.suspectedNonSpeech),
    nonSpeechWarning: summary ? (summary.nonSpeechWarning || null) : null,
    nonSpeechReasons: summary ? (summary.nonSpeechReasons || []) : [],
    // 转写结果单独提出来：其他会话最常要的就是这段文字
    transcript: data ? (data.transcript || null) : null,
    transcriptPostprocess: postprocess,
    // 转写免责声明（2026-12-03 修）：prosody.py 已经按真实后端写好了
    // （"自动识别（Whisper）" / "（SenseVoice）"），但这里一直没读进来，
    // 渲染只能走写死的兜底，用 Whisper 时也报 SenseVoice。
    transcriptCaveat: data
      ? (data.transcriptCaveat || (data.summary && data.summary.transcriptCaveat) || null)
      : null,
    segments: data && Array.isArray(data.segments) ? data.segments : [],
    // 句级说话人分组（2026-12-05）：每组 {id, segments, seconds, f0Median, f0Range}
    // prosody.py 写在 summary.speakerLabels 里，这里两处都找。
    speakerLabels: (data && Array.isArray(data.speakerLabels) && data.speakerLabels.length)
      ? data.speakerLabels
      : ((summary && Array.isArray(summary.speakerLabels)) ? summary.speakerLabels : []),
    speakerLabelNote: (data && data.speakerLabelNote)
      ? data.speakerLabelNote
      : ((summary && summary.speakerLabelNote) ? summary.speakerLabelNote : null),
    // 锚点表（2026-12-05，《坚耳方案》3.2）。
    // 每个声音单元带：unit_id / audio_ref / t_start / t_end / text_span
    // 加声学字段。t_start/t_end 是**原音频的绝对秒**（已补偿 --start）。
    // 这是插件对外的唯一「可回指」接口：agent 引用某个单元时能挂回原音频。
    //
    // merge_of 固定 null——它要等编码器层做了并帧才有真值。
    // 留空比填假数据好：锚点表里出现假值，整张表就不能当依据用了。
    //
    // used_flag（2026-12-05）：这里**原样透传，不做任何覆盖**。
    // 回填由 POST /anchors-use 在生成后写入，GET /anchors 读取时覆盖。
    // 如果在回执里顺手用 used 映射改写，就等于「读一次分析回执 = 判定一次用没用上」——
    // 分析回执不是回填的时机，生成才是。
    anchors: (data && Array.isArray(data.anchors))
      ? data.anchors
      : ((summary && Array.isArray(summary.anchors)) ? summary.anchors : []),
    // 已回填的单元（只含明确标成 true 的）。给它是为了让调用方知道「核对到哪一步」，
    // 同时 anchors 里的 used_flag 保持原值——两处不冲突，也不互相顶替。
    anchorsUsed: (() => {
      const list = (data && Array.isArray(data.anchors))
        ? data.anchors
        : ((summary && Array.isArray(summary.anchors)) ? summary.anchors : [])
      if (!list.length) return []
      const used = readAnchorUsed(job.id)
      return Object.keys(used).filter(Boolean)
    })(),
    anchorsHint: ((data && Array.isArray(data.anchors) && data.anchors.length)
      || (summary && Array.isArray(summary.anchors) && summary.anchors.length))
      ? '生成后可用 POST /xiyoungtools/anchors-use { prosodyId, unit_ids } 回填 used_flag；'
        + 'GET /xiyoungtools/anchors?id=<prosodyId> 读回带 used_flag 的锚点表（未回填仍是 null）'
      : null,
    // 统一裁决：解决 musicLike / suspectedNonSpeech 指方向相反时谁算数的问题
    contentClass: (data && (data.contentClass || (data.summary && data.summary.contentClass))) || null,
    // 转写状态：区分"模型跑了没出字"和"环境坏了"
    transcriptStatus: (data && (data.transcriptStatus || (data.summary && data.summary.transcriptStatus))) || null,
    // 音乐性 / 唱歌标记
    musicLike: (data && (data.musicLike || (data.summary && data.summary.musicLike))) || null,
    singingLike: (data && (data.singingLike || (data.summary && data.summary.singingLike))) || null,
    // 变化点：可验证的"这里变了没有"
    changes: data && Array.isArray(data.changes) ? data.changes : [],
    changeSummary: data ? (data.changeSummary || null) : null,
    // 人声 / 背景 的时间定位（不是分离，只回答"哪几秒是什么"）
    segmentsByKind: summary && Array.isArray(summary.segmentsByKind) ? summary.segmentsByKind : [],
    segmentSummary: summary ? (summary.segmentSummary || null) : null,
    // 相对基线（需要传 baseline 才有）
    relative: data ? (data.relative || null) : null,
    // 说话人嵌入：256 维浮点向量。原样塞进回执没有意义——模型读不懂 256 个
    // 小数，还白占上下文。默认只给维度摘要，原始向量留在 prosody.json 里；
    // 真要向量时传 rawSpeaker: true。
    speaker: summarizeSpeaker(data ? data.speaker : null, includeRawSpeaker),
    speakerError: data ? (data.speakerError || null) : null,
    speakerCompare: data ? (data.speakerCompare || null) : null,
    refHz: data ? data.refHz : null,
    hop: data ? data.hop : null,
    curves: curves ? {
      hop: curves.hop,
      refHz: curves.refHz,
      stride: curves.stride || 1,
      times: curves.times,
      f0: curves.f0,
      semitone: curves.semitone,
      pitchOscillation: curves.pitchOscillation,
      // 过零率是判据本身，前端也拿得到——藏起来就成黑箱了
      pitchOscillationRate: curves.pitchOscillationRate,
      db: curves.db,
      state: curves.state
    } : null,
    // 逐帧曲线被降采样时，原始数据的位置
    curvesHint: includeCurves
      ? (curves && curves.stride > 1
        ? '曲线已按每 ' + curves.stride + ' 帧取样（0.01s×' + curves.stride + '）。要原始逐帧数据读 ' + path.join(job.outDir, 'prosody.json')
        : null)
      : '未返回逐帧曲线；需要时传 includeCurves: true（可配 curveStep 降采样），或读 ' + path.join(job.outDir, 'prosody.json'),
    error: job.error || null,
    note: job.status === 'done' ? null : '任务仍在运行；用 toolbox_job({ id }) 查询。',
    // P2：复用结果也要明确标出，不能伪装成新分析。
    reused: Boolean(job.reused),
    reuseKey: job.reused ? (job.reuseKey || null) : null,
    reuseFromJob: job.reused ? (job.reuseFromJob || null) : null,
    log: job.log.slice(-12)
  }
}

export { downsampleCurves, summarizeSpeaker, prosodyComparability, soundMapClock, soundMapMedian, soundEventLines, soundMapLines, singingSegmentLines, prosodyToolResult }

/**
 * src/modules/prosody/tools.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { analyzeSemantics } from '../../core/models.js'
import { normalizeSource, assertDownloadHostAllowed } from '../../core/sources.js'
import { startProsodyWithReuse } from './reuse.js'
import { activeProsody, waitForProsody } from './jobs.js'
import { prosodyToolResult, singingSegmentLines, soundEventLines, soundMapLines } from './render.js'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { metricWarningLines } from '../../../lib/metric-guidance.mjs'
import { perceptionSummaryLines, transcriptStatusLabel, localPitchLine } from '../../../lib/perception-summary.mjs'


/**
 * compare 参数也可能指向另一段音频（本地或 B 站链接）。
 * 走和主 source 同一套下载白名单：非 B 站直链默认拒绝，本地路径直接放行。
 */
function resolveCompareSource(raw, allowDirect) {
  const text = String(raw || '').trim()
  if (!text) return null
  const parsed = normalizeSource(text)
  if (!parsed) throw new Error('prosody_analyze: 无法识别的 compare 来源：' + text)
  assertDownloadHostAllowed(parsed.kind === 'local' ? parsed.path : parsed.url, allowDirect === true)
  if (parsed.kind === 'local') {
    if (!existsSync(parsed.path)) throw new Error('prosody_analyze: 找不到 compare 本地文件 ' + parsed.path)
    return parsed.path
  }
  return parsed.url
}


const prosodyAnalyzeTool = {
  name: 'prosody_analyze',
  description:
    '要测一段音频的客观声学数字（基频、微颤、响度、频谱）和转写时用。**要完整分析含画面的视频用 toolbox_analyze，只想截片段用 media_clip，只想比两段是不是同一个人用 speaker_compare。**在本机分析一段音频的韵律（第二层）：基频曲线（pyin）、相对说话人自己的半音走向、局部微颤、'
    + '响度，以及浊音/清音（气声）/静音三分类。韵律与转写都在本机计算、不上传；'
    + '仅 semantic:true 时会把转写文本交给文字模型（去向见 docs/网络去向.md）。'
    + 'summary 里还有四维频谱特征：spectralCentroid（音色亮度）、spectralRolloff（高频边界）、'
    + 'spectralFlatness（噪声性，已取 log10）、hnrMedian/hnrP10（谐噪比，嗓音沙哑度）。'
    + '这四维对区分情绪比纯韵律更有用（CNEV 实测：5 维韵律 61.3% → 合并 10 维 64.7%，随机 20%）。'
    + '还有音强包络（dbRange/dbStd/dbInterSegStd/dbIntraSegStd，音量怎么起伏；旧名 dbSwing/dbJitter 保留为 alias）和语速（charsPerSec/speechDensity，需要转写）。'
    + '⚠️ dbInterSegStd/dbIntraSegStd 是自研指标，**不是** Praat 的 shimmer/jitter——'
    + 'Praat 那两个是周期级相邻差，我们这两个是窗口间/窗口内的 dB 标准差，尺度差一个量级，不能对照。'
    + '标准响度：lufsIntegrated（ITU-R BS.1770-4 积分响度，LUFS）和 lufsRange（400ms 块 P95-P10，LU）。'
    + '这两个是**跨录音可比的绝对量**；dbRange/dbSwing 是相对本段峰值的形状，只在同一条音频内部可比'
    + '（实测同一段音频降 10dB：LUFS 从 -14.12 到 -24.13，而 dbRange 恒为 11.4）。'
    + '这些口径已随数注入：返回值带 comparability（每个字段标注「跨录音可比 / 仅本条内 / 看参考基准」），'
    + '以及 metricWarnings（只列本次实际返回字段的易误用边界，渲染时排在数字前）；先读边界再用数字。'
    + '工具直接给出，不由模型解释。'
    + '注意：这些数字够用来描述声音，但**不够用来判断情绪**——真实说话的 7 类情绪分类只有 34.3%（随机 14.3%），各类在特征空间里挤在一起。'
    + 'source 支持本地路径、http(s) 直链、B 站链接。detail:"full" 返回汇总和逐帧曲线（0.01 秒一帧）。'
    + '默认 detail:"brief" 先返回 perceptionSummary（声音类型、转写是否可用、结构/变化和边界），不铺开全部数字；'
    + '要完整声学指标传 detail:"full"。'
    + '要整片先找歌/找人声用 soundMap:true（2 秒/格，跳过转写、声纹、MFCC）。'
    + '同时用本机 SenseVoice / Whisper 转写语音，返回 transcript（全文）和 segments（每句的起止时间 + 那段的基频/半音/微颤），'
    + '默认做繁简归一和标点还原（audio.postprocess: false 可关）；后处理状态见 transcriptPostprocess，降级时保留原转写并给 caveat。'
    + '标点由文本模型预测，不是逐字校对或音频对齐，不保证准确；可用原始转写对照。'
    + '这样文本和"抖"能对上。没有 SenseVoice 模型时会跳过转写，不影响分析。'
    + '默认对同一条本地内容、同一组参数、同一脚本/依赖/模型条件的结果做复用；'
    + '回执 reused=true 会标明来源任务和 key，传 reuse:false 可强制重新分析。'
    + '另外会算说话人嵌入（默认 auto：有 CAM++ 用 CAM++，否则 Resemblyzer）：传 compare 参数（另一段音频）就返回两者的余弦相似度，'
    + '用来判断是不是同一个人。判据按后端分开（不能混用）：campplus 同人 ≥0.70、异人 <0.50；'
    + 'resemblyzer 同人 ≥0.78、异人 <0.62；4 秒以下判「不像」不可信，看 caveats。'
    + '注意：韵律数字不给"这句话是催还是试探"的判断（那需要标注样本），也不给"谁是谁"的判断（那需要说话人模型）。',
  parameters: {
    type: 'object',
    properties: {
      semantic: {
        type: 'boolean',
        description: '是否做语义分析（默认 false）。'
          + '用 DSH 的文字模型给每句标「可核对的事实」（疑问句/感叹词/重复等），不判断情绪。'
          + '会消耗 token，所以默认关闭。需要 provider=dsh 或配好文字模型。',
      },
      semanticMaxSentences: {
        type: 'integer',
        minimum: 1,
        maximum: 60,
        description: '语义分析最多处理几句，默认 24。长视频句子多，限制条数省 token。',
      },
      source: { type: 'string', description: '本地文件路径、直链，或 B 站链接 / BV 号。' },
      detail: { type: 'string', enum: ['brief', 'full'], description: '默认 brief：只渲染 perceptionSummary + 转写；full：完整指标与 P5 边界。' },
      soundMap: {
        type: 'boolean',
        description: '整条音频的便宜第一遍：2 秒/格输出响度、有没有人声、基频中位数、像不像在唱；跳过转写/声纹/MFCC，并落 sound-map.csv。',
      },
      soundEventQuery: {
        type: 'object',
        description: '可选：只返回匹配的声音事件。kind 支持 tone（稳定音调）或 quiet（低电平/静音段）；minHz/maxHz 只过滤 tone；start/end 秒按时间重叠过滤；limit 默认 50（上限 200）。事件仍是候选，不判断声源。',
        properties: {
          kind: { type: 'string', enum: ['tone', 'quiet'] },
          minHz: { type: 'number' },
          maxHz: { type: 'number' },
          start: { type: 'number' },
          end: { type: 'number' },
          limit: { type: 'integer', minimum: 1, maximum: 200 },
        },
        additionalProperties: false,
      },
      start: { type: 'number', description: '从第几秒开始分析，默认从头。' },
      duration: { type: 'number', description: '分析多长，默认整段。' },
      includeCurves: { type: 'boolean', description: '是否返回逐帧曲线。默认 false——原数据 0.01 秒一帧，10 分钟音频约 3.2 MB，会撑爆上下文。需要看趋势时再开，并配 curveStep 降采样。' },
      curveStep: { type: 'integer', minimum: 1, maximum: 100, description: 'includeCurves 为 true 时，每隔几帧取一个点。默认 10（0.1 秒一帧）。' },
      rawSpeaker: { type: 'boolean', description: '是否返回完整 256 维说话人向量。默认 false，只给维度/norm 摘要。' },
      compare: { type: 'string', description: '另一段音频的路径。给了就返回两段的说话人相似度（0-1），用来判断是不是同一个人。' },
      f0Min: { type: 'number', minimum: 30, maximum: 300, description: '基频搜索下限 Hz，默认取配置（75）。男声偏低可以给 50-60。' },
      f0Max: { type: 'number', minimum: 100, maximum: 1200, description: '基频搜索上限 Hz，默认取配置（400）。女声/童声可以给 500-600。' },
      language: { type: 'string', description: '转写语言，默认取配置（zh）。SenseVoice 支持 zh/en/ja/ko/yue 等。' },
      hop: { type: 'number', minimum: 0.005, maximum: 0.1, description: '分析帧长（秒），默认 0.01。调小更细但更慢、文件更大。' },
      minPauseSec: { type: 'number', minimum: 0.05, maximum: 5, description: '算作"停顿"的最短静音秒数，默认取配置（0.4）。' },
      loudnessFloorDb: { type: 'number', minimum: 1, maximum: 60, description: '响度变化的下限 dB，默认取配置（12）。低于它不算变化点。' },
      loudnessCeilDb: { type: 'number', minimum: 2, maximum: 80, description: '响度变化的上限 dB，默认取配置（25）。' },
      minGapSec: { type: 'number', minimum: 0, maximum: 60, description: '同类变化点之间至少隔几秒才各算一条，默认取配置（0.35）。' },
      pitchJumpSemitone: { type: 'number', minimum: 1, maximum: 24, description: '判定"音高突变"的最小半音跳变，默认取配置（6.0）。调小更敏感。' },
      registerMaxSemitone: { type: 'number', minimum: 2, maximum: 36, description: '换腔判定的最大偏移半音，默认取配置（12.0）。' },
      noSpeaker: { type: 'boolean', description: '跳过说话人嵌入（默认装了 resemblyzer 就算）。' },
      baseline: { type: 'string', description: '基线文件路径（labels.json 或 batch.json）。给了就算相对量：z 分数和分位数，而不是绝对 Hz。' },
      allowDirectUrl: { type: 'boolean', description: '下载白名单开关：默认只允许 B 站链接；其它 http/https 直链需显式传 true 才下载。' },
      forceTranscribe: {
        type: 'boolean',
        description: '即使声学预检认为这段没有可转写语音也照常转写（默认 false）。'
          + '仅当 transcriptStatus=no_speech_detected（预检跳过转写）时才有区别；'
          + '预检本身不误判连续旁白/唱歌（RMS 兜底时只在整段近乎全静音才跳过）。',
      },
      reuse: { type: 'boolean', description: '默认 true：同一条本地文件内容、同一组参数/脚本/模型条件可复用已有结果。传 false 强制重新分析。' }
    },
    required: ['source']
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        ok: { type: 'boolean' },
        prosodyId: { type: 'string' },
        status: { type: 'string' },
        stage: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        source: { type: 'string' },
        outDir: { type: 'string' },
        summary: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        detail: { type: 'string' },
        perceptionSummary: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        soundMap: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        soundEvents: { type: 'array' },
        soundEventsTotal: { type: 'integer' },
        soundEventsTruncated: { type: 'boolean' },
        soundEventQuery: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        metricWarnings: { type: 'array' },
        caveats: { type: 'array' },
        suspectedNonSpeech: { type: 'boolean' },
        nonSpeechWarning: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        nonSpeechReasons: { type: 'array' },
        transcript: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        transcriptPostprocess: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        segments: { type: 'array' },
        // 句级说话人标注（2026-12-05）：segments 里每句多了 speaker/speakerConfidence
        speakerLabels: { type: 'array' },
        speakerLabelNote: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        // 锚点表（2026-12-05）：每个声音单元的 unit_id / 秒区间 / 原句
        anchors: { type: 'array' },
        // 已回填 used_flag=true 的单元编号（2026-12-05）。未回填的不在这里出现，
        // anchors 里的 used_flag 保持原值（null = 未判定，不是没用上）。
        anchorsUsed: { type: 'array' },
        anchorsHint: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        contentClass: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        transcriptStatus: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        musicLike: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        singingLike: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        changes: { type: 'array' },
        changeSummary: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        segmentsByKind: { type: 'array' },
        segmentSummary: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        relative: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        // 2026-11-29 修：实际返回三种形态，原来只声明了 array|null。
        //   null                     没有 speaker
        //   {dim, norm, ...}         默认的摘要对象  ← 这个之前被漏掉，直接报错
        //   [0.12, -0.34, ...]       rawSpeaker: true 时的原始向量
        speaker: {
          oneOf: [
            { type: 'array' },
            { type: 'object', additionalProperties: true },
            { type: 'null' },
          ],
        },
        speakerError: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        speakerCompare: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        refHz: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        hop: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        curves: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        error: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        note: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        reused: { type: 'boolean' },
        reuseKey: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        reuseFromJob: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        log: { type: 'array' }
      }
    },
    render: (_args, value) => {
      const s = value && value.summary
      if (!s) return [{ type: 'text', text: '韵律分析未完成：' + String((value && (value.error || value.note)) || '') }]
      if (value.soundMap) {
        const mapLines = soundMapLines(value.soundMap)
        mapLines.push('', '要细听某段：用 prosody_analyze 传 start/duration（不要 soundMap:true），或 media_clip。')
        return [{ type: 'text', text: mapLines.join('\n') }]
      }
      if (value.detail !== 'full') {
        const brief = []
        if (value.suspectedNonSpeech) {
          brief.push('⚠ 疑似非人声——以下只是诊断摘要，不能当人声数据用')
          for (const r of value.nonSpeechReasons || []) brief.push('  · ' + r)
          brief.push('')
        }
        brief.push('韵律分析完成（' + value.prosodyId + '）：' + (s.duration || 0).toFixed(2) + ' 秒')
        if (value.reused) {
          brief.push('♻ 本次结果由同内容、同条件的已分析结果复用（key：' + (value.reuseKey || '-') + '，来源任务：' + (value.reuseFromJob || '-') + '）')
        }
        brief.push(...perceptionSummaryLines(value.perceptionSummary))
        if (Array.isArray(value.soundEvents) && value.soundEvents.length) {
          brief.push(...soundEventLines(value.soundEvents, { total: value.soundEventsTotal, truncated: value.soundEventsTruncated, query: value.soundEventQuery }))
        }
        if (value.transcript) {
          brief.push('', '【转写】', String(value.transcript))
          brief.push('  ⚠️ ' + (value.transcriptCaveat
            || '转写为自动识别，同音字、人名、专有名词可能错。引用前请核对原始音频。'))
        } else if (value.transcriptStatus && value.transcriptStatus !== 'ok') {
          brief.push('', '转写状态：' + (transcriptStatusLabel(value.transcriptStatus) || value.transcriptStatus))
        }
        {
          const singLines = (Array.isArray(value.segments) && value.segments.some((s) => s && s.singingLike === true))
            ? singingSegmentLines(value.segments) : []
          if (singLines.length) brief.push('', ...singLines)
        }
        if (value.speakerCompare) {
          const sc = value.speakerCompare
          brief.push('', '说话人相似度：' + Number(sc.similarity || 0).toFixed(4) + '（' + (sc.verdict || '') + '）')
        }
        const caveats = (value.caveats || []).filter((c) => !(
          value.suspectedNonSpeech && /疑似不是人声/.test(String(c))
        ))
        if (caveats.length) {
          brief.push('', '⚠ 还要知道：')
          for (const c of caveats) brief.push('  · ' + c)
        }
        return [{ type: 'text', text: brief.join('\n') }]
      }
      const lines = []
      // 疑似非人声时，警告必须在数字前面
      if (value.suspectedNonSpeech) {
        lines.push('⚠ 疑似非人声——下面的数字不可信')
        for (const r of value.nonSpeechReasons || []) lines.push('  · ' + r)
        lines.push('')
      }
      lines.push('韵律分析完成（' + value.prosodyId + '）：' + (s.duration || 0).toFixed(2) + ' 秒')
      if (value.reused) {
        lines.push('♻ 本次结果由同内容、同条件的已分析结果复用（key：' + (value.reuseKey || '-') + '，来源任务：' + (value.reuseFromJob || '-') + '）')
      }
      if (value.perceptionSummary) {
        lines.push(...perceptionSummaryLines(value.perceptionSummary))
      }
      if (Array.isArray(value.soundEvents) && value.soundEvents.length) {
        lines.push(...soundEventLines(value.soundEvents, { total: value.soundEventsTotal, truncated: value.soundEventsTruncated, query: value.soundEventQuery }))
      }
      lines.push(...metricWarningLines(value.metricWarnings))
    // 2026-11-28：一句话概览放最前。
    // 使用者反馈「27 个数字一个没看，只看四五个，但没人告诉我该看哪几个」。
    if (Array.isArray(s.highlights) && s.highlights.length) {
      lines.push('')
      lines.push('值得先看（按偏离参考区间中点的程度排序，不是绝对值最大的；参考区间是启发式，不是诊断阈值）：')
      for (const h of s.highlights) {
        lines.push('  · ' + h.name + ' ' + (h.shown || h.value) + ' —— ' + h.how)
        if (h.why) lines.push('    依据：' + h.why)
        if (h.localPitch) {
          const localText = localPitchLine(h.localPitch)
          if (localText) lines.push('    局部音高：' + localText)
        }
      }
    }
      lines.push('基频中位 ' + (s.f0Median || 0).toFixed(1) + ' Hz，音域 ' + (s.semitoneRange || 0).toFixed(1) + ' 半音')
      lines.push('浊音 ' + Math.round((s.voicedRatio || 0) * 100) + '% · 清音 ' + Math.round((s.unvoicedRatio || 0) * 100)
        + '% · 静音 ' + Math.round((s.silenceRatio || 0) * 100) + '%')

      // 语速（2026-12-02 反馈修正）：
      // 数字早就在 summary 里，prosody.md 也印，但回执从来没印——
      // 反馈者原话「回执不印，等于把唯一能读的那部分藏起来了」。
      // 有就印，没有就把原因写清，不静默省略（省略会被读成「这个指标不存在」）。
      if (typeof s.charsPerSec === 'number' && s.charsPerSec > 0) {
        lines.push('语速 ' + s.charsPerSec.toFixed(1) + ' 字/秒'
          + (typeof s.speechDensity === 'number' ? ' · 说话占 ' + Math.round(s.speechDensity * 100) + '%' : ''))
      } else {
        const _ts = value.transcriptStatus
        const _why = (_ts === 'no_model' || _ts === 'decode_fail')
          ? '（转写没跑成：' + _ts + '）' : '（需要转写，本次未生成）'
        lines.push('语速：未生成 ' + _why)
      }
      // 2026-11-27：jitterPeaks 已删，改成时段 + 过零率。
      // 标签写成「音高振荡」，不写「抖」——数字给现象，判断留给读的人。
      if (s.pitchOscillationMedian !== undefined && s.pitchOscillationMedian !== null) {
        lines.push('音高振荡（3-12 Hz）中位 ' + Number(s.pitchOscillationMedian).toFixed(2) + ' 半音')
        const spans = s.pitchOscillationSpans || []
        for (const sp of spans.slice(0, 4)) {
          lines.push('  ' + sp.start + '–' + sp.end + 's 峰值 ' + sp.peak + ' 半音'
            + (sp.rate ? '（来回 ' + sp.rate + ' 次/秒）' : ''))
        }
      } else if (s.pitchOscillationNote) {
        lines.push('音高振荡：' + s.pitchOscillationNote)
      }
      // 滑音是独立轨道，可以和振荡重叠
      const glides = s.pitchGlides || []
      const glideLimit = 12
      for (const g of glides.slice(0, glideLimit)) {
        lines.push('音高滑移 ' + g.start + '–' + g.end + 's '
          + (g.direction === 'down' ? '↓' : '↑') + g.semitones + ' 半音 / '
          + g.seconds + ' 秒')
      }
      if (glides.length > glideLimit) {
        lines.push('  … 共 ' + glides.length + ' 次滑移，仅显示前 ' + glideLimit + ' 次；完整见 prosody.json')
      }
      // 转写状态：让"没出字"和"环境坏了"可区分
      if (value.transcriptStatus && value.transcriptStatus !== 'ok') {
        const statusText = {
          empty: '模型跑完了但没出字（可能是纯音乐/噪声，也可能是唱歌时吐字不清）',
          punct: '只转出标点或单个语气词（没有可用的说话内容）',
          no_model: 'SenseVoice 模型不可用（环境问题，不是音频问题）',
          decode_fail: '音频解码失败',
          skipped: '按参数跳过了转写',
          no_speech_detected: '声学预检未找到可转写语音段，已跳过转写（不是模型出错；'
            + '可传 forceTranscribe:true 强制转写）',
        }[value.transcriptStatus] || value.transcriptStatus
        lines.push('转写状态：' + statusText)
      }
      if (value.transcript) {
      lines.push('文本：' + value.transcript)
      // 2026-11-28：转写是自动识别的，同音字会错。
      // 使用者反馈「我写东西的时候会直接引用转写」，所以每次都要提醒。
      lines.push('  ⚠️ ' + (value.transcriptCaveat
        || '转写为自动识别，同音字、人名、专有名词可能错。'
           + '不要当作可直接引用的原文——引用前请核对原始音频。'))
    }

      {
        const singLines = (Array.isArray(value.segments) && value.segments.some((s) => s && s.singingLike === true))
          ? singingSegmentLines(value.segments) : []
        if (singLines.length) {
          lines.push('')
          lines.push(...singLines)
        }
      }

      // 句级说话人标注（2026-12-05）。
      // 使用者要「每句话前面配上说话人标识」——这才是能直接读的形式。
      // 依据：每句基频中位数聚类，RAMC 双人对话实测正确率 94%
      // （嵌入聚类只有 60%）。只对基频不同的说话人有效，分不开就明说。
      const spkLabels = Array.isArray(value.speakerLabels) ? value.speakerLabels : []
      const segsWithSpk = Array.isArray(value.segments) ? value.segments : []
      if (spkLabels.length && segsWithSpk.some((s) => s.speaker)) {
        lines.push('')
        lines.push('【按说话人分行】')
        lines.push('  ' + spkLabels.map((s) => 'S' + s.id + ' ' + s.segments + ' 句 / '
          + Math.round(s.seconds) + ' 秒（基频中位 ' + s.f0Median + ' Hz）').join('　·　'))
        lines.push('')
        for (const s of segsWithSpk.slice(0, 40)) {
          const who = s.speaker ? 'S' + s.speaker : '—'
          const flag = s.speakerConfidence === 'borderline' ? '?' : ''
          lines.push('  ' + who + flag + '  ' + s.text)
        }
        if (segsWithSpk.length > 40) {
          lines.push('  …还有 ' + (segsWithSpk.length - 40) + ' 句，见 prosody.json')
        }
        lines.push('')
        lines.push('  注：按基频分组，能分开男女这类音域不同的说话人；'
          + '同性别且音域接近的两人分不开（那种音频所有后端都不行）。')
        lines.push('      带 ? 的句子基频靠近分界线，标注存疑。')
      } else if (value.speakerLabelNote) {
        lines.push('')
        lines.push('【说话人标注】未标注：' + value.speakerLabelNote)
      }

      // 锚点表（2026-12-05，《坚耳方案》3.2）。
      // 每个单元能回指到原音频的第几秒、原句是什么——这是「我说过是哪句」的依据。
      // 回执里只印前几个：完整表在 anchors 字段和 anchors.json 里，
      // 全印会把上下文吃光（10 分钟音频有 400+ 单元）。
      const anchorList = Array.isArray(value.anchors) ? value.anchors : []
      if (anchorList.length) {
        lines.push('')
        lines.push('【锚点】共 ' + anchorList.length + ' 个单元（可回指到原音频秒数）')
        for (const a of anchorList.slice(0, 8)) {
          const mark = a.used_flag === true ? '✓' : (a.used_flag === false ? '✗' : ' ')
          lines.push('  ' + mark + ' ' + a.unit_id + '  ' + a.t_start.toFixed(1) + 's  '
            + String(a.text_span || '').slice(0, 40))
        }
        if (anchorList.length > 8) {
          lines.push('  …还有 ' + (anchorList.length - 8) + ' 个，见 anchors 字段')
        }
        lines.push('  注：unit_id + 秒数可用于回指原音频；used_flag=null 表示还没判定用没用上，')
        lines.push('      不是「没用上」。回填用 POST /xiyoungtools/anchors-use。')
      }

      // 内容类型：一个明确结论，替代两个字段自己猜
      // nonSpeech 的情况上面已经有过详细警告了，这里不重复
      const cls = value.contentClass
      if (cls && cls.kind !== 'speech' && cls.kind !== 'nonSpeech') {
        lines.push('')
        const label = {
          music: '⚠ 更像音乐/旋律，不是说话',
          singing: '⚠ 是人声，但在唱',
          nonverbal: '⚠ 是人声，但不是说话（哭/笑/打哈欠/咳嗽这类）',
          unknown: '⚠ 未能确认这段是说话（声学预检未找到可转写语音段）',
        }[cls.kind] || cls.kind
        lines.push(label)
        if (cls.note) lines.push('   ' + cls.note)
        if (cls.kind === 'music') {
          for (const r of ((value.musicLike || {}).reasons || []).slice(0, 3)) lines.push('  · ' + r)
        }
      }
      if (value.singingLike && !(cls && cls.kind === 'singing')) {
        lines.push('')
        lines.push('⚠ ' + value.singingLike.warning)
      }
      if (cls && cls.kind === 'singing' && value.transcriptStatus === 'empty') {
        lines.push('   注：转写没出字是因为在唱，不是因为没人在说话。')
      }

      // 人声 / 背景 的时间轴：这是"分清背景音"能落地的那一半
      if (value.segmentSummary && value.segmentSummary.count > 0) {
        lines.push('')
        lines.push('时间轴：' + value.segmentSummary.note)
        const label = { speech: '人声', background: '背景', mixed: '交织' }
        const segs = value.segmentsByKind || []
        for (const sg of segs.slice(0, 10)) {
          lines.push('  ' + sg.start.toFixed(2) + '–' + sg.end.toFixed(2) + 's  ' + (label[sg.kind] || sg.kind))
        }
        if (segs.length > 10) lines.push('  …还有 ' + (segs.length - 10) + ' 段')
        lines.push('  注：只做时间定位，没有分离出独立音轨')
      }

      // 变化点：可验证的"这里变了没有"，排在情绪类描述前面
      if (value.changeSummary && value.changeSummary.count > 0) {        lines.push('')
        lines.push('变化点：' + value.changeSummary.note)
        for (const c of (value.changes || []).slice(0, 8)) {
          lines.push('  ' + c.at.toFixed(2) + 's  ' + c.note)
        }
        if (value.changes && value.changes.length > 8) {
          lines.push('  …还有 ' + (value.changes.length - 8) + ' 处')
        }
      }

      // 相对基线（传了 baseline 才有）
      if (value.relative && value.relative.intensity) {
        lines.push('')
        lines.push('相对基线（' + (value.relative.baseline.kind || '') + '，n=' + (value.relative.baseline.n || 0) + '）：')
        lines.push('  ' + value.relative.intensity.note)
        for (const n of (value.relative.intensity.notable || []).slice(0, 3)) {
          lines.push('  - ' + n.note)
        }
      }

      // 说话人对比结果
      if (value.speakerCompare) {
        const sc = value.speakerCompare
        lines.push('')
        lines.push('说话人相似度：' + sc.similarity.toFixed(4) + '（' + sc.verdict + '）')
        lines.push('  对比对象：' + sc.source)
        lines.push('  参考：同一人通常 > 0.70，不同人通常 < 0.55')
      } else if (value.speakerError) {
        lines.push('')
        lines.push('说话人嵌入不可用：' + value.speakerError)
      } else if (value.speaker) {
        lines.push('')
        // speaker 现在默认是 {dim, finiteValues, norm} 摘要，也可能是原始数组（rawSpeaker: true）
        const dim = Array.isArray(value.speaker) ? value.speaker.length : value.speaker.dim
        lines.push('说话人嵌入：' + dim + ' 维（可用 compare 参数和另一段比对）')
      }

      // 已知不可靠之处：放在最后一段，但一定要出现——这些限制以前只写在文档里
      if (value.caveats && value.caveats.length) {
        lines.push('')
        lines.push('⚠ 读这些数字前先知道：')
        for (const c of value.caveats) lines.push('  · ' + c)
      }

      lines.push('输出：' + value.outDir)
        // 语义分析（2026-11-29）。
        //
        // 之前数据在 value.semantic 里，但 render 只读 value.summary，
        // 所以「跑成功了也看不见」——这是「算了但没渲染」的第三次
        // （前两次：entries 没进 render、dshModels 前端没读）。
        if (value.semantic) {
          const sem = value.semantic
          lines.push('')
          if (sem.ok && Array.isArray(sem.sentences) && sem.sentences.length) {
              // 时间轴对齐（2026-11-29）：给每句标出它所在时段的声音类型。
              // 读者能同时看到「这句说了什么」和「这段是不是人声」——
              // 策划案 3.5 的核心，信息量比单独任何一半都大。
              const kindLabel = { speech: '人声', background: '背景', mixed: '交织' }
              const acousticSegs = Array.isArray(value.segmentsByKind) ? value.segmentsByKind : []
              const wholeClass = (value.contentClass && value.contentClass.kind) || null

              // 找某一句最匹配的声学段（时间重叠最大）
              function kindOfTime(s0, s1) {
                if (!acousticSegs.length) return null
                let best = null
                let bestOverlap = 0
                for (const sg of acousticSegs) {
                  const a = Math.max(s0, sg.start || 0)
                  const b = Math.min(s1, sg.end || 0)
                  const ov = Math.max(0, b - a)
                  if (ov > bestOverlap) {
                    bestOverlap = ov
                    best = sg.kind
                  }
                }
                return best
              }

              lines.push('【每句说了什么】')
              for (const s2 of sem.sentences.slice(0, 12)) {
                const t0 = (s2.start || 0).toFixed(1)
                const t1 = (s2.end || 0).toFixed(1)
                const segKind = kindOfTime(s2.start || 0, s2.end || 0)
                const voiceTag = segKind
                  ? (kindLabel[segKind] || segKind)
                  : (wholeClass && wholeClass !== 'speech'
                      ? (kindLabel[wholeClass] || wholeClass) : '人声')
                lines.push('  ' + t0 + '-' + t1 + 's [' + voiceTag + ']  '
                  + String(s2.text || '').slice(0, 40))
                if (Array.isArray(s2.facts) && s2.facts.length) {
                  lines.push('       ' + s2.facts.join('；'))
                }
              }
              // 整段不是纯说话时说清楚，否则读者会把音乐/笑声当"说的话"
              if (wholeClass && wholeClass !== 'speech') {
                const clsNote = {
                  nonverbal: '这段是人声但不是说话（哭/笑/咳嗽这类），上面的字可能不是语言',
                  music: '这段更像音乐/旋律，转写出来的字可能不准',
                  singing: '这段是唱，不能当说话语气用',
                  nonSpeech: '这段不像人声，下面的数字不可信',
                }
                lines.push('')
                lines.push('⚠ ' + (clsNote[wholeClass] || ('这段类型：' + wholeClass)))
              }
              if (sem.note) {
                lines.push('')
                lines.push('  ' + sem.note)
              }
          } else if (sem.error) {
            lines.push('⚠️ 语义分析没跑成：' + sem.error)
          }
        }
        if (value.semanticWarning) {
          lines.push('⚠️ ' + value.semanticWarning)
        }

      return [{ type: 'text', text: lines.join('\n') }]
    }
  },
  async execute(args) {
    const raw = String((args && args.source) || '').trim().replace(/^"(.*)"$/, '$1').trim()
    if (!raw) throw new Error('prosody_analyze: 需要一个本地路径、直链或 B 站链接')
    // 必须走 normalizeSource：裸 BV 号要转成完整链接，
    // 否则会被当成文件名丢给 ffmpeg（实测 BV1zu4y1S7nu 就是这样失败的）。
    const parsed = normalizeSource(raw)
    if (!parsed) throw new Error('prosody_analyze: 无法识别的来源：' + raw)
    if (parsed.kind === 'local' && !existsSync(parsed.path)) {
      throw new Error('prosody_analyze: 找不到本地文件 ' + parsed.path)
    }
    const running = activeProsody()
    if (running) throw new Error('prosody_analyze: 已有分析在运行（' + running.id + '），请用 toolbox_job({ id }) 查询')
    // compare 也要归一化：裸 BV 号 / 相对路径都可能传进来。
    // 同时走下载白名单：compare 的直链也会进 yt-dlp，不能漏检。
    const comparePath = args && args.compare
      ? resolveCompareSource(args.compare, args.allowDirectUrl === true)
      : null
    const job = await startProsodyWithReuse(parsed.kind === 'local' ? parsed.path : parsed.url, {
      start: args && args.start,
      duration: args && args.duration,
      compare: comparePath,
      noSpeaker: args && args.noSpeaker === true,
      soundMap: args && args.soundMap === true,
      soundEventQuery: args && args.soundEventQuery,
      f0Min: args && args.f0Min,
      f0Max: args && args.f0Max,
      language: args && args.language,
      hop: args && args.hop,
      minPauseSec: args && args.minPauseSec,
      loudnessFloorDb: args && args.loudnessFloorDb,
      loudnessCeilDb: args && args.loudnessCeilDb,
      minGapSec: args && args.minGapSec,
      pitchJumpSemitone: args && args.pitchJumpSemitone,
      registerMaxSemitone: args && args.registerMaxSemitone,
      baseline: args && args.baseline ? String(args.baseline).trim().replace(/^"(.*)"$/, '$1').trim() : null,
      allowDirectUrl: args && args.allowDirectUrl === true,
      forceTranscribe: args && args.forceTranscribe === true,
      reuse: args && args.reuse !== false
    })
    const finished = await waitForProsody(job, args && args.soundMap === true ? 900000 : 180000)
    const detail = (args && args.detail === 'brief') ? 'brief'
      : ((args && args.detail === 'full') || (args && (args.semantic === true || args.compare
        || args.includeCurves === true || args.rawSpeaker === true || args.baseline))) ? 'full' : 'brief'
    const result = prosodyToolResult(
      finished,
      args && args.includeCurves === true,      // 默认不带曲线：3MB 的回执对模型没用
      Number(args && args.curveStep) || 10,     // 带的时候也默认降采样到 0.1 秒一帧
      args && args.rawSpeaker === true,
      detail
    )

    // 语义分析（2026-11-29）。
    //
    // 默认关闭：它花 token，用户没要求就不该扣钱。
    // 只有显式传 semantic: true 才跑。
    //
    // 为什么不默认开：这是「花 token」那一档的功能，
    // 使用者应该自己决定要不要花。
    if (args && args.semantic === true && result && Array.isArray(result.segments)) {
      try {
        const sem = await analyzeSemantics(result.segments, {
          maxSentences: args && args.semanticMaxSentences,
        })
        result.semantic = sem
        // 2026-11-29：把语义结果写进 prosody.json。
        //
        // 为什么必须写：semantic 原本只存在内存里，回执能看到但文件里没有。
        // 结果就是「facts 全空」时我没法判断是模型没按格式输出、还是解析失败
        // ——因为看不到模型的原话。
        //
        // 写进去之后，排查就有据可查。
        try {
          const semPath = path.join(result.outDir || '', 'prosody.json')
          if (existsSync(semPath)) {
            const j = JSON.parse(readFileSync(semPath, 'utf8'))
            j.semantic = sem
            writeFileSync(semPath, JSON.stringify(j, null, 1), 'utf8')
          }
        } catch (e) {
          result.semanticSaveWarning = '语义结果没写进 prosody.json：'
            + String(e && e.message ? e.message : e)
        }
        if (!sem.ok) {
          result.semanticWarning = '语义分析没跑成：' + sem.error
        }
      } catch (error) {
        result.semanticWarning = '语义分析出错：'
          + String(error && error.message ? error.message : error)
      }
    }
    return result
  }
}

export { prosodyAnalyzeTool, resolveCompareSource }

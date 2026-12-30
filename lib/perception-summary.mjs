/**
 * 2026-12-21 · perceptionSummary：给文本模型的可核对听觉摘要。
 *
 * 只从现有 prosody 结果字段派生，不新增测量算法。它不是完整听感，
 * 而是先把「声音是什么、转写能不能用、哪里变了、哪些不能判断」
 * 放到数字之前。完整指标仍由 detail:"full" 提供。
 */

const KIND_LABELS = {
  speech: '人声说话',
  singing: '唱歌/清唱',
  music: '音乐/旋律',
  nonSpeech: '疑似非人声/噪声',
  nonverbal: '非言语人声',
  mixed: '人声与音乐混合',
  unknown: '无法判断',
}

const CHANGE_LABELS = {
  silence: '停顿',
  pitch: '音高突变',
  loudness: '音量变化',
  register: '换腔',
  stateFlip: '清浊转换',
}

const TRANSCRIPT_STATUS_LABELS = {
  ok: '可用',
  empty: '未识别出文字',
  punct: '只有标点或语气词',
  no_model: '未安装或不可用语音模型',
  decode_fail: '音频解码失败',
  skipped: '已跳过转写',
  no_speech_detected: '未检测到可转写语音（预检跳过）',
}

const POSTPROCESS_STATUS_LABELS = {
  applied: '已完成',
  degraded: '降级保留原文',
  not_applicable: '不适用',
  legacy: '历史结果未处理',
  disabled: '已关闭',
}

export function transcriptStatusLabel(status) {
  if (!status) return null
  return TRANSCRIPT_STATUS_LABELS[status] || ('未知状态：' + status)
}

export function postprocessStatusLabel(status) {
  if (!status) return null
  return POSTPROCESS_STATUS_LABELS[status] || ('未知状态：' + status)
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function round(value, digits = 2) {
  return value === null ? null : Number(value.toFixed(digits))
}

function normalizeGlide(g) {
  if (!g || typeof g !== 'object') return null
  const start = finiteNumber(g.start)
  const end = finiteNumber(g.end)
  const semitones = finiteNumber(g.semitones)
  if (start === null || end === null || semitones === null) return null
  return {
    start,
    end,
    direction: g.direction === 'down' ? 'down' : 'up',
    semitones: Math.abs(semitones),
    seconds: finiteNumber(g.seconds),
  }
}

function localPitchInfo(summary) {
  const source = summary && summary.localPitch && typeof summary.localPitch === 'object'
    ? summary.localPitch : null
  if (source) {
    const count = finiteNumber(source.glideCount)
    if (count === null) return null
    return {
      glideCount: count,
      upCount: finiteNumber(source.upCount) ?? 0,
      downCount: finiteNumber(source.downCount) ?? 0,
      maxSemitones: finiteNumber(source.maxSemitones),
      first: normalizeGlide(source.first),
      examples: Array.isArray(source.examples)
        ? source.examples.map(normalizeGlide).filter(Boolean) : [],
    }
  }
  const glides = summary && Array.isArray(summary.pitchGlides) ? summary.pitchGlides : null
  if (!glides) return null
  const valid = glides.map(normalizeGlide).filter(Boolean)
  const upCount = valid.filter((g) => g.direction === 'up').length
  const downCount = valid.filter((g) => g.direction === 'down').length
  const maxSemitones = valid.length ? Math.max(...valid.map((g) => g.semitones)) : null
  return {
    glideCount: valid.length,
    upCount,
    downCount,
    maxSemitones,
    first: valid[0] || null,
    examples: valid.slice(0, 4),
  }
}

export function localPitchLine(lp) {
  if (!lp || typeof lp !== 'object') return null
  const count = finiteNumber(lp.glideCount)
  if (count === null) return null
  if (count <= 0) return '未检测到 ≥3 半音滑移'
  const parts = [
    count + ' 次 ≥3 半音滑移',
    '↑' + (finiteNumber(lp.upCount) ?? 0) + '/↓' + (finiteNumber(lp.downCount) ?? 0),
  ]
  const maxSemi = finiteNumber(lp.maxSemitones)
  if (maxSemi !== null) parts.push('最大 ' + maxSemi + ' 半音')
  const first = normalizeGlide(lp.first)
  if (first) {
    parts.push(first.start + '–' + first.end + 's '
      + (first.direction === 'down' ? '↓' : '↑') + first.semitones)
  }
  return parts.join('，')
}

function changeLabel(kind) {
  return CHANGE_LABELS[kind] || kind || '变化'
}

function transcriptInfo(input, summary) {
  const status = input.transcriptStatus || summary.transcriptStatus || null
  const text = typeof input.transcript === 'string' ? input.transcript : ''
  const usable = Boolean(text.trim()) && (status === 'ok' || status === null)
  const post = input.transcriptPostprocess || summary.transcriptPostprocess || null
  return {
    status,
    statusLabel: transcriptStatusLabel(status),
    usable,
    postprocessStatus: post && post.status ? post.status : null,
    postprocessStatusLabel: postprocessStatusLabel(post && post.status),
    hasText: Boolean(text.trim()),
  }
}

export function buildPerceptionSummary(input = {}) {
  const summary = input.summary && typeof input.summary === 'object' ? input.summary : {}
  const contentClass = input.contentClass || summary.contentClass || null
  const rawKind = contentClass && typeof contentClass.kind === 'string' ? contentClass.kind : null
  const kind = input.suspectedNonSpeech === true ? 'nonSpeech' : (rawKind || 'unknown')
  const transcript = transcriptInfo(input, summary)
  const segments = Array.isArray(input.segments) ? input.segments.length : null
  const changes = Array.isArray(input.changes) ? input.changes : []
  const changeSummary = input.changeSummary && typeof input.changeSummary === 'object'
    ? input.changeSummary : null
  const count = finiteNumber(changeSummary && changeSummary.count) ?? changes.length
  const byKind = changeSummary && changeSummary.byKind && typeof changeSummary.byKind === 'object'
    ? changeSummary.byKind : null
  const firstChange = changes.length
    ? { at: finiteNumber(changes[0].at), note: String(changes[0].note || changes[0].kind || '') }
    : null
  const speechRate = finiteNumber(summary.charsPerSec)
  const silence = finiteNumber(summary.silenceRatio)
  const followUp = [
    { id: 'detailed_metrics', tool: 'prosody_analyze', hint: '完整指标：prosody_analyze({source, detail:"full"})' },
  ]
  if (kind === 'speech' || kind === 'mixed') {
    followUp.push({ id: 'speaker_compare', tool: 'speaker_compare', hint: '两条明确音频是否同一人：speaker_compare({a, b})' })
  }
  if (finiteNumber(summary.duration) > 0) {
    followUp.push({ id: 'review_range', tool: 'prosody_analyze', hint: '复核某个时间段：prosody_analyze({source, start, duration})' })
  }

  return {
    version: 'perception-v1',
    kind,
    kindLabel: KIND_LABELS[kind] || kind,
    durationSec: round(finiteNumber(summary.duration), 2),
    transcript,
    transcriptSegments: segments,
    changes: {
      count,
      byKind,
      note: changeSummary && changeSummary.note ? String(changeSummary.note) : null,
      first: firstChange,
    },
    speechRateCharsPerSec: speechRate !== null && speechRate > 0 ? round(speechRate, 2) : null,
    silenceRatio: silence !== null ? round(silence, 4) : null,
    localPitch: localPitchInfo(summary),
    followUp,
    limits: [
      '这些是自动转写和声学测量得到的可核对描述，不是完整听感。',
      '不能据此判断情绪、态度、身份、真实说话人数或跨设备嗓音质量。',
      '本段语速、静音占比等只描述这段录音；不能直接当作跨录音比较。',
      '静音占比只表示本段无声时长比例，不等于录音质量差或背景噪音多。',
    ],
  }
}

/**
 * 生成默认回执里的摘要文本。字段缺省就不编造；没有数字结论时也不硬凑。
 */
export function perceptionSummaryLines(ps) {
  if (!ps || typeof ps !== 'object') return []
  const lines = ['【感知摘要】']
  lines.push('- 声音类型：' + (ps.kindLabel || '无法判断') + '。')
  const duration = finiteNumber(ps.durationSec)
  if (duration !== null) {
    lines.push('- 时长：约 ' + duration.toFixed(1) + ' 秒'
      + (ps.transcriptSegments !== null ? '；转写分段：' + ps.transcriptSegments + ' 个' : '') + '。')
  }
  const tr = ps.transcript || {}
  if (tr.usable) {
    lines.push('- 转写：可用（自动识别；引用前核对原音频）'
      + (tr.postprocessStatusLabel ? '；文字后处理：' + tr.postprocessStatusLabel : '') + '。')
  } else {
    lines.push('- 转写：不可用或未生成'
      + (tr.statusLabel ? '（' + tr.statusLabel + '）' : '') + '。')
  }
  const changes = ps.changes || {}
  if (changes.count > 0) {
    const parts = changes.byKind
      ? Object.entries(changes.byKind).map(([k, n]) => changeLabel(k) + ' ' + n + ' 次').join('、')
      : ''
    lines.push('- 变化点：共 ' + changes.count + ' 处' + (parts ? '（' + parts + '）' : '') + '。')
    if (changes.first && changes.first.note) {
      lines.push('  首个变化点：' + (changes.first.at !== null ? changes.first.at + ' 秒，' : '') + changes.first.note + '。')
    }
  } else {
    lines.push('- 变化点：未检测到明显变化点。')
  }
  if (ps.speechRateCharsPerSec !== null) {
    lines.push('- 本段语速：约 ' + ps.speechRateCharsPerSec.toFixed(1) + ' 字/秒（仅本段内描述，不直接等于“说话快/慢”）。')
  }
  if (ps.silenceRatio !== null) {
    lines.push('- 本段静音占比：约 ' + Math.round(ps.silenceRatio * 100) + '%。')
  }
  if (ps.localPitch) {
    const localLine = localPitchLine(ps.localPitch)
    if (localLine) {
      lines.push('- 局部音高：' + localLine + '；完整基频/振荡/全部滑移看 detail:"full"。')
    }
  }
  if (Array.isArray(ps.limits) && ps.limits.length) {
    lines.push('- 边界：' + ps.limits.join(' '))
  }
  if (Array.isArray(ps.followUp) && ps.followUp.length) {
    lines.push('- 下一步可核对：' + ps.followUp.map((x) => x.hint).join('；') + '。')
  }
  return lines
}

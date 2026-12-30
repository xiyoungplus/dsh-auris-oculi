/**
 * src/modules/speakers/render.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { readDiarizePayload } from './jobs.js'
import { existsSync } from 'node:fs'
import path from 'node:path'


function diarizeReview(payload, nativeStatus) {
  const constraint = payload?.speakerConstraint
  const raw = payload?.segments
  const limit = constraint?.value
  const status = payload?.resultStatus
  const durationOK = Number.isFinite(payload?.duration) && payload.duration > 0
    && Array.isArray(raw) && raw.every(s => Number.isFinite(s?.start) && Number.isFinite(s?.end)
      && s.start >= 0 && s.end >= s.start && s.end <= payload.duration)
  const verified = durationOK && payload?.backend === 'pyannote' && status?.version === 'diarize-v1'
    && status?.reason === 'raw_candidate' && status?.trustworthy === true
    && constraint?.backend === 'pyannote' && constraint?.kind === 'exact' && constraint?.countSource === 'call'
    && Number.isInteger(limit) && limit > 0 && limit <= 20 && !payload.skippedByPrecheck
    && Array.isArray(payload.groups) && raw.length > 0
    && raw.every(s => Number.isInteger(s.speaker) && s.speaker >= 0 && s.speaker < limit)
  const common = { version: 'diarize-v1', genericUsable: false, nativeStatus, nativeBackend: payload?.backend || null,
    autoCountUnreliable: true, entryAction: 'compare_audio' }
  if (verified) {
    return { ...common, status: 'needs_review', reason: 'raw_candidate', trustworthy: true, enteredWithExactConstraint: true,
      caution: ['实验性候选分组；不是已核对的发言人名单。要比较两个指定的声音，用 speaker_compare。'],
      text: '已返回实验性分组候选，不能当作最终归属或人数结论；请人工核对。' }
  }
  const priorRefusal = payload?.nativeStatus === 'precheck_skipped'
  return { ...common, status: 'unverified', reason: priorRefusal ? 'precheck_skipped' : 'raw_not_verified', trustworthy: false,
    caution: ['⚠ 原始文件未通过核对；不公开或确认分人标签。比较两条明确的音频请用 speaker_compare。'],
    text: priorRefusal
      ? '⚠ 前置判断跳过了分组，没有做真正的分人；相关原始文件标为诊断。已知人数且想尝试，重新调用 speakers:N。'
      : '⚠ 没有得到用于实际分人的候选数据。保留原文和音频，人工复核；要判断两条明确音频是否同一人，请用 speaker_compare。' }
}

function publicDiarizeResult(payload) {
  if (!payload || typeof payload !== 'object') return payload
  const verdict = diarizeReview(payload, payload.nativeStatus || 'ok')
  const candidateMode = verdict.reason === 'raw_candidate'
  const view = { ...payload, resultStatus: verdict.status, resultGuidance: verdict, alternativeTool: 'speaker_compare' }
  view.groups = candidateMode && Array.isArray(payload.groups) ? payload.groups : []
  view.segments = candidateMode && Array.isArray(payload.segments) ? payload.segments : []
  view.speakerCount = null
  view.effectiveSpeakerCount = null
  view.trustworthy = candidateMode
  view.overSplit = false
  view.note = verdict.text
  view.windows = candidateMode && Array.isArray(payload.windows) ? payload.windows : []
  view.overlaps = candidateMode && Array.isArray(payload.overlaps) ? payload.overlaps : []
  view.tracks = candidateMode && Array.isArray(payload.tracks) ? payload.tracks : []
  view.qaPairs = candidateMode && Array.isArray(payload.qaPairs) ? payload.qaPairs : []
  view.qaConflicts = candidateMode && Array.isArray(payload.qaConflicts) ? payload.qaConflicts : []
  view.clusterHints = candidateMode && payload.clusterHints && typeof payload.clusterHints === 'object' ? payload.clusterHints : {}
  // 诊断接口也需要保留原始状态，但此处即使不给分段，也绝不给身份确认。
  return view
}

function diarizeToolResult(job) {
  const payload = readDiarizePayload(job)
  const verdict = job.status === 'error' && !payload
    ? { status: 'error', nativeStatus: 'error', text: '分离失败，没有可用分人结果：' + String(job.error || '') }
    : job.status === 'error' && !payload?.resultStatus?.reason
      ? { status: 'error', nativeStatus: 'error', text: '分离失败，没有可用分人结果：' + String(job.error || payload?.error || '没有生成分离结果') }
      : diarizeReview(payload, job.status)
  const diagnostic = verdict.reason === 'raw_candidate'
  const failed = verdict.status === 'error'
  const waiting = job.status === 'running' || job.status === 'queued'
  const resultStatus = waiting ? 'running' : verdict.status
  return {
    ok: job.status === 'done' && existsSync(path.join(job.outDir, 'diarization.json')) && verdict.status === 'needs_review' && verdict.reason === 'raw_candidate',
    diarizeId: job.id,
    status: job.status,
    stage: job.stage || null,
    source: job.source,
    duration: payload ? payload.duration : null,
    speakerCount: null, // 不把原始分组数当成核实人数。
    groups: diagnostic && payload ? payload.groups : [],
    segments: diagnostic && payload ? payload.segments : [],
    overlaps: diagnostic && payload && Array.isArray(payload.overlaps) ? payload.overlaps : [],
    overlapCount: diagnostic && payload && Array.isArray(payload.overlaps) ? payload.overlaps.length : 0,
    tracks: diagnostic && payload && Array.isArray(payload.tracks) ? payload.tracks : [],
    trackCount: diagnostic && payload && Array.isArray(payload.tracks) ? payload.tracks.length : 0,
    qaPairs: diagnostic && payload && Array.isArray(payload.qaPairs) ? payload.qaPairs : [],
    qaConflicts: diagnostic && payload && Array.isArray(payload.qaConflicts) ? payload.qaConflicts : [],
    clusterHints: diagnostic && payload && payload.clusterHints && typeof payload.clusterHints === 'object' ? payload.clusterHints : {},
    qaError: diagnostic && payload ? (payload.qaError || null) : null,
    // 可信度信号（2026-12-01 补）：python 侧算了 caveats / contrast / pairSpan，
    // 这里之前没捞出来，于是 speakerCount: 1 看起来像「真的只有一个人」。
    caveats: payload ? [...new Set([...(verdict.caution || []), ...(payload.caveats || [])])] : verdict.caution || [],
    // pyannote 后端的过分割信号（2026-12-02）：
    // 自动估计分出 87 个说话人时，speakerCount 不可信，
    // effectiveSpeakerCount（占比 >=3% 的）才是可用的参考。
    trustworthy: diagnostic ? true : null,
    effectiveSpeakerCount: null,
    overSplit: false,
    diarizeBackend: payload ? (payload.backend || null) : null,
    minCohesion: payload ? payload.minCohesion : null,
    contrast: payload ? payload.contrast : null,
    pairSpan: payload ? payload.pairSpan : null,
    outDir: job.outDir,
    reportPath: path.join(job.outDir, 'diarization.md'),
    error: job.error || failed ? (job.error || verdict.text) : null,
    resultStatus,
    resultGuidance: verdict,
    nativeStatus: job.status,
    alternativeTool: waiting ? null : 'speaker_compare',
    note: waiting ? '分离仍在运行；用 toolbox_job({ id }) 查询。' : verdict.text || verdict.note || job.error || null,
    log: job.log.slice(-15)
  }
}

export { diarizeReview, publicDiarizeResult, diarizeToolResult }

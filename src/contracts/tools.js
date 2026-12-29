/**
 * 工具名契约（与各工具定义里的 name 保持一致）。
 *
 * 注册顺序即 TOOL_IMPLEMENTATIONS 的键序：media_clip → prosody_analyze →
 * speaker_compare → speaker_diarize → toolbox_analyze → toolbox_job →
 * toolbox_cache_clean → toolbox_doctor。
 */
export const TOOL_NAMES = {
  mediaClip: 'media_clip',
  prosodyAnalyze: 'prosody_analyze',
  speakerCompare: 'speaker_compare',
  speakerDiarize: 'speaker_diarize',
  toolboxAnalyze: 'toolbox_analyze',
  toolboxJob: 'toolbox_job',
  toolboxCacheClean: 'toolbox_cache_clean',
  toolboxDoctor: 'toolbox_doctor',
}

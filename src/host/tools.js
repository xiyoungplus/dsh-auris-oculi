/**
 * 工具注册：契约名 → 工具定义，由装配层调用。
 *
 * 精简后的工具表：8 个入口，不再有 7 个重复的 _status。
 * 查任务统一用 toolbox_job({ id })，它按 id 自动判断类型。
 *
 * 2026-11-29 semantic-first：砍掉 5 个工具。
 *
 * 砍的依据（都有实测）：
 *   videoSummaryTool   → 合并进 toolbox_analyze（后者已能吃 BV 号）
 *   prosodyLabelTool   → 为训练情绪模型而建，方向已废（34.3%）
 *   prosodyBatchTool   → 同上
 *   speakerClusterTool → 10 人混情绪聚成 53-75 簇，分离度 0.017
 *   benchTool          → 它评测的是「声学→情绪」判别力，而那个已证伪
 */
import { TOOL_NAMES } from '../contracts/tools.js'
import { mediaClipTool } from '../modules/media-clip/index.js'
import { prosodyAnalyzeTool } from '../modules/prosody/index.js'
import { speakerCompareTool, speakerDiarizeTool } from '../modules/speakers/index.js'
import { analyzeTool, toolboxJobTool, toolboxDoctorTool, cacheCleanTool } from '../modules/toolbox/index.js'

/** 注册顺序即键序：media_clip → prosody_analyze → speaker_compare → speaker_diarize → toolbox_analyze → toolbox_job → toolbox_cache_clean → toolbox_doctor。 */
export const TOOL_IMPLEMENTATIONS = {
  [TOOL_NAMES.mediaClip]: mediaClipTool,
  [TOOL_NAMES.prosodyAnalyze]: prosodyAnalyzeTool,
  [TOOL_NAMES.speakerCompare]: speakerCompareTool,
  [TOOL_NAMES.speakerDiarize]: speakerDiarizeTool,
  [TOOL_NAMES.toolboxAnalyze]: analyzeTool,
  [TOOL_NAMES.toolboxJob]: toolboxJobTool,
  [TOOL_NAMES.toolboxCacheClean]: cacheCleanTool,
  [TOOL_NAMES.toolboxDoctor]: toolboxDoctorTool,
}

/** 把工具定义注册到 DSH 的 tools 服务（拿不到服务时保持原有告警）。 */
export function registerTools(ctx) {
  let toolRegistry = ctx.tools
  if (!toolRegistry && typeof ctx.get === 'function') {
    try {
      toolRegistry = ctx.get('tools')
    } catch {
      toolRegistry = undefined
    }
  }
  if (toolRegistry && typeof toolRegistry.register === 'function') {
    for (const definition of Object.values(TOOL_IMPLEMENTATIONS)) {
      try {
        const dispose = toolRegistry.register(definition)
        if (typeof ctx.effect === 'function' && typeof dispose === 'function') {
          ctx.effect(() => dispose, 'dsh-auris-oculi: ' + definition.name)
        }
      } catch (error) {
        console.error('dsh-auris-oculi: could not register ' + definition.name, error)
      }
    }
  } else {
    console.warn('dsh-auris-oculi: this DSH has no tools service; video_summary stays unmounted')
  }
}

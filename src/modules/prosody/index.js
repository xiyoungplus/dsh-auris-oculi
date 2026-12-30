/**
 * src/modules/prosody/index.js
 *
 * 本业务域的导出表；装配层只从这里取实现。
 */
export { prosodies, activeProsody, publicProsody, writeProsodyMeta, appendProsodyLog, startProsody, finishProsody, loadProsodies, readProsodyCurves, readAnalyzeProsody, waitForProsody } from './jobs.js'
export { PROSODY_REUSE_MAX_ENTRIES, prosodyScriptHash, prosodyRuntimeInfo, prosodyModelFileState, prosodyRuntimeFingerprint, loadProsodyReuseIndex, saveProsodyReuseIndex, pruneProsodyReuseIndex, registerProsodyReuse, prosodyReuseFiles, clearProsodyResultFiles, canonicalProsodyOptions, findProsodyReuse, startProsodyWithReuse } from './reuse.js'
export { normalizeAnchorSource, findLatestProsodyBySource, anchorUsedFile, readAnchorUsed, writeAnchorUsed, resolveAnchorTarget, readAnchorsWithUsed } from './anchors.js'
export { downsampleCurves, summarizeSpeaker, prosodyComparability, soundMapClock, soundMapMedian, soundEventLines, soundMapLines, singingSegmentLines, prosodyToolResult } from './render.js'
export { prosodyAnalyzeTool } from './tools.js'

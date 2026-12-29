/**
 * src/contracts/jobs.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */


// 2026-11-27 补丁（社区贡献）：逐格结果只回前 80 条，剩下的给路径。
// 80 条大约 4-6 KB，对上下文友好；要看全的读 entriesPath。
const TOOL_ENTRIES_MAX = 80

export { TOOL_ENTRIES_MAX }

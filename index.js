/**
 * Auris Oculi 感知工具箱 — Host half 入口。
 *
 * 实现按标准 Host 结构拆分到 src/：
 *   src/contracts/  跨模块契约（插件标识、路由、工具名、配置 schema、纯数据常量）
 *   src/core/       配置、模型、运行时、任务、来源、标注、健康检查等服务
 *   src/modules/    业务域（prosody / toolbox / media-clip / speakers / maintenance）
 *   src/host/       装配与 HTTP 路由注册
 *
 * 这里只保留 DSH 期望的插件导出形状（name / inject / apply）。
 */
export { name, inject, apply } from './src/host/index.js'

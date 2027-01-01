/**
 * DSH 插件身份契约。
 *
 * name 必须等于包名（client.js 的模块 id 与 profile 的 bundle 名都依赖它）。
 *
 * 0.40.0 起品牌名统一为 dsh-auris-oculi（Auris Oculi 感知工具箱）；
 * 旧名 xiyoungtools 只保留在路由兼容别名与数据目录迁移里。
 */
export const name = 'dsh-auris-oculi'
export const inject = ['webServer', 'tools']

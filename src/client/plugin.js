// 插件入口（原 client.js 的 footer）：只注册 settings.section 槽。
module.exports = function createPlugin({ PANEL_ID, ToolboxPage }) {
  // 2026-12-09 聚合改造：撤掉左侧快捷位，收进「设置 → 感知工具箱」。
  //
  // 原来这里注册两个槽：
  //   main                —— 一个占满整页的独立面板（可从侧栏进入）
  //   sidebar.panellist   —— 左侧那一格快捷入口（order 60）
  // 用户认为它不值得长期占一个侧栏位：日常根本不会手填路径发起分析，
  // 需要时在对话里让 agent 跑 toolbox_analyze 就行。
  //
  // 现在只注册 settings.section，和 dsh-image-studio 用的是同一套接法：
  //   ctx.slots.inject('settings.section', () => ctx.slots.register({...}))
  // 该槽只需要 slots 注入，不需要 layout —— 所以 inject 里的 layout 一并去掉。
  return {
    name: PANEL_ID,
    inject: ['slots'],
    apply(ctx) {
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'auris-oculi',
        order: 46,
        label: () => '感知工具箱'
      }, ToolboxPage))
    }
  }
}

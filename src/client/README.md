# Client UI 源码分层

`client.js` 是构建产物，不要直接手改；改这里，然后重新生成。

## 目录

| 文件 | 职责 |
| --- | --- |
| `constants.js` | 面板 id（`PANEL_ID`）与 localStorage 键（保留旧前缀） |
| `styles.js` | 主题颜色变量 `C` 与内联样式表 `S` |
| `storage.js` | localStorage 读写（不可用时静默降级） |
| `api.js` | `/auris-oculi/*` 接口的薄封装（非 2xx 抛错）；旧前缀 `/xiyoungtools/*` 仅 0.40.0 一版 deprecated 兼容别名 |
| `utils.js` | 展示辅助：URL 缩写、状态颜色/文案、时间、字节、时钟 |
| `components/ToolboxIcon.js` | 工具箱图标（内联 SVG） |
| `components/ClipCard.js` | 音频页 · 截取 |
| `components/ProsodyCard.js` | 音频页 · 韵律与转写（含曲线图） |
| `components/SpeakerCompareCard.js` | 音频页 · 声纹比对 |
| `components/CacheCard.js` | 运行页 · 缓存统计与清理 |
| `components/ReportCard.js` | 报告页 · 历史任务与结果 |
| `components/EnvCard.js` | 配置页 · 环境检查 |
| `components/ConfigCard.js` | 配置页 · 全部配置项 |
| `components/LogCard.js` | 运行页 · 运行日志 |
| `pages/ToolboxPage.js` | 页面骨架：报告 / 运行 / 音频 / 配置四个页签 |
| `plugin.js` | 插件入口：`name` / `inject` / `apply`，注册 `settings.section` |

## 模块约定

每个文件是一个 CommonJS 风格模块，导出一个工厂函数：

```js
module.exports = function createX(ctx) {
  const { h, React, S, C, api } = ctx
  // ...
  return { X }
}
```

`ctx` 由构建产物里的 `__ctx` 提供，包含 `React`、`h`、`useState`、`useEffect`、
`useRef`，以及按清单顺序已经初始化好的前置模块导出。新增模块时：

1. 在 `src/client/` 下新建文件，导出工厂函数；
2. 在 `scripts/build-client.mjs` 的 `MODULES` 里按依赖顺序登记；
3. 运行 `node scripts/build-client.mjs` 重新生成 `client.js`。

## 命令

```bash
node scripts/build-client.mjs          # 生成 client.js
node scripts/build-client.mjs --check  # 只检查 client.js 是否与源码一致
node --check client.js                 # 语法检查
node scripts/test-client-build.mjs     # 构建可重复 / 形状 / 文案 / 渲染冒烟
node scripts/smoke.mjs                 # 原有整页渲染冒烟
```

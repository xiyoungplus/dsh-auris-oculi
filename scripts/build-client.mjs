#!/usr/bin/env node
// 把 src/client/ 下的分层源码组装成浏览器入口 client.js。
//
// 约束：
//   - 只用 Node 内置模块：无第三方依赖、无网络。
//   - 输出确定：相同输入总是得到相同字节（不写时间戳、随机数、环境信息）。
//   - 保持 window.__ModuleLoader__.load 的格式、插件 id、React require 与
//     inject / apply 返回形状完全不变；构建只做拼装，不做转译。
//
// 用法：
//   node scripts/build-client.mjs          生成 client.js
//   node scripts/build-client.mjs --check  只检查 client.js 是否与源码一致

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC_DIR = path.join(ROOT, 'src', 'client')
const OUT_FILE = path.join(ROOT, 'client.js')

// 组装顺序即依赖顺序：每个模块是 `module.exports = function createX(ctx) { ... }`，
// 构建后按顺序调用，把导出合并进共享的 __ctx，后面的模块可以读到前面的导出。
export const MODULES = [
  { id: 'constants', file: 'constants.js' },
  { id: 'styles', file: 'styles.js' },
  { id: 'storage', file: 'storage.js' },
  { id: 'api', file: 'api.js' },
  { id: 'utils', file: 'utils.js' },
  { id: 'toolboxIcon', file: 'components/ToolboxIcon.js' },
  { id: 'clipCard', file: 'components/ClipCard.js' },
  { id: 'prosodyCard', file: 'components/ProsodyCard.js' },
  { id: 'speakerCompareCard', file: 'components/SpeakerCompareCard.js' },
  { id: 'cacheCard', file: 'components/CacheCard.js' },
  { id: 'reportCard', file: 'components/ReportCard.js' },
  { id: 'envCard', file: 'components/EnvCard.js' },
  { id: 'configCard', file: 'components/ConfigCard.js' },
  { id: 'logCard', file: 'components/LogCard.js' },
  { id: 'toolboxPage', file: 'pages/ToolboxPage.js' },
  { id: 'plugin', file: 'plugin.js' }
]

const HEADER = [
  '// Auris Oculi 感知工具箱 — browser half.',
  '//',
  '// ⚠ 本文件由 scripts/build-client.mjs 从 src/client/ 组装生成，不要直接手改。',
  '//   改完 src/client/ 后运行：node scripts/build-client.mjs',
  '//',
  '// 源码是手写 JS，无 JSX、无第三方依赖；构建只做分层拼装，不做转译。',
  '//',
  '// 2026-12-09 起它注册的是「设置 → 感知工具箱」那一节（settings.section），',
  '// 不再占用左侧快捷位。原先这里还注册 sidebar.panellist（侧栏一格）和 main',
  '// （整页独立面板），两者已随聚合改造撤掉：',
  '//   - 日常没人会在设置页里手填路径发起分析，需要时对话里跑 toolbox_analyze；',
  '//   - 侧栏位应该留给每天要看的东西，这个插件是「按需 → 去设置里取」。',
  '//',
  '// 页面四块，按职能分（2026-12-11 方案 A）：报告（只读）、运行（日志+缓存）、',
  '// 音频（截取/韵律/声纹操作）、配置（纯设置）。',
  '// Job state lives on the Host; this page restores the latest job when it is',
  '// re-entered, including the log.'
].join('\n')

function readModule(rel) {
  const file = path.join(SRC_DIR, rel)
  return fs.readFileSync(file, 'utf8')
    .replace(/\r\n?/g, '\n')
    .replace(/\n+$/, '')
}

function indent(text, spaces) {
  const pad = ' '.repeat(spaces)
  return text.split('\n').map((line) => (line.length ? pad + line : line)).join('\n')
}

export function buildClient() {
  const parts = []
  parts.push(HEADER)
  parts.push('')
  parts.push('window.__ModuleLoader__.load({')
  parts.push("  id: 'dsh-auris-oculi',")
  parts.push('  factory: (require) => {')
  parts.push("    const React = require('react')")
  parts.push('    const h = React.createElement')
  parts.push('    const { useState, useEffect, useRef } = React')
  parts.push('')
  parts.push('    const __ctx = { React, h, useState, useEffect, useRef }')

  for (const mod of MODULES) {
    const source = readModule(mod.file)
    parts.push('')
    parts.push('    // ---- src/client/' + mod.file + ' ----')
    parts.push('    const __mod_' + mod.id + ' = (function () {')
    parts.push('      const module = { exports: {} }')
    parts.push(indent(source, 6))
    parts.push('      return module.exports')
    parts.push('    })()')
    if (mod.id === 'plugin') {
      parts.push('    return __mod_' + mod.id + '(__ctx)')
    } else {
      parts.push('    Object.assign(__ctx, __mod_' + mod.id + '(__ctx))')
    }
  }

  parts.push('  }')
  parts.push('})')
  parts.push('')
  return parts.join('\n')
}

const isMain = Boolean(process.argv[1]) &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url

if (isMain) {
  const output = buildClient()
  if (process.argv.includes('--check')) {
    const current = fs.existsSync(OUT_FILE) ? fs.readFileSync(OUT_FILE, 'utf8') : ''
    if (current !== output) {
      console.error('client.js 与 src/client 的构建结果不一致，请运行 node scripts/build-client.mjs')
      process.exit(1)
    }
    console.log('client.js 与 src/client 的构建结果一致')
  } else {
    fs.writeFileSync(OUT_FILE, output, 'utf8')
    console.log('已生成 client.js（' + output.split('\n').length + ' 行，' +
      Buffer.byteLength(output, 'utf8') + ' 字节）')
  }
}

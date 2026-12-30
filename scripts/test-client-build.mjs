#!/usr/bin/env node
// 验证 client 构建：
//   1. 构建可重复（同输入同字节），且磁盘上的 client.js 就是构建产物；
//   2. loader / id / React require / inject + apply 形状不变；
//   3. 所有 src/client 模块按清单各出现一次；
//   4. 关键 API 路径、localStorage 键、UI 文案仍在；
//   5. 每个源码模块与 client.js 都能被 node --check 解析；
//   6. 在 vm 里用假 React 真正执行一遍注册，并渲染各页签，确认不抛错且关键文案在。
//
// 只用 Node 内置模块。用法：node scripts/test-client-build.mjs

import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { buildClient, MODULES } from './build-client.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OUT_FILE = path.join(ROOT, 'client.js')
const SRC_DIR = path.join(ROOT, 'src', 'client')

let failures = 0
function check(name, fn) {
  try {
    fn()
    console.log('  ok   ' + name)
  } catch (error) {
    failures++
    console.error('  FAIL ' + name)
    console.error('       ' + String(error && error.message ? error.message : error))
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message)
}
function expectIncludes(haystack, needle, label) {
  assert(haystack.includes(needle), (label || '输出') + ' 缺少：' + JSON.stringify(needle))
}

const output = buildClient()

check('构建可重复：两次 buildClient() 字节一致', () => {
  assert(buildClient() === output, '两次构建结果不同')
})

check('磁盘上的 client.js 与构建结果一致（改完源码要重新 build）', () => {
  assert(fs.existsSync(OUT_FILE), 'client.js 不存在')
  assert(fs.readFileSync(OUT_FILE, 'utf8') === output, 'client.js 不是最新构建产物')
})

check('loader 包装、插件 id、React require 形状不变', () => {
  expectIncludes(output, "window.__ModuleLoader__.load({\n  id: 'dsh-auris-oculi',\n  factory: (require) => {")
  expectIncludes(output, "const React = require('react')")
  expectIncludes(output, 'const h = React.createElement')
  expectIncludes(output, 'const { useState, useEffect, useRef } = React')
  assert(output.trimEnd().endsWith('})'), '输出未以 loader 的 }) 结束')
})

check('所有 src/client 模块按清单顺序各组装一次，plugin 最后返回', () => {
  let last = -1
  for (const mod of MODULES) {
    const marker = '// ---- src/client/' + mod.file + ' ----'
    const index = output.indexOf(marker)
    assert(index >= 0, '缺少模块：' + mod.file)
    assert(output.indexOf(marker, index + 1) === -1, '模块重复：' + mod.file)
    assert(index > last, '模块顺序不对：' + mod.file)
    last = index
    expectIncludes(output, 'const __mod_' + mod.id + ' = (function () {', mod.file)
  }
  assert(MODULES[MODULES.length - 1].id === 'plugin', 'plugin 必须是最后一个模块')
  expectIncludes(output, 'return __mod_plugin(__ctx)')
  assert(output.indexOf('return __mod_plugin(__ctx)') > last, 'plugin 返回值位置不对')
})

check('API 路径、localStorage 键、关键 UI 文案都保留', () => {
  const endpoints = [
    '/xiyoungtools/analyzes', '/xiyoungtools/jobs', '/xiyoungtools/analyze-result',
    '/xiyoungtools/analyze', '/xiyoungtools/job', '/xiyoungtools/report', '/xiyoungtools/sheet',
    '/xiyoungtools/clips', '/xiyoungtools/clip-cancel', '/xiyoungtools/clip-preview',
    '/xiyoungtools/clip-file', '/xiyoungtools/clip',
    '/xiyoungtools/prosody-curves', '/xiyoungtools/prosody-audio', '/xiyoungtools/prosody-cancel',
    '/xiyoungtools/prosodies', '/xiyoungtools/prosody',
    '/xiyoungtools/speaker-compare',
    '/xiyoungtools/cache-clean', '/xiyoungtools/cache',
    '/xiyoungtools/model-probe', '/xiyoungtools/models', '/xiyoungtools/config',
    '/xiyoungtools/health', '/xiyoungtools/install-deps', '/xiyoungtools/download-models',
    '/xiyoungtools/diarizes'
  ]
  for (const endpoint of endpoints) expectIncludes(output, endpoint)
  const storageKeys = [
    'xiyoungtools:model', 'xiyoungtools:clip-source', 'xiyoungtools:clip-start',
    'xiyoungtools:clip-length', 'xiyoungtools:prosody-source'
  ]
  for (const key of storageKeys) expectIncludes(output, key)
  const uiStrings = [
    '视频 / 音频截取', '韵律分析', '声纹比对', '缓存', '分析报告', '环境检查',
    '运行日志', '感知工具箱', '会话工具（8 个）', '返回对话', '恢复默认', '清理中间产物'
  ]
  for (const text of uiStrings) expectIncludes(output, text)
  expectIncludes(output, "var(--dsw-alias-bg-base, #101014)")
})

check('slots 注册形状不变（settings.section / auris-oculi / order 46）', () => {
  expectIncludes(output, "inject: ['slots']")
  expectIncludes(output, 'name: PANEL_ID')
  expectIncludes(output, "ctx.slots.inject('settings.section', () => ctx.slots.register({")
  expectIncludes(output, "name: 'settings.section'")
  expectIncludes(output, "id: 'auris-oculi'")
  expectIncludes(output, 'order: 46')
  expectIncludes(output, "label: () => '感知工具箱'")
  expectIncludes(output, '}, ToolboxPage)')
})

check('每个 src/client 模块与 client.js 都能通过 node --check', () => {
  for (const mod of MODULES) {
    const file = path.join(SRC_DIR, mod.file)
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' })
  }
  execFileSync(process.execPath, ['--check', OUT_FILE], { stdio: 'pipe' })
})

check('配置页：DSH 只做文字语义分析，画面指向 Ollama / OpenAI', () => {
  expectIncludes(output, 'DSH 仅用于文字语义分析；视频/画面请切 Ollama 或 OpenAI 兼容端点')
  assert(!output.includes('画面帧、以及 semantic 开启时的转写文本，会发给 DSH 模型服务'),
    'DSH 文案仍在承诺发送画面帧')
  expectIncludes(output, '此选项已停用，仅为兼容旧配置保留')
  expectIncludes(output, "disabled: true")
})

check('配置页：语义模型同时保存 provider，检测当前模型要求 provider', () => {
  expectIncludes(output, 'dshTextModel: model, dshProvider: provider')
  expectIncludes(output, 'disabled: !probeState.llmAvailable || !m.dshModel || !m.dshProvider')
})

check('配置页：滑块/输入用本地草稿，松手/失焦才提交', () => {
  expectIncludes(output, 'onMouseUp: commit')
  expectIncludes(output, 'onTouchEnd: commit')
  expectIncludes(output, 'onBlur: commit')
  assert(!/onChange:\s*\(event\)\s*=>\s*onChange\(Number\(event\.target\.value\)\)/.test(output),
    'slider 的 onChange 仍在直接保存')
  expectIncludes(output, 'onChange: (e) => setDraft(key, e.target.value)')
})

check('配置页：health 有 loading/error 占位，minGapSec 默认 5.0，density 支持 smart', () => {
  expectIncludes(output, '正在读取环境状态（DSH 模型服务可用性检查中）…')
  expectIncludes(output, '环境检查失败：')
  expectIncludes(output, 'minGapSec != null ? ch.minGapSec : 5.0')
  expectIncludes(output, "value: 'smart'")
})

check('环境卡：可选后端、漏查依赖、标点 DSH_HOME 说明', () => {
  expectIncludes(output, '核心就绪')
  expectIncludes(output, 'DSH_HOME/xiyoungtools/models/punct-ct-transformer')
  expectIncludes(output, 'sherpa_onnx')
  expectIncludes(output, 'zhconv')
  expectIncludes(output, 'speakerModelAvailable')
})

check('文案/转义小修：路径占位符、声纹说明、缓存数量', () => {
  expectIncludes(output, 'D:\\\\media\\\\voice.wav')
  assert(!output.includes('**相对排序**'), '声纹说明里还有 markdown 星号')
  expectIncludes(output, '看相对排序')
  expectIncludes(output, '数量未知')
})

// ---------------------------------------------------------------------------
// 运行期冒烟：假 React + 单遍渲染，覆盖四个页签与音频子页签。
// ---------------------------------------------------------------------------

function createMockReact(overrideState) {
  return {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
    useState(initial) {
      let value = typeof initial === 'function' ? initial() : initial
      if (overrideState) {
        const forced = overrideState(value)
        if (forced !== undefined) value = forced
      }
      return [value, () => {}]
    },
    useEffect() {},
    useRef(initial) {
      return { current: initial }
    }
  }
}

function loadBundle(overrideState) {
  let loaded = null
  const storage = new Map()
  const window = {
    __ModuleLoader__: {
      load(definition) { loaded = definition }
    },
    localStorage: {
      getItem(key) { return storage.has(key) ? storage.get(key) : null },
      setItem(key, value) { storage.set(key, String(value)) }
    },
    confirm() { return false }
  }
  const sandbox = {
    window,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch() { return Promise.reject(new Error('render 阶段不应发起请求')) }
  }
  vm.runInContext(output, vm.createContext(sandbox), { filename: 'client.js' })
  assert(loaded && loaded.id === 'dsh-auris-oculi', 'loader 没有拿到插件定义')
  assert(typeof loaded.factory === 'function', 'factory 不是函数')
  const React = createMockReact(overrideState)
  const plugin = loaded.factory((name) => {
    assert(name === 'react', '只应 require("react")，实际：' + name)
    return React
  })
  return plugin
}

function renderNode(node, depth) {
  if (depth > 200) throw new Error('渲染深度超限（疑似组件自递归）')
  if (node === null || node === undefined) return node
  if (typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map((child) => renderNode(child, depth + 1))
  if (typeof node.type === 'function') {
    const props = Object.assign({}, node.props)
    if (node.children && node.children.length) {
      props.children = node.children.length === 1 ? node.children[0] : node.children
    }
    return renderNode(node.type(props), depth + 1)
  }
  return {
    type: node.type,
    props: node.props,
    children: (node.children || []).map((child) => renderNode(child, depth + 1))
  }
}

function collectText(node, out) {
  if (node === null || node === undefined) return
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return
  }
  if (Array.isArray(node)) {
    for (const child of node) collectText(child, out)
    return
  }
  if (typeof node === 'object') collectText(node.children, out)
}

const scenarios = [
  { name: '报告页', override: {}, expect: ['分析报告', '还没有分析任务'] },
  { name: '运行页', override: { tab: 'run' }, expect: ['运行日志', '缓存'] },
  { name: '配置页', override: { tab: 'config' }, expect: ['环境检查', '配置'] },
  { name: '音频 · 截取', override: { tab: 'audio' }, expect: ['视频 / 音频截取'] },
  { name: '音频 · 韵律', override: { tab: 'audio', audioTab: 'prosody' }, expect: ['韵律分析'] },
  { name: '音频 · 声纹', override: { tab: 'audio', audioTab: 'voice' }, expect: ['声纹比对'] }
]

for (const scenario of scenarios) {
  check('运行期渲染：' + scenario.name, () => {
    const overrideState = (value) => {
      if (value === 'report' && scenario.override.tab) return scenario.override.tab
      if (value === 'clip' && scenario.override.audioTab) return scenario.override.audioTab
      return undefined
    }
    const plugin = loadBundle(overrideState)
    assert(plugin.name === 'dsh-auris-oculi', 'plugin.name 不对：' + plugin.name)
    assert(Array.isArray(plugin.inject) && plugin.inject.length === 1 && plugin.inject[0] === 'slots',
      'plugin.inject 不对：' + JSON.stringify(plugin.inject))
    assert(typeof plugin.apply === 'function', 'plugin.apply 不是函数')

    let injected = null
    let registered = null
    plugin.apply({
      slots: {
        inject(name, callback) {
          injected = name
          callback()
        },
        register(definition, component) {
          registered = { definition, component }
        }
      }
    })
    assert(injected === 'settings.section', 'inject 的槽名不对：' + injected)
    assert(registered, 'register 没有被调用')
    assert(registered.definition.name === 'settings.section', '注册 name 不对')
    assert(registered.definition.id === 'auris-oculi', '注册 id 不对')
    assert(registered.definition.order === 46, '注册 order 不对')
    assert(registered.definition.label() === '感知工具箱', '注册 label 不对')
    assert(typeof registered.component === 'function', '注册的组件不是函数')

    const tree = renderNode(registered.component({ onBack() {} }), 0)
    const text = []
    collectText(tree, text)
    const flat = text.join(' ')
    for (const expected of scenario.expect) {
      assert(flat.includes(expected), '渲染结果缺少文案：' + JSON.stringify(expected))
    }
  })
}

// ---------------------------------------------------------------------------
// api() 错误文案：非 2xx 时 data.error 优先，回退 data.message（install-deps 用 message）。
// ---------------------------------------------------------------------------
{
  const apiSource = fs.readFileSync(path.join(SRC_DIR, 'api.js'), 'utf8')
  const makeFactory = new Function('module', 'exports', 'fetch', apiSource + '\nreturn module.exports')
  const loadApi = (payload, status) => {
    const mod = { exports: {} }
    const factory = makeFactory(mod, mod.exports, async () => ({
      ok: false,
      status: status || 500,
      json: async () => payload,
    }))
    return factory().api
  }
  let message = ''
  try {
    await loadApi({ message: 'pip 装包失败：真实原因' })('/xiyoungtools/install-deps')
  } catch (error) {
    message = error && error.message
  }
  check('api() 非 2xx 回退 data.message', () => {
    assert(message === 'pip 装包失败：真实原因', '实际错误文案：' + JSON.stringify(message))
  })
  let message2 = ''
  try {
    await loadApi({ error: 'error 优先', message: 'message 兜底' })('/x')
  } catch (error) {
    message2 = error && error.message
  }
  check('api() 非 2xx 仍优先 data.error', () => {
    assert(message2 === 'error 优先', '实际错误文案：' + JSON.stringify(message2))
  })
}

if (failures > 0) {
  console.error('\n' + failures + ' 项检查失败')
  process.exit(1)
}
console.log('\n全部 client 构建检查通过')

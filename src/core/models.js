/**
 * src/core/models.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { PROBE_SHEET, TOOLBOX_HOME } from './paths.js'
import { PROBE_PROMPT, PROBE_REFUSAL, PROBE_SEG_WORDS } from '../contracts/probe.js'
import { cfg } from './config.js'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'


// ---------------------------------------------------------------------------
// DSH 自带的模型服务（2026-11-29）
//
// 为什么加：之前只支持 Ollama，等于强迫所有人装 Ollama + 拉 3 GB 模型。
// 实测有人装了 1-2 小时还没完，直接放弃。
//
// 定位是「两档」：
//   花 token —— 用 DSH 已有的模型，立即能用
//   省 token —— 装本地 Ollama，1-2 小时，但本地免费
//
// _dshLlm 在 apply() 里赋值（模块级工具定义拿不到 ctx）。
// 可能是 null（DSH 没有 llm 服务时）。
// ---------------------------------------------------------------------------
let _dshLlm = null

// attachments 服务（探测要存图片用）。
// 和 _dshLlm 同理：模块级函数拿不到 ctx，只能存全局。
let _attachments = null

// DSH 模型列表的缓存。
// 为什么缓存：listDshModels 要对每个模型调一次 resolveModelInfo，
// 模型多的机器上可能几秒。health 路由会被频繁调用，不能每次都枚举。
let _dshModelsCache = { at: 0, value: null }

/**
 * 判一次探测结果。
 *
 * 返回 { verdict, why }，verdict 六选一：
 *   ok / refused / noSegments / empty / error / rateLimited
 */
function judgeProbe(text, errorMsg) {
  const err = String(errorMsg || '')
  if (/限流|额度|quota|rate.?limit|解禁|无可用账号/i.test(err)) {
    return { verdict: 'rateLimited', why: err.slice(0, 100) }
  }
  if (err) return { verdict: 'error', why: err.slice(0, 100) }

  const body = String(text || '')
  if (body.trim().length < 50) return { verdict: 'empty', why: '输出不足 50 字' }
  if (PROBE_REFUSAL.some((w) => body.includes(w))) {
    return { verdict: 'refused', why: '明确说无法查看图片' }
  }

  const segHits = PROBE_SEG_WORDS.filter((w) => body.includes(w))
  const numbered = (body.match(/^\s*[*\-#]*\s*[1-4][.、）)]/gm) || []).length
  if (segHits.length < 2 && numbered < 3) {
    return { verdict: 'noSegments', why: '没能分开描述四格（分格 ' + segHits.length + ' 处）' }
  }
  return { verdict: 'ok', why: '' }
}

// 探测结果缓存文件。
//
// 注意：必须用函数，不能写成模块顶层 const——
// 这段代码在 TOOLBOX_HOME 定义**之前**（探测逻辑插得比较靠前），
// 顶层 const 顺序执行，引用后定义的变量会直接抛
// "Cannot access before initialization"，导致整个插件加载失败。
//
// 这个坑很隐蔽：语法检查过得去，只有真正 import 时才炸。
// 所以那次「加载失败」是被 node 报错发现的，不是被测试发现的。
function probePath() {
  return path.join(TOOLBOX_HOME, 'model-probe.json')
}

function loadProbeCache() {
  try {
    if (!existsSync(probePath())) return { fingerprint: null, results: {} }
    const d = JSON.parse(readFileSync(probePath(), 'utf8'))
    return d && typeof d === 'object' ? d : { fingerprint: null, results: {} }
  } catch {
    return { fingerprint: null, results: {} }
  }
}

function saveProbeCache(cache) {
  try {
    writeFileSync(probePath(), JSON.stringify(cache, null, 2), 'utf8')
  } catch {
    /* 写不了就算了，探测结果不是关键数据 */
  }
}

/** 模型列表的指纹：列表变了，旧探测结果就失效。 */
function probeFingerprint(models) {
  return (models || [])
    .map((m) => (m.provider || '') + '|' + (m.model || ''))
    .sort()
    .join(',')
    .slice(0, 2000)
}

/** 探测一个模型。返回 { verdict, why, ms, chars }。 */
async function probeModel(provider, model, signal) {
  if (!dshLlmAvailable()) {
    return { verdict: 'error', why: '这台 DSH 没有模型服务' }
  }
  if (!existsSync(PROBE_SHEET)) {
    return { verdict: 'error', why: '探测图缺失：assets/probe-sheet.jpg' }
  }

  // 用模块级变量，不能用 ctx（probeModel 在模块作用域，拿不到 ctx）
  const attachments = _attachments
  if (!attachments || typeof attachments.saveImages !== 'function') {
    return { verdict: 'error', why: '拿不到 attachments 服务（插件可能没激活）' }
  }

  let imageBlock
  try {
    const buf = readFileSync(PROBE_SHEET)
    const refs = await attachments.saveImages([{
      data: buf, mediaType: 'image/jpeg', name: 'probe-sheet.jpg',
    }])
    if (!refs || !refs[0]) throw new Error('saveImages 返回空')
    imageBlock = { type: 'image', attachment: refs[0] }
  } catch (e) {
    return { verdict: 'error', why: '读探测图失败：' + String(e && e.message ? e.message : e).slice(0, 80) }
  }

  const started = Date.now()
  const chunks = []
  let errMsg = ''
  try {
    const stream = _dshLlm.stream({
      provider,
      model,
      messages: [{ role: 'user', content: [imageBlock, { type: 'text', text: PROBE_PROMPT }] }],
      maxTokens: 1200,
      temperature: 0.1,
      signal,
    })
    for await (const chunk of stream) {
      if (!chunk) continue
      if (chunk.type === 'text-delta' && chunk.text) chunks.push(String(chunk.text))
      // 关键：某些 adapter 只在 block-end 给完整内容（实测 6 个模型如此）
      if (chunk.type === 'block-end' && chunk.block && chunk.block.type === 'text' && chunk.block.text) {
        chunks.push(String(chunk.block.text))
      }
      if (chunk.type === 'finish' && chunk.reason) {
        if (chunk.reason.kind === 'error') {
          errMsg = String((chunk.reason.failure && chunk.reason.failure.message) || '模型返回错误')
        } else if (chunk.reason.kind === 'aborted') {
          errMsg = '调用被取消'
        }
      }
    }
  } catch (e) {
    errMsg = String(e && e.message ? e.message : e)
  }

  const text = chunks.join('')
  const j = judgeProbe(text, errMsg)
  return {
    verdict: j.verdict,
    why: j.why,
    ms: Date.now() - started,
    chars: text.length,
  }
}

function dshLlmAvailable() {
  return Boolean(_dshLlm && typeof _dshLlm.stream === 'function')
}

/**
 * 带缓存的模型列表（60 秒）。
 *
 * health 路由会被频繁调用，而 listDshModels 要对每个模型
 * 调一次 resolveModelInfo，不能每次重算。
 */
async function cachedDshModels() {
  const now = Date.now()
  if (_dshModelsCache.value && now - _dshModelsCache.at < 60000) {
    return _dshModelsCache.value
  }
  const value = await listDshModels()
  _dshModelsCache = { at: now, value }
  return value
}

/**
 * 枚举 DSH 里已配置的模型。
 *
 * canSeeImage 仍采集并随模型列表返回（能力探测 / 旧配置展示用）。
 * B8 起 DSH 只用于文字语义分析，画面走 Ollama / OpenAI 兼容端点。
 */
async function listDshModels() {
  if (!dshLlmAvailable()) return []
  const out = []
  let providers = []
  try {
    providers = (await _dshLlm.listProviders()) || []
  } catch {
    return []
  }
  for (const p of providers) {
    const providerId = String((p && (p.id || p.provider)) || '')
    if (!providerId) continue
    let models = []
    try {
      models = (await _dshLlm.listModels(providerId)) || []
    } catch {
      continue
    }
    for (const m of models) {
      const modelId = String((m && (m.id || m.name)) || '')
      if (!modelId) continue
      let canSeeImage = null
      let contextWindow = null
      try {
        const info = await _dshLlm.resolveModelInfo(providerId, modelId)
        const mods = (info && info.inputModalities) || []
        canSeeImage = mods.includes('image')
        contextWindow = (info && info.context && info.context.contextWindow) || null
      } catch {
        /* 拿不到元信息也列出来，只是标成不确定 */
      }
      out.push({
        provider: providerId,
        model: modelId,
        name: String((m && m.name) || modelId),
        canSeeImage,
        contextWindow,
      })
    }
  }
  return out
}

/**
 * 模型服务的真实来源（DSH 路由名）。
 *
 * 两个字段不在同一个抽象层，**不许互相回退**：
 *
 *   model.provider    —— 走哪条路：'dsh' | 'ollama' | 'openai'
 *                         'ollama' / 'openai' 是本机或远程的兼容接口，
 *                         **不是 DSH 的路由名**，不能拿去找 DSH 要适配器
 *   model.dshProvider —— 走 'dsh' 这条路时，DSH 运行时里注册的哪个适配器：
 *                         deepseek-account / ollama / qoder / amd / …
 *
 * 曾经这里写成 `dshProvider || provider || 首个已注册路由`，
 * 后果是：用户把 provider 选成 ollama/qoder（本机推理），
 * 代码却拿着这个词去 DSH 注册表里查，查不到再**静默**退回第一个
 * 注册路由（deepseek-account），于是模型分工全乱套。
 * 2026-12-01 实测：provider=ollama 配 glm-5v-turbo 时，
 * 调用报 `no adapter registered for provider "buddy"`，
 * 而 health 全程显示可用——错误只在这个函数被调用时才暴露。
 *
 * 现在：只有 provider 确实是 'dsh' 时才解析 dshProvider；
 * 否则返回空串，由 dshGenerate 明确报「这个后端不走 DSH」。
 * 空 dshProvider 表示「跟随 DSH 当前第一个已注册路由」，
 * 这是 dshProvider 自己该处理的语义，不再牵连别的字段。
 */
async function dshProviderId() {
  const backend = String(cfg('model', 'provider', 'ollama') || 'ollama').trim().toLowerCase()
  if (backend !== 'dsh') return ''
  const configured = String(cfg('model', 'dshProvider', '') || '').trim()
  if (configured) return configured
  if (!dshLlmAvailable()) return ''
  try {
    const providers = (await _dshLlm.listProviders()) || []
    for (const p of providers) {
      const id = String((p && (p.id || p.provider)) || '')
      if (id) return id
    }
  } catch {
    /* 拿不到就当作没配 */
  }
  return ''
}

/**
 * 用 DSH 的模型生成一段文字（2026-11-29）。
 *
 * 只用于文字任务（语义分析）。画面走 Ollama / OpenAI 兼容端点——
 * 把抽帧循环从 Python 搬到 JS 是另一次重构，不能和这件事混在一起。
 *
 * 返回 { ok, text, error, provider, model }
 */
// reasoningEffort 缓存（2026-11-29）。
//
// 为什么要它：实测不同 provider 下的模型对 effort 的要求完全不同——
//   buddy/glm-5v-turbo   efforts=['medium'] 默认 None  → 不传就报「不支持该思考强度」
//   buddy/hy4-preview    efforts=['high']   默认 high  → 强制思考，关不掉
//   trae/qoder 的模型    没有 reasoning 信息           → 传不传都行
//
// 所以不能硬编码一个值，要按模型查。
const _effortCache = new Map()

/**
 * 决定这个模型该传什么 reasoningEffort。
 *
 * 规则：
 *   - 没有 efforts 列表 → 返回 undefined（不传）
 *   - 有多档 → 选**最低**那档（省 token、少思考）
 *   - 只有一档 → 就用它（不传会报错）
 *
 * 返回 undefined 表示不传这个字段。
 */
async function resolveReasoningEffort(provider, model) {
  const key = provider + '|' + model
  if (_effortCache.has(key)) return _effortCache.get(key)

  let result
  try {
    const info = await _dshLlm.resolveModelInfo(provider, model)
    const rea = info && info.reasoning
    const efforts = (rea && rea.efforts) || []
    if (!efforts.length) {
      result = undefined        // 不是推理模型，不传
    } else {
      // 选最低档。efforts 的顺序通常是 强→弱 或 弱→强，不可靠，
      // 所以按 id 的语义排序：disabled < none < minimal < low < medium < high
      const order = ['disabled', 'none', 'minimal', 'low', 'medium', 'high', 'max']
      const sorted = efforts
        .map((e) => String(e && e.id || ''))
        .filter(Boolean)
        .sort((a, b) => {
          const ia = order.indexOf(a.toLowerCase())
          const ib = order.indexOf(b.toLowerCase())
          return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
        })
      result = sorted[0]
    }
  } catch {
    result = undefined          // 查不到就不传
  }
  _effortCache.set(key, result)
  return result
}

async function dshGenerate(prompt, options = {}) {
  if (!dshLlmAvailable()) {
    return { ok: false, error: '这台 DSH 没有模型服务', text: null }
  }
  // 按角色选模型（2026-11-29）。
  //
  // options.role：
  //   'text'   —— 语义分析这类纯文字任务，用 dshTextModel（没配就用 dshModel）
  //   'vision' —— 仅为兼容旧配置保留（B8 起 DSH 只做文字，画面不再走 DSH）
  //
  // 为什么分：语义分析只要文字能力，便宜的模型就够；
  // 画面帧不发给 DSH，视频/画面走 Ollama 或 OpenAI 兼容端点。
  const role = String(options.role || 'text')
  const fieldOf = role === 'vision' ? 'dshVisionModel' : 'dshTextModel'
  const byRole = String(cfg('model', fieldOf, '') || '')
  const provider = String(options.provider || (await dshProviderId()) || '')
  const model = String(options.model || byRole || cfg('model', 'dshModel', '') || '')
  // provider 为空有两种可能，别混成一句「还没选模型」（2026-12-01）：
  //   一、用户没配 DSH 路由，该去配置页选；
  //   二、用户把 model.provider 选成了 ollama / openai，
  //       语义分析本来就不走 DSH，本实例上不可用。
  // 第二种情况如果也报「还没选模型」，用户会一直去配置页找，找不到。
  if (!provider || !model) {
    const backend = String(cfg('model', 'provider', 'ollama') || 'ollama').trim()
    if (!provider && backend && backend !== 'dsh') {
      return {
        ok: false,
        error: '当前后端是 ' + backend + '，语义分析要走 DSH 模型服务；'
          + '视频/画面请用 Ollama 或 OpenAI 兼容端点。'
          + '要跑语义分析请把「模型后端」切到 DSH 再选一个模型（配置页 → 模型服务）。',
        text: null,
      }
    }
    return {
      ok: false,
      error: role === 'vision'
        ? '「画面理解」的 DSH 模型已停用；视频/画面请用 Ollama 或 OpenAI 兼容端点（配置页 → 模型服务）'
        : '还没选「语义分析」用的模型（配置页 → 模型服务）',
      text: null,
    }
  }
  const chunks = []
  // 2026-11-29 重建：这里之前是旧版本，所有改进都丢了。
  //
  // 要处理三件事：
  //   1. reasoning 块的内容不能当正文
  //   2. block-end 只能兜底，不能和 delta 叠加（否则正文重复两遍）
  //   3. 推理模型会先思考再回答，思考也吃 maxTokens
  let blockEndText = ''
  let reasoningChars = 0
  // 按模型能力选 effort：某些 provider 不传就报错
  // （实测 buddy/glm-5v-turbo 只接受 'medium' 且无默认值）
  const effort = await resolveReasoningEffort(provider, model)
  const _effortDebug = { provider, model, effort: effort === undefined ? '(未传)' : effort }
  try {
    const stream = _dshLlm.stream({
      provider,
      model,
      messages: [{ role: 'user', content: [{ type: 'text', text: String(prompt) }] }],
      system: options.system,
      temperature: options.temperature,
      // 默认 4000：推理模型的思考会吃掉可观的一部分，1200 必然不够
      maxTokens: options.maxTokens || 4000,
      reasoningEffort: effort,
      signal: options.signal,
    })
    for await (const chunk of stream) {
      if (!chunk) continue
      if (chunk.type === 'reasoning-delta' && chunk.text) {
        reasoningChars += String(chunk.text).length
      }
      if (chunk.type === 'text-delta' && chunk.text) {
        chunks.push(String(chunk.text))
      }
      if (chunk.type === 'block-end' && chunk.block
          && chunk.block.type === 'text' && chunk.block.text) {
        blockEndText = String(chunk.block.text)
      }
      if (chunk.type === 'finish' && chunk.reason) {
        if (chunk.reason.kind === 'error') {
          return {
            ok: false,
            error: String((chunk.reason.failure && chunk.reason.failure.message) || '模型返回错误'),
            text: chunks.join(''),
            provider,
            model,
          }
        }
        if (chunk.reason.kind === 'aborted') {
          return { ok: false, error: '调用被取消', text: chunks.join(''), provider, model }
        }
      }
    }
    // 优先 delta；一个都没有才用 block-end
    const text = chunks.length ? chunks.join('') : blockEndText
    if (!text.trim()) {
      return {
        ok: false,
        error: (reasoningChars > 0
          ? '模型只输出了思考（' + reasoningChars + ' 字），正文为空。'
            + '换一个不做长思考的模型试试。'
          : '模型没有输出任何内容')
          // 把实际用的参数写进错误里，排查时不用猜
          + '（实际调用：' + provider + '/' + model
          + '，effort=' + (effort === undefined ? '未传' : effort)
          + '，maxTokens=' + (options.maxTokens || 4000) + '）',
        text: '',
        reasoningChars,
        provider,
        model,
        _effortDebug,
      }
    }
    return { ok: true, text, error: null, reasoningChars, provider, model, _effortDebug }
  } catch (error) {
    return {
      ok: false,
      error: String(error && error.message ? error.message : error),
      text: chunks.join(''),
      provider,
      model,
    }
  }
}

/**
 * 语义分析（2026-11-29）。
 *
 * 为什么加：使用者提出「语义的重要性严重被低估」——
 * 我们之前全力做声学测情绪（34.3%，接近随机），
 * 但情绪主要承载在「说了什么」里，那部分一直没算。
 *
 * 严格边界（这条最重要）：
 *   只给「可核对的观察」，不给「这是什么情绪」。
 *
 *   错：「这句听起来很生气」——读的人没法核对
 *   对：「这句有感叹号；音高 24 半音（全段中位 8.2）」——能核对
 *
 * 所以 facts 全是能追回原文或数字的陈述，不含情绪词。
 */
async function analyzeSemantics(segments, options = {}) {
  if (!Array.isArray(segments) || !segments.length) {
    return { ok: false, error: '没有分句，无法做语义分析', sentences: [] }
  }
  if (!dshLlmAvailable()) {
    return {
      ok: false,
      error: '这台 DSH 没有模型服务（语义分析需要文字模型）',
      sentences: [],
    }
  }

  // 只取有文字的句子，并限制条数（长视频会很多句）
  const maxSentences = Math.max(1, Math.min(60, Number(options.maxSentences) || 24))
  const usable = segments
    .filter((s) => s && String(s.text || '').trim())
    .slice(0, maxSentences)
  if (!usable.length) {
    return { ok: false, error: '分句里没有文字', sentences: [] }
  }

  const numbered = usable
    .map((s, i) => String(i + 1) + '. ' + String(s.text).trim())
    .join('\n')

  // 极简 prompt（2026-11-29 定稿）。
  //
  // 为什么极简：实测同一份句子，完整 prompt（含 8 条格式说明 + 禁止段）
  // 会让推理模型疯狂思考——
  //   qoder/auto      完整 36717 字思考 / 极简 1609 字
  //   deepseek-flash  完整 20896 字 / 正文空 → 极简 正常
  //   hy4-preview     完整  8916 字 / 正文空 → 极简 正常
  //
  // 而且极简版输出质量更好：它会引用原文片段，正是我们要的证据。
  //   1|口语化；强调提醒"你是不知道啊"；重复结构"这里十几块，那里要十几块"
  //
  // 所以「说明写得越细越好」是错的——对这个任务是越简短越好。
  const prompt = '逐句标出语言特征，格式：序号|特征。没有就写「—」。\n\n' + numbered

    // maxTokens：自检实测 4000 才能出正文（buddy/glm-5v-turbo 是推理模型，
    // 思考就吃掉几千 token）。原来的 Math.min(1500, 40*句数+200) 在 5 句时
    // 只给 400，连思考都不够，正文必然为空——这就是 facts 全空的真正原因。
    // 每句正文约 100 token，思考留 3000，上限 8000。
    const budget = Math.max(4000, Math.min(8000, 100 * usable.length + 3000))
    const result = await dshGenerate(prompt, {
      // 语义分析是纯文字任务，用 dshTextModel（没配就退回 dshModel）
      role: 'text',
      temperature: 0.1,
      maxTokens: budget,
      signal: options.signal,
    })
  if (!result.ok) {
    return { ok: false, error: result.error, sentences: [] }
  }

  // 解析「序号|事实」
  const factsByIdx = new Map()
  for (const line of String(result.text || '').split(/\r?\n/)) {
    const m = line.match(/^\s*(\d+)\s*[|｜]\s*(.*)$/)
    if (!m) continue
    const idx = Number(m[1]) - 1
    const body = String(m[2] || '').trim()
    if (idx < 0 || idx >= usable.length) continue
    if (!body || /^没有|^无|none/i.test(body)) {
      factsByIdx.set(idx, [])
      continue
    }
    factsByIdx.set(idx, body.split(/[;；,，]/).map((x) => x.trim()).filter(Boolean).slice(0, 2))
  }

  return {
    ok: true,
    error: null,
    provider: result.provider,
    model: result.model,
    sentences: usable.map((s, i) => ({
      start: s.start,
      end: s.end,
      text: s.text,
      facts: factsByIdx.get(i) || [],
    })),
    note: '这些是句子层面的事实标注，不是情绪判断。情绪由读的人根据原话判断。',
  }
}

/** DSH 模型服务 / attachments 由 apply() 注入（模块级函数拿不到 ctx）。 */
export function setDshLlm(llm) {
  _dshLlm = llm
}

export function setAttachments(attachments) {
  _attachments = attachments
}

export function getDshLlm() {
  return _dshLlm
}

export function configureModelServices({ llm, attachments } = {}) {
  if (llm !== undefined) _dshLlm = llm
  if (attachments !== undefined) _attachments = attachments
}

export { _dshLlm, _attachments, _dshModelsCache, judgeProbe, probePath, loadProbeCache, saveProbeCache, probeFingerprint, probeModel, dshLlmAvailable, cachedDshModels, listDshModels, dshProviderId, _effortCache, resolveReasoningEffort, dshGenerate, analyzeSemantics }

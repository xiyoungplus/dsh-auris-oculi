#!/usr/bin/env node
/**
 * Host 半的单元测试：不启动 DSH，直接 import index.js 里导出的东西跑。
 *
 * index.js 只导出 name / inject / apply，内部函数没导出。所以这里用 vm 把
 * 源码包一层，注入假 ctx 后调用 apply()，再通过假的 webServer 拿到路由函数，
 * 用假的 req/res 直接打——测的是真实代码路径，不是复制一份逻辑。
 *
 * 用法：node scripts/test-host.mjs
 */

import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync, existsSync, statSync, globSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir, homedir as osHomedir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'
import vm from 'node:vm'
import { ROUTES, CANONICAL_ROUTE_PREFIX, LEGACY_ROUTE_PREFIX } from '../src/contracts/routes.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

// Host 源码已拆分到 src/：源码级断言读全部 Host 文件（断言本身不变）。
const HOST_FILES = ['index.js', ...globSync('src/{contracts,core,modules,host}/**/*.js', { cwd: ROOT }).sort()]
const HOST_SRC = HOST_FILES.map((f) => readFileSync(path.join(ROOT, f), 'utf8')).join('\n')

let failures = 0
const check = (name, fn) => {
  try {
    const result = fn()
    // 约定：返回 true = 通过；返回 false 或**任何字符串** = 失败（字符串是失败原因）。
    //
    // 之前这里把字符串当成「通过 + 附注」，于是 `return cond ? true : '原因'`
    // 这种写法在失败时会打勾并附上原因 —— 看起来像通过，其实全红。
    // 实测它掩盖了「spawn 没传 env」这条断言好几个月。
    if (result === true) { console.log('  ✓ ' + name); return }
    if (result === false) { failures += 1; console.log('  ✗ ' + name); return }
    failures += 1
    console.log('  ✗ ' + name + ' → ' + String(result))
  } catch (error) {
    failures += 1
    console.log('  ✗ ' + name + ' → ' + error.message)
  }
}

// ---------------------------------------------------------------------------
// 加载 Host 半
//
// index.js 是 ESM，不能用 vm.runInContext（会报 "Cannot use import statement
// outside a module"）。直接 import 它：apply() 只读 process.env 和 fs，不启动
// 任何服务，所以导入是安全的。
//
// ⚠️ 关键：所有数据目录都指向临时目录。cache-clean 会删任务目录，绝不能让它
// 对着 ~/.dsh/auris-oculi 跑——那里有唯一不可再生的 labels.json。
// ---------------------------------------------------------------------------

const SANDBOX = mkdtempSync(path.join(tmpdir(), 'auris-oculi-test-'))
process.env.DSH_HOME = SANDBOX
process.env.XIYOUNG_CONFIG = path.join(SANDBOX, 'config.json')

const routes = new Map()
// 记录注册过的工具定义，后面要断言"删掉的那个确实不再注册"、
// 以及直接拿 prosody_label 的 execute 来验证 list 的新字段。
const toolsSeen = []
const fakeCtx = {
  webServer: {
    register({ path: p, handler }) {
      routes.set(p, handler)
      return () => routes.delete(p)
    },
  },
  tools: {
    register(definition) {
      toolsSeen.push(definition)
      return () => {}
    },
  },
  effect() {},
  get(name) {
    if (name === 'webServer') return this.webServer
    if (name === 'tools') return this.tools
    return undefined
  },
}

const host = await import(pathToFileURL(path.join(ROOT, 'index.js')).href)
host.apply(fakeCtx)

// ---------------------------------------------------------------------------
// 在沙箱里造几组假任务，用来验证清理真的会删、也真的不会多删
// ---------------------------------------------------------------------------

const HOME = path.join(SANDBOX, 'auris-oculi')

/**
 * 每个 kind 的真实产出清单 —— 直接照抄 python 源码里写盘的名字。
 * 这一层是"规格"，如果 python 改了文件名而这里没改，清理规则就会开始漏删。
 *
 *   video_watch.py      report.md summary.md analysis.json sheets_manifest.json
 *                       video.mp4 frames/ sheets/
 *   prosody.py          prosody.json prosody.md decoded.wav _cmp/
 */
const LAYOUT = {
  runs: {
    keep: ['report.md', 'summary.md', 'analysis.json', 'sheets_manifest.json'],
    drop: ['video.mp4'],
    keepDirs: ['sheets'],
    dropDirs: ['frames']
  },
  clips: {
    keep: ['clip.json', 'clip.log', 'out.mp4'],
    drop: ['source.mp4']
  },
  prosody: {
    keep: ['prosody.json', 'prosody.md'],
    drop: ['decoded.wav'],
    dropDirs: ['_cmp']
  },
  analyze: {
    keep: ['report.md'],
    drop: [],
    dropDirs: [],
    dropNested: [['audio', 'decoded.wav'], ['video', 'video.mp4']]
  },
  diarize: {
    keep: ['diarization.json', 'diarization.md'],
    drop: ['input.wav']
  },
}

function buildJob(kind, id) {
  const dir = path.join(HOME, kind, id)
  const spec = LAYOUT[kind] || { keep: ['report.md'], drop: [] }
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'job.json'), '{"id":"' + id + '"}', 'utf8')
  writeFileSync(path.join(dir, 'job.log'), 'log', 'utf8')
  for (const name of (spec.keep || [])) writeFileSync(path.join(dir, name), 'keep', 'utf8')
  for (const name of (spec.drop || [])) writeFileSync(path.join(dir, name), Buffer.alloc(2048))
  for (const name of (spec.keepDirs || [])) {
    mkdirSync(path.join(dir, name), { recursive: true })
    writeFileSync(path.join(dir, name, 'kept.jpg'), Buffer.alloc(64))
  }
  for (const name of (spec.dropDirs || [])) {
    mkdirSync(path.join(dir, name), { recursive: true })
    writeFileSync(path.join(dir, name, 'junk.wav'), Buffer.alloc(2048))
  }
  for (const [parent, name] of (spec.dropNested || [])) {
    mkdirSync(path.join(dir, parent), { recursive: true })
    writeFileSync(path.join(dir, parent, name), Buffer.alloc(2048))
  }
  return dir
}

// runs：一个"新"的和一个"旧"的（旧文件用 mtime 往前拨 10 天）
const newRun = buildJob('runs', 'test-new-run')
const oldRun = buildJob('runs', 'test-old-run')
const tenDaysAgo = new Date(Date.now() - 10 * 86400000)
utimesSync(oldRun, tenDaysAgo, tenDaysAgo)

// 每个目录都放一个，验证 8 个 root 都被覆盖
for (const kind of Object.keys(LAYOUT)) {
  if (kind === 'runs') continue
  buildJob(kind, 'test-' + kind)
}
// 标注：测试它不会被任何清理碰到
mkdirSync(path.join(HOME, 'labels'), { recursive: true })
const LABELS = path.join(HOME, 'labels', 'labels.json')
writeFileSync(LABELS, '[{"id":"keep-me","label":"催"}]', 'utf8')
const labelsBefore = readFileSync(LABELS, 'utf8')

// ---------------------------------------------------------------------------
// 请求工具
// ---------------------------------------------------------------------------

function makeRes() {
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[name] = value },
    writeHead(code, headers) { this.statusCode = code; Object.assign(this.headers, headers || {}) },
    end(chunk) { if (chunk !== undefined) this.body += chunk },
  }
  return res
}

async function call(method, routePath, { query, body } = {}) {
  const handler = routes.get(routePath)
  if (!handler) throw new Error('路由未注册: ' + routePath)
  const res = makeRes()
  let url = 'http://127.0.0.1/auris-oculi/x'
  if (query) url += '?' + new URLSearchParams(query).toString()
  const chunks = []
  if (body !== undefined) chunks.push(Buffer.from(JSON.stringify(body), 'utf8'))
  const req = {
    method,
    url,
    headers: { origin: 'http://127.0.0.1:52403', 'content-type': 'application/json' },
    on(event, cb) {
      if (event === 'data') chunks.forEach(cb)
      if (event === 'end') cb()
      return req
    },
    destroy() {},
  }
  await handler(req, res)
  let json = null
  try { json = JSON.parse(res.body) } catch { /* 非 JSON */ }
  return { status: res.statusCode, json, body: res.body, headers: res.headers }
}

// ---------------------------------------------------------------------------
// 开始测
// ---------------------------------------------------------------------------

console.log('\n=== 路由注册 ===')
// 0.40.0：canonical 前缀 /auris-oculi，旧 /xiyoungtools 前缀保留一个版本的兼容别名。
const legacyOf = (p) => LEGACY_ROUTE_PREFIX + p.slice(CANONICAL_ROUTE_PREFIX.length)
check('路由全部注册（canonical + legacy 两套前缀）', () => {
  // 不写死数量：加一条路由就要改断言，改忘了永远红，顺手改了又验证不到什么。
  if (routes.size < 60) return `只注册了 ${routes.size} 条，明显不对`
  const bad = [...routes.keys()].filter((p) => !p.startsWith(CANONICAL_ROUTE_PREFIX + '/')
    && !p.startsWith(LEGACY_ROUTE_PREFIX + '/'))
  if (bad.length) return `${bad.length} 条前缀不对：${bad.slice(0, 3).join(', ')}`
  return true
})
check('路由数量与契约声明一致（39 canonical + 39 legacy 别名）', () => {
  // 路由契约（src/contracts/routes.js）里的每条都注册了，且每条都多注册了一条旧前缀别名；
  // 条数不一致说明某个 register 被异常跳过了（或注册后又删了）。
  const declared = new Set(Object.values(ROUTES))
  const legacy = new Set([...declared].map(legacyOf))
  const missing = [...declared, ...legacy].filter((p) => !routes.has(p))
  const extra = [...routes.keys()].filter((p) => !declared.has(p) && !legacy.has(p))
  if (missing.length || extra.length) {
    return `契约 ${declared.size} 条（+${legacy.size} legacy），运行时 ${routes.size} 条；缺：${missing.slice(0, 3).join(', ')}；多：${extra.slice(0, 3).join(', ')}`
  }
  return routes.size === declared.size + legacy.size
    ? true : `契约 ${declared.size}+${legacy.size} 条，运行时注册 ${routes.size} 条`
})
{
  const legacyHealth = await call('GET', '/xiyoungtools/health')
  check('旧 /xiyoungtools/health 兼容别名可用', () => (
    legacyHealth.status === 200 && legacyHealth.json && typeof legacyHealth.json === 'object'
      ? true : '状态 ' + legacyHealth.status))
  check('旧别名响应带 Deprecation / X-Auris-Deprecated 头', () => (
    legacyHealth.headers && legacyHealth.headers['Deprecation'] === 'true'
      && legacyHealth.headers['X-Auris-Deprecated'] === 'use /auris-oculi/*'
      ? true : JSON.stringify(legacyHealth.headers)))
  const canonicalHealth = await call('GET', '/auris-oculi/health')
  check('新路由响应不带 deprecation 头', () => (
    canonicalHealth.status === 200
      && canonicalHealth.headers['Deprecation'] === undefined
      && canonicalHealth.headers['X-Auris-Deprecated'] === undefined
      ? true : JSON.stringify(canonicalHealth.headers)))
}

console.log('\n=== health：模型名不能再是 null ===')
{
  const r = await call('GET', '/auris-oculi/health')
  check('health 返回 200', () => r.status === 200)
  check('model 是真实模型名（不是 null）', () => (r.json.model === 'qwen3.5:4b' ? true : 'model=' + JSON.stringify(r.json.model)))
  check('speakerModelAvailable 是布尔', () => typeof r.json.speakerModelAvailable === 'boolean')
}

console.log('\n=== config：字段名校验 ===')
{
  const good = await call('POST', '/auris-oculi/config', { body: { patch: { video: { maxSheets: 18 } } } })
  check('合法字段写入 200', () => good.status === 200)
  check('maxSheets 生效为 18', () => (good.json.config.video.maxSheets === 18 ? true : '实际 ' + good.json.config.video.maxSheets))

  const typo = await call('POST', '/auris-oculi/config', { body: { patch: { video: { maxSheet: 24 } } } })
  check('拼错字段名被拒（400）', () => typo.status === 400 || '状态 ' + typo.status)
  check('错误信息指出了字段名', () => String(typo.json && typo.json.error).includes('maxSheet'))

  const badGroup = await call('POST', '/auris-oculi/config', { body: { patch: { nope: { a: 1 } } } })
  check('未知分组被拒（400）', () => badGroup.status === 400)

  // 还原
  await call('POST', '/auris-oculi/config', { body: { patch: { video: { maxSheets: 24 } } } })

  // apiKey 掩码（2026-12-10 安全底线）：GET 只回「是否已设置」，不回显明文
  const SECRET = 'super-secret-key-12345'
  await call('POST', '/auris-oculi/config', { body: { patch: { model: { apiKey: SECRET } } } })
  const masked = await call('GET', '/auris-oculi/config')
  const maskedModel = (masked.json && masked.json.config && masked.json.config.model) || {}
  check('GET /config 不回显 apiKey 明文（apiKey=null）', () => (
    maskedModel.apiKey === null ? true : 'apiKey=' + JSON.stringify(maskedModel.apiKey)))
  check('GET /config 回 apiKeySet=true', () => (
    maskedModel.apiKeySet === true ? true : 'apiKeySet=' + JSON.stringify(maskedModel.apiKeySet)))
  check('GET /config 响应体不含明文 key', () => (
    !JSON.stringify(masked.json).includes(SECRET) ? true : '响应体里出现了明文 key'))
  // 还原：清掉测试写入的 key
  await call('POST', '/auris-oculi/config', { body: { patch: { model: { apiKey: '' } } } })
}

console.log('\n=== cache：5 个目录都要统计 ===')
{
  const r = await call('GET', '/auris-oculi/cache')
  check('cache 返回 200', () => r.status === 200)
  const stats = r.json.stats || {}
  const expected = ['runs', 'clips', 'prosody', 'analyze', 'diarize', 'labels']
  const missing = expected.filter((k) => !stats[k])
  check('6 个键齐全（5 目录 + labels）', () => (missing.length === 0 ? true : '缺 ' + missing.join(',')))
  check('labels 只统计不参与清理', () => typeof stats.labels.bytes === 'number')
  check('analyze 目录被统计到了', () => (stats.analyze && stats.analyze.count >= 1 ? true : JSON.stringify(stats.analyze)))
}

console.log('\n=== cache-clean：maxAgeDays 必须真的生效 ===')
{
  // 10 天前的任务 + 刚建的任务，问「只清 7 天以前的」
  const r = await call('POST', '/auris-oculi/cache-clean', { body: { kind: 'runs', all: true, maxAgeDays: 7 } })
  check('cache-clean 返回 200', () => r.status === 200)
  check('只删了 1 个（旧的）', () => (r.json.removedJobs === 1 ? true : '删了 ' + r.json.removedJobs + ' 个'))
  check('新任务还在', () => existsSync(newRun))
  check('旧任务已删', () => !existsSync(oldRun))
}

console.log('\n=== cache-clean：不删中间产物 vs 删中间产物 ===')
{
  // 先只清「中间产物」，此时所有任务目录都该留着
  const r = await call('POST', '/auris-oculi/cache-clean', { body: { all: false } })
  check('cache-clean 返回 200', () => r.status === 200)

  check('runs/video.mp4 已删', () => !existsSync(path.join(HOME, 'runs', 'test-new-run', 'video.mp4')))
  check('runs/frames/ 已删', () => !existsSync(path.join(HOME, 'runs', 'test-new-run', 'frames')))
  check('runs/report.md 还在', () => existsSync(path.join(HOME, 'runs', 'test-new-run', 'report.md')))
  check('runs/sheets/ 还在（拼图要留）', () => existsSync(path.join(HOME, 'runs', 'test-new-run', 'sheets', 'kept.jpg')))

  check('prosody/decoded.wav 已删', () => !existsSync(path.join(HOME, 'prosody', 'test-prosody', 'decoded.wav')))
  check('prosody/_cmp/ 已删', () => !existsSync(path.join(HOME, 'prosody', 'test-prosody', '_cmp')))
  check('prosody/prosody.json 还在', () => existsSync(path.join(HOME, 'prosody', 'test-prosody', 'prosody.json')))

  check('clips/out.mp4 默认保留（设计如此）', () => existsSync(path.join(HOME, 'clips', 'test-clips', 'out.mp4')))
  check('clips/source.mp4 已删', () => !existsSync(path.join(HOME, 'clips', 'test-clips', 'source.mp4')))
  check('analyze/report.md 还在', () => existsSync(path.join(HOME, 'analyze', 'test-analyze', 'report.md')))
}

console.log('\n=== cache-clean：all=true 才删任务目录 ===')
{
  const r = await call('POST', '/auris-oculi/cache-clean', { body: { kind: 'runs', all: true } })
  check('剩下的新任务被删掉', () => !existsSync(newRun))

  const r2 = await call('POST', '/auris-oculi/cache-clean', { body: { kind: 'clips', all: true, includeOutputs: true } })
  check('clips 给了 includeOutputs 后被删', () => !existsSync(path.join(HOME, 'clips', 'test-clips')))
  check('removedJobs 记了 1', () => (r2.json.removedJobs === 1 ? true : String(r2.json.removedJobs)))
}

console.log('\n=== labels 在任何清理下都完好 ===')
{
  const r = await call('POST', '/auris-oculi/cache-clean', { body: { kind: 'labels', all: true, includeOutputs: true } })
  check('清理 labels 被拒绝', () => r.json.ok === false)
  check('labels.json 内容一字未变', () => (readFileSync(LABELS, 'utf8') === labelsBefore ? true : '内容被改了!'))
  check('labels.json 仍然存在', () => existsSync(LABELS))
}

console.log('\n=== 说话人嵌入：多后端可切换 ===')
{
  // 两个后端的嵌入维度不同（256 vs 192），坐标系也不同，不能混用。
  // 这里断言：backend 参数存在、取值受约束、配置项真的注入到 python 环境。
  const t2 = toolsSeen.find((d) => d.name === 'speaker_compare')
  check('speaker_compare 已注册', () => (t2 ? true : '没找到'))

  const params = (t2 && t2.parameters && t2.parameters.properties) || {}
  check('有 backend 参数', () => (params.backend ? true : '缺 backend'))
  check('backend 是枚举（auto/resemblyzer/campplus）', () => {
    const e = (params.backend && params.backend.enum) || []
    return e.includes('auto') && e.includes('resemblyzer') && e.includes('campplus')
      ? true : String(e)
  })

  // 配置项要能被读到（SPEC 表里有，才会出现在 /config 的返回里）
  const cfg = await call('GET', '/auris-oculi/config')
  const spk = (cfg.json && cfg.json.config && cfg.json.config.speaker) || {}
  check('配置里有 speaker.backend', () => ('backend' in spk ? true : Object.keys(spk).join(',')))
  check('配置里有 speaker.modelPath', () => ('modelPath' in spk ? true : '缺'))

  // 默认值必须是 auto —— 否则没装 CAM++ 的机器一上来就报错
  check('speaker.backend 默认 auto', () => (spk.backend === 'auto' ? true : String(spk.backend)))
}

console.log('\n=== 验收修复：diarize caveats 进返回 + B 站下载不留帧 ===')
{
  // A：diarizeToolResult 必须把 python 已算好的 caveats 接出来。
  // 2026-12-01 验收发现：结果里只有 speakerCount，caveats 留在 description，
  // 于是 speakerCount:1 看起来像「真的只有一个人」。
  // 行为级断言：schema 里声明了字段，且返回构造里有赋值。
  const src = HOST_SRC
  const di = src.indexOf('function diarizeToolResult(')
  check('找得到 diarizeToolResult', () => (di > 0 ? true : '没找到'))
  if (di > 0) {
    const next = src.indexOf('\nconst speakerDiarizeTool =', di)
    const body = src.slice(di, next > di ? next : di + 2500)
    check('diarize 返回里接了 caveats 和状态说明（不查注释，查赋值）', () => (
      /caveats:[^\n]*\bpayload\.caveats/.test(body) && /resultGuidance:\s*verdict/.test(body)
        ? true : '返回对象里没接 payload.caveats 或状态说明'))
    check('schema 声明了 caveats 数组', () => (
      /caveats:\s*\{\s*type:\s*'array'\s*\}/.test(src.slice(src.indexOf('const speakerDiarizeTool = {'), src.indexOf('const speakerDiarizeTool = {') + 4000))
        ? true : '输出 schema 缺 caveats'))
  }
  // B：B 站预下载必须用 --download-only，不能再用 --max-sheets 1 留帧。
  check('预下载用 --download-only 而不是 1 张拼图', () => (
    /'--download-only'/.test(src) && !/'--max-sheets',\s*'1'/.test(src.slice(src.indexOf("options.biliSource"), src.indexOf("options.biliSource") + 1200))
      ? true : '下载阶段仍会留下 1 帧'))
}

console.log('\n=== 中文编码：python 子进程必须拿到 PYTHONIOENCODING ===')
{
  // 踩过的坑（2026-11-26）：runProcess 里 spawn 没传 env，
  // python 在 Windows 上按默认 GBK 输出，Node 用 utf8 解 → 中文全乱。
  // 表现是「数字能读、文字全废」，因为 ASCII 不受影响，很难第一眼发现。
  //
  // 这里直接断言源码：runProcess 的 spawn 必须带 env。
  // 用源码检查而不是跑进程，是因为编码问题依赖控制台环境，
  // 在测试进程里不一定复现——查源码才是确定的。
  const src = HOST_SRC
  const idx = src.indexOf('function runProcess(')
  check('找得到 runProcess', () => (idx > 0 ? true : '没找到'))
  if (idx > 0) {
    // 取函数体前 1500 字符。原来只取 600 —— 但 runProcess 开头有 12 行
    // 解释「为什么必须传 env」的注释，spawn( 恰好落在 572，env: 被截在外面，
    // 于是这个断言无论代码对不对都会失败。
    const body = src.slice(idx, idx + 1500)
    check('runProcess 的 spawn 传了 env', () => {
      // spawn(command, args, { windowsHide, cwd, env }) —— env 在第三个参数里。
      // 从 spawn( 往后截一段，确认 options 对象里有 env:
      const from = body.indexOf('spawn(')
      if (from < 0) return '找不到 spawn 调用'
      const seg = body.slice(from, from + 400)
      return /env\s*:/.test(seg) ? true
        : 'spawn 的 options 里没传 env —— python 会按 GBK 输出，中文会乱码'
    })
    check('env 默认回落到 pythonEnv()', () => (
      body.includes('pythonEnv()') ? true : '没有 pythonEnv() 回落'))
  }

  // pythonEnv 本身必须有 PYTHONIOENCODING
  check('pythonEnv 里有 PYTHONIOENCODING=utf-8', () => (
    /PYTHONIOENCODING:\s*'utf-8'/.test(src) ? true : '缺 PYTHONIOENCODING'))

  // 顺带确认所有 spawn 都带 env（除了极少数不需要 python 的）
  const spawns = src.match(/spawn\(/g) || []
  const withEnv = src.match(/spawn\([\s\S]{0,300}?env\s*:/g) || []
  check('spawn 调用带 env 的比例', () => (
    withEnv.length >= spawns.length - 1
      ? true
      : `${withEnv.length}/${spawns.length} 带 env，可能有路径漏了`))
}

// ---------------------------------------------------------------------------
// 身份一致性（2026-11-27 事故后的永久回归）
//
// 事故：package.json 的 name 改成 dsh-auris-oculi 后，profile 的 bundles 和
// client.js 的模块 id 还是 xiyoungtools，front 挂不上、左侧栏入口消失。
//
// 这类 bug 的共同点：某个字段**隐含要求等于包名**，但没有任何检查。
// grep 搜旧字符串也搜不到——要检查的是「等于包名」而非「等于某个值」。
// ---------------------------------------------------------------------------

const pkgJson = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const PKG_NAME = String(pkgJson.name || '')
check('package.json name 非空', () => PKG_NAME.length > 0 ? true : 'name 为空')

// cordis.patch.yml 的 id 和 name 都必须等于包名
check('patch id 等于包名', () => {
  const yml = readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8')
  const m = yml.match(/^\s*-?\s*id:\s*['"]?([^'"\n]+)['"]?/m)
  const got = m ? m[1].trim() : null
  return got === PKG_NAME ? true : `patch id = ${got}, 包名 = ${PKG_NAME}`
})
check('patch name 等于包名', () => {
  const yml = readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8')
  const m = yml.match(/^\s*name:\s*['"]([^'"]+)['"]/m)
  const got = m ? m[1].trim() : null
  return got === PKG_NAME ? true : `patch name = ${got}, 包名 = ${PKG_NAME}`
})

// client.js 的模块 id 必须等于包名（DSH 文档硬性要求）
check('client.js 模块 id 等于包名', () => {
  const cj = readFileSync(path.join(ROOT, 'client.js'), 'utf8')
  const m = cj.match(/__ModuleLoader__\.load\(\{\s*\n\s*id:\s*'([^']+)'/)
  const got = m ? m[1] : null
  return got === PKG_NAME ? true : `id = ${got}, 包名 = ${PKG_NAME}`
})
check('client.js PANEL_ID 等于包名', () => {
  const cj = readFileSync(path.join(ROOT, 'client.js'), 'utf8')
  const m = cj.match(/const PANEL_ID = '([^']+)'/)
  const got = m ? m[1] : null
  return got === PKG_NAME ? true : `PANEL_ID = ${got}`
})

// 2026-12-09 聚合改造：不再占左侧栏，改为设置页的一节。
// 断言从「注册了 sidebar.panellist 和 main」改成
// 「注册了 settings.section，且没再注册 sidebar.panellist / main」——
// 反向断言同样重要，否则以后谁把它塞回侧栏，这里不会响。
check('client.js 注册 settings.section', () => {
  const cj = readFileSync(path.join(ROOT, 'client.js'), 'utf8')
  return cj.includes("'settings.section'") ? true : '缺 settings.section'
})
check('client.js 不再注册 sidebar.panellist', () => {
  const cj = readFileSync(path.join(ROOT, 'client.js'), 'utf8')
  // 注释里提到这个词是允许的，只查真正的注册调用
  const registered = /name:\s*'sidebar\.panellist'/.test(cj)
  return !registered ? true : '仍在注册 sidebar.panellist'
})
check('client.js 不再注册 main', () => {
  const cj = readFileSync(path.join(ROOT, 'client.js'), 'utf8')
  const registered = /name:\s*'main'/.test(cj)
  return !registered ? true : '仍在注册 main'
})

// package.json 的 exports 与 dsh 字段
check('exports["."] 指向 index.js', () =>
  (pkgJson.exports || {})['.'] === './index.js' ? true : 'exports["."] 不对')
check('exports 有 ./client', () => {
  const rel = (pkgJson.exports || {})['./client']
  if (!rel) return '缺 ./client'
  const p = path.join(ROOT, String(rel).replace(/^\.\//, ''))
  return existsSync(p) ? true : `exports 指向的 ${rel} 不存在`
})
check('dsh.client.platform 是 web', () =>
  ((pkgJson.dsh || {}).client || {}).platform === 'web' ? true : 'platform 不是 web')
check('dsh.bundle.patch 指向 cordis.patch.yml', () =>
  ((pkgJson.dsh || {}).bundle || {}).patch === './cordis.patch.yml'
    ? true : 'patch 路径不对')

// profile 里不能残留旧包名（本机有 profile 时才检查）
check('profile 引用了一致的包名', () => {
  const profPath = path.join(osHomedir(), '.dsh', 'profiles', 'desktop', 'package.json')
  if (!existsSync(profPath)) return '跳过（本机无 profile）'
  const pp = JSON.parse(readFileSync(profPath, 'utf8'))
  const deps = pp.dependencies || {}
  const bundles = ((pp.dsh || {}).profile || {}).bundles || []
  const problems = []
  if (!deps[PKG_NAME]) problems.push('dependencies 缺 ' + PKG_NAME)
  if (!bundles.includes(PKG_NAME)) problems.push('bundles 缺 ' + PKG_NAME)
  if (bundles.includes('xiyoungtools')) problems.push('bundles 有旧名 xiyoungtools')
  if ('xiyoungtools' in deps) problems.push('dependencies 有旧名 xiyoungtools')
  return problems.length === 0 ? true : problems.join('; ')
})


console.log('\n=== /analyze：必须返回字符串 analyzeId（2026-12-02 405 报告）===')
{
  // 造一个能通过 existsSync 的本地文件（内容不重要——响应在分析开始前就返回）
  const fakeVideo = path.join(SANDBOX, 'fake.mp4')
  writeFileSync(fakeVideo, Buffer.from('not a real video'))

  const r = await call('POST', '/auris-oculi/analyze', { body: { source: fakeVideo, only: 'audio' } })
  check('/analyze 返回 200 或 409（已有任务在跑）', () => (
    r.status === 200 || r.status === 409 ? true : 'status=' + r.status + ' ' + JSON.stringify(r.json || {}).slice(0, 120)))

  if (r.status === 200) {
    check('analyzeId 是非空字符串', () => (
      typeof r.json.analyzeId === 'string' && r.json.analyzeId.length > 0
        ? true
        : 'analyzeId=' + JSON.stringify(r.json.analyzeId) + '（漏 await startAnalyze 时是 undefined）'))
  } else {
    // 409 说明已有任务，也算路由正常
    check('409 时带 analyzeId', () => (
      typeof r.json.analyzeId === 'string' ? true : 'analyzeId=' + JSON.stringify(r.json.analyzeId)))
  }
}


// ---------------------------------------------------------------------
// anchors-use / anchors：used_flag 回填（2026-12-05，《坚耳方案》4.1 E2）
//
// 为什么这两条要测：
//   锚点表能给出「第 456 秒那句话」，但「这次生成到底用了哪一条」
//   只有生成那一侧知道。不回填，锚点表就只是另一个日志——
//   承诺的「我说过是哪句」就对不上原件。
// ---------------------------------------------------------------------
console.log('\n=== anchors-use / anchors：used_flag 回填 ===')

{
  // ---- A 层：参数校验与 404（不依赖真实分析） ----

  const noArg = await call('GET', '/auris-oculi/anchors')
  check('两个都不给时 404', () => (noArg.status === 404 ? true : 'status=' + noArg.status))
  check('404 说明要 prosodyId 或 source', () => (
    String((noArg.json || {}).error || '').includes('prosodyId')
      ? true
      : 'error=' + JSON.stringify((noArg.json || {}).error).slice(0, 90)))

  const badId = await call('GET', '/auris-oculi/anchors', { query: { id: 'not-exist-xyz' } })
  check('未知 prosodyId 返回 404', () => (badId.status === 404 ? true : 'status=' + badId.status))
  check('404 说明了缺的是哪个 prosodyId', () => (
    String((badId.json || {}).error || '').includes('not-exist-xyz')
      ? true
      : 'error 里没带 id：' + String((badId.json || {}).error || '').slice(0, 80)))

  const badSrc = await call('GET', '/auris-oculi/anchors', { query: { source: '/no/such.wav' } })
  check('未知 source 返回 404', () => (badSrc.status === 404 ? true : 'status=' + badSrc.status))

  const postBad = await call('POST', '/auris-oculi/anchors-use', { body: { unit_ids: ['u1'] } })
  check('POST 不给 prosodyId/source 时 404', () => (
    postBad.status === 404 ? true : 'status=' + postBad.status))

  // ---- B 层：回填链路（fixture + prosodyPath，不依赖真实分析） ----
  //
  // 为什么用 fixture 而不是跑 /analyze：
  //   测试沙箱里缺 Python 依赖/模型，真实分析会失败、整段被跳过，
  //   于是「把 used 映射写死」的变异抓不住——回填等于没有测试。
  //   fixture 能直接造出 3 单元的锚点表，几秒跑完，且测的是真逻辑。
  //
  // 顺带收益：prosodyPath 让「任务从列表淘汰后仍能查锚点」成立——
  //   进程重启 Map 清空，结果文件还在盘上，这时按 id 找不到、按路径还能查。
  const fixtureDir = path.join(SANDBOX, 'fixture-prosody')
  mkdirSync(fixtureDir, { recursive: true })
  const fixturePath = path.join(fixtureDir, 'prosody.json')
  writeFileSync(fixturePath, JSON.stringify({
    source: 'fixture.wav',
    anchors: [
      { unit_id: 'u1', audio_ref: 'fixture.wav', t_start: 0.0, t_end: 1.5,
        text_span: '第一句', merge_of: null, used_flag: null },
      { unit_id: 'u2', audio_ref: 'fixture.wav', t_start: 1.5, t_end: 3.0,
        text_span: '第二句', merge_of: null, used_flag: null },
      { unit_id: 'u3', audio_ref: 'fixture.wav', t_start: 3.0, t_end: 4.5,
        text_span: '第三句', merge_of: null, used_flag: null },
    ],
  }, null, 2), 'utf8')

  const byPath = await call('GET', '/auris-oculi/anchors', {
    query: { prosodyPath: fixturePath },
  })
  check('按 prosodyPath 能读到锚点表', () => (
    byPath.status === 200 ? true : 'status=' + byPath.status + ' ' + String((byPath.json || {}).error || '').slice(0, 90)))
  check('fixture 读到 3 个单元', () => {
    const n = ((byPath.json || {}).anchors || []).length
    return n === 3 ? true : '读到 ' + n + ' 个'
  })
  check('初始 used_flag 全是 null', () => {
    const list = (byPath.json || {}).anchors || []
    return list.every((a) => a.used_flag === null) ? true : '有非 null 值'
  })

  // 标记 u1、u3
  const mark2 = await call('POST', '/auris-oculi/anchors-use', {
    body: { prosodyPath: fixturePath, prosodyId: 'fixture-anchors-01', unit_ids: ['u1', 'u3'] },
  })
  check('POST 用 prosodyPath 回填成功', () => (
    mark2.status === 200 && (mark2.json || {}).ok === true
      ? true : 'status=' + mark2.status + ' ' + JSON.stringify(mark2.json || {}).slice(0, 90)))

  // 读写必须用同一个 id：used 记录是按 prosodyId 存盘的，
  // 只给路径时 GET 会用路径哈希另算一个 id，读到的就不是刚写的那份。
  const after2 = await call('GET', '/auris-oculi/anchors', {
    query: { prosodyPath: fixturePath, id: 'fixture-anchors-01' },
  })
  const l2 = (after2.json || {}).anchors || []
  const u1 = l2.find((a) => a.unit_id === 'u1')
  const u2 = l2.find((a) => a.unit_id === 'u2')
  const u3 = l2.find((a) => a.unit_id === 'u3')

  // 关键断言：标记过的必须是 true。
  // 变异「used.never_used = true」写死映射时，这条会读到 null → 红。
  check('标记后 u1.used_flag 为 true', () => (
    u1 && u1.used_flag === true ? true : 'used_flag=' + JSON.stringify(u1 && u1.used_flag)))
  check('标记后 u3.used_flag 为 true', () => (
    u3 && u3.used_flag === true ? true : 'used_flag=' + JSON.stringify(u3 && u3.used_flag)))
  // 没标记的仍是 null——「未判定」不是「没用上」
  check('未标记的 u2 仍是 null（不是 false）', () => (
    u2 && u2.used_flag === null ? true : 'used_flag=' + JSON.stringify(u2 && u2.used_flag)))
  check('marked 计数为 2', () => {
    const m = (after2.json || {}).marked
    return m === 2 ? true : 'marked=' + JSON.stringify(m)
  })

  // 不存在的 unit_id 要报错
  const badUnit = await call('POST', '/auris-oculi/anchors-use', {
    body: { prosodyPath: fixturePath, prosodyId: 'fixture-anchors-01', unit_ids: ['u_not_exist'] },
  })
  check('回填不存在的 unit_id 返回 400', () => (
    badUnit.status === 400 ? true : 'status=' + badUnit.status))

  // 按不存在的路径查
  const badPath = await call('GET', '/auris-oculi/anchors', {
    query: { prosodyPath: path.join(SANDBOX, 'no-such.json') },
  })
  check('prosodyPath 不存在返回 404', () => (
    badPath.status === 404 ? true : 'status=' + badPath.status))
}

// ---------------------------------------------------------------------
// pruneMap：任务表必须真的被压回上限（audit-code #3 回归）
//
// 事故：pruneMap 里写的是 `while (map.size > MAX_JOBS)`，
//   MAX_JOBS 是函数、没调用。函数对象和数字比较走 ToPrimitive → NaN，
//   `size > NaN` 恒为 false，while 一次都不进。
//   后果：jobs/clips/prosodies/analyzeJobs/diarizeJobs 五个 Map 无界增长，
//   连同每个任务挂着的 .log 文件流一起泄漏——跑几天后内存和句柄都在涨。
//
// 为什么这里要单独测：
//   `pruneJobs()` 只被 `startJob()` 和 `loadHistory()` 调用，两条路都要真的
//   启动 python / 造出成百上千个任务目录，测试里跑不动。所以这里用 vm 把
//   **源码里的** MAX_JOBS 和 pruneMap 原样取出来跑——不是复制一份逻辑，
//   改坏了 index.js 这里就会红。
//
// 变异保护：如果把 `MAX_JOBS()` 改回 `MAX_JOBS`，下面 size 断言会读到 20
//   而不是 5，直接失败。
// ---------------------------------------------------------------------
console.log('\n=== pruneMap：任务表必须被压到 MAX_JOBS() 以内 ===')
{
  const src = HOST_SRC

  // 原样从源码里抠出这两个函数定义
  const maxJobsSrc = src.match(/^function MAX_JOBS\(\) \{[^\n]*\}$/m)
  const pruneSrc = src.match(/^function pruneMap\(map\) \{[\s\S]*?^\}$/m)

  check('找得到源码里的 MAX_JOBS', () => (maxJobsSrc ? true : '没找到 function MAX_JOBS()'))
  check('找得到源码里的 pruneMap', () => (pruneSrc ? true : '没找到 function pruneMap(map)'))

  if (maxJobsSrc && pruneSrc) {
    // 断言 1：pruneMap 里必须是 MAX_JOBS() 的**调用**，不能是裸函数名。
    // 这条直接盯着出事的那个 token，报错信息也说得清。
    check('pruneMap 调用 MAX_JOBS()（不是裸函数名）', () => {
      const body = pruneSrc[0]
      if (!/\bMAX_JOBS\(\)/.test(body)) return '在 pruneMap 里没找到 MAX_JOBS() —— 又写成 MAX_JOBS 这个函数对象了'
      if (/>\s*MAX_JOBS\b(?!\s*\()/.test(body)) return '出现了 `> MAX_JOBS`（未调用），与数字比较恒为 NaN'
      return true
    })

    // 断言 2：拿真源码跑真逻辑。
    // 上下界都测：上限 5、上限 20，证明确实是读 MAX_JOBS() 而不是写死的数。
    for (const cap of [5, 20, 1]) {
      const box = {
        cfg: () => cap,
        map: null,
      }
      vm.createContext(box)
      vm.runInContext(maxJobsSrc[0] + '\n' + pruneSrc[0], box)

      const m = new Map()
      // 造 3 倍于上限的已结束任务，createdAt 递增（0 最老，最后最新）
      const total = cap * 3
      for (let i = 0; i < total; i++) {
        m.set('job-' + i, { id: 'job-' + i, status: 'done', createdAt: i })
      }
      box.map = m
      vm.runInContext('pruneMap(map)', box)

      check(`上限 ${cap}：${total} 个任务压到 ${cap} 个`, () => (
        m.size === cap ? true : `pruneMap 后 size=${m.size}，期望 ${cap}（no-op 说明 while 没进去）`))

      // 删的必须是最老的：留下的应是 createdAt 最大的 cap 个
      check(`上限 ${cap}：留下的是最新的 ${cap} 个`, () => {
        const kept = [...m.values()].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
        const expectedFrom = total - cap
        const bad = kept.filter((job) => job.createdAt < expectedFrom)
        if (bad.length) return `删错了：留下了 createdAt=${bad[0].createdAt} 的旧任务`
        return kept.length === cap ? true : `留了 ${kept.length} 个`
      })
    }

    // 断言 3：正在跑的任务不能被删——上限之上即使只多一个 running 也不能把它踢掉
    const box = { cfg: () => 2, map: null }
    vm.createContext(box)
    vm.runInContext(maxJobsSrc[0] + '\n' + pruneSrc[0], box)
    const m = new Map([
      ['running-1', { id: 'running-1', status: 'running', createdAt: 999 }],
      ['old-done', { id: 'old-done', status: 'done', createdAt: 1 }],
      ['new-done', { id: 'new-done', status: 'done', createdAt: 2 }],
      ['queued-1', { id: 'queued-1', status: 'queued', createdAt: 1000 }],
    ])
    box.map = m
    vm.runInContext('pruneMap(map)', box)
    check('清理只删已结束任务，不碰 running/queued', () => (
      m.has('running-1') && m.has('queued-1') && m.size === 2
        ? true
        : `剩 ${[...m.keys()].join(',')}（running/queued 必须保留）`))

    // 断言 4：全部在跑时不许死循环，直接返回
    const box2 = { cfg: () => 1, map: null }
    vm.createContext(box2)
    vm.runInContext(maxJobsSrc[0] + '\n' + pruneSrc[0], box2)
    const m2 = new Map([
      ['r1', { id: 'r1', status: 'running', createdAt: 1 }],
      ['r2', { id: 'r2', status: 'running', createdAt: 2 }],
    ])
    box2.map = m2
    check('全是 running 时直接返回，不死循环', () => {
      vm.runInContext('pruneMap(map)', box2)
      return m2.size === 2 ? true : '不该删任何 running 任务'
    })
  }
}

// ---------------------------------------------------------------------
// pythonEnv：子进程环境必须走白名单，不能全量继承宿主环境（安全加固回归）
//
// 风险：pythonEnv() 曾用 Object.assign({}, process.env, …) 全量继承宿主环境，
//   宿主里若有 API key 等敏感变量，会原样进入 Python 子进程及其依赖。
//   现在只放「Python 运行必需项」+「插件自己的 XIYOUNG_* 命名空间」。
//
// 为什么这里要单独测：这条是安全属性，改回全量继承不会让任何功能报错，
//   只会静默把敏感变量漏给子进程。所以用 vm 把源码里的白名单和 pythonEnv
//   原样取出来，喂一份带假密钥的受控环境，直接断言密钥不出现。
// ---------------------------------------------------------------------
console.log('\n=== pythonEnv：子进程环境白名单（不继承宿主敏感变量）===')
{
  const src = HOST_SRC

  const wlSrc = src.match(/const PYTHON_ENV_WHITELIST = \[[\s\S]*?\]\n/)
  const fnStart = src.indexOf('function pythonEnv(')
  const fnEnd = src.indexOf('\n}\n', fnStart) + 2
  const fnSrc = fnStart >= 0 && fnEnd > fnStart ? src.slice(fnStart, fnEnd) : null

  check('找得到源码里的 PYTHON_ENV_WHITELIST', () => (wlSrc ? true : '没找到白名单常量'))
  check('找得到源码里的 pythonEnv', () => (fnSrc ? true : '没找到 function pythonEnv'))

  // 结构性断言：不许再出现「全量继承 process.env」的旧写法
  check('pythonEnv 不再全量继承 process.env', () => {
    if (!fnSrc) return '没找到 pythonEnv'
    if (/Object\.assign\(\{\},\s*process\.env/.test(fnSrc)) return '又写成 Object.assign({}, process.env, …) 了'
    return true
  })

  if (wlSrc && fnSrc) {
    // 用受控环境跑真源码：白名单项 + 插件命名空间 + 假密钥
    const procEnv = {
      PATH: '/usr/bin', TEMP: '/tmp', HOME: '/home/x', DSH_HOME: '/dsh',
      XIYOUNG_MODEL_PROVIDER: 'ollama', XIYOUNG_CUSTOM_VAR: 'keep-me',
      FAKE_API_KEY: 'nope', OPENAI_API_KEY: 'nope2', AWS_SECRET_ACCESS_KEY: 'nope3',
    }
    const box = {
      process: { env: procEnv },
      path: { delimiter: ':' },
      FFMPEG: null,
      getConfig: () => ({
        model: { provider: 'ollama', apiKey: 'cfg-key', name: 'm', host: '', numCtx: 8192, numPredict: 600, timeoutSec: 600, maxConcurrency: 1 },
        video: { height: 1080, sheetWidth: 1000, frameWidth: 1000, framesPerSheet: 4, maxSheets: 48, concurrency: 1, minInterval: 1.0, density: 'budget', sceneThreshold: 0.3, perRow: 2 },
        audio: { chunkSec: 8, vadBackend: 'auto', transcribeBackend: 'auto', whisperModel: 'medium', whisperWordTimestamps: '1', skipTranscribeOnSilence: '1', overlapSec: 0.5, f0Min: 75, f0Max: 400, language: 'zh', hop: 0.01 },
        speaker: { diarizeWindow: 2.0, diarizeBackend: 'resemblyzer', diarizeSpeakers: 0, diarizeMinSpeakers: 0, diarizeMaxSpeakers: 0, backend: 'auto', modelPath: '' },
        changes: { minPauseSec: 0.4, loudnessFloorDb: 12, loudnessCeilDb: 25, minGapSec: 0.35, pitchJumpSemitone: 6.0, registerMaxSemitone: 12.0 },
      }),
    }
    vm.createContext(box)
    vm.runInContext(wlSrc[0] + '\n' + fnSrc, box)
    const env = box.pythonEnv()

    check('白名单项 PATH 保留', () => (env.PATH === '/usr/bin' ? true : 'PATH=' + env.PATH))
    check('白名单项 DSH_HOME 保留', () => (env.DSH_HOME === '/dsh' ? true : 'DSH_HOME=' + env.DSH_HOME))
    check('插件 XIYOUNG_* 命名空间透传', () => (env.XIYOUNG_CUSTOM_VAR === 'keep-me' ? true : 'XIYOUNG_CUSTOM_VAR=' + env.XIYOUNG_CUSTOM_VAR))
    check('配置派生的 XIYOUNG_MODEL_API_KEY 保留', () => (env.XIYOUNG_MODEL_API_KEY === 'cfg-key' ? true : 'apiKey=' + env.XIYOUNG_MODEL_API_KEY))
    check('PYTHONIOENCODING=utf-8', () => (env.PYTHONIOENCODING === 'utf-8' ? true : 'PYTHONIOENCODING=' + env.PYTHONIOENCODING))
    check('剔除宿主 FAKE_API_KEY', () => (env.FAKE_API_KEY === undefined ? true : '漏了 FAKE_API_KEY'))
    check('剔除宿主 OPENAI_API_KEY', () => (env.OPENAI_API_KEY === undefined ? true : '漏了 OPENAI_API_KEY'))
    check('剔除宿主 AWS_SECRET_ACCESS_KEY', () => (env.AWS_SECRET_ACCESS_KEY === undefined ? true : '漏了 AWS_SECRET_ACCESS_KEY'))
  }
}

// ---------------------------------------------------------------------
// 下载主机白名单：非 B 站直链默认拒绝（安全加固回归）
//
// 风险：isAllowedHost() 曾写了但从未被调用，任何 http/https 直链都会进
//   yt-dlp 拉取——包括内网地址，形成任意地址下载面。
//   现在 assertDownloadHostAllowed() 在下载前拦截，非 B 站直链需显式开开关。
//
// 用 vm 把源码里的 isAllowedHost 和 assertDownloadHostAllowed 原样取出来跑，
// 喂不同来源，断言放行/拒绝符合策略。
// ---------------------------------------------------------------------
console.log('\n=== 下载主机白名单：非 B 站直链默认拒绝 ===')
{
  const src = HOST_SRC

  const isAllowedSrc = src.match(/^function isAllowedHost\(url\) \{[\s\S]*?^\}$/m)
  const gateStart = src.indexOf('function assertDownloadHostAllowed(')
  const gateEnd = src.indexOf('\n}\n', gateStart) + 2
  const gateSrc = gateStart >= 0 && gateEnd > gateStart ? src.slice(gateStart, gateEnd) : null

  check('找得到源码里的 isAllowedHost', () => (isAllowedSrc ? true : '没找到 function isAllowedHost'))
  check('找得到源码里的 assertDownloadHostAllowed', () => (gateSrc ? true : '没找到 assertDownloadHostAllowed'))

  if (isAllowedSrc && gateSrc) {
    // normalizeSource 的桩：复刻对测试输入的判定形状（本地 / BV / http(s)）
    const normalizeSource = (text) => {
      if (/^BV[0-9A-Za-z]+$/.test(text)) return { kind: 'url', url: 'https://www.bilibili.com/video/' + text }
      try {
        const url = new URL(text)
        if (url.protocol === 'http:' || url.protocol === 'https:') return { kind: 'url', url: url.toString() }
      } catch { /* not a URL */ }
      return { kind: 'local', path: text }
    }
    const box = {
      normalizeSource,
      // vm 上下文没有 URL 全局，isAllowedHost 里的 new URL 会抛错被 catch 吞掉，
      // 导致恒返回 false。显式注入，让白名单逻辑真的跑起来。
      URL,
      cfg: (group, field, fallback) => fallback
    }
    vm.createContext(box)
    vm.runInContext(isAllowedSrc[0] + '\n' + gateSrc, box)

    const allow = (source, allowDirect, cfgVal) => {
      box.cfg = (group, field, fallback) =>
        (group === 'download' && field === 'allowDirectUrl') ? cfgVal : fallback
      try { box.assertDownloadHostAllowed(source, allowDirect); return true } catch { return false }
    }

    check('本地路径放行', () => (allow('D:\\media\\a.mp4', false, false) ? true : '本地路径被拦了'))
    check('BV 号放行', () => (allow('BV1xx411c7mD', false, false) ? true : 'BV 号被拦了'))
    check('B 站直链放行', () => (allow('https://www.bilibili.com/video/BV1xx', false, false) ? true : 'B 站直链被拦了'))
    check('b23.tv 短链放行', () => (allow('https://b23.tv/abc', false, false) ? true : 'b23.tv 被拦了'))
    check('非 B 站直链默认拒绝', () => (!allow('https://example.com/a.mp4', false, false) ? true : '非 B 站直链被放行了'))
    check('内网地址默认拒绝', () => (!allow('https://192.168.1.1/a.mp4', false, false) ? true : '内网地址被放行了'))
    check('非 B 站直链显式开关放行', () => (allow('https://example.com/a.mp4', true, false) ? true : '显式开关没放行'))
    check('非 B 站直链配置开关放行', () => (allow('https://example.com/a.mp4', undefined, true) ? true : '配置开关没放行'))
  }
}

// ---------------------------------------------------------------------
// H1 下载白名单覆盖：speaker_compare 的 a/b/extra、speaker_diarize 的 source、
// prosody_analyze 的 compare。之前这些入口只做 normalizeSource，没有走白名单。
// ---------------------------------------------------------------------
console.log('\n=== H1 下载白名单：speaker_compare / speaker_diarize / prosody compare ===')
{
  const tmp = mkdtempSync(path.join(tmpdir(), 'auris-oculi-h1-'))
  const localA = path.join(tmp, 'a.wav')
  const localB = path.join(tmp, 'b.wav')
  const missing = path.join(tmp, 'missing.wav')
  writeFileSync(localA, 'x')
  writeFileSync(localB, 'x')

  const speakerCompare = toolsSeen.find((d) => d.name === 'speaker_compare')
  const speakerDiarize = toolsSeen.find((d) => d.name === 'speaker_diarize')
  const prosody = toolsSeen.find((d) => d.name === 'prosody_analyze')
  check('speaker_compare / speaker_diarize / prosody_analyze 已注册', () => (
    speakerCompare && speakerDiarize && prosody ? true : '工具没注册'))

  const nonBili = 'https://example.com/a.mp3'
  const bili = 'https://www.bilibili.com/video/BV1xx411c7mD'
  const errOf = async (fn) => {
    try { await fn(); return '' } catch (error) { return String(error && error.message ? error.message : error) }
  }
  const isWhitelistError = (text) => /下载白名单/.test(String(text))
  const notWhitelist = (text) => Boolean(text) && !isWhitelistError(text)

  if (speakerCompare) {
    const e1 = await errOf(() => speakerCompare.execute({ a: nonBili, b: localB }))
    check('speaker_compare：a 为非 B 站 URL 被拒', () => (
      isWhitelistError(e1) ? true : 'error=' + e1))
    const e2 = await errOf(() => speakerCompare.execute({ a: localA, b: nonBili }))
    check('speaker_compare：b 为非 B 站 URL 被拒', () => (
      isWhitelistError(e2) ? true : 'error=' + e2))
    const e3 = await errOf(() => speakerCompare.execute({ a: localA, b: localB, extra: [nonBili] }))
    check('speaker_compare：extra 为非 B 站 URL 被拒', () => (
      isWhitelistError(e3) ? true : 'error=' + e3))
    const e4 = await errOf(() => speakerCompare.execute({ a: localA, b: missing }))
    check('speaker_compare：本地文件不被白名单拦（走到找不到文件）', () => (
      notWhitelist(e4) && /找不到文件/.test(e4) ? true : 'error=' + e4))
    const e5 = await errOf(() => speakerCompare.execute({ a: bili, b: missing }))
    check('speaker_compare：B 站链接不被白名单拦（走到找不到文件）', () => (
      notWhitelist(e5) && /找不到文件/.test(e5) ? true : 'error=' + e5))
    const e6 = await errOf(() => speakerCompare.execute({ a: missing, b: localB, extra: [bili] }))
    check('speaker_compare：extra 为 B 站链接不被白名单拦', () => (
      notWhitelist(e6) && /找不到文件/.test(e6) ? true : 'error=' + e6))
    const e7 = await errOf(() => speakerCompare.execute({ a: nonBili, b: missing, allowDirectUrl: true }))
    check('speaker_compare：显式 allowDirectUrl 放行非 B 站直链', () => (
      notWhitelist(e7) && /找不到文件/.test(e7) ? true : 'error=' + e7))
    const props = (speakerCompare.parameters && speakerCompare.parameters.properties) || {}
    check('speaker_compare 参数声明 allowDirectUrl', () => (
      props.allowDirectUrl && props.allowDirectUrl.type === 'boolean' ? true : JSON.stringify(Object.keys(props))))
  }

  if (speakerDiarize) {
    const e1 = await errOf(() => speakerDiarize.execute({ source: nonBili }))
    check('speaker_diarize：source 为非 B 站 URL 被拒', () => (
      isWhitelistError(e1) ? true : 'error=' + e1))
    const e2 = await errOf(() => speakerDiarize.execute({ source: bili, aligned: path.join(tmp, 'nope.json') }))
    check('speaker_diarize：B 站链接不被白名单拦（走到 aligned 校验）', () => (
      notWhitelist(e2) && /aligned/.test(e2) ? true : 'error=' + e2))
    const e3 = await errOf(() => speakerDiarize.execute({ source: localA, aligned: path.join(tmp, 'nope.json') }))
    check('speaker_diarize：本地文件不被白名单拦（走到 aligned 校验）', () => (
      notWhitelist(e3) && /aligned/.test(e3) ? true : 'error=' + e3))
    const props = (speakerDiarize.parameters && speakerDiarize.parameters.properties) || {}
    check('speaker_diarize 参数声明 allowDirectUrl', () => (
      props.allowDirectUrl && props.allowDirectUrl.type === 'boolean' ? true : JSON.stringify(Object.keys(props))))
  }

  // speaker-compare HTTP 路由（页面入口）
  {
    const r1 = await call('POST', ROUTES.speakerCompare, { body: { a: nonBili, b: localB } })
    check('speaker-compare 路由：a 非 B 站 URL → 400 + 白名单错误', () => (
      r1.status === 400 && isWhitelistError((r1.json || {}).error) ? true : JSON.stringify(r1)))
    const r2 = await call('POST', ROUTES.speakerCompare, { body: { a: localA, b: nonBili } })
    check('speaker-compare 路由：b 非 B 站 URL → 400 + 白名单错误', () => (
      r2.status === 400 && isWhitelistError((r2.json || {}).error) ? true : JSON.stringify(r2)))
    const r3 = await call('POST', ROUTES.speakerCompare, { body: { a: localA, b: localB, extra: [nonBili] } })
    check('speaker-compare 路由：extra 非 B 站 URL → 400 + 白名单错误', () => (
      r3.status === 400 && isWhitelistError((r3.json || {}).error) ? true : JSON.stringify(r3)))
    const r4 = await call('POST', ROUTES.speakerCompare, { body: { a: bili, b: missing } })
    check('speaker-compare 路由：B 站链接不被白名单拦', () => (
      r4.status === 400 && notWhitelist((r4.json || {}).error) && /找不到文件/.test(String((r4.json || {}).error))
        ? true : JSON.stringify(r4)))
    const r5 = await call('POST', ROUTES.speakerCompare, { body: { a: localA, b: missing } })
    check('speaker-compare 路由：本地文件不被白名单拦', () => (
      r5.status === 400 && notWhitelist((r5.json || {}).error) && /找不到文件/.test(String((r5.json || {}).error))
        ? true : JSON.stringify(r5)))
  }

  // diarize HTTP 路由：用假 running 任务挡住 startDiarize，验证白名单放行路径不启动真实任务
  {
    const { diarizeJobs } = await import(pathToFileURL(path.join(ROOT, 'src/modules/speakers/jobs.js')).href)
    const fakeId = 'h1-whitelist-running'
    diarizeJobs.set(fakeId, { id: fakeId, status: 'running', source: localA })
    try {
      const r1 = await call('POST', ROUTES.diarize, { body: { source: nonBili } })
      check('diarize 路由：非 B 站 URL → 400 + 白名单错误', () => (
        r1.status === 400 && isWhitelistError((r1.json || {}).error) ? true : JSON.stringify(r1)))
      const r2 = await call('POST', ROUTES.diarize, { body: { source: bili } })
      check('diarize 路由：B 站链接不被白名单拦（走到已有任务 409）', () => (
        r2.status === 409 ? true : JSON.stringify(r2)))
      const r3 = await call('POST', ROUTES.diarize, { body: { source: localA } })
      check('diarize 路由：本地文件不被白名单拦（走到已有任务 409）', () => (
        r3.status === 409 ? true : JSON.stringify(r3)))
    } finally {
      diarizeJobs.delete(fakeId)
    }
  }

  // prosody_analyze：compare 也必须过白名单
  {
    const { resolveCompareSource } = await import(pathToFileURL(path.join(ROOT, 'src/modules/prosody/tools.js')).href)
    let e1 = ''
    try { resolveCompareSource(nonBili, false) } catch (error) { e1 = String(error && error.message ? error.message : error) }
    check('prosody compare：非 B 站 URL 被拒', () => (isWhitelistError(e1) ? true : 'error=' + e1))
    let biliResolved = ''
    try { biliResolved = resolveCompareSource(bili, false) } catch (error) { biliResolved = 'ERR:' + error.message }
    check('prosody compare：B 站链接放行', () => (biliResolved === bili ? true : biliResolved))
    let localResolved = ''
    try { localResolved = resolveCompareSource(localA, false) } catch (error) { localResolved = 'ERR:' + error.message }
    check('prosody compare：本地文件放行', () => (localResolved === localA ? true : localResolved))
    let e2 = ''
    try { resolveCompareSource(missing, false) } catch (error) { e2 = String(error && error.message ? error.message : error) }
    check('prosody compare：本地文件不存在时给出明确错误', () => (
      notWhitelist(e2) && /找不到 compare 本地文件/.test(e2) ? true : 'error=' + e2))
    let e3 = ''
    try { resolveCompareSource(nonBili, true) } catch (error) { e3 = String(error && error.message ? error.message : error) }
    check('prosody compare：显式 allowDirectUrl 放行非 B 站直链', () => (e3 === '' ? true : 'error=' + e3))

    if (prosody) {
      const e4 = await errOf(() => prosody.execute({ source: localA, compare: nonBili }))
      check('prosody_analyze.execute：compare 为非 B 站 URL 被拒', () => (
        isWhitelistError(e4) ? true : 'error=' + e4))
      const e5 = await errOf(() => prosody.execute({ source: localA, compare: missing }))
      check('prosody_analyze.execute：compare 本地文件不被白名单拦（走到找不到文件）', () => (
        notWhitelist(e5) && /找不到 compare 本地文件/.test(e5) ? true : 'error=' + e5))
    }
  }

  try { rmSync(tmp, { recursive: true, force: true }) } catch { /* 忽略 */ }
}

// ---------------------------------------------------------------------
// H6 /install-deps 失败响应要带 error（前端 api.js 统一读 error）
// ---------------------------------------------------------------------
console.log('\n=== H6 /install-deps 失败响应包含 error ===')
{
  const healthRouteSrc = readFileSync(path.join(ROOT, 'src/host/routes/health.js'), 'utf8')
  const start = healthRouteSrc.indexOf('register(ROUTES.installDeps')
  const end = healthRouteSrc.indexOf('register(', start + 10)
  const block = start >= 0 ? healthRouteSrc.slice(start, end > start ? end : start + 3000) : ''
  check('找得到 installDeps 路由源码', () => (block ? true : '没找到 register(ROUTES.installDeps'))
  check('install-deps 失败响应同时带 error 字段', () => (
    /if\s*\(!ok\)\s*payload\.error\s*=/.test(block) ? true : '失败分支没有设置 payload.error'))
  check('install-deps 成功响应仍保留 ok/installed/message', () => (
    /ok,/.test(block) && /installed:\s*ok/.test(block) && /\bmessage,/.test(block)
      ? true : '成功响应字段被改动'))
}

// ---------------------------------------------------------------------
// 同类错误全量扫：配置包装函数被当成值用（没加括号）
//
// 这一类 bug 的共同点：语法合法、`node --check` 通过、跑起来不报错，
// 只是行为静默失效。所以只能靠"出现处必须紧跟 ("这种结构性断言抓。
// ---------------------------------------------------------------------
console.log('\n=== 配置包装函数：不许裸引用（同类错误全量扫）===')
{
  const src = HOST_SRC
  const WRAPPERS = ['MAX_LOG', 'MAX_JOBS', 'MAX_BODY', 'OLLAMA', 'SLOW_MODELS', 'resolveModel']
  // 只把「真的是函数」的包装器算进来。
  // 第一版没做这个检查，把 MAX_BODY 报了假阳性——它在 793 行是
  // `const MAX_BODY = 1024 * 1024`，真数字，不是函数。
  // 断言本身必须可信，否则以后大家都学会忽略这条红的。
  const isFunction = (fn) => new RegExp('^function\\s+' + fn + '\\s*\\(', 'm').test(src)
  const offenders = []
  const checked = []
  src.split(/\r?\n/).forEach((line, i) => {
    const code = line.replace(/\/\/.*$/, '')  // 去掉行尾注释
    if (/^\s*\*/.test(code)) return             // 块注释行
    if (/^\s*(import|export)\b/.test(code)) return // 模块 import/export 行不是调用
    for (const fn of WRAPPERS) {
      if (!isFunction(fn)) continue
      if (checked.length < WRAPPERS.length && !checked.includes(fn)) checked.push(fn)
      const re = new RegExp('\\b' + fn + '\\b', 'g')
      let m
      while ((m = re.exec(code)) !== null) {
        const rest = code.slice(m.index + fn.length)
        const head = code.slice(0, m.index)
        // 允许：函数声明本身（function MAX_JOBS( ...））
        if (new RegExp('\\bfunction\\s+$').test(head)) continue
        // 允许：调用（紧跟括号，中间只有空白）
        if (/^\s*\(/.test(rest)) continue
        offenders.push(`${i + 1}: [${fn}] ${code.trim()}`)
      }
    }
  })
  check('识别出配置包装函数（>0 个）', () => (
    checked.length > 0 ? true : '一个包装函数都没识别出来，断言等于没测'))
  check('没有把配置包装函数当值比较/传参', () => (
    offenders.length === 0 ? true : '发现 ' + offenders.length + ' 处：\n      ' + offenders.join('\n      ')))
}

// ---------------------------------------------------------------------
// labels.json 损坏时必须拒绝写入（2026-12-08，readLabels 吞错回归）
//
// 事故：readLabels 是个 catch-all 返回 []。
//   文件损坏 → 读成空列表 → addLabel 往里 push 一条 → 覆盖写回。
//   结果：整个历史被一条新笔记替换掉（现场实测 1212 条）。
//   全程没有报错，用户以为「存上了」。
//
// 为什么必须单独测：
//   这类 bug 的可怕之处是**没有症状**——接口回 200，文件也写成功了，
//   只是旧数据没了。所以断言不能只看状态码，必须比对文件内容一个字节没变。
// ---------------------------------------------------------------------
console.log('\n=== labels.json：损坏时拒绝写入，不吞错 ===')
{
  const archived = labelsBefore

  // ---- A：文件损坏（截断的 JSON）→ 不写入 + 明确报错 ----
  // 用真实截图场景里的形态：写到一半断电，JSON 只有前半截
  const broken = '[{"id":"a","note":"断在半截'
  writeFileSync(LABELS, broken, 'utf8')

  const post = await call('POST', '/auris-oculi/labels', { body: { note: '新笔记' } })
  check('损坏时 POST 不返回 200', () => (
    post.status !== 200 ? true : '接口假装成功了（200）—— 这正是丢数据的那条路'))
  check('损坏时返回 400 而不是 500', () => (
    post.status === 400 ? true : 'status=' + post.status))
  check('错误信息指名 labels.json（用户知道该修哪个文件）', () => (
    String((post.json || {}).error || '').includes('labels.json')
      ? true
      : 'error=' + JSON.stringify((post.json || {}).error).slice(0, 120)))
  check('错误信息说明没有写入', () => {
    const err = String((post.json || {}).error || '')
    return err.includes('不做任何写入') ? true : 'error 没说清数据没动：' + err.slice(0, 120)
  })
  check('损坏文件的字节一个没变', () => (
    readFileSync(LABELS, 'utf8') === broken ? true : '文件被覆盖了！内容=' + readFileSync(LABELS, 'utf8').slice(0, 80)))

  // 这是核心断言：绝对不能变成「一条新记录」
  check('损坏时没有把历史替换成 1 条', () => {
    let parsed = null
    try { parsed = JSON.parse(readFileSync(LABELS, 'utf8')) } catch { /* 仍是坏的就对 */ }
    return parsed === null ? true : '文件成了合法 JSON 且只有 ' + JSON.stringify(parsed).length + ' 字节'
  })

  // ---- B：cacheStats 不能被拖垮，但错误要看得见 ----
  const cache = await call('GET', '/auris-oculi/cache')
  check('损坏时 /cache 仍返回 200（页面要能打开去修）', () => (
    cache.status === 200 ? true : 'status=' + cache.status))
  check('损坏时 /cache 的 labels.count 是 null 而不是 0', () => {
    const c = (cache.json.stats || {}).labels || {}
    return c.count === null ? true : 'count=' + JSON.stringify(c.count) + '（0 会被当成"没有笔记"）'
  })
  check('损坏时 /cache 的 labels.error 带出原因', () => {
    const c = (cache.json.stats || {}).labels || {}
    return String(c.error || '').includes('labels.json') ? true : 'error=' + JSON.stringify(c.error)
  })

  // ---- C：顶层不是数组 → 也算损坏 ----
  writeFileSync(LABELS, '{"labels":[]}', 'utf8')
  const objPost = await call('POST', '/auris-oculi/labels', { body: { note: '新笔记' } })
  check('顶层是对象时也拒绝写入', () => (
    objPost.status === 400 ? true : 'status=' + objPost.status))
  check('顶层是对象时文件没被改写', () => (
    readFileSync(LABELS, 'utf8') === '{"labels":[]}' ? true : '被改写了'))

  // ---- D：文件不存在 = 空列表，不是错误 ----
  // 首次使用就是这个状态，必须照常能存下第一条
  rmSync(LABELS, { force: true })
  // 先量一次「文件不存在」时的统计：必须是 0 条 + 无 error，而不是报错
  const cacheMissing = await call('GET', '/auris-oculi/cache')

  const first = await call('POST', '/auris-oculi/labels', { body: { note: '第一条笔记' } })
  check('文件不存在时 POST 返回 200', () => (
    first.status === 200 ? true : 'status=' + first.status + ' ' + JSON.stringify(first.json || {}).slice(0, 100)))
  check('文件不存在时读成空列表并写下 1 条', () => {
    const list = JSON.parse(readFileSync(LABELS, 'utf8'))
    return Array.isArray(list) && list.length === 1 ? true : '内容=' + JSON.stringify(list).slice(0, 80)
  })
  check('文件不存在（还没有笔记）时 /cache 的 count 是 0 且没 error', () => {
    const c = (cacheMissing.json.stats || {}).labels || {}
    return c.count === 0 && c.error === null
      ? true : 'count=' + JSON.stringify(c.count) + ' error=' + JSON.stringify(c.error)
  })

  // 恢复成原样本，后面的用例（如果有）仍看到干净状态
  writeFileSync(LABELS, archived, 'utf8')
  check('样本恢复，内容与最初一致', () => (
    readFileSync(LABELS, 'utf8') === archived ? true : '恢复失败'))
}

// P0 配置开关：走真实 POST/GET 与 Python 环境白名单，不碰用户配置。
const pp = await call('POST', '/auris-oculi/config', { body: { patch: { audio: { postprocess: false } } } })
check('P0 配置接口接受关闭并持久化', () => (
  pp.status === 200 && pp.json?.config?.audio?.postprocess === false ? true : JSON.stringify(pp.json).slice(0, 160)))
const ppDefault = await call('POST', '/auris-oculi/config', { body: { patch: { audio: { postprocess: true } } } })
check('P0 配置接口重新开启并持久化', () => (
  ppDefault.status === 200 && ppDefault.json?.config?.audio?.postprocess === true ? true : JSON.stringify(ppDefault.json).slice(0, 160)))
check('P0 audio.postprocess 内置默认开启', () => (
  /const BUILTIN_DEFAULTS = \{[\s\S]*?"postprocess": true,/.test(HOST_SRC)))

// ---------------------------------------------------------------------
// 安装/环境门槛 P0 修复（2026-12-30，B1/B2/B3/B4/B5/B13）
//
// 这些断言都走真实代码路径：doctor 的 execute、config 的 GET 路由、
// probeSenseVoiceModel / findYtDlp / modelDownloadUrls。
// ---------------------------------------------------------------------
console.log('\n=== B5 toolbox_doctor：返回值必须是无损 JSON ===')
{
  const { toLosslessJson, resolveVadBackendState } = await import(
    pathToFileURL(path.join(ROOT, 'src/modules/toolbox/tools.js')).href)
  const doctor = toolsSeen.find((d) => d.name === 'toolbox_doctor')
  check('toolbox_doctor 已注册', () => (doctor ? true : '没找到'))
  if (doctor) {
    const v = await doctor.execute({})
    // 递归找 undefined / NaN / Infinity / 不可序列化类型。
    // 之前 transcribeModel.packages / modelKey 是 undefined 属性，
    // JSON.stringify 会丢键，DSH 判 `value is not lossless JSON`。
    const bad = []
    const walk = (val, p) => {
      if (val === undefined) { bad.push(p + ' = undefined'); return }
      if (typeof val === 'number' && !Number.isFinite(val)) { bad.push(p + ' = ' + String(val)); return }
      if (typeof val === 'function' || typeof val === 'symbol' || typeof val === 'bigint') {
        bad.push(p + ' 类型是 ' + typeof val)
        return
      }
      if (!val || typeof val !== 'object') return
      if (Array.isArray(val)) {
        val.forEach((item, i) => walk(item, p + '[' + i + ']'))
        return
      }
      for (const k of Object.keys(val)) walk(val[k], p + '.' + k)
    }
    walk(v, 'doctor')
    check('execute({}) 递归无 undefined/NaN/Infinity', () => (
      bad.length === 0 ? true : '发现 ' + bad.length + ' 处：' + bad.slice(0, 5).join('; ')))
    check('JSON.stringify 往返不丢语义', () => {
      const round = JSON.stringify(JSON.parse(JSON.stringify(v)))
      return round === JSON.stringify(v) ? true : '往返后不一致（有键被丢/值被改）'
    })
    const tm = (v.dependencies || {}).transcribeModel || {}
    check('transcribeModel 的 packages/modelKey 只在有值时存在', () => {
      const undef = ['packages', 'modelKey'].filter((k) => (k in tm) && tm[k] === undefined)
      return undef.length === 0 ? true : '仍有 undefined 属性：' + undef.join(',')
    })
    check('transcribeModel.packages 若存在必须是数组', () => (
      !('packages' in tm) || Array.isArray(tm.packages)
        ? true : 'packages=' + JSON.stringify(tm.packages)))

    // B2：VAD 可见性（用户机器 silero/webrtc 都不可用 → RMS 兜底）
    const vad = (v.dependencies || {}).vad
    check('doctor 有 vad 依赖项且是 optional', () => (
      vad && vad.optional === true ? true : 'vad=' + JSON.stringify(vad)))
    check('VAD 缺失时说明回退 RMS 并推荐 webrtcvad-wheels', () => {
      if (!vad) return '没有 vad 项'
      if (vad.ok) return true
      const text = String(vad.value || '') + ' ' + String(vad.fix || '')
      if (!/RMS/.test(text)) return '没提 RMS 回退：' + text.slice(0, 120)
      if (!/webrtcvad-wheels/.test(text)) return '没推荐 webrtcvad-wheels'
      if (!Array.isArray(vad.packages) || !vad.packages.includes('webrtcvad-wheels')) {
        return 'packages 没带 webrtcvad-wheels：' + JSON.stringify(vad.packages)
      }
      if (vad.autoInstall !== true) return 'autoInstall 不是 true'
      return true
    })
    check('VAD 不是硬门槛（features 里没有 VAD 项）', () => (
      !Object.keys(v.features || {}).some((k) => /vad/i.test(k))
        ? true : 'features 里出现了 VAD：' + Object.keys(v.features || {}).join(',')))

    // 2026-12-30 复核：doctor 的 vad 必须跟 Python resolve_vad_backend() 同规则，
    // 不能只看「有没有 silero/webrtc 包」。
    const { probePythonDeps } = await import(pathToFileURL(path.join(ROOT, 'src/core/health.js')).href)
    const { cfg } = await import(pathToFileURL(path.join(ROOT, 'src/core/config.js')).href)
    const expectedVad = () => {
      const py = probePythonDeps()
      return resolveVadBackendState({
        want: cfg('audio', 'vadBackend', 'auto'),
        silero: Boolean(py.silero_vad && py.silero_vad.ok),
        webrtc: Boolean(py.webrtcvad && py.webrtcvad.ok),
      })
    }
    check('doctor 的 vad 报告 configured/backend 且与 resolve 规则一致', () => {
      const exp = expectedVad()
      const d = vad || {}
      const wantOk = exp.backend !== 'rms' || exp.configured === 'rms'
      if (d.configured !== exp.configured) return 'configured=' + d.configured + ' 期望 ' + exp.configured
      if (d.backend !== exp.backend) return 'backend=' + d.backend + ' 期望 ' + exp.backend
      if (d.ok !== wantOk) return 'ok=' + d.ok + ' 期望 ' + wantOk + '（backend=' + d.backend + '）'
      return true
    })

    // 配置成 webrtcvad 但只有 silero 时，Python 会回退 rms —— doctor 不能报可用。
    const setVadBackend = async (value) => call('POST', '/auris-oculi/config', {
      body: { patch: { audio: { vadBackend: value } } },
    })
    await setVadBackend('webrtcvad')
    const vWeb = await doctor.execute({})
    const expWeb = expectedVad()
    check('配置 webrtcvad 时 doctor 按实际后端报告（含只有 silero 的场景）', () => {
      const d = (vWeb.dependencies || {}).vad || {}
      const wantOk = expWeb.backend !== 'rms' || expWeb.configured === 'rms'
      if (d.configured !== 'webrtcvad' || d.backend !== expWeb.backend || d.ok !== wantOk) {
        return JSON.stringify({ configured: d.configured, backend: d.backend, ok: d.ok, exp: expWeb })
      }
      if (expWeb.silero && !expWeb.webrtc) {
        // 关键反例：只有 silero，配置 webrtcvad → 实际 rms → ok=false + 说明 RMS
        if (d.ok !== false || d.backend !== 'rms') return '只有 silero 时仍误报可用：' + JSON.stringify(d)
        if (!/RMS|能量阈值/.test(String(d.value || ''))) return 'value 没说明回退 RMS：' + String(d.value)
      }
      return true
    })
    await setVadBackend('rms')
    const vRms = await doctor.execute({})
    check('配置 rms 时 doctor 标 ok 且 value 说明是能量阈值兜底', () => {
      const d = (vRms.dependencies || {}).vad || {}
      if (d.configured !== 'rms' || d.backend !== 'rms') return JSON.stringify(d)
      if (d.ok !== true) return '手动配 rms 应算 ok：' + JSON.stringify(d)
      if (!/RMS|能量阈值/.test(String(d.value || ''))) return 'value 没说明是能量阈值：' + String(d.value)
      return true
    })
    await setVadBackend('auto')
  }

  // VAD 规则纯函数：与 lib/auris/features/voice_activity.py resolve_vad_backend() 对齐
  const vadCases = [
    // [want, silero, webrtc, 期望 configured, 期望 backend]
    ['auto', true, false, 'auto', 'silero'],
    ['auto', false, true, 'auto', 'webrtcvad'],
    ['auto', true, true, 'auto', 'silero'],
    ['auto', false, false, 'auto', 'rms'],
    ['webrtcvad', true, false, 'webrtcvad', 'rms'], // 复核点：只有 silero 不能算可用
    ['webrtcvad', true, true, 'webrtcvad', 'webrtcvad'],
    ['silero', true, true, 'silero', 'silero'],
    ['silero', false, true, 'silero', 'rms'], // Python 不会自动换成 webrtcvad
    ['rms', true, true, 'rms', 'rms'],
    ['WebRTCVAD', false, true, 'webrtcvad', 'webrtcvad'],
    ['nonsense', false, false, 'auto', 'rms'],
  ]
  check('resolveVadBackendState 与 Python 规则逐项一致', () => {
    const bad = []
    for (const [want, silero, webrtc, expCfg, expBackend] of vadCases) {
      const got = resolveVadBackendState({ want, silero, webrtc })
      if (got.configured !== expCfg || got.backend !== expBackend) {
        bad.push(want + '/' + silero + '/' + webrtc + ' → ' + JSON.stringify(got)
          + '（期望 ' + expCfg + '/' + expBackend + '）')
      }
    }
    return bad.length ? bad.slice(0, 3).join('; ') : true
  })

  // 清理器本身的行为（不依赖探测结果）：undefined 键删除、NaN/Infinity → null
  const clean = toLosslessJson({
    a: undefined,
    b: NaN,
    c: Infinity,
    d: [undefined, 1, -Infinity],
    e: { f: undefined, g: 'x' },
  })
  check('toLosslessJson 删除 undefined 键并把非有限数变 null', () => (
    !('a' in clean) && clean.b === null && clean.c === null
      && clean.d[0] === null && clean.d[1] === 1 && clean.d[2] === null
      && !('f' in clean.e) && clean.e.g === 'x'
      ? true : JSON.stringify(clean)))

  // 复核补修：__proto__ 必须保留为自有键（不能改原型）；稀疏数组空洞补 null
  const protoDirty = JSON.parse('{"__proto__":{"polluted":true},"a":1}')
  const protoClean = toLosslessJson(protoDirty)
  check('toLosslessJson 保留 __proto__ 自有键且不污染原型', () => {
    if (!Object.prototype.hasOwnProperty.call(protoClean, '__proto__')) return '自有键 __proto__ 丢了'
    if (protoClean.a !== 1) return 'a 丢了'
    if (Object.getPrototypeOf(protoClean) !== Object.prototype) return '结果的原型被改了'
    if (({}).polluted !== undefined) return 'Object.prototype 被污染'
    const json = JSON.parse(JSON.stringify(protoClean))
    return Object.prototype.hasOwnProperty.call(json, '__proto__') ? true : 'JSON 往返丢了 __proto__'
  })
  const sparse = [1, , 3]
  const sparseClean = toLosslessJson(sparse)
  check('toLosslessJson 把稀疏数组空洞补成 null 并保留长度', () => (
    sparseClean.length === 3 && (0 in sparseClean) && (1 in sparseClean)
      && (2 in sparseClean) && sparseClean[1] === null && sparseClean[2] === 3
      ? true : JSON.stringify(sparseClean)))
}

console.log('\n=== B4 SenseVoice 模型候选目录 / yt-dlp 环境变量 ===')
{
  const { probeSenseVoiceModel } = await import(pathToFileURL(path.join(ROOT, 'src/core/health.js')).href)
  const { findYtDlp, pythonEnv } = await import(pathToFileURL(path.join(ROOT, 'src/core/runtime.js')).href)

  const savedSvEnv = process.env.XIYOUNG_SENSEVOICE_DIR
  const savedUserProfile = process.env.USERPROFILE
  const savedHome = process.env.HOME
  delete process.env.XIYOUNG_SENSEVOICE_DIR

  // 复核补修：DSH_HOME 自定义时，legacy ~/.dsh/speech-to-text/... 里的模型仍要能识别。
  // 用假 home（USERPROFILE/HOME 指向临时目录）避免碰真实用户目录。
  const fakeHome = path.join(SANDBOX, 'fake-home')
  const legacySv = path.join(fakeHome, '.dsh', 'speech-to-text', 'sensevoice', 'models', 'sensevoice-onnx')
  mkdirSync(legacySv, { recursive: true })
  writeFileSync(path.join(legacySv, 'model.int8.onnx'), 'x')
  writeFileSync(path.join(legacySv, 'tokens.txt'), 'x')
  process.env.USERPROFILE = fakeHome
  process.env.HOME = fakeHome
  const svLegacy = probeSenseVoiceModel()
  check('legacy ~/.dsh 模型候选能被识别（DSH_HOME 自定义时）', () => (
    svLegacy.ok && svLegacy.dir === legacySv ? true : JSON.stringify(svLegacy)))
  check('checked 包含 legacy ~/.dsh 候选', () => (
    (svLegacy.checked || []).some((c) => c.dir === legacySv)
      ? true : 'checked=' + JSON.stringify((svLegacy.checked || []).map((c) => c.dir))))

  // 用户手动放到 ~/.dsh/auris-oculi/speech-to-text/... 的模型必须能识别（优先于 legacy）
  const toolboxSv = path.join(HOME, 'speech-to-text', 'sensevoice', 'models', 'sensevoice-onnx')
  mkdirSync(toolboxSv, { recursive: true })
  writeFileSync(path.join(toolboxSv, 'model.int8.onnx'), 'x')
  writeFileSync(path.join(toolboxSv, 'tokens.txt'), 'x')
  const sv = probeSenseVoiceModel()
  check('TOOLBOX_HOME 下的模型能被识别', () => (
    sv.ok && sv.dir === toolboxSv ? true : JSON.stringify(sv)))
  check('checked 列出所有候选（DSH_HOME / TOOLBOX_HOME / legacy 都在）', () => {
    const dirs = (sv.checked || []).map((c) => c.dir)
    const wantDsh = path.join(SANDBOX, 'speech-to-text', 'sensevoice', 'models', 'sensevoice-onnx')
    return dirs.includes(wantDsh) && dirs.includes(toolboxSv) && dirs.includes(legacySv)
      ? true : 'checked=' + JSON.stringify(dirs)
  })
  // 0.40.0：旧数据目录 xiyoungtools 作为 legacy 候选仍被探测，但新目录优先
  const legacyHomeSv = path.join(SANDBOX, 'xiyoungtools', 'speech-to-text', 'sensevoice', 'models', 'sensevoice-onnx')
  mkdirSync(legacyHomeSv, { recursive: true })
  writeFileSync(path.join(legacyHomeSv, 'model.int8.onnx'), 'x')
  writeFileSync(path.join(legacyHomeSv, 'tokens.txt'), 'x')
  const svBoth = probeSenseVoiceModel()
  check('legacy xiyoungtools 目录在 checked 候选里', () => (
    (svBoth.checked || []).some((c) => c.dir === legacyHomeSv)
      ? true : 'checked=' + JSON.stringify((svBoth.checked || []).map((c) => c.dir))))
  check('新 auris-oculi 目录优先于 legacy xiyoungtools', () => (
    svBoth.ok && svBoth.dir === toolboxSv ? true : JSON.stringify(svBoth)))
  // 显式环境变量仍然最优先
  const envSv = path.join(SANDBOX, 'custom-sensevoice')
  mkdirSync(envSv, { recursive: true })
  writeFileSync(path.join(envSv, 'model.int8.onnx'), 'x')
  writeFileSync(path.join(envSv, 'tokens.txt'), 'x')
  process.env.XIYOUNG_SENSEVOICE_DIR = envSv
  const sv2 = probeSenseVoiceModel()
  check('XIYOUNG_SENSEVOICE_DIR 仍然最优先', () => (
    sv2.ok && sv2.dir === envSv ? true : JSON.stringify(sv2)))
  if (savedUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = savedUserProfile
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  if (savedSvEnv === undefined) delete process.env.XIYOUNG_SENSEVOICE_DIR
  else process.env.XIYOUNG_SENSEVOICE_DIR = savedSvEnv

  // findYtDlp：XIYOUNG_YTDLP 最优先，和 Python find_ytdlp() 对齐
  const fakeYtdlp = path.join(SANDBOX, 'fake-yt-dlp.exe')
  writeFileSync(fakeYtdlp, 'x')
  const savedYtEnv = process.env.XIYOUNG_YTDLP
  process.env.XIYOUNG_YTDLP = fakeYtdlp
  check('findYtDlp 优先返回 XIYOUNG_YTDLP', () => (
    findYtDlp() === fakeYtdlp ? true : '得到 ' + String(findYtDlp())))
  process.env.XIYOUNG_YTDLP = path.join(SANDBOX, 'not-there.exe')
  check('XIYOUNG_YTDLP 指向不存在的文件时忽略（继续走 PATH/AppData）', () => (
    findYtDlp() !== path.join(SANDBOX, 'not-there.exe') ? true : '返回了不存在的路径'))
  process.env.XIYOUNG_YTDLP = fakeYtdlp
  const pyEnv = pythonEnv()
  check('pythonEnv 透传 XIYOUNG_YTDLP 给 Python 子进程', () => (
    pyEnv.XIYOUNG_YTDLP === fakeYtdlp ? true : 'XIYOUNG_YTDLP=' + String(pyEnv.XIYOUNG_YTDLP)))
  if (savedYtEnv === undefined) delete process.env.XIYOUNG_YTDLP
  else process.env.XIYOUNG_YTDLP = savedYtEnv
}

console.log('\n=== B14 ffmpeg/ffprobe：XIYOUNG_FFMPEG / XIYOUNG_FFPROBE 环境变量覆盖 ===')
{
  const { findFfmpeg, findFfprobe, pythonEnv } = await import(pathToFileURL(path.join(ROOT, 'src/core/runtime.js')).href)
  // 用真实文件名（ffmpeg.exe / ffprobe.exe）放在独立目录里，findCommand 才能按名字命中
  const ffmpegBin = path.join(SANDBOX, 'ffmpeg-bin')
  mkdirSync(ffmpegBin, { recursive: true })
  const fakeFfmpeg = path.join(ffmpegBin, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
  const fakeFfprobe = path.join(ffmpegBin, process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe')
  writeFileSync(fakeFfmpeg, 'x')
  writeFileSync(fakeFfprobe, 'x')
  const savedFfmpegEnv = process.env.XIYOUNG_FFMPEG
  const savedFfprobeEnv = process.env.XIYOUNG_FFPROBE
  const savedPathEnv = process.env.PATH

  process.env.XIYOUNG_FFMPEG = fakeFfmpeg
  process.env.XIYOUNG_FFPROBE = fakeFfprobe
  check('findFfmpeg 优先返回 XIYOUNG_FFMPEG', () => (
    findFfmpeg() === fakeFfmpeg ? true : '得到 ' + String(findFfmpeg())))
  check('findFfprobe 优先返回 XIYOUNG_FFPROBE', () => (
    findFfprobe() === fakeFfprobe ? true : '得到 ' + String(findFfprobe())))
  const pyEnv = pythonEnv()
  check('pythonEnv 透传 XIYOUNG_FFMPEG / XIYOUNG_FFPROBE', () => (
    pyEnv.XIYOUNG_FFMPEG === fakeFfmpeg && pyEnv.XIYOUNG_FFPROBE === fakeFfprobe
      ? true : JSON.stringify({ ffmpeg: pyEnv.XIYOUNG_FFMPEG, ffprobe: pyEnv.XIYOUNG_FFPROBE })))

  process.env.XIYOUNG_FFMPEG = path.join(SANDBOX, 'not-there-ffmpeg.exe')
  process.env.XIYOUNG_FFPROBE = path.join(SANDBOX, 'not-there-ffprobe.exe')
  check('XIYOUNG_FFMPEG 指向不存在的文件时忽略（回退 PATH/固定目录）', () => (
    findFfmpeg() !== process.env.XIYOUNG_FFMPEG ? true : '返回了不存在的路径'))
  check('XIYOUNG_FFPROBE 指向不存在的文件时忽略（回退 PATH/固定目录）', () => (
    findFfprobe() !== process.env.XIYOUNG_FFPROBE ? true : '返回了不存在的路径'))

  // 只设 XIYOUNG_FFMPEG 时，同目录的 ffprobe 也要能找到（PATH 置空排除本机已装 ffprobe 的干扰）
  process.env.PATH = ''
  delete process.env.XIYOUNG_FFPROBE
  process.env.XIYOUNG_FFMPEG = fakeFfmpeg
  check('只设 XIYOUNG_FFMPEG 时，同目录的 ffprobe 也能找到', () => (
    findFfprobe() === fakeFfprobe ? true : '得到 ' + String(findFfprobe())))

  // FFMPEG/FFPROBE 是模块加载时求值的常量，换环境变量必须新起进程才能验证真实导出值。
  const runtimeUrl = pathToFileURL(path.join(ROOT, 'src/core/runtime.js')).href
  const childCode = [
    'const rt = await import(' + JSON.stringify(runtimeUrl) + ')',
    'process.stdout.write(JSON.stringify({ ffmpeg: rt.FFMPEG, ffprobe: rt.FFPROBE, path: rt.pythonEnv().PATH }))',
  ].join('\n')
  const baseEnv = {
    ...process.env,
    DSH_HOME: SANDBOX,
    XIYOUNG_CONFIG: process.env.XIYOUNG_CONFIG || path.join(SANDBOX, 'config.json'),
    // 别让子进程的 detectPython 逐个探测本机 Python（每个可能要等 15 秒）
    XIYOUNG_PYTHON: '',
  }
  const runChild = (env) => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], {
      env, encoding: 'utf8', timeout: 30000, windowsHide: true,
    })
    if (r.status !== 0) return { error: String(r.stderr || r.error || '').slice(-400) }
    try { return JSON.parse(r.stdout) } catch {
      return { error: '输出无法解析: ' + String(r.stdout).slice(0, 200) }
    }
  }

  const fromEnv = runChild({ ...baseEnv, PATH: '', XIYOUNG_FFMPEG: fakeFfmpeg, XIYOUNG_FFPROBE: fakeFfprobe })
  check('模块加载时 FFMPEG/FFPROBE 常量取自环境变量', () => (
    fromEnv.ffmpeg === fakeFfmpeg && fromEnv.ffprobe === fakeFfprobe ? true : JSON.stringify(fromEnv)))
  check('环境变量覆盖后子进程 PATH 也含 ffmpeg 目录', () => (
    String(fromEnv.path || '').split(path.delimiter).includes(path.dirname(fakeFfmpeg))
      ? true : JSON.stringify(fromEnv)))

  const fakeBin = path.join(SANDBOX, 'fake-bin')
  mkdirSync(fakeBin, { recursive: true })
  const binFfmpeg = path.join(fakeBin, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
  const binFfprobe = path.join(fakeBin, process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe')
  writeFileSync(binFfmpeg, 'x')
  writeFileSync(binFfprobe, 'x')
  const fromPath = runChild({ ...baseEnv, PATH: fakeBin, XIYOUNG_FFMPEG: '', XIYOUNG_FFPROBE: '' })
  check('没设环境变量时，FFMPEG/FFPROBE 仍从 PATH 找', () => (
    fromPath.ffmpeg === binFfmpeg && fromPath.ffprobe === binFfprobe ? true : JSON.stringify(fromPath)))
  const badEnv = runChild({
    ...baseEnv,
    PATH: fakeBin,
    XIYOUNG_FFMPEG: path.join(SANDBOX, 'not-there-ffmpeg.exe'),
    XIYOUNG_FFPROBE: path.join(SANDBOX, 'not-there-ffprobe.exe'),
  })
  check('环境变量指向不存在的文件时，模块常量回退到 PATH', () => (
    badEnv.ffmpeg === binFfmpeg && badEnv.ffprobe === binFfprobe ? true : JSON.stringify(badEnv)))

  // doctor / 环境卡读的是 health 的 ffmpeg/ffprobe 字段，确认它直接来自 runtime 常量
  const healthSrc = readFileSync(path.join(ROOT, 'src/core/health.js'), 'utf8')
  check('health.js 的 ffmpeg/ffprobe 字段取自 runtime 常量', () => (
    /ffmpeg:\s*FFMPEG\b/.test(healthSrc) && /ffmpegExists:\s*Boolean\(FFMPEG\)/.test(healthSrc)
      && /ffprobe:\s*FFPROBE\b/.test(healthSrc) && /ffprobeExists:\s*Boolean\(FFPROBE\)/.test(healthSrc)
      ? true : 'health.js 没有直接用 FFMPEG/FFPROBE 常量'))

  if (savedFfmpegEnv === undefined) delete process.env.XIYOUNG_FFMPEG
  else process.env.XIYOUNG_FFMPEG = savedFfmpegEnv
  if (savedFfprobeEnv === undefined) delete process.env.XIYOUNG_FFPROBE
  else process.env.XIYOUNG_FFPROBE = savedFfprobeEnv
  process.env.PATH = savedPathEnv
}

console.log('\n=== B3 模型下载源：多文件 / 内置 ModelScope 镜像 / 单模型 URL 覆盖 ===')
{
  const {
    DOWNLOADABLE_MODELS, modelDownloadUrls, modelDownloadFileName, resolveModelPlan, fetchFirstAvailable,
  } = await import(pathToFileURL(path.join(ROOT, 'src/modules/maintenance/download-models.js')).href)
  const { materializeModel, summarizeModelErrors } = await import(
    pathToFileURL(path.join(ROOT, 'src/host/routes/health.js')).href)
  const { createHash } = await import('node:crypto')
  const { readdirSync } = await import('node:fs')
  const sha = (text) => createHash('sha256').update(text).digest('hex')
  const savedMirror = process.env.XIYOUNG_MODEL_MIRROR
  const savedOverrides = {}
  for (const key of ['SENSEVOICE', 'PUNCT', 'PYANNOTESEG', 'ERES2NET', 'CAMPPLUS']) {
    savedOverrides[key] = process.env['XIYOUNG_MODEL_URL_' + key]
    delete process.env['XIYOUNG_MODEL_URL_' + key]
  }
  delete process.env.XIYOUNG_MODEL_MIRROR

  const sv = DOWNLOADABLE_MODELS.sensevoice
  const svFile = sv.files[0]
  const svTokens = sv.files[1]
  const svTar = sv.archive
  const svMs = 'https://www.modelscope.cn/models/pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue/resolve/master'

  check('SenseVoice 定义两个 ModelScope 文件（含 sha256/size）', () => (
    sv.files.length === 2
      && svFile.name === 'model.int8.onnx' && svFile.size === 239233841 && /^[0-9a-f]{64}$/.test(svFile.sha256)
      && svTokens.name === 'tokens.txt' && svTokens.size === 315894 && /^[0-9a-f]{64}$/.test(svTokens.sha256)
      && svFile.urls[0] === svMs + '/model.int8.onnx'
      && svTokens.urls[0] === svMs + '/tokens.txt'
      ? true : JSON.stringify(sv.files)))
  check('SenseVoice 仍保留官方 tar 兜底（sha256/after）', () => (
    svTar && svTar.after === 'tar'
      && svTar.sha256 === '7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b952358d83dfd347e'
      && svTar.official[0] === sv.url
      ? true : JSON.stringify(svTar)))
  check('punct 两个 ModelScope 文件 + 落盘目录（TOOLBOX_HOME/models/punct-ct-transformer）', () => {
    const p = DOWNLOADABLE_MODELS.punct
    const base = 'https://www.modelscope.cn/models/csukuangfj/sherpa-onnx-punct-ct-transformer-zh-en-vocab272727-2024-04-12/resolve/master'
    return p.files.length === 2
      && p.files[0].name === 'model.onnx' && p.files[0].size === 294372519
      && p.files[1].name === 'tokens.json' && p.files[1].size === 4207480
      && p.files[0].urls[0] === base + '/model.onnx'
      && p.files[1].urls[0] === base + '/tokens.json'
      && p.to(SANDBOX) === path.join(SANDBOX, 'auris-oculi', 'models', 'punct-ct-transformer')
      ? true : JSON.stringify(p.files)
  })
  check('pyannoteSeg：远端 model.onnx 落盘改名，官方 GitHub tar 兜底并改名', () => {
    const m = DOWNLOADABLE_MODELS.pyannoteSeg
    const f = m.files[0]
    return f.name === 'pyannote-segmentation-3-0.onnx'
      && f.urls[0].includes('/pengzhendong/sherpa-onnx-pyannote-segmentation-3-0/resolve/master/model.onnx')
      && f.official.length === 0
      && f.size === 5992913 && /^[0-9a-f]{64}$/.test(f.sha256)
      && m.archive && m.archive.name === 'sherpa-onnx-pyannote-segmentation-3-0.tar.bz2'
      && m.archive.official[0].endsWith('/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2')
      && m.archive.sha256 === '24615ee884c897d9d2ba09bb4d30da6bb1b15e685065962db5b02e76e4996488'
      && m.archive.moves[0].from === 'sherpa-onnx-pyannote-segmentation-3-0/model.onnx'
      && m.archive.moves[0].to === 'pyannote-segmentation-3-0.onnx'
      ? true : JSON.stringify(m)
  })
  check('eres2net / campplus 只有官方 GitHub（无内置 ModelScope），资产名与落盘名可不同', () => {
    const e = DOWNLOADABLE_MODELS.eres2net.files[0]
    const c = DOWNLOADABLE_MODELS.campplus.files[0]
    return e.urls.length === 0 && e.name === '3dspeaker-eres2net-en.onnx'
      && e.official[0].endsWith('/3dspeaker_speech_eres2net_sv_en_voxceleb_16k.onnx')
      && e.size === 26485264
      && c.urls.length === 0 && c.name === '3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx'
      && c.official[0].endsWith(c.name) && c.size === 28281139
      ? true : JSON.stringify({ e, c })
  })
  check('pyannote bundle = pyannoteSeg + eres2net', () => (
    Array.isArray(DOWNLOADABLE_MODELS.pyannote.bundle)
      && DOWNLOADABLE_MODELS.pyannote.bundle.join(',') === 'pyannoteSeg,eres2net'
      ? true : JSON.stringify(DOWNLOADABLE_MODELS.pyannote.bundle)))

  check('默认候选：SenseVoice 主文件只有内置 ModelScope 源', () => {
    const urls = modelDownloadUrls('sensevoice', sv, svFile)
    return urls.length === 1 && urls[0] === svMs + '/model.int8.onnx' ? true : JSON.stringify(urls)
  })
  check('默认候选：单文件模型 = 内置 ModelScope（pyannoteSeg 无裸 onnx 官方地址）', () => {
    const f = DOWNLOADABLE_MODELS.pyannoteSeg.files[0]
    const urls = modelDownloadUrls('pyannoteSeg', DOWNLOADABLE_MODELS.pyannoteSeg, f)
    return urls.length === 1 && urls[0] === f.urls[0] ? true : JSON.stringify(urls)
  })
  check('默认候选：无内置镜像的模型 = 官方 GitHub（campplus）', () => {
    const m = DOWNLOADABLE_MODELS.campplus
    const urls = modelDownloadUrls('campplus', m, m.files[0])
    return urls.length === 1 && urls[0] === m.files[0].official[0] ? true : JSON.stringify(urls)
  })

  process.env.XIYOUNG_MODEL_MIRROR = 'https://mirror.example.com/models/, https://mirror2.example.com/x'
  check('XIYOUNG_MODEL_MIRROR 目录前缀按 file.name 拼接，官方地址兜底', () => {
    const m = DOWNLOADABLE_MODELS.campplus
    const f = m.files[0]
    const urls = modelDownloadUrls('campplus', m, f)
    return urls[0] === 'https://mirror.example.com/models/' + f.name
      && urls[1] === 'https://mirror2.example.com/x/' + f.name
      && urls[urls.length - 1] === f.official[0]
      ? true : JSON.stringify(urls)
  })
  check('pyannoteSeg 镜像候选排在内置 ModelScope 之后', () => {
    const f = DOWNLOADABLE_MODELS.pyannoteSeg.files[0]
    const urls = modelDownloadUrls('pyannoteSeg', DOWNLOADABLE_MODELS.pyannoteSeg, f)
    return urls[0] === f.urls[0]
      && urls[1] === 'https://mirror.example.com/models/' + f.name
      && urls.length === 3
      ? true : JSON.stringify(urls)
  })
  check('多文件模型：镜像目录前缀对每个文件分别拼接', () => {
    const urls = modelDownloadUrls('punct', DOWNLOADABLE_MODELS.punct, DOWNLOADABLE_MODELS.punct.files[1])
    return urls[0] === DOWNLOADABLE_MODELS.punct.files[1].urls[0]
      && urls[1] === 'https://mirror.example.com/models/tokens.json'
      && urls[2] === 'https://mirror2.example.com/x/tokens.json'
      ? true : JSON.stringify(urls)
  })
  process.env.XIYOUNG_MODEL_MIRROR = 'https://mirror.example.com/custom-name.onnx?token=xyz, https://mirror.example.com/dir/'
  check('镜像完整 URL（改名+查询参数）原样使用，目录前缀拼 file.name', () => {
    const f = DOWNLOADABLE_MODELS.pyannoteSeg.files[0]
    const urls = modelDownloadUrls('pyannoteSeg', DOWNLOADABLE_MODELS.pyannoteSeg, f)
    return urls[1] === 'https://mirror.example.com/custom-name.onnx?token=xyz'
      && urls[2] === 'https://mirror.example.com/dir/' + f.name
      ? true : JSON.stringify(urls)
  })
  delete process.env.XIYOUNG_MODEL_MIRROR

  process.env.XIYOUNG_MODEL_URL_PYANNOTESEG = 'https://custom.example.com/seg.onnx?token=abc'
  check('XIYOUNG_MODEL_URL_<KEY> 单文件覆盖优先级最高（查询参数原样保留）', () => {
    const f = DOWNLOADABLE_MODELS.pyannoteSeg.files[0]
    const urls = modelDownloadUrls('pyannoteSeg', DOWNLOADABLE_MODELS.pyannoteSeg, f)
    return urls[0] === 'https://custom.example.com/seg.onnx?token=abc'
      && urls[1] === f.urls[0] && urls.length === 2
      ? true : JSON.stringify(urls)
  })
  delete process.env.XIYOUNG_MODEL_URL_PYANNOTESEG

  process.env.XIYOUNG_MODEL_URL_PUNCT = 'https://intranet.example.com/models/'
  check('多文件模型 XIYOUNG_MODEL_URL_<KEY> 支持目录前缀', () => {
    const f = DOWNLOADABLE_MODELS.punct.files[1]
    const urls = modelDownloadUrls('punct', DOWNLOADABLE_MODELS.punct, f)
    return urls[0] === 'https://intranet.example.com/models/tokens.json'
      && urls[1] === f.urls[0]
      ? true : JSON.stringify(urls)
  })
  delete process.env.XIYOUNG_MODEL_URL_PUNCT

  process.env.XIYOUNG_MODEL_URL_SENSEVOICE = 'https://custom.example.com/sv.tar.bz2?token=abc'
  check('XIYOUNG_MODEL_URL_SENSEVOICE 仍指向整包 tar（跳过 ModelScope 分文件）', () => {
    const plan = resolveModelPlan('sensevoice', sv)
    const urls = modelDownloadUrls('sensevoice', sv, sv.archive)
    return plan.files.length === 0 && plan.archive === sv.archive
      && urls[0] === 'https://custom.example.com/sv.tar.bz2?token=abc'
      && urls[urls.length - 1] === sv.archive.official[0]
      ? true : JSON.stringify({ files: plan.files.length, urls })
  })
  check('modelDownloadFileName 用 pathname 取文件名（不带查询参数）', () => {
    const got1 = modelDownloadFileName('https://mirror.example.com/custom-name.tar.bz2?token=xyz', sv)
    const got2 = modelDownloadFileName('https://custom.example.com/sv.tar.bz2?token=abc', sv)
    const got3 = modelDownloadFileName('https://mirror.example.com/dir/' + svTar.name + '?x=1', sv)
    return got1 === 'custom-name.tar.bz2' && got2 === 'sv.tar.bz2' && got3 === svTar.name
      ? true : JSON.stringify([got1, got2, got3])
  })

  // 镜像失败 → 下一个源兜底；全部失败 → 带已尝试地址的错误摘要
  const seen = []
  const picked = await fetchFirstAvailable(
    ['https://mirror.example.com/a', 'https://official.example.com/b'],
    async (url) => {
      seen.push(url)
      if (url.includes('mirror')) return { ok: false, status: 404 }
      return { ok: true, status: 200 }
    })
  check('镜像失败时回退到下一个源', () => (
    picked.resp && picked.url === 'https://official.example.com/b' && seen.length === 2
      ? true : JSON.stringify({ url: picked.url, error: picked.error, seen })))
  const thrown = await fetchFirstAvailable(
    ['https://a.example.com/x', 'https://b.example.com/y'],
    async (url) => {
      if (url.includes('a.example.com')) throw new Error('boom')
      return { ok: true, status: 200 }
    })
  check('源抛错时也回退到下一个源', () => (
    thrown.resp && thrown.url === 'https://b.example.com/y' ? true : JSON.stringify({ url: thrown.url, error: thrown.error })))
  const failed = await fetchFirstAvailable(
    ['https://a.example.com/x', 'https://b.example.com/y'],
    async () => ({ ok: false, status: 503 }))
  check('全部源失败时返回错误摘要（含已尝试地址）', () => (
    failed.resp === null && /503/.test(String(failed.error)) && String(failed.error).includes('a.example.com')
      ? true : JSON.stringify({ error: failed.error })))

  // ---- 多文件 / 校验 / 换源 / 整包兜底：假 fetch + 临时目录（不下载大文件） ----
  const tmpRoot = mkdtempSync(path.join(tmpdir(), 'auris-oculi-dl-'))
  const fakeDir = path.join(tmpRoot, 'multi')
  mkdirSync(fakeDir)
  const okResp = (text) => new Response(text, { status: 200 })
  const fakeModel = {
    name: 'fake',
    to: () => fakeDir,
    files: [
      { name: 'a.bin', urls: ['https://ms.example.com/a.bin'], official: [], size: 5, sha256: sha('hello') },
      { name: 'b.txt', urls: ['https://ms.example.com/b.txt'], official: ['https://gh.example.com/b.txt'], size: 3, sha256: sha('abc') },
    ],
  }
  const multi = await materializeModel('fake', fakeModel, {
    dir: fakeDir,
    fetchImpl: async (url) => {
      if (String(url).endsWith('/a.bin')) return okResp('hello')
      if (String(url).endsWith('/b.txt') && String(url).includes('ms.example.com')) return new Response('nope', { status: 503 })
      if (String(url).endsWith('/b.txt')) return okResp('abc')
      return new Response('missing', { status: 404 })
    },
  })
  check('多文件逐个下载、校验通过、换源到官方、原子落盘', () => {
    const names = multi.files.map((f) => f.name).sort().join(',')
    return multi.ok === true && multi.bytes === 8 && names === 'a.bin,b.txt'
      && readFileSync(path.join(fakeDir, 'a.bin'), 'utf8') === 'hello'
      && readFileSync(path.join(fakeDir, 'b.txt'), 'utf8') === 'abc'
      && multi.usedUrls.includes('https://ms.example.com/a.bin')
      && multi.usedUrls.includes('https://gh.example.com/b.txt')
      && globSync('*.part', { cwd: fakeDir }).length === 0
      ? true : JSON.stringify(multi)
  })

  // sha256 不符 → 拒绝该源并换下一个源
  const badDir = path.join(tmpRoot, 'bad')
  mkdirSync(badDir)
  const badModel = {
    name: 'bad', to: () => badDir,
    files: [{ name: 'x.bin', urls: ['https://ms.example.com/x.bin'], official: ['https://gh.example.com/x.bin'], size: 5, sha256: sha('hello') }],
  }
  const badResult = await materializeModel('bad', badModel, {
    dir: badDir,
    fetchImpl: async (url) => (String(url).includes('ms.example.com') ? okResp('HELLO') : okResp('hello')),
  })
  check('sha256 不符时拒绝该源并换下一个源', () => (
    badResult.ok === true && badResult.usedUrls.length === 1
      && badResult.usedUrls[0] === 'https://gh.example.com/x.bin'
      && readFileSync(path.join(badDir, 'x.bin'), 'utf8') === 'hello'
      ? true : JSON.stringify(badResult)))

  // 大小超过预期 → 拒绝并清理临时文件
  const sizeDir = path.join(tmpRoot, 'size')
  mkdirSync(sizeDir)
  const sizeModel = {
    name: 'size', to: () => sizeDir,
    files: [{ name: 'y.bin', urls: ['https://ms.example.com/y.bin'], official: [], size: 5, sha256: sha('hello') }],
  }
  const sizeResult = await materializeModel('size', sizeModel, {
    dir: sizeDir,
    fetchImpl: async () => okResp('hello!'),
  })
  check('大小超过预期时拒绝并清理临时文件', () => (
    sizeResult.ok === false && !existsSync(path.join(sizeDir, 'y.bin'))
      && globSync('*.part', { cwd: sizeDir }).length === 0
      && /大小/.test(JSON.stringify(sizeResult.errors))
      ? true : JSON.stringify(sizeResult)))

  // 全部源失败 → 错误摘要包含每个文件尝试过的源
  const failDir = path.join(tmpRoot, 'fail')
  mkdirSync(failDir)
  const failResult = await materializeModel('fake', fakeModel, {
    dir: failDir,
    fetchImpl: async () => new Response('bad', { status: 502 }),
  })
  check('全部源失败：错误摘要包含每个文件尝试过的源', () => {
    const summary = summarizeModelErrors(failResult.errors)
    return failResult.ok === false && failResult.errors.length === 1
      && failResult.errors[0].name === 'a.bin' && failResult.errors[0].tried.length === 1
      && /a\.bin/.test(summary) && /502/.test(summary) && summary.includes('https://ms.example.com/a.bin')
      ? true : JSON.stringify({ errors: failResult.errors, summary })
  })

  // SenseVoice：ModelScope 两文件失败 → 官方 tar 兜底解包
  const arcDir = path.join(tmpRoot, 'arc')
  mkdirSync(arcDir)
  const fakeTar = 'FAKE-TAR-CONTENT'
  const svSmall = {
    ...sv,
    to: () => arcDir,
    files: sv.files.map((f) => ({
      ...f,
      size: f.name === 'model.int8.onnx' ? 5 : 3,
      sha256: f.name === 'model.int8.onnx' ? sha('hello') : sha('abc'),
    })),
    archive: { ...sv.archive, sha256: sha(fakeTar), size: null },
  }
  const arcResult = await materializeModel('sensevoice', svSmall, {
    dir: arcDir,
    fetchImpl: async (url) => {
      if (String(url).includes('modelscope.cn')) return new Response('down', { status: 503 })
      if (String(url) === sv.archive.official[0]) return okResp(fakeTar)
      return new Response('nope', { status: 404 })
    },
    extractArchive: async (_tarPath, dir) => {
      writeFileSync(path.join(dir, 'model.int8.onnx'), 'hello')
      writeFileSync(path.join(dir, 'tokens.txt'), 'abc')
    },
  })
  check('SenseVoice：ModelScope 两文件失败 → 官方 tar 兜底解包', () => (
    arcResult.ok === true
      && arcResult.usedUrls.includes(sv.archive.official[0])
      && arcResult.files.length === 2
      && arcResult.files.every((f) => f.fromArchive === true)
      && readFileSync(path.join(arcDir, 'model.int8.onnx'), 'utf8') === 'hello'
      && globSync('*.part', { cwd: arcDir }).length === 0
      ? true : JSON.stringify(arcResult)))

  // pyannoteSeg：ModelScope 失败 → 官方 tar 解包 + 只搬出 model.onnx 并改名
  const pDir = path.join(tmpRoot, 'pyannote')
  mkdirSync(pDir)
  const pyModel = {
    ...DOWNLOADABLE_MODELS.pyannoteSeg,
    to: () => pDir,
    files: [{ ...DOWNLOADABLE_MODELS.pyannoteSeg.files[0], size: 5, sha256: sha('hello') }],
    archive: { ...DOWNLOADABLE_MODELS.pyannoteSeg.archive, sha256: sha(fakeTar), size: null },
  }
  const pyResult = await materializeModel('pyannoteSeg', pyModel, {
    dir: pDir,
    fetchImpl: async (url) => {
      if (String(url).includes('modelscope.cn')) return new Response('down', { status: 503 })
      if (String(url).endsWith('.tar.bz2')) return okResp(fakeTar)
      return new Response('nope', { status: 404 })
    },
    extractArchive: async (_tarPath, dir) => {
      mkdirSync(path.join(dir, 'sherpa-onnx-pyannote-segmentation-3-0'), { recursive: true })
      writeFileSync(path.join(dir, 'sherpa-onnx-pyannote-segmentation-3-0', 'model.onnx'), 'hello')
      writeFileSync(path.join(dir, 'sherpa-onnx-pyannote-segmentation-3-0', 'model.int8.onnx'), 'x')
    },
  })
  check('pyannoteSeg：ModelScope 失败 → 官方 tar 解包并改名（int8 与脚本不进 models/）', () => (
    pyResult.ok === true
      && readFileSync(path.join(pDir, 'pyannote-segmentation-3-0.onnx'), 'utf8') === 'hello'
      && readdirSync(pDir).sort().join(',') === 'pyannote-segmentation-3-0.onnx'
      ? true : JSON.stringify({ pyResult, files: readdirSync(pDir) })))

  // 已存在且校验通过 → 跳过下载（bundle 重复点击不重下）
  let fetchCount = 0
  const reuseResult = await materializeModel('fake', fakeModel, {
    dir: fakeDir,
    fetchImpl: async () => { fetchCount += 1; return new Response('x', { status: 500 }) },
  })
  check('已存在且通过校验的文件跳过下载', () => (
    reuseResult.ok === true && fetchCount === 0 && reuseResult.files.every((f) => f.reused === true)
      ? true : JSON.stringify({ fetchCount, reuseResult })))

  // XIYOUNG_MODEL_URL_SENSEVOICE 覆盖 → 只请求覆盖地址，不碰 ModelScope
  const ovDir = path.join(tmpRoot, 'override')
  mkdirSync(ovDir)
  const ovSeen = []
  const ovResult = await materializeModel('sensevoice', { ...svSmall, to: () => ovDir }, {
    dir: ovDir,
    fetchImpl: async (url) => {
      ovSeen.push(String(url))
      return String(url).startsWith('https://custom.example.com/')
        ? okResp(fakeTar)
        : new Response('no', { status: 404 })
    },
    extractArchive: async (_tarPath, dir) => {
      writeFileSync(path.join(dir, 'model.int8.onnx'), 'hello')
      writeFileSync(path.join(dir, 'tokens.txt'), 'abc')
    },
  })
  check('XIYOUNG_MODEL_URL_SENSEVOICE 覆盖时直接走整包，不再试 ModelScope 分文件', () => (
    ovResult.ok === true && ovSeen.length === 1 && ovSeen[0].startsWith('https://custom.example.com/')
      ? true : JSON.stringify({ ovSeen, ovResult })))

  rmSync(tmpRoot, { recursive: true, force: true })

  for (const key of Object.keys(savedOverrides)) {
    if (savedOverrides[key] === undefined) delete process.env['XIYOUNG_MODEL_URL_' + key]
    else process.env['XIYOUNG_MODEL_URL_' + key] = savedOverrides[key]
  }
  if (savedMirror === undefined) delete process.env.XIYOUNG_MODEL_MIRROR
  else process.env.XIYOUNG_MODEL_MIRROR = savedMirror
}

// ---------------------------------------------------------------------
// H2 SenseVoice 官方 tar 兜底（带顶层目录） + M10 tar 解包安全 / 整包大小上限
//
// 用 Node 直接造一个合法 tar.gz（不下载 163MB），再用真实 Python 解包。
// ---------------------------------------------------------------------
console.log('\n=== H2/M10 模型整包：SenseVoice 顶层目录兜底 + tar 安全校验 ===')
{
  const { materializeModel, extractTarArchive, archiveSizeLimit } = await import(
    pathToFileURL(path.join(ROOT, 'src/host/routes/health.js')).href)
  const { DOWNLOADABLE_MODELS } = await import(
    pathToFileURL(path.join(ROOT, 'src/modules/maintenance/download-models.js')).href)
  const { gzipSync } = await import('node:zlib')
  const { createHash } = await import('node:crypto')
  const { readdirSync } = await import('node:fs')
  const sha = (data) => createHash('sha256').update(data).digest('hex')

  const makeTarGz = (entries) => {
    const blocks = []
    for (const entry of entries) {
      const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), 'utf8')
      const header = Buffer.alloc(512)
      header.write(entry.name, 0, 100, 'utf8')
      header.write('0000644\0', 100, 8, 'ascii')
      header.write('0000000\0', 108, 8, 'ascii')
      header.write('0000000\0', 116, 8, 'ascii')
      header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
      header.write('00000000000\0', 136, 12, 'ascii')
      header.fill(0x20, 148, 156)
      header.write('0', 156, 1, 'ascii')
      header.write('ustar\0', 257, 6, 'ascii')
      header.write('00', 263, 2, 'ascii')
      let sum = 0
      for (let i = 0; i < 512; i += 1) sum += header[i]
      header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
      blocks.push(header)
      if (data.length) {
        blocks.push(data)
        const pad = (512 - (data.length % 512)) % 512
        if (pad) blocks.push(Buffer.alloc(pad))
      }
    }
    blocks.push(Buffer.alloc(1024))
    return gzipSync(Buffer.concat(blocks))
  }

  // 找一个真的能跑的 Python（Windows 上 PATH 里的 python 可能只是商店占位符）
  const pyCandidates = [
    process.env.XIYOUNG_PYTHON,
    path.join(osHomedir(), '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'),
    path.join(osHomedir(), '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'bin', 'python3'),
    'python3',
    'python',
  ].filter(Boolean)
  let realPython = null
  for (const candidate of pyCandidates) {
    const probe = spawnSync(candidate, ['-c', 'import tarfile'], { stdio: 'ignore', windowsHide: true })
    if (probe.status === 0) { realPython = candidate; break }
  }
  check('找到可用 Python 以跑真实 tar 解包测试', () => (realPython ? true : '没有可用 Python'))

  check('archive 大小上限：SenseVoice 163MB → 约 326MB（2 倍）', () => {
    const limit = archiveSizeLimit(DOWNLOADABLE_MODELS.sensevoice.archive)
    return limit === 163 * 1024 * 1024 * 2 ? true : 'limit=' + limit
  })

  if (realPython) {
    const root = mkdtempSync(path.join(tmpdir(), 'auris-oculi-tar-'))
    const sv = DOWNLOADABLE_MODELS.sensevoice

    // ---- H2：官方 tar 带顶层目录，解包后应递归找到并搬平到目标目录 ----
    const svDir = path.join(root, 'sensevoice')
    mkdirSync(svDir)
    const svTar = makeTarGz([
      { name: 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17/model.int8.onnx', data: 'hello' },
      { name: 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17/tokens.txt', data: 'abc' },
      { name: 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17/README.md', data: 'ignored' },
    ])
    const svSpec = {
      ...sv,
      to: () => svDir,
      files: sv.files.map((f) => ({
        ...f,
        size: f.name === 'model.int8.onnx' ? 5 : 3,
        sha256: sha(f.name === 'model.int8.onnx' ? 'hello' : 'abc'),
      })),
      archive: { ...sv.archive, sha256: sha(svTar), size: null },
    }
    const svResult = await materializeModel('sensevoice', svSpec, {
      dir: svDir,
      fetchImpl: async (url) => {
        if (String(url).includes('modelscope.cn')) return new Response('down', { status: 503 })
        if (String(url) === sv.archive.official[0]) return new Response(svTar, { status: 200 })
        return new Response('nope', { status: 404 })
      },
      extractArchive: (tarPath, dir) => extractTarArchive(tarPath, dir, svSpec.archive, realPython),
    })
    check('H2 SenseVoice 官方 tar 带顶层目录 → 解包后搬平成功', () => (
      svResult.ok === true
        && svResult.files.length === 2
        && svResult.files.every((f) => f.fromArchive === true)
        && readFileSync(path.join(svDir, 'model.int8.onnx'), 'utf8') === 'hello'
        && readFileSync(path.join(svDir, 'tokens.txt'), 'utf8') === 'abc'
        ? true : JSON.stringify({ svResult, files: readdirSync(svDir) })))
    check('H2 解包临时目录已清理，多余文件不落盘', () => (
      readdirSync(svDir).sort().join(',') === 'model.int8.onnx,tokens.txt'
        ? true : readdirSync(svDir).join(',')))

    // ---- M10：恶意 ../ 成员必须被拒绝，且不能写到目标目录外 ----
    const evilRoot = path.join(root, 'evil')
    const evilDir = path.join(evilRoot, 'out')
    mkdirSync(evilDir, { recursive: true })
    const evilTar = path.join(evilRoot, 'evil.tar.gz')
    writeFileSync(evilTar, makeTarGz([{ name: '../evil.txt', data: 'pwn' }]))
    let evilErr = ''
    try {
      await extractTarArchive(evilTar, evilDir, { sizeMB: 163 }, realPython)
    } catch (error) {
      evilErr = String(error && error.message ? error.message : error)
    }
    check('M10 恶意 ../ tar 成员被拒绝', () => (
      /不安全|逃逸/.test(evilErr) ? true : 'error=' + evilErr))
    check('M10 恶意成员没有写到目标目录外', () => (
      !existsSync(path.join(evilRoot, 'evil.txt')) && !existsSync(path.join(evilDir, 'evil.txt'))
        ? true : '逃逸文件被创建了'))

    // ---- M10：解包总大小超过上限也要拒绝 ----
    const bombDir = path.join(root, 'bomb')
    mkdirSync(bombDir)
    const bombTar = path.join(root, 'bomb.tar.gz')
    writeFileSync(bombTar, makeTarGz([{ name: 'a.txt', data: 'hello' }]))
    let bombErr = ''
    try {
      // 故意把上限设得极小（sizeMB ≈ 1 字节 → 解包上限 4 字节 < 5 字节成员）
      await extractTarArchive(bombTar, bombDir, { sizeMB: 0.000001 }, realPython)
    } catch (error) {
      bombErr = String(error && error.message ? error.message : error)
    }
    check('M10 tar 解包总量超限被拒绝', () => (
      /超过上限/.test(bombErr) ? true : 'error=' + bombErr))

    // ---- M10：整包下载超过大小上限（不落盘、不留 .part） ----
    const capDir = path.join(root, 'cap')
    mkdirSync(capDir)
    const capModel = {
      name: 'cap',
      to: () => capDir,
      files: [{ name: 'model.int8.onnx', urls: ['https://ms.example.com/model.int8.onnx'], official: [], size: 5, sha256: sha('hello') }],
      archive: {
        name: 'cap.tar.gz',
        urls: [],
        official: ['https://gh.example.com/cap.tar.gz'],
        size: null,
        sizeMB: 0.001, // 上限 ≈ 2097 字节
        sha256: null,
        after: 'tar',
      },
    }
    const capResult = await materializeModel('cap', capModel, {
      dir: capDir,
      fetchImpl: async (url) => {
        if (String(url).includes('modelscope.cn')) return new Response('no', { status: 503 })
        return new Response(Buffer.alloc(4096, 1), { status: 200 })
      },
    })
    check('M10 archive 下载超过大小上限被拒绝并清理临时文件', () => (
      capResult.ok === false
        && /超过上限/.test(JSON.stringify(capResult.errors))
        && globSync('*.part', { cwd: capDir }).length === 0
        && !existsSync(path.join(capDir, 'cap.tar.gz'))
        ? true : JSON.stringify(capResult)))

    // ---- pyannoteSeg 现有 moves 保持：真实 tar 解包 + 改名，不留下 int8 ----
    const pyDir = path.join(root, 'pyannote')
    mkdirSync(pyDir)
    const pyTar = makeTarGz([
      { name: 'sherpa-onnx-pyannote-segmentation-3-0/model.onnx', data: 'hello' },
      { name: 'sherpa-onnx-pyannote-segmentation-3-0/model.int8.onnx', data: 'x' },
    ])
    const pySpec = {
      ...DOWNLOADABLE_MODELS.pyannoteSeg,
      to: () => pyDir,
      files: [{ ...DOWNLOADABLE_MODELS.pyannoteSeg.files[0], size: 5, sha256: sha('hello') }],
      archive: { ...DOWNLOADABLE_MODELS.pyannoteSeg.archive, sha256: sha(pyTar), size: null },
    }
    const pyResult = await materializeModel('pyannoteSeg', pySpec, {
      dir: pyDir,
      fetchImpl: async (url) => {
        if (String(url).includes('modelscope.cn')) return new Response('down', { status: 503 })
        if (String(url).endsWith('.tar.bz2')) return new Response(pyTar, { status: 200 })
        return new Response('nope', { status: 404 })
      },
      extractArchive: (tarPath, dir) => extractTarArchive(tarPath, dir, pySpec.archive, realPython),
    })
    check('pyannoteSeg moves 保持：真实 tar 解包后只留改名文件', () => (
      pyResult.ok === true
        && readFileSync(path.join(pyDir, 'pyannote-segmentation-3-0.onnx'), 'utf8') === 'hello'
        && readdirSync(pyDir).sort().join(',') === 'pyannote-segmentation-3-0.onnx'
        ? true : JSON.stringify({ pyResult, files: readdirSync(pyDir) })))

    try { rmSync(root, { recursive: true, force: true }) } catch { /* 忽略 */ }
  }
}

console.log('\n=== B13 config.json 带 UTF-8 BOM 也能读 ===')
{
  const cfgPath = process.env.XIYOUNG_CONFIG
  const backup = existsSync(cfgPath) ? readFileSync(cfgPath, 'utf8') : null
  writeFileSync(cfgPath, '\uFEFF' + JSON.stringify({ video: { maxSheets: 17 } }), 'utf8')
  const r = await call('GET', '/auris-oculi/config')
  check('带 BOM 的 config.json 能读到用户设置（maxSheets=17）', () => (
    r.json && r.json.config && r.json.config.video && r.json.config.video.maxSheets === 17
      ? true : 'maxSheets=' + JSON.stringify(r.json && r.json.config && r.json.config.video && r.json.config.video.maxSheets)))
  check('带 BOM 不再记 configError', () => (
    r.json && r.json.configError === null ? true : 'configError=' + JSON.stringify(r.json && r.json.configError)))
  // 坏 JSON 仍要记录错误（不能把错误也一起吞了）
  writeFileSync(cfgPath, '{ broken', 'utf8')
  const bad = await call('GET', '/auris-oculi/config')
  check('坏 JSON 仍记录 configError', () => (
    bad.json && typeof bad.json.configError === 'string' && bad.json.configError.length > 0
      ? true : 'configError=' + JSON.stringify(bad.json && bad.json.configError)))
  if (backup === null) rmSync(cfgPath, { force: true })
  else writeFileSync(cfgPath, backup, 'utf8')
}

console.log('\n=== B8 dsh 只支持文字：doctor 的 dshModel / 视频逐帧观看 ===')
{
  const doctor = toolsSeen.find((d) => d.name === 'toolbox_doctor')
  const { collectHealth } = await import(pathToFileURL(path.join(ROOT, 'src/core/health.js')).href)
  const { resetConfigCache } = await import(pathToFileURL(path.join(ROOT, 'src/core/config.js')).href)
  const setProvider = async (provider) => {
    await call('POST', '/auris-oculi/config', { body: { patch: { model: { provider } } } })
    resetConfigCache()
  }
  check('toolbox_doctor 已注册（B8）', () => (doctor ? true : '没找到'))
  if (doctor) {
    const v = await doctor.execute({})
    const dsh = (v.dependencies || {}).dshModel || {}
    const h = await collectHealth()
    const providerNow = String(((await call('GET', '/auris-oculi/config')).json.config.model || {}).provider || '').toLowerCase()
    check('dshModel.ok 只在当前后端是 DSH 且能列出模型时为 true（M14）', () => {
      const want = Boolean(h.dshLlmAvailable && Array.isArray(h.dshModels) && h.dshModels.length > 0
        && providerNow === 'dsh')
      return dsh.ok === want ? true : 'ok=' + dsh.ok + ' 期望 ' + want + ' provider=' + providerNow
    })
    check('dshModel 不再把视频/画面列为能力', () => {
      const blocks = (dsh.blocks || []).map(String)
      if (blocks.some((b) => /视频|逐帧|画面|图片/.test(b))) {
        return 'blocks 仍声称视频/画面：' + JSON.stringify(blocks)
      }
      if (!/文字/.test(String(dsh.label || ''))) return 'label 没说明文字用途：' + String(dsh.label)
      return true
    })
    check('dshModel 的 fix 说明视频要改用 ollama/openai', () => {
      const fix = String(dsh.fix || '')
      if (!/ollama|openai/i.test(fix)) return 'fix 没说明视频该走哪条路：' + fix
      return true
    })

    // provider=dsh：视频逐帧观看必须不可用
    await setProvider('dsh')
    const vDsh = await doctor.execute({})
    check('provider=dsh 时「视频逐帧观看」不可用', () => (
      vDsh.features && vDsh.features['视频逐帧观看'] === false
        ? true : '实际 ' + JSON.stringify(vDsh.features && vDsh.features['视频逐帧观看'])))
    check('provider=dsh 时 suggestion 指向 ollama/openai', () => (
      /ollama|openai/i.test(String(vDsh.suggestion || ''))
        ? true : 'suggestion=' + JSON.stringify(vDsh.suggestion)))

    // provider=openai：配了 host/name 视为可用（前提 ffmpeg+ytdlp 都在）
    await setProvider('openai')
    const vOpenai = await doctor.execute({})
    const ocfg = ((await call('GET', '/auris-oculi/config')).json.config.model || {})
    check('provider=openai 时「视频逐帧观看」按 host/model 判断（本地文件不要求 yt-dlp）', () => {
      const want = Boolean(vOpenai.dependencies.ffmpeg.ok) && Boolean(ocfg.host && ocfg.name)
      return vOpenai.features['视频逐帧观看'] === want
        ? true : '实际 ' + JSON.stringify(vOpenai.features['视频逐帧观看']) + ' 期望 ' + want
    })
    check('provider=openai 时「视频链接观看」才要求 yt-dlp', () => {
      const want = Boolean(vOpenai.dependencies.ffmpeg.ok) && Boolean(vOpenai.dependencies.ytdlp.ok)
        && Boolean(ocfg.host && ocfg.name)
      return vOpenai.features['视频链接观看'] === want
        ? true : '实际 ' + JSON.stringify(vOpenai.features['视频链接观看']) + ' 期望 ' + want
    })

    // provider=ollama：仍按 ollamaOK
    await setProvider('ollama')
    const vOllama = await doctor.execute({})
    const hOllama = await collectHealth()
    check('provider=ollama 时「视频逐帧观看」按 ollamaOK（本地文件不要求 yt-dlp）', () => {
      const want = Boolean(vOllama.dependencies.ffmpeg.ok) && Boolean(vOllama.dependencies.ollama.ok)
      return vOllama.features['视频逐帧观看'] === want
        ? true : '实际 ' + JSON.stringify(vOllama.features['视频逐帧观看']) + ' 期望 ' + want
    })
    check('provider=ollama 时「视频链接观看」还要求 yt-dlp', () => {
      const want = Boolean(vOllama.dependencies.ffmpeg.ok) && Boolean(vOllama.dependencies.ytdlp.ok)
        && Boolean(vOllama.dependencies.ollama.ok)
      return vOllama.features['视频链接观看'] === want
        ? true : '实际 ' + JSON.stringify(vOllama.features['视频链接观看']) + ' 期望 ' + want
    })
    check('features：片段截取只要求 ffmpeg', () => (
      vOllama.features['片段截取'] === Boolean(vOllama.dependencies.ffmpeg.ok)
        ? true : JSON.stringify(vOllama.features)))
    check('features：韵律分析要求 ffmpeg+python+numpy/scipy/librosa/soundfile（M5）', () => {
      const pd = hOllama.pythonDeps || {}
      const depsOK = ['numpy', 'scipy', 'librosa', 'soundfile'].every((k) => Boolean(pd[k] && pd[k].ok))
      const want = Boolean(vOllama.dependencies.ffmpeg.ok) && Boolean(vOllama.dependencies.python.ok) && depsOK
      return vOllama.features['韵律分析'] === want
        ? true : '实际 ' + JSON.stringify(vOllama.features['韵律分析']) + ' 期望 ' + want
        + ' deps=' + JSON.stringify(Object.fromEntries(['numpy', 'scipy', 'librosa', 'soundfile'].map((k) => [k, Boolean(pd[k] && pd[k].ok)])))
    })
    check('features：声纹比对接受 CAM++ 或 resemblyzer（M5）', () => {
      const want = Boolean(vOllama.dependencies.python.ok)
        && (Boolean(hOllama.speakerModelAvailable) || Boolean(hOllama.modelFiles && hOllama.modelFiles.campplus))
      return vOllama.features['声纹比对'] === want
        ? true : '实际 ' + JSON.stringify(vOllama.features['声纹比对']) + ' 期望 ' + want
    })
    await setProvider('ollama')
  }
}

console.log('\n=== B11 toolbox_job：按任务取消 ===')
{
  const { jobs, finalize, waitForJob } = await import(pathToFileURL(path.join(ROOT, 'src/core/jobs.js')).href)
  const { prosodies, finishProsody, waitForProsody } = await import(pathToFileURL(path.join(ROOT, 'src/modules/prosody/jobs.js')).href)
  const { diarizeJobs, finishDiarize, waitForDiarize } = await import(pathToFileURL(path.join(ROOT, 'src/modules/speakers/jobs.js')).href)
  const { analyzeJobs, checkAnalyzeDone, waitForAnalyze } = await import(pathToFileURL(path.join(ROOT, 'src/modules/toolbox/analyze.js')).href)
  const { clips, finishClip, waitForClip } = await import(pathToFileURL(path.join(ROOT, 'src/modules/media-clip/jobs.js')).href)
  const jobTool = toolsSeen.find((d) => d.name === 'toolbox_job')
  check('toolbox_job 已注册（B11）', () => (jobTool ? true : '没找到'))
  check('toolbox_job 参数声明了 cancel 和 kill', () => {
    const props = (jobTool && jobTool.parameters && jobTool.parameters.properties) || {}
    return props.cancel && props.cancel.type === 'boolean' && props.kill && props.kill.type === 'boolean'
      ? true : JSON.stringify(Object.keys(props))
  })
  check('toolbox_job 输出 schema 声明了 cancelled', () => {
    const props = (jobTool && jobTool.output && jobTool.output.schema && jobTool.output.schema.properties) || {}
    return props.cancelled && props.cancelled.type === 'boolean' ? true : JSON.stringify(Object.keys(props))
  })

  // 注入用的假任务（不启动任何真实子进程/模型）
  const makeDir = (root, id) => {
    const dir = path.join(HOME, root, id)
    mkdirSync(dir, { recursive: true })
    return dir
  }
  const makeCounter = () => ({ kills: 0, streamEnds: 0 })
  const makeChild = (counter) => ({ kill() { counter.kills += 1 } })
  const makeLogStream = (counter) => ({ ended: false, end() { counter.streamEnds += 1; this.ended = true } })
  const baseJob = (id, outDir, extra) => Object.assign({
    id,
    outDir,
    status: 'running',
    stage: '运行中',
    createdAt: Date.now(),
    endedAt: null,
    error: null,
    log: [],
    child: null,
    logStream: null,
    finalized: false,
  }, extra || {})
  const cleanup = { jobs: [], prosodies: [], diarizeJobs: [], analyzeJobs: [], clips: [] }

  // 1) video：job.child 被杀、状态钉成 cancelled、waitForJob 立即返回
  {
    const id = 'test-cancel-video'
    const counter = makeCounter()
    const job = baseJob(id, makeDir('runs', id), {
      child: makeChild(counter),
      logStream: makeLogStream(counter),
    })
    jobs.set(id, job)
    cleanup.jobs.push(id)
    const r = await jobTool.execute({ id, cancel: true })
    check('video：cancel 返回 ok/status=cancelled/cancelled=true', () => (
      r.ok === true && r.kind === 'video' && r.id === id && r.status === 'cancelled' && r.cancelled === true
        ? true : JSON.stringify(r)))
    check('video：child.kill 被调用一次', () => (counter.kills === 1 ? true : 'kills=' + counter.kills))
    check('video：job 状态被钉成 cancelled', () => (
      job.status === 'cancelled' && job.cancelled === true && job.stage === '已取消'
        && job.error === '用户取消' && job.finalized === true && typeof job.endedAt === 'number'
        ? true : JSON.stringify({ status: job.status, cancelled: job.cancelled, stage: job.stage, error: job.error })))
    check('video：logStream 已结束', () => (counter.streamEnds === 1 ? true : 'end=' + counter.streamEnds))
    const t0 = Date.now()
    const waited = await waitForJob(job, 60000)
    const elapsed = Date.now() - t0
    check('video：waitForJob 对 cancelled 立即返回', () => (
      waited === job && waited.status === 'cancelled' && elapsed < 500
        ? true : 'elapsed=' + elapsed + 'ms status=' + waited.status))
    finalize(job, 0)
    check('video：取消后 finalize 不改回 done/error', () => (
      job.status === 'cancelled' && job.error === '用户取消' ? true : job.status + '/' + job.error))
  }

  // 2) prosody：kill 别名 + waitForProsody 立即返回 + finishProsody 不改状态
  {
    const id = 'test-cancel-prosody'
    const counter = makeCounter()
    const job = baseJob(id, makeDir('prosody', id), {
      kind: 'prosody',
      source: 'x.wav',
      child: makeChild(counter),
      logStream: makeLogStream(counter),
    })
    prosodies.set(id, job)
    cleanup.prosodies.push(id)
    const r = await jobTool.execute({ id, kill: true })
    check('prosody：kill 别名也能取消', () => (
      r.ok === true && r.cancelled === true && r.status === 'cancelled' && r.kind === 'prosody'
        ? true : JSON.stringify(r)))
    check('prosody：child.kill 被调用一次', () => (counter.kills === 1 ? true : 'kills=' + counter.kills))
    const t0 = Date.now()
    const waited = await waitForProsody(job, 60000)
    const elapsed = Date.now() - t0
    check('prosody：waitForProsody 对 cancelled 立即返回', () => (
      waited.status === 'cancelled' && elapsed < 500 ? true : 'elapsed=' + elapsed + 'ms'))
    finishProsody(job, 0)
    check('prosody：取消后 finishProsody 不改回 done/error', () => (
      job.status === 'cancelled' ? true : String(job.status)))
  }

  // 3) diarize
  {
    const id = 'test-cancel-diarize'
    const counter = makeCounter()
    const job = baseJob(id, makeDir('diarize', id), {
      kind: 'diarize',
      source: 'x.wav',
      child: makeChild(counter),
      logStream: makeLogStream(counter),
    })
    diarizeJobs.set(id, job)
    cleanup.diarizeJobs.push(id)
    const r = await jobTool.execute({ id, cancel: true })
    check('diarize：cancel 成功且 child.kill 被调用', () => (
      r.ok === true && r.cancelled === true && r.kind === 'diarize' && counter.kills === 1
        ? true : JSON.stringify(r) + ' kills=' + counter.kills))
    const t0 = Date.now()
    const waited = await waitForDiarize(job, 60000)
    const elapsed = Date.now() - t0
    check('diarize：waitForDiarize 对 cancelled 立即返回', () => (
      waited.status === 'cancelled' && elapsed < 500 ? true : 'elapsed=' + elapsed + 'ms'))
    finishDiarize(job, 0)
    check('diarize：取消后 finishDiarize 不改回 done/error/unverified', () => (
      job.status === 'cancelled' ? true : String(job.status)))
  }

  // 4) analyze：children 数组里的子进程全部被杀
  {
    const id = 'test-cancel-analyze'
    const counter = makeCounter()
    const job = baseJob(id, makeDir('analyze', id), {
      kind: 'analyze',
      source: 'x.mp4',
      children: [makeChild(counter), makeChild(counter)],
      logStream: makeLogStream(counter),
      audioDone: false,
      videoDone: false,
    })
    analyzeJobs.set(id, job)
    cleanup.analyzeJobs.push(id)
    const r = await jobTool.execute({ id, cancel: true })
    check('analyze：children 全部被杀（2 个）', () => (counter.kills === 2 ? true : 'kills=' + counter.kills))
    check('analyze：cancel 返回 cancelled', () => (
      r.ok === true && r.cancelled === true && r.kind === 'analyze' && r.status === 'cancelled'
        ? true : JSON.stringify(r)))
    const t0 = Date.now()
    const waited = await waitForAnalyze(job, 60000)
    const elapsed = Date.now() - t0
    check('analyze：waitForAnalyze 对 cancelled 立即返回', () => (
      waited.status === 'cancelled' && elapsed < 500 ? true : 'elapsed=' + elapsed + 'ms'))
    checkAnalyzeDone(job)
    check('analyze：取消后 checkAnalyzeDone 不改回 done/error', () => (
      job.status === 'cancelled' ? true : String(job.status)))
  }

  // 5) clip
  {
    const id = 'test-cancel-clip'
    const counter = makeCounter()
    const job = baseJob(id, makeDir('clips', id), {
      kind: 'clip',
      source: 'x.mp4',
      child: makeChild(counter),
      logStream: makeLogStream(counter),
    })
    clips.set(id, job)
    cleanup.clips.push(id)
    const r = await jobTool.execute({ id, cancel: true })
    check('clip：cancel 成功且 child.kill 被调用', () => (
      r.ok === true && r.cancelled === true && r.kind === 'clip' && counter.kills === 1
        ? true : JSON.stringify(r) + ' kills=' + counter.kills))
    const t0 = Date.now()
    const waited = await waitForClip(job, 60000)
    const elapsed = Date.now() - t0
    check('clip：waitForClip 对 cancelled 立即返回', () => (
      waited.status === 'cancelled' && elapsed < 500 ? true : 'elapsed=' + elapsed + 'ms'))
    finishClip(job)
    check('clip：取消后 finishClip 不改回 done/error', () => (
      job.status === 'cancelled' ? true : String(job.status)))
  }

  // 6) 已结束的任务：返回 ok:false + 明确错误，状态不变
  {
    const id = 'test-cancel-done'
    const job = baseJob(id, makeDir('runs', id), {
      status: 'done',
      stage: '已完成',
      finalized: true,
    })
    jobs.set(id, job)
    cleanup.jobs.push(id)
    const r = await jobTool.execute({ id, cancel: true })
    check('已结束任务：取消返回 ok:false + 明确错误', () => (
      r.ok === false && r.cancelled === false && /已结束|无法取消/.test(String(r.error))
        ? true : JSON.stringify(r)))
    check('已结束任务：状态保持 done', () => (job.status === 'done' ? true : String(job.status)))
  }

  // 7) 磁盘上的历史任务：不可取消
  {
    const id = 'test-cancel-disk'
    const dir = makeDir('runs', id)
    writeFileSync(path.join(dir, 'job.json'), JSON.stringify({ id, status: 'done' }), 'utf8')
    const r = await jobTool.execute({ id, cancel: true })
    check('磁盘历史任务：取消返回 ok:false + 明确错误', () => (
      r.ok === false && r.cancelled === false && /磁盘|历史|无法取消/.test(String(r.error))
        ? true : JSON.stringify(r)))
  }

  // 8) 取消后再查：status=cancelled、cancelled=true
  {
    const q = await jobTool.execute({ id: 'test-cancel-video' })
    check('取消后查询返回 status=cancelled', () => (
      q.ok === false && q.status === 'cancelled' && q.cancelled === true
        ? true : JSON.stringify({ ok: q.ok, status: q.status, cancelled: q.cancelled })))
  }

  // 9) render 显示「已取消」
  {
    const rendered = jobTool.output.render({}, { cancelled: true, kind: 'video', id: 'x', note: null })
    check('render 对 cancelled 显示「已取消」', () => (
      rendered && rendered[0] && /已取消/.test(String(rendered[0].text))
        ? true : JSON.stringify(rendered)))
  }

  // 清理注入的假任务（避免影响后续/其它断言）
  for (const id of cleanup.jobs) jobs.delete(id)
  for (const id of cleanup.prosodies) prosodies.delete(id)
  for (const id of cleanup.diarizeJobs) diarizeJobs.delete(id)
  for (const id of cleanup.analyzeJobs) analyzeJobs.delete(id)
  for (const id of cleanup.clips) clips.delete(id)
  try { rmSync(path.join(HOME, 'runs', 'test-cancel-disk'), { recursive: true, force: true }) } catch { /* 忽略 */ }
}

// ---------------------------------------------------------------------------
// 2026-12-30 审查修复回归（M1/M2/M3/M4/M6/M7/M9/M10/M12/M13/M14）
// ---------------------------------------------------------------------------
console.log('\n=== M1 HTTP 取消统一走 cancelJob ===')
{
  const { jobs, finalize } = await import(pathToFileURL(path.join(ROOT, 'src/core/jobs.js')).href)
  const { prosodies, finishProsody } = await import(pathToFileURL(path.join(ROOT, 'src/modules/prosody/jobs.js')).href)
  const { clips, finishClip } = await import(pathToFileURL(path.join(ROOT, 'src/modules/media-clip/jobs.js')).href)
  const makeDir = (root, id) => {
    const dir = path.join(HOME, root, id)
    mkdirSync(dir, { recursive: true })
    return dir
  }
  const counter = () => ({ kills: 0, ends: 0 })
  const makeChild = (c) => ({ kill() { c.kills += 1 } })
  const makeStream = (c) => ({ end() { c.ends += 1 } })
  const base = (id, outDir, extra) => Object.assign({
    id, outDir, status: 'running', stage: '运行中', createdAt: Date.now(), endedAt: null,
    error: null, log: [], child: null, logStream: null, finalized: false,
  }, extra || {})
  const cases = [
    { kind: 'video', route: '/auris-oculi/cancel', map: jobs, root: 'runs', meta: 'job.json' },
    { kind: 'prosody', route: '/auris-oculi/prosody-cancel', map: prosodies, root: 'prosody', meta: 'job.json' },
    { kind: 'clip', route: '/auris-oculi/clip-cancel', map: clips, root: 'clips', meta: 'clip.json' },
  ]
  for (const c of cases) {
    const id = 'test-m1-' + c.kind
    const cnt = counter()
    const job = base(id, makeDir(c.root, id), {
      kind: c.kind, source: 'x.wav', child: makeChild(cnt), logStream: makeStream(cnt),
    })
    c.map.set(id, job)
    const r = await call('POST', c.route, { body: { id } })
    check('M1 ' + c.kind + '：HTTP 取消返回 200 + ok/cancelled/status', () => (
      r.status === 200 && r.json && r.json.ok === true && r.json.cancelled === true && r.json.status === 'cancelled'
        ? true : r.status + ' ' + JSON.stringify(r.json)))
    check('M1 ' + c.kind + '：状态钉成 cancelled/已取消/finalized，子进程与日志流已收', () => (
      job.status === 'cancelled' && job.cancelled === true && job.stage === '已取消'
        && job.finalized === true && job.error === '用户取消' && cnt.kills === 1 && cnt.ends === 1
        ? true : JSON.stringify({ status: job.status, stage: job.stage, cancelled: job.cancelled, finalized: job.finalized, error: job.error, kills: cnt.kills, ends: cnt.ends })))
    check('M1 ' + c.kind + '：meta 写回 cancelled', () => {
      let meta = null
      try { meta = JSON.parse(readFileSync(path.join(job.outDir, c.meta), 'utf8')) } catch { meta = null }
      return meta && meta.status === 'cancelled' ? true : JSON.stringify(meta)
    })
    check('M1 ' + c.kind + '：取消后 finish/finalize 不改回 done/error', () => {
      if (c.kind === 'video') finalize(job, 0)
      else if (c.kind === 'prosody') finishProsody(job, 0)
      else finishClip(job)
      return job.status === 'cancelled' && job.stage === '已取消' ? true : job.status + '/' + job.stage
    })
    const again = await call('POST', c.route, { body: { id } })
    check('M1 ' + c.kind + '：再次取消返回 400 且状态不变', () => (
      again.status === 400 && job.status === 'cancelled' ? true : again.status + '/' + job.status))
    c.map.delete(id)
    rmSync(job.outDir, { recursive: true, force: true })
  }
}

console.log('\n=== M2 重启后 cancelled 状态保留 ===')
{
  const { jobs, loadHistory } = await import(pathToFileURL(path.join(ROOT, 'src/core/jobs.js')).href)
  const { prosodies, loadProsodies } = await import(pathToFileURL(path.join(ROOT, 'src/modules/prosody/jobs.js')).href)
  const { clips, loadClips } = await import(pathToFileURL(path.join(ROOT, 'src/modules/media-clip/jobs.js')).href)
  const { analyzeJobs, loadAnalyzes } = await import(pathToFileURL(path.join(ROOT, 'src/modules/toolbox/analyze.js')).href)
  const { diarizeJobs, loadDiarizes } = await import(pathToFileURL(path.join(ROOT, 'src/modules/speakers/jobs.js')).href)
  const mk = (root, id, files) => {
    const dir = path.join(HOME, root, id)
    mkdirSync(dir, { recursive: true })
    for (const [name, content] of Object.entries(files || {})) {
      const full = path.join(dir, name)
      mkdirSync(path.dirname(full), { recursive: true })
      writeFileSync(full, typeof content === 'string' ? content : JSON.stringify(content), 'utf8')
    }
    return dir
  }
  const cleanups = []

  {
    const id = 'test-m2-prosody'
    const dir = mk('prosody', id, {
      'job.json': { id, source: 'a.wav', status: 'cancelled', error: '用户取消', createdAt: 1 },
      'prosody.json': { summary: { duration: 1 } },
    })
    loadProsodies()
    const job = prosodies.get(id)
    check('M2 prosody：有产物但 meta=cancelled 仍是 cancelled/已取消', () => (
      job && job.status === 'cancelled' && job.stage === '已取消' && job.error === '用户取消'
        ? true : JSON.stringify(job && { status: job.status, stage: job.stage, error: job.error })))
    cleanups.push(() => { prosodies.delete(id); rmSync(dir, { recursive: true, force: true }) })
  }
  {
    const id = 'test-m2-clip'
    const dir = mk('clips', id, {
      'clip.json': { id, source: 'a.mp4', status: 'cancelled', error: '用户取消' },
      'out.mp4': 'x',
    })
    loadClips()
    const job = clips.get(id)
    check('M2 clip：有成品但 meta=cancelled 仍是 cancelled/已取消', () => (
      job && job.status === 'cancelled' && job.stage === '已取消'
        ? true : JSON.stringify(job && { status: job.status, stage: job.stage })))
    cleanups.push(() => { clips.delete(id); rmSync(dir, { recursive: true, force: true }) })
  }
  {
    const id = 'test-m2-analyze'
    const dir = mk('analyze', id, {
      'job.json': { id, source: 'a.mp4', status: 'cancelled', error: '用户取消' },
      'audio/prosody.json': { summary: { duration: 1 } },
    })
    loadAnalyzes()
    const job = analyzeJobs.get(id)
    check('M2 analyze：取消前已有音频产物也不能标 done', () => (
      job && job.status === 'cancelled' && job.stage === '已取消'
        ? true : JSON.stringify(job && { status: job.status, stage: job.stage })))
    cleanups.push(() => { analyzeJobs.delete(id); rmSync(dir, { recursive: true, force: true }) })
  }
  {
    const id = 'test-m2-video'
    const dir = mk('runs', id, {
      'job.json': { id, url: 'x', status: 'cancelled', error: '用户取消' },
      'report.md': '# r',
    })
    loadHistory()
    const job = jobs.get(id)
    check('M2 video：有 report.md 但 meta=cancelled 仍是 cancelled/已取消', () => (
      job && job.status === 'cancelled' && job.stage === '已取消'
        ? true : JSON.stringify(job && { status: job.status, stage: job.stage })))
    cleanups.push(() => { jobs.delete(id); rmSync(dir, { recursive: true, force: true }) })
  }
  {
    const id = 'test-m2-diarize'
    const dir = mk('diarize', id, {
      'job.json': { id, source: 'a.wav', status: 'cancelled', error: '用户取消' },
      'diarization.json': { speakerCount: 2 },
    })
    loadDiarizes()
    const job = diarizeJobs.get(id)
    check('M2 diarize：有产物但 meta=cancelled 仍是 cancelled/已取消', () => (
      job && job.status === 'cancelled' && job.stage === '已取消'
        ? true : JSON.stringify(job && { status: job.status, stage: job.stage })))
    cleanups.push(() => { diarizeJobs.delete(id); rmSync(dir, { recursive: true, force: true }) })
  }
  for (const fn of cleanups) fn()
}

console.log('\n=== M3 图片分析重启后按 image/image.json 判 done ===')
{
  const { analyzeJobs, loadAnalyzes } = await import(pathToFileURL(path.join(ROOT, 'src/modules/toolbox/analyze.js')).href)
  const id = 'test-m3-image'
  const dir = path.join(HOME, 'analyze', id)
  mkdirSync(path.join(dir, 'image'), { recursive: true })
  writeFileSync(path.join(dir, 'job.json'), JSON.stringify({ id, source: 'a.png' }), 'utf8')
  writeFileSync(path.join(dir, 'image', 'image.json'), JSON.stringify({ ok: true, description: 'x' }), 'utf8')
  loadAnalyzes()
  const job = analyzeJobs.get(id)
  check('M3 图片任务重启后 loadAnalyzes 判 done', () => (
    job && job.status === 'done' && job.stage === '已完成'
      ? true : JSON.stringify(job && { status: job.status, stage: job.stage })))
  analyzeJobs.delete(id)
  rmSync(dir, { recursive: true, force: true })
}

console.log('\n=== M4 diarize 历史恢复 ===')
{
  const { diarizeJobs, loadDiarizes } = await import(pathToFileURL(path.join(ROOT, 'src/modules/speakers/jobs.js')).href)
  const id = 'test-m4-diarize'
  const dir = path.join(HOME, 'diarize', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'job.json'), JSON.stringify({ id, source: 'a.wav', status: 'done', createdAt: 123 }), 'utf8')
  writeFileSync(path.join(dir, 'diarization.json'), JSON.stringify({
    speakerCount: 2, resultStatus: { version: 'diarize-v1', reason: 'raw_candidate' },
  }), 'utf8')
  writeFileSync(path.join(dir, 'job.log'), 'line1\nline2\n', 'utf8')
  loadDiarizes()
  const job = diarizeJobs.get(id)
  check('M4 loadDiarizes 恢复历史（done + speakerCount + log）', () => (
    job && job.status === 'done' && job.stage === '已完成' && job.speakerCount === 2
      && job.log.length === 2 && job.source === 'a.wav'
      ? true : JSON.stringify(job && { status: job.status, stage: job.stage, speakerCount: job.speakerCount, log: job.log, source: job.source })))
  const list = await call('GET', '/auris-oculi/diarizes')
  check('M4 GET /diarizes 重启后能列出历史', () => (
    list.status === 200 && Array.isArray(list.json.diarizes) && list.json.diarizes.some((d) => d.id === id)
      ? true : JSON.stringify(((list.json && list.json.diarizes) || []).map((d) => d.id))))
  diarizeJobs.delete(id)
  rmSync(dir, { recursive: true, force: true })
}

console.log('\n=== M6 /_selfcheck 校验来源/Content-Type 与 maxTokens 上限 ===')
{
  const handler = routes.get('/auris-oculi/_selfcheck')
  const rawCall = async (headers, body) => {
    const res = makeRes()
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]
    const req = {
      method: 'POST',
      url: 'http://127.0.0.1/auris-oculi/_selfcheck',
      headers,
      on(event, cb) {
        if (event === 'data') chunks.forEach(cb)
        if (event === 'end') cb()
        return req
      },
      destroy() {},
    }
    await handler(req, res)
    let json = null
    try { json = JSON.parse(res.body) } catch { /* 非 JSON */ }
    return { status: res.statusCode, json }
  }
  const badOrigin = await rawCall({ origin: 'http://evil.example', 'content-type': 'application/json' }, {})
  check('M6 非法 origin 返回 403', () => (badOrigin.status === 403 ? true : badOrigin.status))
  const badType = await rawCall({ origin: 'http://127.0.0.1:52403', 'content-type': 'text/plain' }, {})
  check('M6 非 JSON Content-Type 返回 415', () => (badType.status === 415 ? true : badType.status))

  // 用假的 DSH llm 捕获实际传入的 maxTokens（不真调模型）
  const { setDshLlm, _dshModelsCache } = await import(pathToFileURL(path.join(ROOT, 'src/core/models.js')).href)
  const seen = []
  setDshLlm({
    stream(options) {
      seen.push(options.maxTokens)
      return (async function* () { yield { type: 'finish', reason: { kind: 'done' } } })()
    },
    async listProviders() { return [] },
    async listModels() { return [] },
    async resolveModelInfo() { return {} },
  })
  const capped = await rawCall({ origin: 'http://127.0.0.1:52403', 'content-type': 'application/json' }, { prompt: 'x', maxTokens: 999999 })
  check('M6 maxTokens 被夹到上限 8000（3 次调用都 ≤ 8000）', () => (
    capped.status === 200 && capped.json && capped.json.ok === true && capped.json.maxTokens === 8000
      && seen.length === 3 && seen.every((n) => n <= 8000)
      ? true : JSON.stringify({ status: capped.status, json: capped.json && { ok: capped.json.ok, maxTokens: capped.json.maxTokens, error: capped.json.error }, seen })))
  setDshLlm(null)
  _dshModelsCache.value = null
  _dshModelsCache.at = 0
}

console.log('\n=== M7 /clip 并发守卫 ===')
{
  const { clips } = await import(pathToFileURL(path.join(ROOT, 'src/modules/media-clip/jobs.js')).href)
  const id = 'test-m7-running-clip'
  const dir = path.join(HOME, 'clips', id)
  mkdirSync(dir, { recursive: true })
  const running = {
    id, outDir: dir, status: 'running', stage: '截取', createdAt: Date.now(),
    log: [], child: null, logStream: null, finalized: false,
  }
  clips.set(id, running)
  const beforeKeys = new Set(clips.keys())
  const r = await call('POST', '/auris-oculi/clip', { body: { source: LABELS, start: 0, duration: 1 } })
  check('M7 已有截取在跑时 /clip 返回 409 + clipId', () => (
    r.status === 409 && r.json && r.json.clipId === id ? true : r.status + ' ' + JSON.stringify(r.json)))
  check('M7 409 时没有再启动新任务（clips 里没有新增条目）', () => {
    const added = [...clips.keys()].filter((k) => !beforeKeys.has(k))
    return added.length === 0 ? true : '新增了 ' + added.join(',')
  })
  clips.delete(id)
  rmSync(dir, { recursive: true, force: true })
}

console.log('\n=== M9 toolbox_analyze.prompt 传进 startAnalyze ===')
{
  check('M9 execute 把 args.prompt 传给 startAnalyze', () => (
    /prompt:\s*args && args\.prompt/.test(HOST_SRC) ? true : '没找到 prompt 传递'))
  const analyzeTool = toolsSeen.find((d) => d.name === 'toolbox_analyze')
  check('M9 toolbox_analyze 声明了 prompt 参数', () => (
    analyzeTool && analyzeTool.parameters && analyzeTool.parameters.properties && analyzeTool.parameters.properties.prompt
      ? true : '缺 prompt'))
}

console.log('\n=== M10 cache-clean maxAgeDays 对 clips 默认保留成品 ===')
{
  const mkOldClip = (id) => {
    const dir = path.join(HOME, 'clips', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, 'clip.json'), JSON.stringify({ id, status: 'done' }), 'utf8')
    writeFileSync(path.join(dir, 'out.mp4'), Buffer.alloc(64))
    writeFileSync(path.join(dir, 'source.mp4'), Buffer.alloc(128))
    const old = new Date(Date.now() - 10 * 86400000)
    utimesSync(dir, old, old)
    return dir
  }
  const keepDir = mkOldClip('test-m10-keep')
  await call('POST', '/auris-oculi/cache-clean', { body: { kind: 'clips', maxAgeDays: 7 } })
  check('M10 maxAgeDays 清理 clips 时默认保留成品 mp4', () => (
    existsSync(path.join(keepDir, 'out.mp4')) ? true : '成品被删了'))
  check('M10 maxAgeDays 仍清掉 clips 的中间产物 source.mp4', () => (
    !existsSync(path.join(keepDir, 'source.mp4')) ? true : 'source.mp4 还在'))
  const dropDir = mkOldClip('test-m10-drop')
  const r2 = await call('POST', '/auris-oculi/cache-clean', { body: { kind: 'clips', maxAgeDays: 7, includeOutputs: true } })
  check('M10 includeOutputs=true 时 maxAgeDays 才删整个 clips 目录', () => (
    !existsSync(dropDir) && r2.json.removedJobs === 1
      ? true : JSON.stringify({ exists: existsSync(dropDir), removedJobs: r2.json && r2.json.removedJobs })))
  rmSync(keepDir, { recursive: true, force: true })
}

console.log('\n=== M13 labels.json 带 UTF-8 BOM 可读、损坏仍拒绝 ===')
{
  const archived = readFileSync(LABELS, 'utf8')
  writeFileSync(LABELS, '\uFEFF' + '[{"id":"bom-1","label":"催","note":"x"}]', 'utf8')
  const get = await call('GET', '/auris-oculi/labels')
  check('M13 带 BOM 的 labels.json 能读出（count=1）', () => (
    get.status === 200 && get.json && get.json.count === 1 && get.json.labels[0].id === 'bom-1'
      ? true : get.status + ' ' + JSON.stringify(get.json && { count: get.json.count, error: get.json.error })))
  const post = await call('POST', '/auris-oculi/labels', { body: { note: 'BOM 后新增' } })
  check('M13 带 BOM 时 POST 新增成功且写入 2 条', () => {
    const list = JSON.parse(readFileSync(LABELS, 'utf8'))
    return post.status === 200 && Array.isArray(list) && list.length === 2
      ? true : post.status + ' ' + JSON.stringify(list).slice(0, 100)
  })
  writeFileSync(LABELS, '\uFEFF' + '[{"id":"broken"', 'utf8')
  const bad = await call('POST', '/auris-oculi/labels', { body: { note: '坏文件' } })
  check('M13 带 BOM 的损坏 labels.json 仍拒绝写入（400）', () => (
    bad.status === 400 && readFileSync(LABELS, 'utf8') === '\uFEFF' + '[{"id":"broken"'
      ? true : bad.status + ' ' + JSON.stringify(bad.json).slice(0, 120)))
  writeFileSync(LABELS, archived, 'utf8')
}

console.log('\n=== M12 job id 路径穿越校验 ===')
{
  const { findJobAnyKind } = await import(pathToFileURL(path.join(ROOT, 'src/modules/toolbox/job-kinds.js')).href)
  const { jobs } = await import(pathToFileURL(path.join(ROOT, 'src/core/jobs.js')).href)
  // 在任务根目录之外造一个带 job.json 的目录，看能不能被 ../ 读到
  const outside = path.join(SANDBOX, 'evil-job')
  mkdirSync(outside, { recursive: true })
  writeFileSync(path.join(outside, 'job.json'), JSON.stringify({ id: 'evil', status: 'done' }), 'utf8')
  check('M12 ../ 形状的 id 被拒绝', () => (findJobAnyKind('../evil-job') === null ? true : '竟然找到了'))
  check('M12 绝对路径 id 被拒绝', () => (findJobAnyKind(outside) === null ? true : '竟然找到了'))
  check('M12 含斜杠的 id 被拒绝', () => (findJobAnyKind('a/b') === null ? true : '竟然找到了'))
  const id = 'test-m12-valid'
  const job = { id, outDir: path.join(HOME, 'runs', id), status: 'running', log: [] }
  jobs.set(id, job)
  const found = findJobAnyKind(id)
  check('M12 正常形状的 id 仍能查到', () => (found && found.job === job ? true : JSON.stringify(found && found.kind)))
  jobs.delete(id)
  rmSync(outside, { recursive: true, force: true })
}

console.log('\n=== M14 doctor dshModel 只在 provider=dsh 时算可用 ===')
{
  const { setDshLlm, _dshModelsCache } = await import(pathToFileURL(path.join(ROOT, 'src/core/models.js')).href)
  const { resetConfigCache } = await import(pathToFileURL(path.join(ROOT, 'src/core/config.js')).href)
  const doctor = toolsSeen.find((d) => d.name === 'toolbox_doctor')
  setDshLlm({
    stream() { return (async function* () {})() },
    async listProviders() { return [{ id: 'p1' }] },
    async listModels() { return [{ id: 'm1', name: 'm1' }] },
    async resolveModelInfo() { return { inputModalities: ['text'] } },
  })
  _dshModelsCache.value = null
  _dshModelsCache.at = 0
  await call('POST', '/auris-oculi/config', { body: { patch: { model: { provider: 'ollama' } } } })
  resetConfigCache()
  const vOllama = await doctor.execute({})
  check('M14 DSH 服务可用但 provider=ollama 时 dshModel.ok=false', () => (
    vOllama.dependencies.dshModel.ok === false ? true : 'ok=' + vOllama.dependencies.dshModel.ok))
  await call('POST', '/auris-oculi/config', { body: { patch: { model: { provider: 'dsh' } } } })
  resetConfigCache()
  const vDsh = await doctor.execute({})
  check('M14 provider=dsh 且模型列表非空时 dshModel.ok=true', () => (
    vDsh.dependencies.dshModel.ok === true ? true : 'ok=' + vDsh.dependencies.dshModel.ok))
  await call('POST', '/auris-oculi/config', { body: { patch: { model: { provider: 'ollama' } } } })
  resetConfigCache()
  setDshLlm(null)
  _dshModelsCache.value = null
  _dshModelsCache.at = 0
}

console.log('\n=== M14 预下载失败收尾 ===')
{
  const src = readFileSync(path.join(ROOT, 'src/modules/toolbox/analyze.js'), 'utf8')
  const idx = src.indexOf('下载失败，两条流水线都无法继续')
  const seg = idx >= 0 ? src.slice(idx, idx + 800) : ''
  check('M14 预下载失败分支结束 logStream 并置 finalized', () => (
    /job\.finalized\s*=\s*true/.test(seg) && /logStream\.end\(\)/.test(seg) && /writeAnalyzeMeta\(job\)/.test(seg)
      ? true : '收尾不完整'))
}

console.log('\n=== M11 进程树清理 ===')
{
  const src = readFileSync(path.join(ROOT, 'src/modules/toolbox/job-kinds.js'), 'utf8')
  check('M11 取消任务时 Windows 用 taskkill /T 杀整棵进程树', () => (
    /taskkill/.test(src) && /'\/T'/.test(src) && /'\/F'/.test(src) ? true : '没有进程树清理'))
}

console.log('\n=== M8 diarize 人数来源：startDiarize 传 --count-source ===')
{
  const { resolveDiarizeCount } = await import(pathToFileURL(path.join(ROOT, 'src/modules/speakers/jobs.js')).href)
  const empty = { speakers: 0, min: 0, max: 0 }
  const cases = [
    ['调用方显式人数 → call', { speakers: 3 }, { speakers: 2, min: 0, max: 0 }, { value: 3, source: 'call' }],
    ['只有配置人数 → config', {}, { speakers: 2, min: 0, max: 0 }, { value: 2, source: 'config' }],
    ['配置范围 → config_hint', {}, { speakers: 0, min: 1, max: 3 }, { value: null, source: 'config_hint', min: 1, max: 3 }],
    ['调用方范围 → config_hint', { minSpeakers: 2 }, empty, { value: null, source: 'config_hint', min: 2, max: null }],
    ['都没给 → auto', {}, empty, { value: null, source: 'auto', min: null, max: null }],
    ['非正整数调用人数不算 call', { speakers: 0 }, { speakers: 2, min: 0, max: 0 }, { value: 2, source: 'config' }],
  ]
  for (const [name, options, configured, want] of cases) {
    check('M8 ' + name, () => {
      const got = resolveDiarizeCount(options, configured)
      if (got.value !== want.value || got.source !== want.source) return JSON.stringify(got)
      if ((got.min ?? null) !== (want.min ?? null) || (got.max ?? null) !== (want.max ?? null)) return JSON.stringify(got)
      return true
    })
  }
  const jobsSrc = readFileSync(path.join(ROOT, 'src/modules/speakers/jobs.js'), 'utf8')
  const startAt = jobsSrc.indexOf('function startDiarize(')
  const startBlock = startAt >= 0 ? jobsSrc.slice(startAt, jobsSrc.indexOf('\nfunction finishDiarize(', startAt)) : ''
  check('M8 startDiarize 保留 --speakers 并新增 --count-source', () => (
    /args\.push\('--speakers', String\(count\.value\)\)/.test(startBlock)
      && /args\.push\('--count-source', count\.source\)/.test(startBlock)
      ? true : 'startDiarize 没有同时传 --speakers 与 --count-source'))
  check('M8 startDiarize 用 resolveDiarizeCount 判定来源', () => (
    /resolveDiarizeCount\(options,\s*\{/.test(startBlock) ? true : '没有复用 resolveDiarizeCount'))
  check('M8 job.speakerConstraint.countSource 与来源一致', () => (
    /countSource:\s*count\.source/.test(startBlock) ? true : 'speakerConstraint 没记录来源'))
}

console.log('\n=== 数据目录命名迁移（0.40.0：xiyoungtools → auris-oculi）===')
{
  // paths.js 在 import 时读 DSH_HOME，所以迁移测试用子进程 + 独立 DSH_HOME 跑真实代码。
  const migrateUrl = pathToFileURL(path.join(ROOT, 'src/core/migrate.js')).href
  const runMigrate = (dshHome) => {
    const code = [
      'const { migrateLegacyHome, fixLegacyPathsInRecords } = await import(' + JSON.stringify(migrateUrl) + ')',
      'migrateLegacyHome()',
      'fixLegacyPathsInRecords()',
    ].join('\n')
    return spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      env: { ...process.env, DSH_HOME: dshHome },
      encoding: 'utf8',
    })
  }
  const makeHome = (prefix) => mkdtempSync(path.join(tmpdir(), prefix))

  // 1) 旧 xiyoungtools 存在、新目录不存在 → 整体迁移，labels 不丢，记录路径被修正
  {
    const base = makeHome('auris-oculi-migrate1-')
    const oldDir = path.join(base, 'xiyoungtools')
    mkdirSync(path.join(oldDir, 'labels'), { recursive: true })
    mkdirSync(path.join(oldDir, 'clips', 'c1'), { recursive: true })
    const labelsRaw = '[{"id":"keep-me","label":"催"}]'
    writeFileSync(path.join(oldDir, 'labels', 'labels.json'), labelsRaw, 'utf8')
    writeFileSync(path.join(oldDir, 'clips', 'c1', 'clip.json'),
      JSON.stringify({ id: 'c1', source: path.join(oldDir, 'clips', 'c1', 'out.mp4') }), 'utf8')
    const res = runMigrate(base)
    const newDir = path.join(base, 'auris-oculi')
    check('旧 xiyoungtools → 新 auris-oculi 迁移成功', () => (
      res.status === 0 && existsSync(newDir) && !existsSync(oldDir)
        ? true : `status=${res.status} new=${existsSync(newDir)} old=${existsSync(oldDir)} ${res.stderr || ''}`))
    check('迁移保留 labels.json 且内容不变', () => {
      const p = path.join(newDir, 'labels', 'labels.json')
      if (!existsSync(p)) return 'labels.json 丢了'
      return readFileSync(p, 'utf8') === labelsRaw ? true : 'labels 内容变了'
    })
    check('迁移后记录里的旧路径前缀改成 auris-oculi', () => {
      const p = path.join(newDir, 'clips', 'c1', 'clip.json')
      if (!existsSync(p)) return 'clip.json 丢了'
      const rec = JSON.parse(readFileSync(p, 'utf8'))
      return rec.source === path.join(newDir, 'clips', 'c1', 'out.mp4') ? true : 'source=' + rec.source
    })
    check('迁移日志写明 migrated', () => (
      String(res.stdout || '').includes('migrated data from') ? true : 'stdout=' + res.stdout))
  }

  // 2) 新旧目录同时存在 → 不迁移、不删旧数据，只 warn
  {
    const base = makeHome('auris-oculi-migrate2-')
    const oldDir = path.join(base, 'xiyoungtools')
    const newDir = path.join(base, 'auris-oculi')
    mkdirSync(path.join(oldDir, 'labels'), { recursive: true })
    mkdirSync(path.join(newDir, 'labels'), { recursive: true })
    writeFileSync(path.join(oldDir, 'labels', 'labels.json'), '[{"id":"old"}]', 'utf8')
    writeFileSync(path.join(newDir, 'labels', 'labels.json'), '[{"id":"new"}]', 'utf8')
    const res = runMigrate(base)
    check('新旧目录都存在时保留两者（不删旧数据）', () => (
      existsSync(oldDir) && existsSync(newDir)
        && readFileSync(path.join(oldDir, 'labels', 'labels.json'), 'utf8') === '[{"id":"old"}]'
        && readFileSync(path.join(newDir, 'labels', 'labels.json'), 'utf8') === '[{"id":"new"}]'
        ? true : '旧目录或旧数据被动了'))
    check('新旧目录都存在时给出警告且不报告迁移', () => (
      String(res.stderr || '').includes('already exists')
        && String(res.stderr || '').includes('kept untouched')
        && !String(res.stdout || '').includes('migrated data from')
        ? true : `stdout=${res.stdout} stderr=${res.stderr}`))
  }

  // 3) 更老的 xiyoung-toolbox → 新目录，记录里的旧前缀同样修正
  {
    const base = makeHome('auris-oculi-migrate3-')
    const oldDir = path.join(base, 'xiyoung-toolbox')
    mkdirSync(path.join(oldDir, 'labels'), { recursive: true })
    mkdirSync(path.join(oldDir, 'clips', 'c2'), { recursive: true })
    writeFileSync(path.join(oldDir, 'labels', 'labels.json'), '[{"id":"older"}]', 'utf8')
    writeFileSync(path.join(oldDir, 'clips', 'c2', 'clip.json'),
      JSON.stringify({ id: 'c2', source: path.join(oldDir, 'clips', 'c2', 'out.mp4') }), 'utf8')
    const res = runMigrate(base)
    const newDir = path.join(base, 'auris-oculi')
    check('更老的 xiyoung-toolbox → 新 auris-oculi 迁移成功', () => (
      res.status === 0 && existsSync(newDir) && !existsSync(oldDir)
        ? true : `status=${res.status} ${res.stderr || ''}`))
    check('xiyoung-toolbox 记录里的旧路径前缀也被修正', () => {
      const rec = JSON.parse(readFileSync(path.join(newDir, 'clips', 'c2', 'clip.json'), 'utf8'))
      return rec.source === path.join(newDir, 'clips', 'c2', 'out.mp4') ? true : 'source=' + rec.source
    })
  }

  // 4) 两个旧目录都在、新目录不在 → 优先迁 xiyoungtools，另一个留着
  {
    const base = makeHome('auris-oculi-migrate4-')
    mkdirSync(path.join(base, 'xiyoungtools', 'labels'), { recursive: true })
    mkdirSync(path.join(base, 'xiyoung-toolbox', 'labels'), { recursive: true })
    writeFileSync(path.join(base, 'xiyoungtools', 'labels', 'labels.json'), '[{"id":"from-xiyoungtools"}]', 'utf8')
    writeFileSync(path.join(base, 'xiyoung-toolbox', 'labels', 'labels.json'), '[{"id":"from-older"}]', 'utf8')
    runMigrate(base)
    check('两个旧目录都在时优先迁移 xiyoungtools', () => (
      existsSync(path.join(base, 'auris-oculi', 'labels', 'labels.json'))
        && readFileSync(path.join(base, 'auris-oculi', 'labels', 'labels.json'), 'utf8').includes('from-xiyoungtools')
        && existsSync(path.join(base, 'xiyoung-toolbox', 'labels', 'labels.json'))
        ? true : '迁移优先级或保留旧目录不对'))
  }
}

// 收拾临时目录
try { rmSync(SANDBOX, { recursive: true, force: true }) } catch { /* 忽略 */ }

console.log('')
if (failures === 0) {
  console.log('全部通过')
  process.exit(0)
}
console.log(failures + ' 项失败')
process.exit(1)

#!/usr/bin/env node
/**
 * scripts/e2e-diagnostic.mjs
 *
 * task-5：Bilibili 端到端功能诊断（重构后 @ eabec0b）。
 *
 * 做什么：
 *   - 在隔离的临时 DSH_HOME / XIYOUNG_* 目录里，直接 import 插件的实际工具定义
 *     （src/host/tools.js 的 TOOL_IMPLEMENTATIONS）并 execute()，不是静态单测。
 *   - 用一段 Bilibili 公开音频（yt-dlp 下载 + ffmpeg 截 30 秒）跑通
 *     toolbox_doctor / media_clip（本地 + B 站 URL）/ prosody_analyze
 *     （brief / full / soundMap）/ toolbox_analyze(only:audio, soundMap) /
 *     speaker_compare / speaker_diarize(pyannote, speakers:2) /
 *     toolbox_job（running + done + list）/ toolbox_cache_clean。
 *   - 0.40 P1/P2 补充：
 *     · p1_prosody_sound_event_query_tone / p1_toolbox_analyze_sound_event_query_tone
 *       —— ffmpeg 合成 2 秒 880Hz/16k/单声道 WAV，用 soundEventQuery 过滤声音事件，
 *       分别验证 prosody_analyze 与 toolbox_analyze(only:audio) 的
 *       soundEvents/soundEventsTotal/soundEventsTruncated/soundEventQuery。
 *     · p2_speaker_diarize_aligned_qa
 *       —— speaker_diarize(pyannote, speakers:2, aligned:<tmp>/aligned-qa.json)：
 *       resultStatus 仍为 needs_review，qaPairs/qaConflicts/clusterHints 非空，
 *       渲染含同簇问答结构冲突/候选组结构提示，且不出现身份确认措辞。
 *   - 跑 client 构建检查脚本；用 mock ctx 调 apply() 捕获路由并实际请求
 *     health / config，并触发 effect 清理回调。
 *
 * 不做什么：不修改用户真实 ~/.dsh；不修改生产代码；不提交。
 *
 * 用法（需要先准备临时素材，见 README 段或 --help）：
 *   node scripts/e2e-diagnostic.mjs
 *
 * 环境变量（都有默认值）：
 *   AURIS_E2E_TMP      临时根目录，默认 <cwd>/.auris-e2e-tmp
 *                      （DSH 沙箱下 python/ffmpeg 子进程只能写会话工作区，写系统 TEMP 会 Permission denied）
 *   AURIS_E2E_PYTHON   venv python，默认见 DEFAULT_PYTHON
 *   AURIS_E2E_FFMPEG   ffmpeg，默认见 DEFAULT_FFMPEG
 *   AURIS_E2E_YTDLP    yt-dlp，默认见 DEFAULT_YTDLP
 *   AURIS_E2E_SENSEVOICE_DIR  SenseVoice 模型目录（只读复用）
 *   AURIS_E2E_BVID     测试用 BV 号，默认 BV1Lc411n7vk
 *
 * 模型：speaker_diarize(pyannote) 需要插件 models/ 下有
 *   pyannote-segmentation-3-0.onnx 和 3dspeaker-eres2net-en.onnx
 * （gitignore 的 models/*.onnx；本次诊断从 handover 的 plugin/models 临时复制，测完删除）。
 * 缺模型时该步骤记为 skip，不会让整个脚本失败。
 *
 * 素材目录（<tmp>/media）需存在 seg_a.mp3 / seg_b.mp3 / seg_c.mp3：
 *   yt-dlp -f 'bestaudio[ext=m4a]/bestaudio' -o src.%(ext)s https://www.bilibili.com/video/BV1Lc411n7vk
 *   ffmpeg -ss 0   -i src.m4a -t 30 -vn -c:a libmp3lame -b:a 128k seg_a.mp3
 *   ffmpeg -ss 60  -i src.m4a -t 30 -vn -c:a libmp3lame -b:a 128k seg_b.mp3
 *   ffmpeg -ss 120 -i src.m4a -t 30 -vn -c:a libmp3lame -b:a 128k seg_c.mp3
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import os from 'node:os'
import path from 'node:path'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const REPORT_PATH = path.join(ROOT, 'scripts', 'e2e-diagnostic-report.json')
// 默认放在「当前工作目录」下的 .auris-e2e-tmp，而不是 os.tmpdir()：
// 某些 DSH 沙箱只允许子进程（python/ffmpeg）写会话工作区，写系统 TEMP 会 WinError 5。
// 用 AURIS_E2E_TMP 可以改到别处（该目录必须对 python 子进程可写）。
const TMP_ROOT = process.env.AURIS_E2E_TMP || path.join(process.cwd(), '.auris-e2e-tmp')
const MEDIA_DIR = path.join(TMP_ROOT, 'media')
const HOME_DIR = path.join(TMP_ROOT, 'dsh-home')
const OUT_ROOT = path.join(TMP_ROOT, 'out')

const DEFAULT_PYTHON = 'E:\\Young\\Documents\\deepseek-harness\\default-workspace\\Auris-Oculi-Handover-20261228\\.venv\\Scripts\\python.exe'
const DEFAULT_FFMPEG = 'C:\\Users\\Young\\.local\\bin\\ffmpeg.exe'
const DEFAULT_YTDLP = 'C:\\Users\\Young\\.dsh\\plugins-data\\xiyoung-tools\\bin\\yt-dlp.exe'
const DEFAULT_SENSEVOICE = 'C:\\Users\\Young\\.dsh\\speech-to-text\\sensevoice\\models\\sensevoice-onnx'

const PYTHON = process.env.AURIS_E2E_PYTHON || DEFAULT_PYTHON
const FFMPEG = process.env.AURIS_E2E_FFMPEG || DEFAULT_FFMPEG
const YTDLP = process.env.AURIS_E2E_YTDLP || DEFAULT_YTDLP
const SENSEVOICE_DIR = process.env.AURIS_E2E_SENSEVOICE_DIR || DEFAULT_SENSEVOICE
const BVID = process.env.AURIS_E2E_BVID || 'BV1Lc411n7vk'
const BILI_URL = 'https://www.bilibili.com/video/' + BVID

const SEG_A = path.join(MEDIA_DIR, 'seg_a.mp3')
const SEG_B = path.join(MEDIA_DIR, 'seg_b.mp3')
const SEG_C = path.join(MEDIA_DIR, 'seg_c.mp3')
// P1：ffmpeg 合成的 2 秒 880Hz 纯音（16k 单声道 WAV），每次运行覆盖重建。
const TONE_WAV = path.join(MEDIA_DIR, 'tone_880.wav')
// P2：实验性逐行对齐 JSON（同簇疑问句→肯定回答），只用于加结构冲突候选。
const ALIGNED_JSON = path.join(TMP_ROOT, 'aligned-qa.json')

// ---------------------------------------------------------------------------
// 1) 隔离环境：必须在 import 插件模块之前设置（paths.js 在模块加载时读 env）
// ---------------------------------------------------------------------------
mkdirSync(HOME_DIR, { recursive: true })
mkdirSync(MEDIA_DIR, { recursive: true })
mkdirSync(OUT_ROOT, { recursive: true })

process.env.DSH_HOME = HOME_DIR
process.env.XIYOUNG_CONFIG = path.join(TMP_ROOT, 'config.json')
process.env.XIYOUNG_WORK_ROOT = path.join(OUT_ROOT, 'runs')
process.env.XIYOUNG_CLIP_ROOT = path.join(OUT_ROOT, 'clips')
process.env.XIYOUNG_PROSODY_ROOT = path.join(OUT_ROOT, 'prosody')
process.env.XIYOUNG_ANALYZE_ROOT = path.join(OUT_ROOT, 'analyze')
process.env.XIYOUNG_DIARIZE_ROOT = path.join(OUT_ROOT, 'diarize')
process.env.XIYOUNG_LABEL_ROOT = path.join(OUT_ROOT, 'labels')
process.env.XIYOUNG_ANCHOR_ROOT = path.join(OUT_ROOT, 'anchors')
process.env.XIYOUNG_VIDEO_CACHE_DIR = path.join(OUT_ROOT, 'cache-video')
process.env.XIYOUNG_PROSODY_CACHE_DIR = path.join(OUT_ROOT, 'cache-prosody')
process.env.XIYOUNG_PYTHON = PYTHON
process.env.XIYOUNG_FFMPEG = FFMPEG
process.env.XIYOUNG_YTDLP = YTDLP
process.env.XIYOUNG_SENSEVOICE_DIR = SENSEVOICE_DIR
// runtime.js 用 PATH 找 ffmpeg/ffprobe/yt-dlp
process.env.PATH = [path.dirname(FFMPEG), path.dirname(YTDLP), process.env.PATH || ''].join(path.delimiter)
for (const key of ['XIYOUNG_PUNCTUATION_DIR']) delete process.env[key]
// 代理：Python / yt-dlp 的 urllib 在 Windows 上会回退读取注册表里的系统代理
// （HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings\ProxyServer）。
// 如果那台代理没在监听（代理客户端没开），下载会直接 WinError 10061，而 curl/node 直连明明可用。
// 因此：调用方没有显式设代理环境变量时强制直连；显式设了 HTTP(S)_PROXY 则保持原样。
// 注意插件 src/core/runtime.js pythonEnv() 的子进程环境白名单里没有 NO_PROXY（只透传
// PYTHONPATH 等），所以不能只设 process.env.NO_PROXY：还得用 PYTHONPATH 注入一个
// sitecustomize.py 给所有 Python 子进程（含 pip 启动器 yt-dlp.exe）设 NO_PROXY。
const HAS_PROXY_ENV = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy']
  .some((key) => Boolean(process.env[key]))
let PROXY_SHIM_DIR = null
if (!HAS_PROXY_ENV) {
  process.env.NO_PROXY = '*'
  process.env.no_proxy = '*'
  PROXY_SHIM_DIR = path.join(TMP_ROOT, 'pyshim-proxy')
  mkdirSync(PROXY_SHIM_DIR, { recursive: true })
  writeFileSync(path.join(PROXY_SHIM_DIR, 'sitecustomize.py'), [
    '# 由 scripts/e2e-diagnostic.mjs 生成：系统注册表代理不可达时让 Python / yt-dlp 走直连。',
    'import os',
    "os.environ.setdefault('NO_PROXY', '*')",
    "os.environ.setdefault('no_proxy', '*')",
    '',
  ].join('\n'), 'utf8')
  const prevPyPath = process.env.PYTHONPATH
  process.env.PYTHONPATH = PROXY_SHIM_DIR + (prevPyPath ? path.delimiter + prevPyPath : '')
}

// 临时配置：不读用户真实 config.json；speaker.backend=auto 用于验证自动选择
const CONFIG = {
  preset: null,
  model: { provider: 'ollama', host: 'http://127.0.0.1:11434', name: 'qwen3.5:4b', numCtx: 8192, numPredict: 600, timeoutSec: 600, maxConcurrency: 1 },
  audio: { transcribeBackend: 'auto', vadBackend: 'auto', postprocess: true },
  speaker: { backend: 'auto', diarizeBackend: 'pyannote' },
  video: { density: 'budget', framesPerSheet: 4, maxSheets: 12, concurrency: 1, sheetWidth: 1000, frameWidth: 1000 },
}
writeFileSync(process.env.XIYOUNG_CONFIG, JSON.stringify(CONFIG, null, 2), 'utf8')

// ---------------------------------------------------------------------------
// 2) 报告与步骤框架
// ---------------------------------------------------------------------------
const report = {
  meta: {
    task: 'task-5 Bilibili 端到端功能诊断',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    repo: ROOT,
    baseline: process.env.AURIS_E2E_BASELINE || null,
    gitHead: null,
    node: process.version,
    platform: process.platform,
    tmpRoot: TMP_ROOT,
    bilibili: { bvid: BVID, url: BILI_URL },
    env: {
      DSH_HOME: process.env.DSH_HOME,
      XIYOUNG_CONFIG: process.env.XIYOUNG_CONFIG,
      XIYOUNG_PYTHON: PYTHON,
      XIYOUNG_FFMPEG: FFMPEG,
      XIYOUNG_YTDLP: YTDLP,
      XIYOUNG_SENSEVOICE_DIR: SENSEVOICE_DIR,
      XIYOUNG_ANCHOR_ROOT: process.env.XIYOUNG_ANCHOR_ROOT,
      XIYOUNG_LABEL_ROOT: process.env.XIYOUNG_LABEL_ROOT,
      NO_PROXY: process.env.NO_PROXY || null,
      PYTHONPATH: process.env.PYTHONPATH || null,
    },
    proxyBypass: { hasProxyEnv: HAS_PROXY_ENV, forcedNoProxy: !HAS_PROXY_ENV, pythonShimDir: PROXY_SHIM_DIR },
    media: { segA: SEG_A, segB: SEG_B, segC: SEG_C },
  },
  steps: [],
  findings: [],
  notes: [],
  summary: null,
}

function flush() {
  try {
    writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), 'utf8')
  } catch (error) {
    process.stderr.write('[e2e] 写报告失败: ' + error + '\n')
  }
}

function clipText(value, max = 1500) {
  if (value === null || value === undefined) return value
  const s = String(value)
  return s.length > max ? s.slice(0, max) + ' …[+' + (s.length - max) + ' chars]' : s
}

function tail(text, max = 1500) {
  const s = String(text || '')
  return s.length > max ? '…[+' + (s.length - max) + ' chars] ' + s.slice(-max) : s
}

function renderCheck(tool, args, value) {
  try {
    const blocks = tool.output && typeof tool.output.render === 'function' ? tool.output.render(args, value) : null
    const text = Array.isArray(blocks) ? blocks.map((b) => (b && b.text) || '').join('\n') : String(blocks)
    return { ok: true, chars: text.length, head: clipText(text, 400) }
  } catch (error) {
    return { ok: false, error: String(error && error.stack ? error.stack : error).slice(0, 1200) }
  }
}

// 与 renderCheck 同一条渲染链路，但返回完整文本（用于逐字断言渲染里的措辞）。
function renderFullText(tool, args, value) {
  const blocks = tool.output && typeof tool.output.render === 'function' ? tool.output.render(args, value) : null
  return Array.isArray(blocks) ? blocks.map((b) => (b && b.text) || '').join('\n') : String(blocks)
}

function assert(cond, message) {
  if (!cond) throw new Error('ASSERT: ' + message)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function step(name, fn) {
  const started = Date.now()
  process.stderr.write('[e2e] >>> ' + name + '\n')
  try {
    const value = await fn()
    const status = value && value.__status ? value.__status : 'pass'
    const detail = value && value.__status ? { ...value } : value
    if (detail && typeof detail === 'object') delete detail.__status
    const rec = { name, status, ms: Date.now() - started, detail }
    report.steps.push(rec)
    flush()
    process.stderr.write('[e2e] <<< ' + name + ' ' + status + ' (' + rec.ms + ' ms)\n')
    return value
  } catch (error) {
    const rec = {
      name,
      status: 'fail',
      ms: Date.now() - started,
      error: String(error && error.stack ? error.stack : error).slice(0, 4000),
    }
    report.steps.push(rec)
    flush()
    process.stderr.write('[e2e] <<< ' + name + ' FAIL: ' + rec.error.split('\n')[0] + '\n')
    return null
  }
}

function findStep(name) {
  return report.steps.find((s) => s.name === name) || null
}

// ---------------------------------------------------------------------------
// 3) 启动前检查
// ---------------------------------------------------------------------------
for (const [label, file] of [['seg_a.mp3', SEG_A], ['seg_b.mp3', SEG_B], ['seg_c.mp3', SEG_C]]) {
  if (!existsSync(file)) {
    console.error('[e2e] 缺少测试素材 ' + file + '（见脚本头部说明）')
    process.exit(2)
  }
}
if (!existsSync(PYTHON)) {
  console.error('[e2e] 找不到 Python: ' + PYTHON)
  process.exit(2)
}
const gitHead = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' })
report.meta.gitHead = String(gitHead.stdout || '').trim() || null
const gitStatus = spawnSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' })
report.meta.gitDirty = String(gitStatus.stdout || '').trim().split(/\r?\n/).filter(Boolean).slice(0, 20)

// ---------------------------------------------------------------------------
// 4) 导入真实工具定义
// ---------------------------------------------------------------------------
const toolsModule = await import(pathToFileURL(path.join(ROOT, 'src', 'host', 'tools.js')).href)
const T = toolsModule.TOOL_IMPLEMENTATIONS
const toolNames = Object.keys(T)
report.meta.toolNames = toolNames

// ---------------------------------------------------------------------------
// 5) 各步骤
// ---------------------------------------------------------------------------

await step('toolbox_doctor', async () => {
  const v = await T.toolbox_doctor.execute({})
  const dep = {}
  for (const [k, d] of Object.entries(v.dependencies || {})) dep[k] = { ok: d.ok, optional: Boolean(d.optional), value: clipText(d.value, 200) }
  return {
    ok: v.ok,
    dependencies: dep,
    features: v.features,
    disk: v.disk,
    diskTotalMB: v.diskTotalMB,
    suggestion: v.suggestion,
    paths: v.paths,
    render: renderCheck(T.toolbox_doctor, {}, v),
    __check: assert(v.ok === true, 'doctor ok') || assert(v.dependencies.ffmpeg.ok, 'ffmpeg missing')
      || assert(v.dependencies.python.ok, 'python missing') || assert(v.dependencies.librosa.ok, 'librosa missing')
      || assert(v.dependencies.ytdlp.ok, 'ytdlp missing') || assert(v.dependencies.resemblyzer.ok, 'resemblyzer missing'),
  }
})

await step('client_build_check', async () => {
  const r = spawnSync(process.execPath, ['scripts/build-client.mjs', '--check'], { cwd: ROOT, encoding: 'utf8', timeout: 120000 })
  return {
    exitCode: r.status,
    signal: r.signal || null,
    stdout: tail(r.stdout, 1200),
    stderr: tail(r.stderr, 1200),
    __check: assert(r.status === 0, 'build-client --check exit ' + r.status),
  }
})

await step('client_test_build', async () => {
  const r = spawnSync(process.execPath, ['scripts/test-client-build.mjs'], { cwd: ROOT, encoding: 'utf8', timeout: 180000 })
  return {
    exitCode: r.status,
    signal: r.signal || null,
    stdout: tail(r.stdout, 2000),
    stderr: tail(r.stderr, 1500),
    __check: assert(r.status === 0, 'test-client-build exit ' + r.status),
  }
})

await step('apply_mock_ctx_routes', async () => {
  const host = await import(pathToFileURL(path.join(ROOT, 'src', 'host', 'index.js')).href)
  const { ROUTES, CANONICAL_ROUTE_PREFIX, LEGACY_ROUTE_PREFIX } = await import(pathToFileURL(path.join(ROOT, 'src', 'contracts', 'routes.js')).href)
  const routes = new Map()
  const registeredTools = []
  const effects = []
  const logs = []
  const realLog = console.log
  const realWarn = console.warn
  const realErr = console.error
  console.log = (...a) => logs.push('log: ' + a.map(String).join(' '))
  console.warn = (...a) => logs.push('warn: ' + a.map(String).join(' '))
  console.error = (...a) => logs.push('error: ' + a.map(String).join(' '))
  try {
    const ctx = {
      get(name) {
        if (name === 'webServer') {
          return {
            register({ path: routePath, handler }) {
              routes.set(routePath, handler)
              return () => routes.delete(routePath)
            },
          }
        }
        if (name === 'tools') {
          return {
            register(def) {
              registeredTools.push(def && def.name)
              return () => {}
            },
          }
        }
        return undefined
      },
      effect(fn, label) {
        effects.push({ fn, label })
      },
    }
    host.apply(ctx)
  } finally {
    console.log = realLog
    console.warn = realWarn
    console.error = realErr
  }

  const mockRes = () => ({
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers || null },
    end(body) { this.body = body ? String(body) : '' },
  })

  // GET /auris-oculi/health
  const healthRes = mockRes()
  await routes.get(ROUTES.health)({ method: 'GET', headers: {} }, healthRes)
  const health = JSON.parse(healthRes.body || '{}')

  // GET /auris-oculi/config
  const configRes = mockRes()
  await routes.get(ROUTES.config)({ method: 'GET', headers: {} }, configRes)
  const cfg = JSON.parse(configRes.body || '{}')

  // POST /auris-oculi/config —— 非法字段应 400（不写盘）
  const badReq = Readable.from([Buffer.from(JSON.stringify({ patch: { audio: { notAField: 1 } } }))])
  badReq.method = 'POST'
  badReq.headers = { 'content-type': 'application/json', origin: 'http://127.0.0.1:1' }
  const badRes = mockRes()
  await routes.get(ROUTES.config)(badReq, badRes)

  // 先把注册结果记下来：触发 effect 时，路由的 disposer 会把 routes 里的条目删掉。
  const routeCount = routes.size
  const missingRoutes = Object.keys(ROUTES).filter((k) => !routes.has(ROUTES[k]))
  const expectedRouteCount = Object.keys(ROUTES).length * 2
  const missingLegacyRoutes = Object.keys(ROUTES)
    .map((k) => LEGACY_ROUTE_PREFIX + ROUTES[k].slice(CANONICAL_ROUTE_PREFIX.length))
    .filter((p) => !routes.has(p))
  const toolsAtRegister = registeredTools.slice()

  // 触发所有 effect：每个 fn() 返回 disposer（或无返回值），再调用 disposer。
  const effectResults = []
  for (const e of effects) {
    try {
      const dispose = e.fn()
      if (typeof dispose === 'function') dispose()
      effectResults.push({ label: e.label, ok: true })
    } catch (error) {
      effectResults.push({ label: e.label, ok: false, error: String(error && error.message ? error.message : error).slice(0, 300) })
    }
  }
  const effectFailures = effectResults.filter((e) => !e.ok)

  return {
    routeCount,
    expectedRouteCount,
    missingRoutes,
    missingLegacyRoutes,
    routesAfterDispose: routes.size,
    registeredTools: toolsAtRegister,
    health: {
      status: healthRes.status,
      ok: health.ok,
      python: health.python,
      pythonExists: health.pythonExists,
      ffmpegExists: health.ffmpegExists,
      ytdlpExists: health.ytdlpExists,
      speakerModelAvailable: health.speakerModelAvailable,
      modelFiles: health.modelFiles ? {
        sensevoice: health.modelFiles.sensevoice,
        punctuation: health.modelFiles.punctuation,
        pyannoteSeg: health.modelFiles.pyannoteSeg,
        pyannoteEmb: health.modelFiles.pyannoteEmb,
        campplus: health.modelFiles.campplus,
      } : null,
      pythonDeps: Object.fromEntries(Object.entries(health.pythonDeps || {}).map(([k, v]) => [k, Boolean(v && v.ok)])),
      ollamaOK: health.ollamaOK,
      models: health.models,
      dshHome: health.dshHome,
      toolboxHome: health.toolboxHome,
    },
    config: {
      status: configRes.status,
      configPath: cfg.configPath,
      configExists: cfg.configExists,
      configError: cfg.configError || null,
      presetCount: Array.isArray(cfg.presets) ? cfg.presets.length : null,
      provider: cfg.config && cfg.config.model ? cfg.config.model.provider : null,
      speaker: cfg.config ? cfg.config.speaker : null,
    },
    invalidPatch: { status: badRes.status, body: clipText(badRes.body, 300) },
    effectFailures,
    effectFailureCount: effectFailures.length,
    logs: logs.slice(0, 20),
    __check: assert(routeCount === expectedRouteCount, 'route count ' + routeCount + ' != ' + expectedRouteCount)
      || assert(missingLegacyRoutes.length === 0, 'missing legacy routes: ' + missingLegacyRoutes.slice(0, 3).join(', '))
      || assert(toolsAtRegister.length === 8, 'registered tools ' + toolsAtRegister.length)
      || assert(healthRes.status === 200 && health.ok === true, 'health not ok')
      || assert(health.python === PYTHON, 'health python != temp python: ' + health.python)
      || assert(health.ffmpegExists === true && health.ytdlpExists === true, 'ffmpeg/ytdlp not detected')
      || assert(health.speakerModelAvailable === true, 'resemblyzer not detected')
      || assert(health.pythonDeps && health.pythonDeps.librosa && health.pythonDeps.librosa.ok, 'librosa dep not ok')
      || assert(configRes.status === 200 && cfg.configPath === process.env.XIYOUNG_CONFIG, 'config route not using temp config')
      || assert(badRes.status === 400, 'invalid patch not rejected with 400: ' + badRes.status),
  }
})

// effect 清理回调里出现 ReferenceError（例如 host/index.js 引用了已删除的 batches）→ 记为缺陷
{
  const applyStep = findStep('apply_mock_ctx_routes')
  const fails = applyStep && applyStep.detail ? applyStep.detail.effectFailures : []
  if (Array.isArray(fails) && fails.length) {
    report.findings.push({
      id: 'dispose-effect-reference-error',
      severity: 'high',
      area: 'src/host/index.js apply() cleanup effect',
      summary: '触发 ctx.effect 的清理回调时抛错：' + fails.map((f) => f.label + ' => ' + f.error).join(' | '),
      repro: 'mock ctx: apply(ctx) 后调用每个 effect 的 fn() 并调用返回的 disposer（等价于插件卸载/重载）',
      expected: '所有 effect disposer 正常执行，不抛异常',
      actual: fails,
    })
  }
}

// 找出某个 kind 最新的任务；可选等待它不再 running
async function listKind(kind) {
  const v = await T.toolbox_job.execute({ list: true, kind, limit: 100 })
  return Array.isArray(v.jobs) ? v.jobs : []
}

async function waitForLatestDone(kind, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let latest = null
  while (Date.now() < deadline) {
    const jobs = await listKind(kind)
    latest = jobs[0] || null
    if (latest && latest.status !== 'running' && latest.status !== 'queued') return latest
    await sleep(1500)
  }
  return latest
}

await step('media_clip_local', async () => {
  const args = { source: SEG_A, start: '0', duration: '30', mode: 'precise', name: 'e2e-local-a' }
  const v = await T.media_clip.execute(args)
  assert(v.ok === true && v.status === 'done', 'media_clip not done: ' + v.status + ' ' + (v.error || ''))
  assert(v.outputPath && existsSync(v.outputPath), 'outputPath missing')
  assert(v.outputBytes > 1000, 'output too small: ' + v.outputBytes)
  assert(v.media && v.media.hasAudio === true, 'media.hasAudio false')
  // media_clip 完成时会自动启动一个 prosody 任务（background），等它结束，
  // 否则后续 prosody_analyze 会被 activeProsody 拦下。
  const auto = await waitForLatestDone('prosody', 240000)
  let autoJob = null
  if (auto) {
    const j = await T.toolbox_job.execute({ id: auto.id })
    autoJob = { id: j.id, kind: j.kind, status: j.status, ok: j.ok, stage: j.stage, error: clipText(j.error, 300), hasSummary: Boolean(j.result && j.result.summary) }
  }
  return {
    ok: v.ok, clipId: v.clipId, status: v.status, outputPath: v.outputPath, outputName: v.outputName,
    outputBytes: v.outputBytes, start: v.start, duration: v.duration, mode: v.mode,
    media: v.media, error: v.error, logTail: v.log.slice(-5),
    autoProsody: autoJob,
    render: renderCheck(T.media_clip, args, v),
    __check: assert(v.ok === true, 'clip ok') || assert(autoJob && autoJob.status === 'done', 'auto prosody not done: ' + JSON.stringify(autoJob)),
  }
})

await step('prosody_full_fresh', async () => {
  const args = { source: SEG_A, detail: 'full', reuse: false }
  const v = await T.prosody_analyze.execute(args)
  assert(v.ok === true && v.status === 'done', 'prosody not done: ' + v.status + ' ' + (v.error || ''))
  assert(v.detail === 'full', 'detail != full: ' + v.detail)
  assert(v.summary && typeof v.summary.duration === 'number', 'summary missing')
  assert(v.reused !== true, 'expected fresh run, got reused')
  const files = existsSync(v.outDir) ? readdirSync(v.outDir) : []
  return {
    ok: v.ok, prosodyId: v.prosodyId, status: v.status, detail: v.detail, reused: v.reused,
    reuseKey: v.reuseKey, reuseFromJob: v.reuseFromJob,
    duration: v.summary.duration, f0Median: v.summary.f0Median, lufsIntegrated: v.summary.lufsIntegrated,
    lufsRange: v.summary.lufsRange, voicedRatio: v.summary.voicedRatio,
    summaryKeys: Object.keys(v.summary).slice(0, 80),
    transcript: clipText(v.transcript, 400),
    transcriptStatus: v.transcriptStatus,
    transcriptPostprocess: v.transcriptPostprocess ? { status: v.transcriptPostprocess.status, note: clipText(v.transcriptPostprocess.note, 200) } : null,
    perceptionSummary: v.perceptionSummary ? Object.keys(v.perceptionSummary) : null,
    segmentsCount: Array.isArray(v.segments) ? v.segments.length : 0,
    anchorsCount: Array.isArray(v.anchors) ? v.anchors.length : 0,
    metricWarningsCount: Array.isArray(v.metricWarnings) ? v.metricWarnings.length : 0,
    caveatsCount: Array.isArray(v.caveats) ? v.caveats.length : 0,
    contentClass: v.contentClass, suspectedNonSpeech: v.suspectedNonSpeech,
    speaker: v.speaker ? { dim: Array.isArray(v.speaker) ? v.speaker.length : v.speaker.dim } : null,
    speakerError: clipText(v.speakerError, 300),
    outDir: v.outDir, files,
    render: renderCheck(T.prosody_analyze, args, v),
    __check: assert(v.summary && typeof v.summary.duration === 'number', 'summary') || assert(v.transcript && v.transcript.length > 0, 'no transcript')
      || assert(files.includes('prosody.json') && files.includes('prosody.md'), 'prosody.json/md missing')
      || assert(renderCheck(T.prosody_analyze, args, v).ok, 'render failed'),
  }
})

await step('prosody_brief_reused', async () => {
  const args = { source: SEG_A, detail: 'brief' }
  const v = await T.prosody_analyze.execute(args)
  assert(v.ok === true && v.status === 'done', 'prosody not done: ' + v.status + ' ' + (v.error || ''))
  assert(v.detail === 'brief', 'detail != brief: ' + v.detail)
  assert(v.reused === true, 'expected reused=true for same content+options')
  assert(v.perceptionSummary && typeof v.perceptionSummary === 'object', 'perceptionSummary missing')
  return {
    ok: v.ok, prosodyId: v.prosodyId, status: v.status, detail: v.detail, reused: v.reused,
    reuseKey: v.reuseKey, reuseFromJob: v.reuseFromJob,
    perceptionSummaryKeys: Object.keys(v.perceptionSummary),
    perceptionSummary: JSON.parse(JSON.stringify(v.perceptionSummary)).constructor === Object ? clipText(JSON.stringify(v.perceptionSummary), 1200) : null,
    transcript: clipText(v.transcript, 200),
    render: renderCheck(T.prosody_analyze, args, v),
    __check: assert(v.reused === true, 'reuse not hit') || assert(renderCheck(T.prosody_analyze, args, v).ok, 'render failed'),
  }
})

await step('prosody_soundmap', async () => {
  const args = { source: SEG_A, soundMap: true, reuse: false }
  const v = await T.prosody_analyze.execute(args)
  assert(v.ok === true && v.status === 'done', 'soundmap not done: ' + v.status + ' ' + (v.error || ''))
  assert(v.soundMap && Array.isArray(v.soundMap.bins) && v.soundMap.bins.length > 0, 'soundMap.bins missing')
  const files = existsSync(v.outDir) ? readdirSync(v.outDir) : []
  return {
    ok: v.ok, prosodyId: v.prosodyId, status: v.status, soundMap: {
      bins: v.soundMap.bins.length, binSec: v.soundMap.binSec || null, csvFile: v.soundMap.csvFile || null,
      firstBin: v.soundMap.bins[0] || null, singingRuns: Array.isArray(v.soundMap.singingRuns) ? v.soundMap.singingRuns.length : null,
    },
    perceptionSummary: v.perceptionSummary, transcript: v.transcript,
    files, outDir: v.outDir,
    render: renderCheck(T.prosody_analyze, args, v),
    __check: assert(v.soundMap && v.soundMap.bins.length > 0, 'bins') || assert(files.includes('sound-map.csv'), 'sound-map.csv missing')
      || assert(renderCheck(T.prosody_analyze, args, v).ok, 'render failed'),
  }
})

await step('p1_prosody_sound_event_query_tone', async () => {
  // 0.40 P1：声音事件过滤。临时用 ffmpeg 合成 2 秒 880Hz / 16k / 单声道 WAV，
  // 传 soundEventQuery {kind:'tone', minHz:700, maxHz:1000, limit:1}，
  // 断言回执 soundEvents 含 tone 且 freqHz≈880，total/truncated/query 正确。
  const gen = spawnSync(FFMPEG, [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'sine=frequency=880:duration=2',
    '-ar', '16000', '-ac', '1', TONE_WAV,
  ], { encoding: 'utf8', timeout: 60000 })
  assert(gen.status === 0 && existsSync(TONE_WAV), 'ffmpeg tone synth failed (exit ' + gen.status + '): ' + tail(gen.stderr, 300))
  const query = { kind: 'tone', minHz: 700, maxHz: 1000, limit: 1 }
  const args = { source: TONE_WAV, soundEventQuery: query, reuse: false }
  const v = await T.prosody_analyze.execute(args)
  assert(v.ok === true && v.status === 'done', 'prosody not done: ' + v.status + ' ' + (v.error || ''))
  assert(Array.isArray(v.soundEvents) && v.soundEvents.length > 0, 'soundEvents empty: ' + JSON.stringify(v.soundEvents))
  const tone = v.soundEvents.find((e) => e && e.kind === 'tone')
  assert(tone, 'no tone event in soundEvents: ' + JSON.stringify(v.soundEvents))
  assert(Math.abs(Number(tone.freqHz) - 880) <= 20, 'tone freqHz not ~880: ' + tone.freqHz)
  assert(v.soundEvents.every((e) => e && e.kind === 'tone'), 'soundEvents not filtered to kind=tone: ' + JSON.stringify(v.soundEvents.map((e) => e && e.kind)))
  assert(v.soundEvents.length <= 1, 'limit=1 not honored: ' + v.soundEvents.length)
  assert(v.soundEventsTotal === 1, 'soundEventsTotal expected 1, got ' + v.soundEventsTotal)
  assert(v.soundEventsTruncated === false, 'soundEventsTruncated expected false, got ' + v.soundEventsTruncated)
  const q = v.soundEventQuery
  assert(q && q.kind === 'tone' && q.minHz === 700 && q.maxHz === 1000 && q.limit === 1,
    'soundEventQuery echo wrong: ' + JSON.stringify(q))
  const files = existsSync(v.outDir) ? readdirSync(v.outDir) : []
  return {
    ok: v.ok, prosodyId: v.prosodyId, status: v.status, source: v.source, duration: v.summary ? v.summary.duration : null,
    toneWav: { path: TONE_WAV, bytes: statSync(TONE_WAV).size },
    soundEvents: v.soundEvents, soundEventsTotal: v.soundEventsTotal,
    soundEventsTruncated: v.soundEventsTruncated, soundEventQuery: v.soundEventQuery,
    contentClass: v.contentClass, suspectedNonSpeech: v.suspectedNonSpeech,
    transcript: clipText(v.transcript, 120), outDir: v.outDir, files,
    render: renderCheck(T.prosody_analyze, args, v),
    __check: assert(v.ok === true, 'ok') || assert(tone && Math.abs(Number(tone.freqHz) - 880) <= 20, 'freqHz')
      || assert(v.soundEventsTotal === 1 && v.soundEventsTruncated === false, 'total/truncated')
      || assert(v.soundEventQuery && v.soundEventQuery.kind === 'tone', 'query echo')
      || assert(renderCheck(T.prosody_analyze, args, v).ok, 'render failed'),
  }
})

await step('speaker_compare_same_file', async () => {
  const args = { a: SEG_A, b: SEG_A }
  let v
  try {
    v = await T.speaker_compare.execute(args)
  } catch (error) {
    // 工具只抛 payload.error；再直接跑一次 python 拿 detail 作为证据
    const r = spawnSync(PYTHON, [path.join(ROOT, 'lib', 'speaker_compare.py'), SEG_A, SEG_A, '--json-only'], {
      encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' }, timeout: 60000,
    })
    const line = String(r.stdout || '').split(/\r?\n/).filter((l) => l.trim().startsWith('{')).pop() || ''
    let payload = null
    try { payload = JSON.parse(line) } catch { payload = null }
    return {
      __status: 'fail',
      toolError: clipText(String(error && error.message ? error.message : error), 300),
      pythonExit: r.status,
      payload: payload ? { ok: payload.ok, error: payload.error, backend: payload.backend, detail: (payload.detail || []).map((d) => clipText(d, 500)) } : clipText(String(r.stderr || r.stdout || '').slice(-500), 500),
    }
  }
  assert(v.ok === true, 'compare not ok')
  assert(v.backend === 'resemblyzer' || v.backend === 'campplus', 'unknown backend ' + v.backend)
  assert(typeof v.raw === 'number' && v.raw > 0.9, 'same-file raw similarity too low: ' + v.raw)
  return { ...v, render: renderCheck(T.speaker_compare, args, v), __check: assert(v.ok === true, 'ok') || assert(v.raw > 0.9, 'raw') }
})

await step('speaker_compare_different_segments', async () => {
  const args = { a: SEG_A, b: SEG_B }
  let v
  try {
    v = await T.speaker_compare.execute(args)
  } catch (error) {
    return { __status: 'fail', toolError: clipText(String(error && error.message ? error.message : error), 300) }
  }
  assert(v.ok === true, 'compare not ok')
  assert(typeof v.raw === 'number', 'raw not number')
  return { ...v, render: renderCheck(T.speaker_compare, args, v), __check: assert(v.ok === true, 'ok') }
})

await step('speaker_compare_campplus', async () => {
  const args = { a: SEG_A, b: SEG_B, backend: 'campplus' }
  try {
    const v = await T.speaker_compare.execute(args)
    return { __status: 'pass', note: 'campplus succeeded', backend: v.backend, raw: v.raw, verdictRaw: v.verdictRaw }
  } catch (error) {
    const msg = String(error && error.message ? error.message : error)
    // 工具只抛出 payload.error（"说话人嵌入算不出来"），detail 里才有真正原因；
    // 直接再跑一次 python 脚本拿完整 JSON（不经过插件代码）。
    const r = spawnSync(PYTHON, [path.join(ROOT, 'lib', 'speaker_compare.py'), SEG_A, SEG_B, '--json-only', '--backend', 'campplus'], {
      encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' }, timeout: 60000,
    })
    const line = String(r.stdout || '').split(/\r?\n/).filter((l) => l.trim().startsWith('{')).pop() || ''
    let payload = null
    try { payload = JSON.parse(line) } catch { payload = null }
    const detail = payload && Array.isArray(payload.detail) ? payload.detail : []
    const modelMissing = detail.some((d) => /找不到 CAM\+\+/.test(String(d)))
    return {
      __status: modelMissing ? 'skip' : 'fail',
      reason: modelMissing
        ? 'CAM++ 真实模型文件缺失：plugin/models 下只有 pyannote/eres2net 两个 diarize 模型，没有 campplus；skip 为预期'
        : 'unexpected error',
      toolError: clipText(msg, 300),
      backend: payload ? payload.backend : null,
      detail: detail.map((d) => clipText(d, 300)),
    }
  }
})

await step('speaker_compare_resemblyzer_torch_shim', async () => {
  // 依赖缺陷旁证：torch 2.16 的 torch.load 默认 weights_only=True，resemblyzer 的
  // pretrained.pt 是旧格式 → VoiceEncoder('cpu') 抛错。这里用 PYTHONPATH 注入
  // sitecustomize 把 torch.load 的默认 weights_only 改成 False（不改插件代码），
  // 验证 speaker_compare 其余链路与返回契约本身是否正常。
  const shimDir = path.join(TMP_ROOT, 'pyshim')
  mkdirSync(shimDir, { recursive: true })
  writeFileSync(path.join(shimDir, 'sitecustomize.py'), [
    'try:',
    '    import torch',
    '    _orig_load = torch.load',
    '    def _load(*args, **kwargs):',
    '        kwargs.setdefault("weights_only", False)',
    '        return _orig_load(*args, **kwargs)',
    '    torch.load = _load',
    'except Exception:',
    '    pass',
    '',
  ].join('\n'), 'utf8')
  const prev = process.env.PYTHONPATH
  process.env.PYTHONPATH = shimDir + (prev ? path.delimiter + prev : '')
  try {
    // This step verifies the Resemblyzer torch.load shim specifically. With a
    // real CAM++ model present, auto would pick campplus and never exercise it.
    const same = await T.speaker_compare.execute({ a: SEG_A, b: SEG_A, backend: 'resemblyzer' })
    const diff = await T.speaker_compare.execute({ a: SEG_A, b: SEG_B, backend: 'resemblyzer' })
    assert(same.ok === true && diff.ok === true, 'compare not ok with shim')
    assert(same.backend === 'resemblyzer', 'backend: ' + same.backend)
    assert(typeof same.raw === 'number' && same.raw > 0.9, 'same-file raw: ' + same.raw)
    assert(typeof diff.raw === 'number', 'diff raw not number')
    return {
      sameFile: { backend: same.backend, raw: same.raw, centered: same.centered, verdictRaw: same.verdictRaw, verdictRelative: same.verdictRelative },
      differentSegments: { backend: diff.backend, raw: diff.raw, centered: diff.centered, verdictRaw: diff.verdictRaw, verdictRelative: diff.verdictRelative, caveats: (diff.caveats || []).map((c) => clipText(c, 200)) },
      render: renderCheck(T.speaker_compare, { a: SEG_A, b: SEG_B }, diff),
    }
  } finally {
    if (prev === undefined) delete process.env.PYTHONPATH
    else process.env.PYTHONPATH = prev
  }
})

await step('speaker_diarize_pyannote_speakers2', async () => {
  const args = { source: SEG_B, backend: 'pyannote', speakers: 2, waitSeconds: 300 }
  const v = await T.speaker_diarize.execute(args)
  if (v.status !== 'done' && /找不到 diarization 模型/.test(String(v.error || '') + String(v.note || ''))) {
    return { __status: 'skip', reason: 'pyannote 模型不在 plugin/models（需要 pyannote-segmentation-3-0.onnx + 3dspeaker-eres2net-en.onnx）', status: v.status, error: clipText(v.error, 500) }
  }
  assert(v.status === 'done', 'diarize job status: ' + v.status + ' ' + (v.error || v.note || ''))
  assert(v.ok === true, 'diarize ok: ' + v.ok)
  // startDiarize 给子进程注入了 XIYOUNG_RESULT_VERIFICATION=diarize-v1，
  // 且显式 speakers:2 的 countSource='call' → pyannote 候选通过校验 → needs_review。
  assert(v.resultStatus === 'needs_review', 'resultStatus: ' + v.resultStatus)
  assert(v.trustworthy === true, 'trustworthy should be true for verified candidate')
  assert(v.alternativeTool === 'speaker_compare', 'alternativeTool: ' + v.alternativeTool)
  assert(Array.isArray(v.segments) && v.segments.length > 0, 'no segments returned')
  const raw = (() => { try { return JSON.parse(readFileSync(path.join(v.outDir, 'diarization.json'), 'utf8')) } catch { return null } })()
  return {
    ok: v.ok, diarizeId: v.diarizeId, status: v.status, stage: v.stage, duration: v.duration,
    resultStatus: v.resultStatus, trustworthy: v.trustworthy, speakerCount: v.speakerCount,
    effectiveSpeakerCount: v.effectiveSpeakerCount, diarizeBackend: v.diarizeBackend,
    groupsCount: Array.isArray(v.groups) ? v.groups.length : 0,
    segmentsCount: Array.isArray(v.segments) ? v.segments.length : 0,
    firstSegments: Array.isArray(v.segments) ? v.segments.slice(0, 4) : [],
    resultGuidance: v.resultGuidance ? { status: v.resultGuidance.status, reason: v.resultGuidance.reason, nativeStatus: v.resultGuidance.nativeStatus, text: clipText(v.resultGuidance.text, 300) } : null,
    nativeStatus: v.nativeStatus, alternativeTool: v.alternativeTool,
    rawResultStatus: raw ? { version: raw.resultStatus && raw.resultStatus.version, status: raw.resultStatus && raw.resultStatus.status, reason: raw.resultStatus && raw.resultStatus.reason, trustworthy: raw.resultStatus && raw.resultStatus.trustworthy } : null,
    rawConstraint: raw ? raw.speakerConstraint : null,
    rawSpeakerCount: raw ? raw.speakerCount : null,
    caveats: (v.caveats || []).map((c) => clipText(c, 200)),
    error: clipText(v.error, 300), note: clipText(v.note, 300),
    outDir: v.outDir, reportPath: v.reportPath, reportExists: existsSync(v.reportPath || ''),
    logTail: (v.log || []).slice(-6),
    render: renderCheck(T.speaker_diarize, args, v),
    __check: assert(v.status === 'done', 'status') || assert(v.ok === true, 'ok') || assert(v.resultStatus === 'needs_review', 'needs_review') || assert(v.trustworthy === true, 'trustworthy'),
  }
})

await step('speaker_diarize_pyannote_auto_unverified', async () => {
  // 不给 speakers（自动估计）：python 侧 publishability 判不出 exact/call →
  // resultStatus unverified；finishDiarize 把 job.status 设为 'unverified'。
  // 观察点：waitForDiarize 只认 done/error，因此应等满 waitSeconds 才返回。
  const args = { source: SEG_A, backend: 'pyannote', waitSeconds: 10 }
  const started = Date.now()
  const v = await T.speaker_diarize.execute(args)
  const elapsedMs = Date.now() - started
  const jobView = await T.toolbox_job.execute({ id: v.diarizeId })
  return {
    elapsedMs, waitSeconds: 10,
    waitedFullTimeout: elapsedMs >= 8500,
    ok: v.ok, status: v.status, resultStatus: v.resultStatus, trustworthy: v.trustworthy,
    speakerCount: v.speakerCount, effectiveSpeakerCount: v.effectiveSpeakerCount,
    resultGuidance: v.resultGuidance ? { status: v.resultGuidance.status, reason: v.resultGuidance.reason, nativeStatus: v.resultGuidance.nativeStatus, text: clipText(v.resultGuidance.text, 300) } : null,
    alternativeTool: v.alternativeTool, error: clipText(v.error, 300), note: clipText(v.note, 300),
    segmentsCount: Array.isArray(v.segments) ? v.segments.length : 0,
    toolboxJob: { ok: jobView.ok, kind: jobView.kind, status: jobView.status, stage: jobView.stage, hasResult: Boolean(jobView.result), note: clipText(jobView.note, 200) },
    render: renderCheck(T.speaker_diarize, args, v),
    __check: assert(v.resultStatus === 'unverified' && v.trustworthy !== true, 'expected unverified, got ' + v.resultStatus + '/' + v.trustworthy),
  }
})

await step('p2_speaker_diarize_aligned_qa', async () => {
  // 0.40 P2：aligned 逐行对齐 JSON → 同簇问答结构冲突候选。
  // aligned 只是实验性提示，不改变 unverified/needs_review 边界，也不给真实身份。
  // 同簇疑问句→肯定回答（speaker 0）+ 另一个簇的同簇问答（speaker 1），
  // 保证 qaPairs（含跨簇对）与 qaConflicts（只含同簇对）都非空。
  writeFileSync(ALIGNED_JSON, JSON.stringify({
    lines: [
      { t: 0, text: '是不是这样？', speaker: 0 },
      { t: 1, text: '对的', speaker: 0 },
      { t: 2, text: '那你怎么看？', speaker: 1 },
      { t: 3, text: '可以', speaker: 1 },
    ],
  }, null, 2), 'utf8')
  const args = { source: SEG_B, backend: 'pyannote', speakers: 2, aligned: ALIGNED_JSON, waitSeconds: 300 }
  const v = await T.speaker_diarize.execute(args)
  if (v.status !== 'done' && /找不到 diarization 模型/.test(String(v.error || '') + String(v.note || ''))) {
    return {
      __status: 'skip',
      reason: 'pyannote 模型不在 plugin/models（需要 pyannote-segmentation-3-0.onnx + 3dspeaker-eres2net-en.onnx）',
      status: v.status, error: clipText(v.error, 500), aligned: ALIGNED_JSON,
    }
  }
  assert(v.status === 'done', 'diarize job status: ' + v.status + ' ' + (v.error || v.note || ''))
  assert(v.ok === true, 'diarize ok: ' + v.ok)
  // aligned 不改变协议边界：显式 speakers:2 仍应是 needs_review（不是 unverified，也不是“已确认”）。
  assert(v.resultStatus === 'needs_review', 'resultStatus changed by aligned: ' + v.resultStatus)
  assert(v.trustworthy === true, 'trustworthy should stay true for verified candidate')
  assert(Array.isArray(v.overlaps), 'overlaps not array: ' + typeof v.overlaps)
  assert(Array.isArray(v.tracks), 'tracks not array: ' + typeof v.tracks)
  assert(v.overlaps.length > 0, 'overlaps empty: cannot render 重叠候选')
  assert(v.tracks.length > 0, 'tracks empty: cannot render 匿名候选组摘要')
  assert(Array.isArray(v.qaPairs) && v.qaPairs.length > 0, 'qaPairs empty: ' + JSON.stringify(v.qaPairs))
  assert(Array.isArray(v.qaConflicts) && v.qaConflicts.length > 0, 'qaConflicts empty: ' + JSON.stringify(v.qaConflicts))
  const hints = v.clusterHints && typeof v.clusterHints === 'object' ? v.clusterHints : {}
  const hintKeys = Object.keys(hints)
  assert(hintKeys.length > 0, 'clusterHints empty: ' + JSON.stringify(hints))
  // 对应簇：aligned 里同簇问答的簇 id 0 必须出现在 clusterHints。
  assert(hintKeys.includes('0'), 'clusterHints missing cluster 0: ' + JSON.stringify(hintKeys))
  assert(v.qaConflicts.every((c) => c && c.sameCluster === true), 'qaConflicts should only contain same-cluster pairs: ' + JSON.stringify(v.qaConflicts))
  const text = renderFullText(T.speaker_diarize, args, v)
  for (const needle of ['匿名候选组摘要', '重叠候选', '同簇问答结构冲突', '候选组结构提示']) {
    assert(text.includes(needle), 'render missing "' + needle + '"')
  }
  const forbidden = ['身份已确认', '已验证', '就是同一个人']
  const hits = forbidden.filter((w) => text.includes(w))
  assert(hits.length === 0, 'render contains identity confirmation wording: ' + hits.join(' / '))
  return {
    ok: v.ok, diarizeId: v.diarizeId, status: v.status, stage: v.stage, duration: v.duration,
    resultStatus: v.resultStatus, trustworthy: v.trustworthy, diarizeBackend: v.diarizeBackend,
    aligned: ALIGNED_JSON,
    overlapsCount: v.overlaps.length, tracksCount: v.tracks.length,
    tracks: v.tracks.map((t) => ({ speaker: t.speaker, segmentCount: t.segmentCount, totalSec: t.totalSec })),
    firstOverlap: v.overlaps[0] || null,
    qaPairsCount: v.qaPairs.length, qaConflictsCount: v.qaConflicts.length,
    qaPairs: v.qaPairs.slice(0, 4), qaConflicts: v.qaConflicts.slice(0, 4),
    clusterHints: hints, clusterHintKeys: hintKeys, qaError: v.qaError || null,
    renderChars: text.length, renderIncludes: { summary: text.includes('匿名候选组摘要'), overlaps: text.includes('重叠候选'), qaConflicts: text.includes('同簇问答结构冲突'), clusterHints: text.includes('候选组结构提示') },
    renderForbiddenHits: hits,
    outDir: v.outDir, reportPath: v.reportPath, reportExists: existsSync(v.reportPath || ''),
    error: clipText(v.error, 300), note: clipText(v.note, 300),
    render: renderCheck(T.speaker_diarize, args, v),
    __check: assert(v.resultStatus === 'needs_review', 'needs_review') || assert(v.qaConflicts && v.qaConflicts.length > 0, 'qaConflicts')
      || assert(hintKeys.includes('0'), 'clusterHints') || assert(hits.length === 0, 'identity wording')
      || assert(renderCheck(T.speaker_diarize, args, v).ok, 'render failed'),
  }
})

await step('toolbox_analyze_audio_only_running_and_done', async () => {
  const args = { source: SEG_C, only: 'audio', reuse: false, waitSeconds: 180 }
  const pending = T.toolbox_analyze.execute(args)
  await sleep(1800)
  const list = await T.toolbox_job.execute({ list: true, kind: 'analyze', limit: 100 })
  const jobs = Array.isArray(list.jobs) ? list.jobs : []
  const running = jobs.find((j) => j.status === 'running' || j.status === 'queued') || null
  let runningView = null
  if (running) {
    const rv = await T.toolbox_job.execute({ id: running.id })
    runningView = {
      ok: rv.ok, kind: rv.kind, id: rv.id, status: rv.status, stage: rv.stage,
      progress: rv.progress, hasResult: Boolean(rv.result), note: clipText(rv.note, 200),
      error: rv.error,
    }
  }
  const done = await pending
  const doneView = await T.toolbox_job.execute({ id: done.analyzeId })
  assert(done.ok === true && done.status === 'done', 'analyze not done: ' + done.status + ' ' + (done.error || ''))
  assert(done.audio && typeof done.audio.duration === 'number', 'audio missing')
  assert(done.audio.reused === false, 'expected fresh audio analysis')
  assert(done.audio.perceptionSummary, 'audio.perceptionSummary missing')
  assert(done.audio.transcript && done.audio.transcript.length > 0, 'audio.transcript missing')
  assert(done.video === null, 'video should be null with only:audio')
  assert(doneView.ok === true && doneView.kind === 'analyze' && doneView.status === 'done', 'toolbox_job done view not ok')
  assert(doneView.result && doneView.result.audio, 'toolbox_job result.audio missing')
  return {
    analyzeId: done.analyzeId, status: done.status, title: done.title, uploader: done.uploader,
    audio: {
      duration: done.audio.duration, f0Median: done.audio.f0Median, voicedRatio: done.audio.voicedRatio,
      transcript: clipText(done.audio.transcript, 300), transcriptStatus: done.audio.transcriptStatus,
      reused: done.audio.reused, reuseKey: done.audio.reuseKey, reuseFromJob: done.audio.reuseFromJob,
      perceptionSummaryKeys: done.audio.perceptionSummary ? Object.keys(done.audio.perceptionSummary) : null,
      segmentsCount: Array.isArray(done.audio.segments) ? done.audio.segments.length : 0,
      contentClass: done.audio.contentClass, soundMap: done.audio.soundMap,
      metricWarningsCount: Array.isArray(done.audio.metricWarnings) ? done.audio.metricWarnings.length : 0,
    },
    video: done.video, error: done.error, note: done.note, outDir: done.outDir,
    listWhileRunning: { count: jobs.length, runningFound: Boolean(running) },
    toolboxJobWhileRunning: runningView,
    toolboxJobAfterDone: { ok: doneView.ok, kind: doneView.kind, id: doneView.id, status: doneView.status, stage: doneView.stage },
    render: renderCheck(T.toolbox_analyze, args, done),
    __check: assert(done.ok === true, 'analyze ok') || assert(runningView && ['running', 'queued'].includes(runningView.status), 'no running job observed via toolbox_job')
      || assert(doneView.ok === true, 'job done view') || assert(renderCheck(T.toolbox_analyze, args, done).ok, 'render failed'),
  }
})

await step('toolbox_analyze_audio_reuse', async () => {
  const args = { source: SEG_A, only: 'audio', waitSeconds: 120 }
  const v = await T.toolbox_analyze.execute(args)
  assert(v.ok === true && v.status === 'done', 'analyze not done: ' + v.status + ' ' + (v.error || ''))
  assert(v.audio && v.audio.reused === true, 'expected audio reuse from prosody_analyze full result')
  assert(v.audio.reuseFromJob, 'reuseFromJob missing')
  return {
    analyzeId: v.analyzeId, status: v.status,
    audio: {
      reused: v.audio.reused, reuseKey: v.audio.reuseKey, reuseFromJob: v.audio.reuseFromJob,
      duration: v.audio.duration, f0Median: v.audio.f0Median,
      perceptionSummaryKeys: v.audio.perceptionSummary ? Object.keys(v.audio.perceptionSummary) : null,
      transcript: clipText(v.audio.transcript, 200), transcriptStatus: v.audio.transcriptStatus,
    },
    error: v.error, outDir: v.outDir,
    render: renderCheck(T.toolbox_analyze, args, v),
    __check: assert(v.ok === true, 'ok') || assert(v.audio.reused === true, 'reuse') || assert(renderCheck(T.toolbox_analyze, args, v).ok, 'render failed'),
  }
})

await step('toolbox_analyze_soundmap', async () => {
  const args = { source: SEG_B, only: 'audio', soundMap: true, reuse: false, waitSeconds: 120 }
  const v = await T.toolbox_analyze.execute(args)
  assert(v.ok === true && v.status === 'done', 'analyze soundmap not done: ' + v.status + ' ' + (v.error || ''))
  assert(v.audio && v.audio.soundMap && Array.isArray(v.audio.soundMap.bins) && v.audio.soundMap.bins.length > 0, 'audio.soundMap missing')
  assert(v.audio.perceptionSummary === null, 'soundMap should skip perceptionSummary')
  return {
    analyzeId: v.analyzeId, status: v.status,
    audio: {
      soundMapBins: v.audio.soundMap.bins.length, soundMapCsv: v.audio.soundMap.csvFile || null,
      singingRuns: Array.isArray(v.audio.soundMap.singingRuns) ? v.audio.soundMap.singingRuns.length : null,
      perceptionSummary: v.audio.perceptionSummary, transcript: v.audio.transcript,
      reused: v.audio.reused, duration: v.audio.duration,
    },
    error: v.error, outDir: v.outDir,
    render: renderCheck(T.toolbox_analyze, args, v),
    __check: assert(v.ok === true, 'ok') || assert(v.audio.soundMap && v.audio.soundMap.bins.length > 0, 'soundMap') || assert(renderCheck(T.toolbox_analyze, args, v).ok, 'render failed'),
  }
})

await step('p1_toolbox_analyze_sound_event_query_tone', async () => {
  // 0.40 P1 修复回归：toolbox_analyze 之前没把 --sound-event-query 传给 prosody.py。
  // 同一条 880Hz 纯音 + 同样的 soundEventQuery，only:'audio' + reuse:false 强制真跑。
  assert(existsSync(TONE_WAV), 'tone WAV missing (p1_prosody_sound_event_query_tone must run first)')
  const query = { kind: 'tone', minHz: 700, maxHz: 1000, limit: 1 }
  const args = { source: TONE_WAV, only: 'audio', soundEventQuery: query, reuse: false, waitSeconds: 180 }
  const v = await T.toolbox_analyze.execute(args)
  assert(v.ok === true && v.status === 'done', 'analyze not done: ' + v.status + ' ' + (v.error || ''))
  assert(v.video === null, 'video should be null with only:audio')
  assert(v.audio && Array.isArray(v.audio.soundEvents), 'audio.soundEvents missing: ' + JSON.stringify(v.audio && Object.keys(v.audio)))
  assert(v.audio.soundEvents.length > 0, 'audio.soundEvents empty (--sound-event-query not forwarded to prosody.py?)')
  const tone = v.audio.soundEvents.find((e) => e && e.kind === 'tone')
  assert(tone, 'no tone event in audio.soundEvents: ' + JSON.stringify(v.audio.soundEvents))
  assert(Math.abs(Number(tone.freqHz) - 880) <= 20, 'audio tone freqHz not ~880: ' + tone.freqHz)
  assert(v.audio.soundEvents.every((e) => e && e.kind === 'tone'), 'audio.soundEvents not filtered to kind=tone: ' + JSON.stringify(v.audio.soundEvents.map((e) => e && e.kind)))
  assert(v.audio.soundEvents.length <= 1, 'limit=1 not honored: ' + v.audio.soundEvents.length)
  assert(v.audio.soundEventQuery && v.audio.soundEventQuery.kind === 'tone'
    && v.audio.soundEventQuery.minHz === 700 && v.audio.soundEventQuery.maxHz === 1000 && v.audio.soundEventQuery.limit === 1,
    'audio.soundEventQuery empty or wrong: ' + JSON.stringify(v.audio.soundEventQuery))
  assert(v.audio.soundEventsTotal === 1, 'audio.soundEventsTotal expected 1, got ' + v.audio.soundEventsTotal)
  assert(v.audio.soundEventsTruncated === false, 'audio.soundEventsTruncated expected false, got ' + v.audio.soundEventsTruncated)
  assert(v.audio.reused === false, 'expected fresh audio analysis (reuse:false)')
  return {
    ok: v.ok, analyzeId: v.analyzeId, status: v.status, source: v.source,
    audio: {
      soundEvents: v.audio.soundEvents, soundEventsTotal: v.audio.soundEventsTotal,
      soundEventsTruncated: v.audio.soundEventsTruncated, soundEventQuery: v.audio.soundEventQuery,
      reused: v.audio.reused, duration: v.audio.duration,
      contentClass: v.audio.contentClass, suspectedNonSpeech: v.audio.suspectedNonSpeech,
      transcript: clipText(v.audio.transcript, 120),
    },
    video: v.video, error: v.error, outDir: v.outDir,
    render: renderCheck(T.toolbox_analyze, args, v),
    __check: assert(v.ok === true, 'ok') || assert(tone && Math.abs(Number(tone.freqHz) - 880) <= 20, 'freqHz')
      || assert(v.audio.soundEventQuery && v.audio.soundEventQuery.kind === 'tone', 'soundEventQuery echo')
      || assert(renderCheck(T.toolbox_analyze, args, v).ok, 'render failed'),
  }
})

await step('toolbox_job_list_all', async () => {
  const v = await T.toolbox_job.execute({ list: true, limit: 100 })
  const jobs = Array.isArray(v.jobs) ? v.jobs : []
  const byKind = {}
  for (const j of jobs) byKind[j.kind] = (byKind[j.kind] || 0) + 1
  assert(v.ok === true && Array.isArray(v.jobs), 'list not ok')
  assert(byKind.clip > 0 && byKind.prosody > 0 && byKind.analyze > 0 && byKind.diarize > 0, 'list missing kinds: ' + JSON.stringify(byKind))
  return { ok: v.ok, count: jobs.length, byKind, sample: jobs.slice(0, 12), render: renderCheck(T.toolbox_job, { list: true }, v) }
})

await step('media_clip_bilibili_url', async () => {
  const args = { source: BILI_URL, start: '60', duration: '20', mode: 'precise', name: 'e2e-bili-60s', waitSeconds: 600 }
  const v = await T.media_clip.execute(args)
  assert(v.ok === true && v.status === 'done', 'bili clip not done: ' + v.status + ' ' + (v.error || '') + ' ' + JSON.stringify((v.log || []).slice(-4)))
  assert(v.outputPath && existsSync(v.outputPath), 'outputPath missing')
  assert(v.outputBytes > 1000, 'output too small')
  assert(v.media && (v.media.hasAudio === true || v.media.hasVideo === true), 'media probe failed')
  const auto = await waitForLatestDone('prosody', 240000)
  let autoJob = null
  if (auto) {
    const j = await T.toolbox_job.execute({ id: auto.id })
    autoJob = { id: j.id, kind: j.kind, status: j.status, ok: j.ok, error: clipText(j.error, 300), hasSummary: Boolean(j.result && j.result.summary) }
  }
  return {
    ok: v.ok, clipId: v.clipId, status: v.status, source: v.source, start: v.start, duration: v.duration,
    outputPath: v.outputPath, outputName: v.outputName, outputBytes: v.outputBytes, media: v.media,
    error: v.error, logTail: v.log.slice(-8), autoProsody: autoJob,
    render: renderCheck(T.media_clip, args, v),
    __check: assert(v.ok === true, 'clip ok') || assert(autoJob && autoJob.status === 'done', 'auto prosody after bili clip not done: ' + JSON.stringify(autoJob)),
  }
})

await step('toolbox_cache_clean', async () => {
  const prosodyStep = findStep('prosody_full_fresh')
  const analyzeStep = findStep('toolbox_analyze_audio_only_running_and_done')
  const prosodyOut = prosodyStep && prosodyStep.detail ? prosodyStep.detail.outDir : null
  const analyzeOut = analyzeStep && analyzeStep.detail ? analyzeStep.detail.outDir : null

  // 1) prosody 默认清理：只删中间产物，prosody.json 必须还在
  const p1 = await T.toolbox_cache_clean.execute({ kind: 'prosody' })
  const prosodyJsonKept = Boolean(prosodyOut && existsSync(path.join(prosodyOut, 'prosody.json')))
  assert(p1.ok === true, 'clean prosody not ok')
  assert(prosodyJsonKept, 'prosody.json was removed by default clean')

  // 2) analyze 默认清理：audio/prosody.json 必须还在
  const p2 = await T.toolbox_cache_clean.execute({ kind: 'analyze' })
  const analyzeJsonKept = Boolean(analyzeOut && existsSync(path.join(analyzeOut, 'audio', 'prosody.json')))
  assert(p2.ok === true, 'clean analyze not ok')
  assert(analyzeJsonKept, 'analyze audio/prosody.json removed by default clean')

  // 3) cache 默认：只统计不删
  const p3 = await T.toolbox_cache_clean.execute({ kind: 'cache' })
  assert(p3.ok === true, 'clean cache not ok')

  // 4) clips 默认：成品 mp4/mp3 必须还在
  const clipStep = findStep('media_clip_local')
  const clipOut = clipStep && clipStep.detail ? clipStep.detail.outputPath : null
  const p4 = await T.toolbox_cache_clean.execute({ kind: 'clips' })
  const clipKept = Boolean(clipOut && existsSync(clipOut))
  assert(p4.ok === true, 'clean clips not ok')
  assert(clipKept, 'clip output removed by default clean')

  return {
    prosody: p1, analyze: p2, cache: p3, clips: p4,
    kept: { prosodyJson: prosodyJsonKept, analyzeProsodyJson: analyzeJsonKept, clipOutput: clipKept },
    render: renderCheck(T.toolbox_cache_clean, { kind: 'prosody' }, p1),
  }
})

await step('toolbox_cache_clean_all_final', async () => {
  const analyzeStep = findStep('toolbox_analyze_audio_only_running_and_done')
  const analyzeOut = analyzeStep && analyzeStep.detail ? analyzeStep.detail.outDir : null
  const prosodyStep = findStep('prosody_full_fresh')
  const prosodyOut = prosodyStep && prosodyStep.detail ? prosodyStep.detail.outDir : null
  const v = await T.toolbox_cache_clean.execute({ kind: 'all', all: true, includeOutputs: true })
  assert(v.ok === true, 'clean all not ok')
  assert(v.removedJobs > 0, 'nothing removed: ' + JSON.stringify(v))
  const gone = {
    analyzeOut: analyzeOut ? !existsSync(analyzeOut) : null,
    prosodyOut: prosodyOut ? !existsSync(prosodyOut) : null,
  }
  assert(gone.analyzeOut !== false && gone.prosodyOut !== false, 'task dirs still exist after all:true ' + JSON.stringify(gone))
  return { ...v, gone, parts: v.parts, render: renderCheck(T.toolbox_cache_clean, { kind: 'all', all: true }, v) }
})

// ---------------------------------------------------------------------------
// 6) 汇总 + 缺陷归因（从步骤结果里提取，方便 lead 直接读）
// ---------------------------------------------------------------------------
{
  const cmp = findStep('speaker_compare_same_file')
  if (cmp && cmp.status === 'fail' && /weights_only/.test(JSON.stringify(cmp.detail || {}))) {
    report.findings.push({
      id: 'resemblyzer-torch-load-incompatible',
      severity: 'high',
      area: 'speaker_compare / prosody speaker embedding（resemblyzer VoiceEncoder）',
      summary: 'torch 2.16（>=2.6 默认 weights_only=True）下 resemblyzer 的 VoiceEncoder("cpu") 加载 pretrained.pt 失败：Cannot use weights_only=True with a checkpoint that is not in the zipfile format。speaker_compare 默认（auto→resemblyzer）与 prosody 的说话人嵌入都不可用；toolbox_doctor 仍报 resemblyzer「可用」因为只 import 了包。',
      repro: 'XIYOUNG_PYTHON=<venv python> python lib/speaker_compare.py seg_a.mp3 seg_b.mp3 --json-only',
      expected: '返回 {ok:true, backend:"resemblyzer", raw:...}',
      actual: 'exit 1, {"ok": false, "error": "说话人嵌入算不出来", "detail":["...weights_only=True..."]}',
      workaroundEvidence: 'speaker_compare_resemblyzer_torch_shim 步骤：PYTHONPATH 注入 sitecustomize 把 torch.load 默认 weights_only=False 后，same-file raw≈1.0、a vs b raw≈0.918 正常返回',
    })
  }
  const cam = findStep('speaker_compare_campplus')
  if (cam && cam.status === 'skip' && /找不到 CAM/.test(JSON.stringify(cam.detail || {}))) {
    const speakersSrc = readFileSync(path.join(ROOT, 'lib', 'auris', 'speakers.py'), 'utf8')
    const rootFixed = /root = os\.path\.dirname\(os\.path\.dirname\(here\)\)/.test(speakersSrc)
    if (!rootFixed) {
      report.findings.push({
        id: 'campplus-model-path-after-refactor',
        severity: 'medium',
        area: 'lib/auris/speakers.py _campplus_model_path()',
        summary: '重构把 speakers.py 移到 lib/auris/ 后，_campplus_model_path() 仍按 here=lib/ 计算 root=dirname(here)，得到 lib/models 而不是插件根 models/。',
        repro: '在 plugin/models/ 放入 3dspeaker-eres2net-en.onnx 与 pyannote-segmentation-3-0.onnx 后：XIYOUNG_SPEAKER_BACKEND=campplus python lib/speaker_compare.py seg_a.mp3 seg_b.mp3 --json-only',
        expected: '若 models/ 下有可用 CAM++ 模型应使用它',
        actual: '找不到 CAM++ 模型文件（.onnx）',
      })
    } else {
      report.notes.push('CAM++ step skipped only because no real CAM++ model is installed; model root derivation is fixed in the working tree.')
    }
  }
  const autoDiar = findStep('speaker_diarize_pyannote_auto_unverified')
  if (autoDiar && autoDiar.detail && autoDiar.detail.waitedFullTimeout) {
    report.findings.push({
      id: 'diarize-wait-blocks-on-unverified',
      severity: 'medium',
      area: 'src/modules/speakers/jobs.js waitForDiarize + finishDiarize',
      summary: 'pyannote 自动估计（不给 speakers）时 finishDiarize 把 job.status 设为 "unverified"；但 waitForDiarize 只把 done/error 当作终态，speaker_diarize 工具因此会一直等到 waitSeconds 超时才返回（默认 300 秒），尽管任务早已完成。',
      repro: 'speaker_diarize({ source: seg_a.mp3, backend: "pyannote", waitSeconds: 10 })（不传 speakers）',
      expected: '任务完成后立即返回 resultStatus=unverified / ok=false',
      actual: '实际耗时≈waitSeconds（10s），返回 status=unverified、ok=false；toolbox_job({id}) 立即能查到 status=unverified',
      evidence: { elapsedMs: autoDiar.detail.elapsedMs, waitSeconds: autoDiar.detail.waitSeconds, toolboxJobStatus: autoDiar.detail.toolboxJob && autoDiar.detail.toolboxJob.status },
    })
  }
  report.notes = [
    'speaker_diarize(pyannote, speakers:2) 的实际返回是 resultStatus=needs_review / trustworthy=true（startDiarize 给子进程注入 XIYOUNG_RESULT_VERIFICATION=diarize-v1，且 countSource=call 通过 diarizeReview 的 verified 校验），不是 unverified；unverified 出现在不给 speakers 的自动估计调用（speaker_diarize_pyannote_auto_unverified 步骤）。',
    '本次为验证 pyannote 路径，临时把 handover 的 plugin/models/{pyannote-segmentation-3-0.onnx,3dspeaker-eres2net-en.onnx} 复制到 repo 的 models/（被 .gitignore 的 models/*.onnx 忽略），测完删除；仓库本身 models/ 只有 README.md。',
  ]

  // ---- 0.40 P1/P2 新增步骤的归因与备注 ----
  const toneProsody = findStep('p1_prosody_sound_event_query_tone')
  const toneAnalyze = findStep('p1_toolbox_analyze_sound_event_query_tone')
  const alignedStep = findStep('p2_speaker_diarize_aligned_qa')

  if (toneProsody && toneProsody.status === 'pass' && toneProsody.detail) {
    const d = toneProsody.detail
    const t = (d.soundEvents || []).find((e) => e && e.kind === 'tone') || null
    report.notes.push(
      '0.40 P1（p1_prosody_sound_event_query_tone）：ffmpeg 合成 2 秒 880Hz/16k/单声道 WAV（' + d.toneWav.path + '），'
      + 'prosody_analyze 传 soundEventQuery={kind:"tone",minHz:700,maxHz:1000,limit:1} → soundEvents 含 tone，'
      + 'freqHz=' + (t ? t.freqHz : 'n/a') + 'Hz，soundEventsTotal=' + d.soundEventsTotal
      + '，soundEventsTruncated=' + d.soundEventsTruncated + '，soundEventQuery 回显=' + JSON.stringify(d.soundEventQuery) + '。'
    )
  } else if (toneProsody && toneProsody.status === 'fail') {
    report.findings.push({
      id: 'prosody-sound-event-query',
      severity: 'high',
      area: 'src/modules/prosody/{tools,jobs}.js + lib/auris/cli.py soundEventQuery/soundEvents',
      summary: 'prosody_analyze 的 soundEventQuery 过滤没有按预期返回 tone 事件（freqHz≈880、total/truncated/query 回显）。',
      repro: 'prosody_analyze({ source: <ffmpeg sine 880Hz 2s 16k mono wav>, soundEventQuery: { kind: "tone", minHz: 700, maxHz: 1000, limit: 1 }, reuse: false })',
      expected: 'soundEvents=[{kind:"tone", freqHz≈880}]、soundEventsTotal=1、soundEventsTruncated=false、soundEventQuery 回显查询',
      actual: clipText(String(toneProsody.error || JSON.stringify(toneProsody.detail || {})), 800),
    })
  }

  if (toneAnalyze && toneAnalyze.status === 'pass' && toneAnalyze.detail) {
    const a = toneAnalyze.detail.audio || {}
    const t = (a.soundEvents || []).find((e) => e && e.kind === 'tone') || null
    report.notes.push(
      '0.40 P1（p1_toolbox_analyze_sound_event_query_tone）：toolbox_analyze({only:"audio", soundEventQuery:{kind:"tone",minHz:700,maxHz:1000,limit:1}, reuse:false}) '
      + '的 audio.soundEvents 同样被过滤（freqHz=' + (t ? t.freqHz : 'n/a') + 'Hz，total=' + a.soundEventsTotal
      + '，truncated=' + a.soundEventsTruncated + '），audio.soundEventQuery 回显=' + JSON.stringify(a.soundEventQuery)
      + ' → 之前 toolbox_analyze 漏传 --sound-event-query 的问题已修复。'
    )
  } else if (toneAnalyze && toneAnalyze.status === 'fail') {
    report.findings.push({
      id: 'toolbox-analyze-sound-event-query',
      severity: 'high',
      area: 'src/modules/toolbox/analyze.js 音频流水线 --sound-event-query 传参',
      summary: 'toolbox_analyze(only:"audio", soundEventQuery) 没把过滤后的声音事件带回：audio.soundEvents 为空/未过滤，或 audio.soundEventQuery 为空（--sound-event-query 未传到 prosody.py）。',
      repro: 'toolbox_analyze({ source: <ffmpeg sine 880Hz 2s 16k mono wav>, only: "audio", soundEventQuery: { kind: "tone", minHz: 700, maxHz: 1000, limit: 1 }, reuse: false })',
      expected: 'audio.soundEvents 含 1 条 tone（freqHz≈880），audio.soundEventQuery 回显查询，audio.soundEventsTotal=1',
      actual: clipText(String(toneAnalyze.error || JSON.stringify(toneAnalyze.detail || {})), 800),
    })
  }

  if (alignedStep && alignedStep.status === 'pass' && alignedStep.detail) {
    const d = alignedStep.detail
    report.notes.push(
      '0.40 P2（p2_speaker_diarize_aligned_qa）：speaker_diarize(pyannote, speakers:2, aligned:' + d.aligned + ') '
      + '的 resultStatus 仍为 ' + d.resultStatus + '（aligned 只加同簇问答结构冲突候选，不改变 unverified/needs_review 边界）；'
      + 'overlaps=' + d.overlapsCount + ' 段、tracks=' + d.tracksCount + ' 组、qaPairs=' + d.qaPairsCount
      + '、qaConflicts=' + d.qaConflictsCount + '、clusterHints 簇=' + JSON.stringify(d.clusterHintKeys)
      + '；渲染含 匿名候选组摘要/重叠候选/同簇问答结构冲突/候选组结构提示，且无身份确认措辞。'
    )
  } else if (alignedStep && alignedStep.status === 'fail') {
    report.findings.push({
      id: 'diarize-aligned-qa-hints',
      severity: 'medium',
      area: 'src/modules/speakers/{jobs,render,tools}.js + lib/speaker_diarize.py attach_qa_hints',
      summary: 'speaker_diarize 的 aligned 逐行对齐 JSON 没有产出/渲染同簇问答结构冲突候选，或改变了 resultStatus 边界/渲染出现身份确认措辞。',
      repro: 'speaker_diarize({ source: seg_b.mp3, backend: "pyannote", speakers: 2, aligned: <aligned-qa.json with 同簇疑问句→肯定回答> })',
      expected: 'resultStatus=needs_review；overlaps/tracks 为数组；qaPairs/qaConflicts 非空；clusterHints 含簇 "0"；渲染含 匿名候选组摘要/重叠候选/同簇问答结构冲突/候选组结构提示，且不含 身份已确认/已验证/就是同一个人',
      actual: clipText(String(alignedStep.error || JSON.stringify(alignedStep.detail || {})), 800),
    })
  }

  if (report.meta.proxyBypass && report.meta.proxyBypass.forcedNoProxy) {
    report.notes.push(
      '环境（本次运行）：shell 里没有 HTTP(S)_PROXY，但 Windows 注册表 ProxyEnable=1 / ProxyServer=127.0.0.1:7892 且该端口无人监听；'
      + 'Python/yt-dlp 的 urllib 会回退读注册表代理 → media_clip(B 站 URL) 报 WinError 10061（curl/node 直连正常）。'
      + '脚本因此在「无显式代理环境变量」时强制直连：process.env.NO_PROXY=*，并用 PYTHONPATH 注入 '
      + report.meta.proxyBypass.pythonShimDir + '/sitecustomize.py（插件 pythonEnv() 白名单不含 NO_PROXY，只透传 PYTHONPATH；'
      + 'yt-dlp.exe 是 pip 的 Python 启动器，同样吃这个 shim）。未改系统代理设置。'
    )
  }
}

const counts = { pass: 0, fail: 0, skip: 0 }
for (const s of report.steps) counts[s.status] = (counts[s.status] || 0) + 1
report.summary = {
  total: report.steps.length,
  ...counts,
  failed: report.steps.filter((s) => s.status === 'fail').map((s) => s.name),
  skipped: report.steps.filter((s) => s.status === 'skip').map((s) => s.name),
  totalMs: report.steps.reduce((n, s) => n + (s.ms || 0), 0),
}
report.meta.finishedAt = new Date().toISOString()
flush()

console.log(JSON.stringify(report.summary, null, 2))
console.log('report: ' + REPORT_PATH)
process.exit(report.summary.fail > 0 ? 1 : 0)

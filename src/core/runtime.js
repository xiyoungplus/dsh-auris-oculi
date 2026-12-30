/**
 * src/core/runtime.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { DSH_HOME } from './paths.js'
import { getConfig } from './config.js'
import { PYTHON_ENV_WHITELIST } from '../contracts/env.js'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'


function detectPython() {
  const candidates = [
    process.env.XIYOUNG_PYTHON,
    path.join(DSH_HOME, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'),
    path.join(DSH_HOME, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'bin', 'python3'),
    process.platform === 'win32' ? 'python.exe' : 'python3',
    'python'
  ].filter(Boolean)

  // 逐个解析成真实可执行路径，再按「能不能 import librosa」排序。
  // 光看存在不够：PATH 里的系统 Python 往往没装 librosa，
  // 直接选它会等到跑韵律分析时才崩，错误还很难懂。
  const resolved = []
  for (const candidate of candidates) {
    const full = candidate.includes('/') || candidate.includes('\\')
      ? (existsSync(candidate) ? candidate : null)
      : findCommand(candidate)
    if (full && !resolved.includes(full)) resolved.push(full)
  }
  for (const full of resolved) {
    if (pythonHasLibrosa(full)) return full
  }
  // 一个都没装 librosa 的话，仍返回第一个能跑的（视频分析只要有 Pillow 就够）
  if (resolved.length) return resolved[0]
  return process.platform === 'win32' ? 'python.exe' : 'python3'
}

/** 这个解释器能不能 import librosa。同步探测一次，结果缓存。 */
const librosaCache = new Map()
function pythonHasLibrosa(pythonPath) {
  if (librosaCache.has(pythonPath)) return librosaCache.get(pythonPath)
  let ok = false
  try {
    const res = spawnSync(pythonPath, ['-c', 'import librosa'], {
      timeout: 15000,
      windowsHide: true,
      stdio: 'ignore'
    })
    ok = res.status === 0
  } catch {
    ok = false
  }
  librosaCache.set(pythonPath, ok)
  return ok
}

/** 这个解释器能不能真正构造 Resemblyzer encoder。同步探测一次，结果缓存。 */
let resemblyzerProbe = null
function probeResemblyzer() {
  if (resemblyzerProbe !== null) return resemblyzerProbe
  try {
    // 只 import 会漏掉 torch.load 兼容性/权重文件缺失等问题；这里实际构造一次
    // VoiceEncoder，保证 doctor 的「可用」和 speaker_compare/prosody 的真实路径一致。
    const libDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'lib')
    const code = [
      'import sys',
      'sys.path.insert(0, ' + JSON.stringify(libDir) + ')',
      'from auris.speakers import load_speaker_encoder',
      'raise SystemExit(0 if load_speaker_encoder() is not None else 1)',
    ].join('; ')
    const res = spawnSync(PYTHON, ['-c', code], { timeout: 30000, windowsHide: true, stdio: 'ignore', env: pythonEnv() })
    resemblyzerProbe = res.status === 0
  } catch {
    resemblyzerProbe = false
  }
  return resemblyzerProbe
}

function findCommand(name, extraDirs = []) {
  const names = process.platform === 'win32'
    ? [name + '.exe', name + '.cmd', name + '.bat', name]
    : [name]
  const dirs = String(process.env.PATH || '')
    .split(path.delimiter)
    .filter(Boolean)
    .concat(extraDirs)
  for (const dir of dirs) {
    for (const candidate of names) {
      const full = path.join(dir, candidate)
      if (existsSync(full)) return full
    }
  }
  return null
}

function findYtDlp() {
  // 2026-12-30（B4）：显式环境变量最优先，和 Python 侧 find_ytdlp() 对齐。
  // 自定义路径（例如 G:\tools\yt-dlp.exe）只设 XIYOUNG_YTDLP 就能两边都认。
  const fromEnv = String(process.env.XIYOUNG_YTDLP || '').trim()
  if (fromEnv && existsSync(fromEnv)) return fromEnv
  const fromPath = findCommand('yt-dlp')
  if (fromPath) return fromPath
  // Windows 的 pip 用户安装位置；别的平台 pip 一般已经在 PATH 里了
  if (process.platform !== 'win32') return null
  const bases = [
    path.join(homedir(), 'AppData', 'Roaming', 'Python'),
    path.join(DSH_HOME, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'Scripts')
  ]
  for (const base of bases) {
    try {
      if (!existsSync(base)) continue
      // 前者是「Python3XX/Scripts/」，后者本身就是 Scripts 目录
      const direct = path.join(base, 'yt-dlp.exe')
      if (existsSync(direct)) return direct
      for (const entry of readdirSync(base)) {
        const candidate = path.join(base, entry, 'Scripts', 'yt-dlp.exe')
        if (existsSync(candidate)) return candidate
      }
    } catch {
      /* 这个位置没有 */
    }
  }
  return null
}

/**
 * 外部程序查找：显式环境变量最优先（存在才用），否则 PATH + 额外目录。
 *
 * 和 Python 侧 find_ffmpeg()/find_ytdlp() 的语义对齐：env 指向的路径不存在时
 * 不报错，忽略它继续走原有查找——用户写错路径不该让原本能用的 ffmpeg 消失。
 */
function findExternal(name, envKey, extraDirs = []) {
  const fromEnv = String(process.env[envKey] || '').trim()
  if (fromEnv && existsSync(fromEnv)) return fromEnv
  return findCommand(name, extraDirs)
}

/** ffmpeg/ffprobe 的额外查找目录（PATH 没刷新时用）。 */
function ffmpegSearchDirs() {
  const dirs = [path.join(process.env.ProgramData || 'C:\\ProgramData', 'chocolatey', 'bin')]
  // 手动解压 ffmpeg 的常见落点；Python 侧 find_ffmpeg() 也认这里。
  if (process.platform === 'win32') dirs.push('C:\\ffmpeg\\bin')
  return dirs
}

/** 找 ffmpeg：XIYOUNG_FFMPEG → PATH → chocolatey / C:\ffmpeg\bin。 */
function findFfmpeg() {
  return findExternal('ffmpeg', 'XIYOUNG_FFMPEG', ffmpegSearchDirs())
}

/** 找 ffprobe：XIYOUNG_FFPROBE → PATH → ffmpeg 所在目录 → 固定目录。 */
function findFfprobe() {
  // 用户只设了 XIYOUNG_FFMPEG 时，ffprobe 通常就在同一个 bin 目录里。
  const dirs = ffmpegSearchDirs()
  const ffmpeg = findFfmpeg()
  if (ffmpeg) dirs.unshift(path.dirname(ffmpeg))
  return findExternal('ffprobe', 'XIYOUNG_FFPROBE', dirs)
}

const PYTHON = detectPython()
const FFMPEG = findFfmpeg()
const YTDLP = findYtDlp()

/** 把 "90" / "1:30" / "0:01:30" 转成秒数。看不懂返回 null。
 *  这是 python 侧 parse_time 的 JS 镜像，只用于路由层的浅校验——
 *  真正的解析和边界检查在 video_watch.py 里，那边才对视频时长有认知。
 */
function timeToSeconds(value) {
  if (value === null || value === undefined || String(value).trim() === '') return null
  const parts = String(value).trim().split(':')
  const nums = parts.map((p) => Number(p))
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null
  if (nums.length === 1) return nums[0]
  if (nums.length === 2) return nums[0] * 60 + nums[1]
  if (nums.length === 3) return nums[0] * 3600 + nums[1] * 60 + nums[2]
  return null
}

/** 把生效配置注入成环境变量，供 python 子进程读。
 *
 *  python 侧不直接读 config.json——路径传递、编码、竞态都麻烦。
 *  统一由 Host 读好配置，用环境变量下发，python 只认环境变量。
 */
/**
 * 把"单次调用"的模型参数翻译成环境变量覆盖。
 *
 * 为什么走环境变量而不是 CLI：模型参数是所有 python 脚本共享的（video_watch.py
 * 和 prosody.py 都读 XIYOUNG_MODEL_*），但它们的 CLI 参数各叫各的名字。
 * 走 pythonEnv(extra) 这一层，一处生效、所有脚本受益，也不用给每个脚本都加 CLI 参数。
 */
function modelEnvOverrides(options = {}) {
  const extra = {}
  const numCtx = Number(options.numCtx)
  if (Number.isFinite(numCtx) && numCtx > 0) extra.XIYOUNG_MODEL_NUM_CTX = String(numCtx)
  const numPredict = Number(options.numPredict)
  if (Number.isFinite(numPredict) && numPredict > 0) extra.XIYOUNG_MODEL_NUM_PREDICT = String(numPredict)
  const timeoutSec = Number(options.timeoutSec)
  if (Number.isFinite(timeoutSec) && timeoutSec > 0) extra.XIYOUNG_MODEL_TIMEOUT_SEC = String(timeoutSec)
  if (options.modelHost) extra.XIYOUNG_MODEL_HOST = String(options.modelHost)
  return extra
}

/**
 * 把单次调用的 changes 阈值翻译成环境变量覆盖。
 * 和 modelEnvOverrides 同样的道理：prosody.py 读的是 XIYOUNG_CHANGES_*，
 * 给它加 6 个 CLI 参数不值当，走环境变量一层就够。
 */
function changesEnvOverrides(options = {}) {
  const extra = {}
  const map = [
    ['minPauseSec', 'XIYOUNG_CHANGES_MIN_PAUSE_SEC'],
    ['loudnessFloorDb', 'XIYOUNG_CHANGES_LOUDNESS_FLOOR_DB'],
    ['loudnessCeilDb', 'XIYOUNG_CHANGES_LOUDNESS_CEIL_DB'],
    ['minGapSec', 'XIYOUNG_CHANGES_MIN_GAP_SEC'],
    ['pitchJumpSemitone', 'XIYOUNG_CHANGES_PITCH_JUMP_SEMITONE'],
    ['registerMaxSemitone', 'XIYOUNG_CHANGES_REGISTER_MAX_SEMITONE'],
  ]
  for (const [key, envName] of map) {
    const raw = options[key]
    // P2 规范化会把未传的数字参数变成 null；Number(null)=0 会把默认阈值误覆盖成 0。
    // 只有真正给了值才发环境覆盖，让 python 侧继续使用配置默认。
    if (raw === undefined || raw === null || raw === '') continue
    const v = Number(raw)
    if (Number.isFinite(v) && v >= 0) extra[envName] = String(v)
  }
  return extra
}

/**
 * 子进程环境：白名单 + 插件命名空间 + 配置派生值。
 *
 * 合并顺序（后覆盖前）：
 *   1. 白名单里的系统/运行时项（只取宿主实际存在的）
 *   2. 宿主里所有 XIYOUNG_*（用户在环境里设的插件变量也透传，
 *      比如 XIYOUNG_FFMPEG / XIYOUNG_YTDLP / XIYOUNG_SENSEVOICE_DIR 不在配置里）
 *   3. 由生效配置派生的 XIYOUNG_*（config 是生效值，覆盖同名透传项）
 *   4. extra（单次调用的覆盖，如 modelEnvOverrides / changesEnvOverrides）
 */
function pythonEnv(extra = {}) {
  const c = getConfig()
  const env = {}
  // 1) 系统/运行时必需项
  for (const key of PYTHON_ENV_WHITELIST) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  // 2) 插件命名空间透传
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('XIYOUNG_')) env[key] = process.env[key]
  }
  // 3) 配置派生
  Object.assign(env, {
    PYTHONIOENCODING: 'utf-8',
    PYTHONUNBUFFERED: '1',
    // 2026-12-02：把 ffmpeg 所在目录加进子进程 PATH。
    //
    // 为什么：yt-dlp 分片下载（DASH）需要 ffmpeg 在 PATH 上。
    // 之前只有插件自己用绝对路径调 ffmpeg，子进程里没有，
    // 于是 yt-dlp 报 "ffmpeg is not installed"，退回整条下载并写出
    // video.f30080.mp4（不是 video.mp4），预下载检查就判「下载失败」。
    PATH: FFMPEG
      ? path.dirname(FFMPEG) + path.delimiter + (process.env.PATH || '')
      : (process.env.PATH || ''),
    // 模型
    XIYOUNG_MODEL_PROVIDER: String(c.model.provider || 'ollama'),
    XIYOUNG_MODEL_API_KEY: String(c.model.apiKey || ''),
    XIYOUNG_MODEL_NAME: String(c.model.name || 'qwen3.5:4b'),
    XIYOUNG_MODEL_HOST: String(c.model.host || ''),
    XIYOUNG_MODEL_NUM_CTX: String(c.model.numCtx || 8192),
    XIYOUNG_MODEL_NUM_PREDICT: String(c.model.numPredict || 600),
    XIYOUNG_MODEL_TIMEOUT_SEC: String(c.model.timeoutSec || 600),
    XIYOUNG_MODEL_MAX_CONCURRENCY: String(c.model.maxConcurrency ?? 1),
    // 视频：这一组之前漏了，导致 config 里的 video.* 对页面上发起的分析完全无效，
    // video_watch.py 只能回落到它自己的默认值（480 / 12 / 800）。
    XIYOUNG_VIDEO_HEIGHT: String(c.video.height || 480),
    XIYOUNG_VIDEO_SHEET_WIDTH: String(c.video.sheetWidth || 800),
    XIYOUNG_VIDEO_FRAME_WIDTH: String(c.video.frameWidth || 800),
    XIYOUNG_VIDEO_FRAMES_PER_SHEET: String(c.video.framesPerSheet || 4),
    XIYOUNG_VIDEO_MAX_SHEETS: String(c.video.maxSheets || 48),
    XIYOUNG_VIDEO_CONCURRENCY: String(c.video.concurrency || 1),
    // 抽帧密度控制（0.12.0）：原来只有 interval 一个旋钮，且 python 侧把它夹在 >=1 秒，
    // 短视频怎么调都是 1 秒/帧。现在这三个一起决定"看多细"。
    XIYOUNG_VIDEO_MIN_INTERVAL: String(c.video.minInterval ?? 1.0),
    XIYOUNG_VIDEO_DENSITY: String(c.video.density || 'budget'),
    XIYOUNG_VIDEO_SCENE_THRESHOLD: String(c.video.sceneThreshold ?? 0.3),
    XIYOUNG_VIDEO_PER_ROW: String(c.video.perRow || 2),
    // 音频
    XIYOUNG_AUDIO_CHUNK_SEC: String(c.audio.chunkSec || 8),
    XIYOUNG_AUDIO_VAD_BACKEND: String(c.audio.vadBackend || 'auto'),
    XIYOUNG_AUDIO_TRANSCRIBE_BACKEND: String(c.audio.transcribeBackend || 'auto'),
    XIYOUNG_AUDIO_POSTPROCESS: String(c.audio.postprocess ?? true),
    XIYOUNG_WHISPER_MODEL: String(c.audio.whisperModel || 'medium'),
    // 2026-12-06：Whisper 词级时间戳。默认开——实测能修「整秒占位时间戳」
    // （27/27 段整秒 → 1/28），最长段 21s → 7.96s。代价是 +64% 耗时。
    // 不暴露到配置页：这是草稿级参数，关掉只为极端性能场景。
    XIYOUNG_WHISPER_WORD_TIMESTAMPS: String(c.audio.whisperWordTimestamps ?? '1'),
    XIYOUNG_SKIP_TRANSCRIBE_ON_SILENCE: String(c.audio.skipTranscribeOnSilence ?? '1'),
    XIYOUNG_AUDIO_OVERLAP_SEC: String(c.audio.overlapSec || 0.5),
    XIYOUNG_AUDIO_F0_MIN: String(c.audio.f0Min || 75),
    XIYOUNG_AUDIO_F0_MAX: String(c.audio.f0Max || 400),
    XIYOUNG_AUDIO_LANGUAGE: String(c.audio.language || 'zh'),
    XIYOUNG_AUDIO_HOP: String(c.audio.hop || 0.01),
    // 说话人
    XIYOUNG_SPEAKER_DIARIZE_WINDOW: String(c.speaker.diarizeWindow || 2.0),
    XIYOUNG_SPEAKER_DIARIZE_BACKEND: String(c.speaker.diarizeBackend || 'resemblyzer'),
    XIYOUNG_SPEAKER_DIARIZE_SPEAKERS: String(c.speaker.diarizeSpeakers || 0),
    XIYOUNG_SPEAKER_DIARIZE_MIN_SPEAKERS: String(c.speaker.diarizeMinSpeakers || 0),
    XIYOUNG_SPEAKER_DIARIZE_MAX_SPEAKERS: String(c.speaker.diarizeMaxSpeakers || 0),
    XIYOUNG_SPEAKER_BACKEND: String(c.speaker.backend || 'auto'),
    XIYOUNG_SPEAKER_MODEL: String(c.speaker.modelPath || ''),
    // 变化点
    XIYOUNG_CHANGES_MIN_PAUSE_SEC: String(c.changes.minPauseSec || 0.4),
    XIYOUNG_CHANGES_LOUDNESS_FLOOR_DB: String(c.changes.loudnessFloorDb || 12),
    XIYOUNG_CHANGES_LOUDNESS_CEIL_DB: String(c.changes.loudnessCeilDb || 25),
    // 之前写成了 MINGAP（少一个下划线），prosody.py 读的是 MIN_GAP_SEC，于是这个配置项一直失效
    XIYOUNG_CHANGES_MIN_GAP_SEC: String(c.changes.minGapSec ?? 0.35),
    // 这两项以前是完全没人读的死键，现在 python 侧接了 cfg_num
    XIYOUNG_CHANGES_PITCH_JUMP_SEMITONE: String(c.changes.pitchJumpSemitone || 6.0),
    XIYOUNG_CHANGES_REGISTER_MAX_SEMITONE: String(c.changes.registerMaxSemitone || 12.0),
  })
  // 4) 单次调用覆盖
  return Object.assign(env, extra)
}

const FFPROBE = findFfprobe()

function runProcess(command, args, onLine, options = {}) {
  return new Promise((resolve) => {
    let child
    try {
      // ⚠️ 必须显式传 env，否则子进程拿不到 PYTHONIOENCODING。
      // 踩过的坑（2026-11-26）：这里原来只传 windowsHide 和 cwd，
      // python 在 Windows 上就按默认的 GBK 写 stdout/stderr，
      // Node 端 setEncoding('utf8') 去解 GBK 字节 → 中文全成乱码。
      // 表现是「数字能读、文字全废」，因为数字是 ASCII 不受影响。
      //
      // 所有 python 任务（video/prosody/clip/batch/cluster/diarize/bench）
      // 都走 pythonEnv()，那里有 PYTHONIOENCODING=utf-8；只有 runProcess
      // 这条路径（speaker_compare 在用）漏了。现在补上。
      child = spawn(command, args, {
        windowsHide: true,
        cwd: options.cwd,
        env: options.env || pythonEnv(),
      })
    } catch (error) {
      resolve({ code: -1, error: String(error && error.message ? error.message : error) })
      return
    }
    if (options.onChild) options.onChild(child)
    let tail = ''
    const handle = (chunk) => {
      const text = String(chunk).replace(/\r/g, '')
      tail = (tail + text).slice(-4000)
      if (onLine) onLine(text)
    }
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', handle)
    child.stderr.on('data', handle)
    child.on('error', (error) => resolve({ code: -1, error: String(error && error.message ? error.message : error), tail }))
    child.on('close', (code) => resolve({ code: code === null ? -1 : code, tail }))
  })
}

export { detectPython, librosaCache, pythonHasLibrosa, resemblyzerProbe, probeResemblyzer, findCommand, findExternal, findFfmpeg, findFfprobe, findYtDlp, PYTHON, FFMPEG, YTDLP, timeToSeconds, modelEnvOverrides, changesEnvOverrides, pythonEnv, FFPROBE, runProcess }

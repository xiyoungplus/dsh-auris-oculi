/**
 * src/modules/maintenance/download-models.js
 *
 * 可下载模型清单（原 apply() 内常量，行为不变）。
 */
import { fileURLToPath } from 'node:url'
import path from 'node:path'

/**
 * 可下载的模型清单（2026-12-02）。
 *
 * 给环境卡加「下载」按钮用。每个模型：
 *   url      官方直链
 *   to(dir)  解包/落盘目录（相对 DSH_HOME 或插件目录）
 *   after    下载后的动作：'none'（就是文件）或 'tar'（解包后删包）
 *
 * 来源：
 *   SenseVoice: sherpa-onnx 官方 release（k2-fsa），SHA256 已记录
 *   pyannote 分段 / ERes2Net: 本插件 models/README.md 的下载指引
 */
const DOWNLOADABLE_MODELS = {
  sensevoice: {
    name: 'SenseVoice 转写模型',
    affects: '语音转文字（prosody_analyze 的 transcript）',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2',
    sha256: '7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b952358d83dfd347e',
    sizeMB: 163,
    to: (home) => path.join(home, 'speech-to-text', 'sensevoice', 'models', 'sensevoice-onnx'),
    after: 'tar',
  },
  pyannoteSeg: {
    name: 'pyannote 分段模型',
    affects: '说话人分离的 pyannote 后端',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/pyannote-segmentation-3-0.onnx',
    sha256: null,
    sizeMB: 6,
    to: () => fileURLToPath(new URL('../../../models', import.meta.url)),
    after: 'none',
  },
  eres2net: {
    name: 'ERes2Net 说话人嵌入',
    affects: '说话人分离的 pyannote 后端',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker-eres2net-en.onnx',
    sha256: null,
    sizeMB: 26,
    to: () => fileURLToPath(new URL('../../../models', import.meta.url)),
    after: 'none',
  },
}

/**
 * 解析某个模型的候选下载地址（2026-12-30，B3）。
 *
 * 用户机器连不上 GitHub/HF，之前只能手动去 ModelScope 下。这里提供两条
 * 不改默认行为的环境变量出口（不写死任何不确定的镜像 URL）：
 *
 *   XIYOUNG_MODEL_URL_<KEY>   完整 URL，按模型单独覆盖（如
 *                             XIYOUNG_MODEL_URL_SENSEVOICE=https://.../x.tar.bz2）
 *   XIYOUNG_MODEL_MIRROR      一个或多个镜像项，逗号/分号/换行分隔。每一项
 *                             可以是目录前缀（如 https://mirror/models/），
 *                             也可以是完整文件 URL（可带查询参数、可改名）。
 *                             判定：以 / 结尾、或 basename 没有官方扩展名 →
 *                             前缀；basename 与官方同名或扩展名一致 → 完整 URL。
 *
 * 返回按优先级去重后的 http(s) 地址列表，最后一个是官方地址（兜底）。
 * 下载路由会依次尝试，全部失败才报错。
 */
function _urlPathname(url) {
  try {
    return new URL(String(url)).pathname || ''
  } catch {
    return String(url || '').split(/[?#]/)[0]
  }
}

function _baseName(pathname) {
  const parts = String(pathname || '').split('/')
  return parts[parts.length - 1] || ''
}

/** 从下载 URL 取落盘文件名：用 pathname，不把 ?token=... 当文件名。 */
function modelDownloadFileName(url, model) {
  const fromUrl = _baseName(_urlPathname(url))
  if (fromUrl) return fromUrl
  return _baseName(_urlPathname(model && model.url)) || 'model.bin'
}

function _officialFileExt(fileName) {
  const lower = String(fileName || '').toLowerCase()
  for (const ext of ['.tar.bz2', '.tar.gz', '.tar.xz', '.tbz2', '.tgz']) {
    if (lower.endsWith(ext)) return ext
  }
  const dot = lower.lastIndexOf('.')
  return dot >= 0 ? lower.slice(dot) : ''
}

function modelDownloadUrls(key, model) {
  const out = []
  const push = (value) => {
    const s = String(value || '').trim()
    if (!/^https?:\/\//i.test(s)) return
    if (!out.includes(s)) out.push(s)
  }
  push(process.env['XIYOUNG_MODEL_URL_' + String(key || '').toUpperCase()])
  const official = String((model && model.url) || '')
  const fileName = _baseName(_urlPathname(official))
  const fileExt = _officialFileExt(fileName)
  for (const raw of String(process.env.XIYOUNG_MODEL_MIRROR || '').split(/[,;\r\n]+/)) {
    const entry = raw.trim()
    if (!entry || !/^https?:\/\//i.test(entry)) continue
    const pathname = _urlPathname(entry)
    const base = _baseName(pathname)
    // 明确是目录前缀
    if (pathname.endsWith('/')) {
      if (fileName) push(entry.replace(/\/+$/, '') + '/' + fileName)
      continue
    }
    // 完整文件 URL：文件名与官方相同，或扩展名与官方一致（允许镜像改名）
    const looksLikeFile = (fileName && base === fileName)
      || (fileExt && base.toLowerCase().endsWith(fileExt))
    if (looksLikeFile) push(entry)
    else if (fileName) push(entry.replace(/\/+$/, '') + '/' + fileName)
  }
  push(official)
  return out
}

/**
 * 按顺序尝试候选地址，返回第一个成功响应（2026-12-30 复核补修）。
 * 单独提出来是为了能在测试里注入假 fetch 验证「镜像失败 → 官方兜底」。
 */
async function fetchFirstAvailable(urls, fetchImpl) {
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch
  const errors = []
  for (const url of Array.isArray(urls) ? urls : []) {
    try {
      const resp = await doFetch(url, { redirect: 'follow' })
      if (resp && resp.ok) return { resp, url, error: null }
      errors.push('HTTP ' + (resp && resp.status != null ? resp.status : '?') + '：' + url)
    } catch (error) {
      errors.push(String(error && error.message ? error.message : error) + '：' + url)
    }
  }
  return { resp: null, url: null, error: errors.length ? errors.join('；') : null }
}

export { DOWNLOADABLE_MODELS, modelDownloadUrls, modelDownloadFileName, fetchFirstAvailable }

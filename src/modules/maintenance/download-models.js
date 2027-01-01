/**
 * src/modules/maintenance/download-models.js
 *
 * 可下载模型清单（2026-12-30：多文件 + 内置 ModelScope 镜像）。
 *
 * 每个模型：
 *   name / affects        环境卡与 doctor 展示用
 *   to(dir)               落盘目录（相对 DSH_HOME 或插件目录）
 *   files: [{ name, urls, official, sha256, size }]
 *       name      本地文件名（镜像目录前缀也按它拼）
 *       urls      内置镜像地址（按顺序，国内优先）
 *       official  官方地址（兜底，最后尝试）
 *       sha256    可空；有就校验
 *       size      精确字节数，可空；有就校验
 *   archive: { name, urls, official, sha256, sizeMB, after: 'tar', moves }
 *       主文件全部失败后的整包兜底（SenseVoice / pyannoteSeg 的官方 tar）。
 *       moves: [{ from, to }] 只把包内指定成员改名搬出来，其余不留。
 *   bundle: [key, ...]     组合条目（pyannote = pyannoteSeg + eres2net）
 *
 * 兼容字段 url / sha256 / sizeMB / after 仍保留（老调用方只读这些）。
 *
 * 来源（2026-12-30 实测，全部匿名、无 token）：
 *   SenseVoice / punct / pyannoteSeg：ModelScope 国内直连；
 *     SenseVoice 与 pyannoteSeg 另有官方 GitHub tar 兜底
 *   ERes2Net / CAM++：ModelScope 没有 sherpa-onnx 可用的 ONNX（只有 PyTorch 文件，
 *                     不能直接用），只能走官方 GitHub，无内置镜像。
 */
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const MODELSCOPE = 'https://www.modelscope.cn/models'
const GITHUB_RELEASE = 'https://github.com/k2-fsa/sherpa-onnx/releases/download'

const SENSEVOICE_REPO = MODELSCOPE + '/pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue/resolve/master'
const PUNCT_REPO = MODELSCOPE + '/csukuangfj/sherpa-onnx-punct-ct-transformer-zh-en-vocab272727-2024-04-12/resolve/master'
const PYANNOTE_SEG_REPO = MODELSCOPE + '/pengzhendong/sherpa-onnx-pyannote-segmentation-3-0/resolve/master'

const SENSEVOICE_TAR_URL = GITHUB_RELEASE + '/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2'
const SENSEVOICE_TAR_SHA256 = '7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b952358d83dfd347e'
// 官方 release 里没有裸 pyannote-segmentation-3-0.onnx（旧 URL 404），只有 tar.bz2；
// 包里 sherpa-onnx-pyannote-segmentation-3-0/model.onnx 与 ModelScope 的 model.onnx 同一 SHA-256。
const PYANNOTE_SEG_TAR_URL = GITHUB_RELEASE + '/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2'
const PYANNOTE_SEG_TAR_SHA256 = '24615ee884c897d9d2ba09bb4d30da6bb1b15e685065962db5b02e76e4996488'
// 官方 release 里没有 3dspeaker-eres2net-en.onnx 这个文件名（旧 URL 404）；
// 实际资产是 3dspeaker_speech_eres2net_sv_en_voxceleb_16k.onnx（26,485,264 B）。
const ERES2NET_URL = GITHUB_RELEASE + '/speaker-recongition-models/3dspeaker_speech_eres2net_sv_en_voxceleb_16k.onnx'
const CAMPPLUS_URL = GITHUB_RELEASE + '/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx'

const PLUGIN_MODELS = () => fileURLToPath(new URL('../../../models', import.meta.url))

/**
 * 可下载的模型清单。
 *
 * 内置顺序（每个文件）：XIYOUNG_MODEL_URL_<KEY> 单文件覆盖 → 内置 ModelScope 镜像
 * → XIYOUNG_MODEL_MIRROR → 官方 GitHub。
 */
const DOWNLOADABLE_MODELS = {
  sensevoice: {
    name: 'SenseVoice 转写模型',
    affects: '语音转文字（prosody_analyze 的 transcript）',
    // ModelScope 仓库是平铺文件，没有 tar.bz2；两个文件直接落盘。
    files: [
      {
        name: 'model.int8.onnx',
        urls: [SENSEVOICE_REPO + '/model.int8.onnx'],
        official: [],
        size: 239233841,
        sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51',
      },
      {
        name: 'tokens.txt',
        urls: [SENSEVOICE_REPO + '/tokens.txt'],
        official: [],
        size: 315894,
        sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc',
      },
    ],
    // 兜底：官方 GitHub tar（163 MB），解包出上面两个文件。
    archive: {
      name: 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2',
      urls: [],
      official: [SENSEVOICE_TAR_URL],
      size: null,
      sizeMB: 163,
      sha256: SENSEVOICE_TAR_SHA256,
      after: 'tar',
    },
    to: (home) => path.join(home, 'speech-to-text', 'sensevoice', 'models', 'sensevoice-onnx'),
    // 兼容旧字段（tar 时代）
    url: SENSEVOICE_TAR_URL,
    sha256: SENSEVOICE_TAR_SHA256,
    sizeMB: 163,
    after: 'tar',
  },
  punct: {
    name: '标点模型（CT-Transformer）',
    affects: '转写后处理（简体 + 标点；缺它原转写仍可用，回执会标明降级）',
    files: [
      {
        name: 'model.onnx',
        urls: [PUNCT_REPO + '/model.onnx'],
        official: [],
        size: 294372519,
        sha256: 'e93593a6dbd69a07f8734ef269dbe861a379755f8d1c8354719432116f2c44bd',
      },
      {
        name: 'tokens.json',
        urls: [PUNCT_REPO + '/tokens.json'],
        official: [],
        size: 4207480,
        sha256: 'c960ab87bccea4aa15cf49a59f71973c2c330b46668048cd8da253749ec71ee3',
      },
    ],
    // 落盘目录与 TOOLBOX_HOME/models/punct-ct-transformer 一致（0.40.0 起 TOOLBOX_HOME = DSH_HOME/auris-oculi）
    to: (home) => path.join(home, 'auris-oculi', 'models', 'punct-ct-transformer'),
    // 兼容旧字段（新条目，给出第一主文件的地址）
    url: PUNCT_REPO + '/model.onnx',
    sha256: 'e93593a6dbd69a07f8734ef269dbe861a379755f8d1c8354719432116f2c44bd',
    sizeMB: 285,
    after: 'none',
  },
  pyannoteSeg: {
    name: 'pyannote 分段模型',
    affects: '说话人分离的 pyannote 后端',
    files: [
      {
        // ModelScope 远端叫 model.onnx；插件只认文件名含 pyannote/segmentation 的 ONNX，
        // 所以落盘必须改名。不要用 model.int8.onnx。
        name: 'pyannote-segmentation-3-0.onnx',
        urls: [PYANNOTE_SEG_REPO + '/model.onnx'],
        official: [],
        size: 5992913,
        sha256: '220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079',
      },
    ],
    // 官方 GitHub 兜底是 tar.bz2（6,958,444 B），解包后只把
    // sherpa-onnx-pyannote-segmentation-3-0/model.onnx 改名搬到 models/，
    // 不把包里的 model.int8.onnx 和脚本留在插件目录。
    archive: {
      name: 'sherpa-onnx-pyannote-segmentation-3-0.tar.bz2',
      urls: [],
      official: [PYANNOTE_SEG_TAR_URL],
      size: 6958444,
      sizeMB: 7,
      sha256: PYANNOTE_SEG_TAR_SHA256,
      after: 'tar',
      moves: [{ from: 'sherpa-onnx-pyannote-segmentation-3-0/model.onnx', to: 'pyannote-segmentation-3-0.onnx' }],
    },
    to: () => PLUGIN_MODELS(),
    // 兼容旧字段（官方整包）
    url: PYANNOTE_SEG_TAR_URL,
    sha256: PYANNOTE_SEG_TAR_SHA256,
    sizeMB: 7,
    after: 'tar',
  },
  eres2net: {
    name: 'ERes2Net 说话人嵌入',
    affects: '说话人分离的 pyannote 后端',
    files: [
      {
        // 官方资产名是 3dspeaker_speech_eres2net_sv_en_voxceleb_16k.onnx；
        // 插件按本地名 3dspeaker-eres2net-en.onnx 查找，所以下载后改名落盘。
        name: '3dspeaker-eres2net-en.onnx',
        urls: [],
        official: [ERES2NET_URL],
        size: 26485264,
        sha256: null,
      },
    ],
    to: () => PLUGIN_MODELS(),
    // 兼容旧字段
    url: ERES2NET_URL,
    sha256: null,
    sizeMB: 26,
    after: 'none',
  },
  campplus: {
    name: 'CAM++ 说话人嵌入',
    affects: 'speaker_compare 的 campplus 后端（更准）',
    files: [
      {
        name: '3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx',
        urls: [],
        official: [CAMPPLUS_URL],
        size: 28281139,
        sha256: null,
      },
    ],
    to: () => PLUGIN_MODELS(),
    // 兼容旧字段
    url: CAMPPLUS_URL,
    sha256: null,
    sizeMB: 27,
    after: 'none',
  },
  /**
   * 组合条目：环境卡的「说话人分离模型」一个按钮下两个文件。
   * 拆开也能单独下载（pyannoteSeg / eres2net）。
   */
  pyannote: {
    name: 'pyannote 说话人分离模型包',
    affects: '说话人分离的 pyannote 后端',
    bundle: ['pyannoteSeg', 'eres2net'],
    to: () => PLUGIN_MODELS(),
  },
}

/**
 * 解析某个模型文件的候选下载地址（2026-12-30，多文件版）。
 *
 * 优先级：XIYOUNG_MODEL_URL_<KEY> → 内置镜像（ModelScope）→ XIYOUNG_MODEL_MIRROR
 * → 官方地址。返回去重后的 http(s) 列表；下载路由按顺序尝试，全部失败才换下一个文件。
 *
 * XIYOUNG_MODEL_URL_<KEY>（保持旧语义）：
 *   - 单文件模型：直接覆盖该文件的第一个候选；
 *   - 带整包 archive 的模型（SenseVoice）：指向整包（tar），由 resolveModelPlan 直接走整包；
 *   - 多文件模型（punct）：只支持以 / 结尾的目录前缀，会拼上每个文件名；
 *     单个 URL 无法同时对应多个文件，忽略。
 *
 * XIYOUNG_MODEL_MIRROR：一个或多个镜像项，逗号/分号/换行分隔。
 *   - 以 / 结尾，或末段不是同名/同扩展名的文件 → 目录前缀，拼上 file.name；
 *   - 完整文件 URL（末段与 file.name 同名，或扩展名一致）→ 原样使用，
 *     允许改名和带 ?token=... 查询参数。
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

function _envOverride(key) {
  return String(process.env['XIYOUNG_MODEL_URL_' + String(key || '').toUpperCase()] || '').trim()
}

/** 从下载 URL 取落盘文件名：用 pathname，不把 ?token=... 当文件名。 */
function modelDownloadFileName(url, model) {
  const fromUrl = _baseName(_urlPathname(url))
  if (fromUrl) return fromUrl
  if (model && Array.isArray(model.files) && model.files[0] && model.files[0].name) {
    return model.files[0].name
  }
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

function modelDownloadUrls(key, model, file) {
  const files = model && Array.isArray(model.files) ? model.files : []
  const target = file || files[0] || model || {}
  const name = String(target.name || '') || _baseName(_urlPathname(model && model.url)) || 'model.bin'
  const ext = _officialFileExt(name)
  const out = []
  const push = (value) => {
    const s = String(value || '').trim()
    if (!/^https?:\/\//i.test(s)) return
    if (!out.includes(s)) out.push(s)
  }

  const override = _envOverride(key)
  if (/^https?:\/\//i.test(override)) {
    if (target.override) {
      for (const u of target.override) push(u)
    } else if (files.length <= 1) {
      // 单文件模型：直接覆盖（旧语义）
      push(override)
    } else if (target.after) {
      // 整包兜底（SenseVoice tar）：旧语义里 XIYOUNG_MODEL_URL_<KEY> 指的就是整包
      push(override)
    } else if (/\/$/.test(override)) {
      // 多文件模型：只接受目录前缀
      push(override.replace(/\/+$/, '') + '/' + name)
    }
  }

  for (const u of target.urls || []) push(u)

  for (const raw of String(process.env.XIYOUNG_MODEL_MIRROR || '').split(/[,;\r\n]+/)) {
    const entry = raw.trim()
    if (!entry || !/^https?:\/\//i.test(entry)) continue
    const pathname = _urlPathname(entry)
    const base = _baseName(pathname)
    // 明确是目录前缀
    if (pathname.endsWith('/')) {
      push(entry.replace(/\/+$/, '') + '/' + name)
      continue
    }
    // 完整文件 URL：文件名与本地名相同，或扩展名一致（允许镜像改名）
    const looksLikeFile = (name && base === name)
      || (ext && base.toLowerCase().endsWith(ext))
    if (looksLikeFile) push(entry)
    else push(entry.replace(/\/+$/, '') + '/' + name)
  }

  for (const u of target.official || []) push(u)

  // 旧式模型对象（只有 url，没有 files）：保持原行为
  if (!target.urls && !target.official && model && model.url) push(model.url)

  return out
}

/**
 * 某个模型本次实际要走的计划（2026-12-30）。
 *
 * 旧语义：XIYOUNG_MODEL_URL_<KEY> 是整包（SenseVoice 为 tar）的单文件覆盖。
 * 一旦设置，直接走整包，不再先试 ModelScope 分文件下载，避免用户的内网镜像被跳过。
 */
function resolveModelPlan(key, model) {
  const files = model && Array.isArray(model.files) ? model.files : []
  const archive = model && model.archive ? model.archive : null
  const override = _envOverride(key)
  if (archive && /^https?:\/\//i.test(override)) {
    return { files: [], archive }
  }
  return { files, archive }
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

export {
  DOWNLOADABLE_MODELS,
  modelDownloadUrls,
  modelDownloadFileName,
  resolveModelPlan,
  fetchFirstAvailable,
}

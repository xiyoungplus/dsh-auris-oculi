/**
 * src/core/sources.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { cfg } from './config.js'
import { isImagePath } from './media.js'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import path from 'node:path'


function normalizeInput(raw) {
  const text = String(raw || '').trim()
  if (/^BV[0-9A-Za-z]+$/.test(text)) return 'https://www.bilibili.com/video/' + text
  try {
    const url = new URL(text)
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.toString()
  } catch {
    /* not a URL */
  }
  return null
}

function isAllowedHost(url) {
  try {
    const host = new URL(url).hostname.toLowerCase()
    return host === 'bilibili.com' || host.endsWith('.bilibili.com') || host === 'b23.tv' || host.endsWith('.b23.tv')
  } catch {
    return false
  }
}

/**
 * 下载前校验来源主机（2026-12-10 安全加固）。
 *
 * 风险：之前 isAllowedHost() 写了但从未被调用，任何 http/https 直链
 *   都会进 yt-dlp 拉取——包括内网地址，形成任意地址下载面。
 *
 * 策略：B 站域名（bilibili.com / b23.tv）始终放行；其它 http/https 直链
 *   默认拒绝，需显式开开关（download.allowDirectUrl / 工具参数 allowDirectUrl）才放行。
 *   本地路径不涉及下载，直接放行。
 *
 * 不通过时抛错，报错里写清解决方式，避免用户拿到一个看不懂的失败。
 */
function assertDownloadHostAllowed(source, allowDirect) {
  const parsed = normalizeSource(source)
  if (!parsed || parsed.kind !== 'url') return   // 本地路径 / 无法识别：不涉及下载
  if (isAllowedHost(parsed.url)) return
  const allowed = allowDirect === true || cfg('download', 'allowDirectUrl', false) === true
  if (allowed) return
  throw new Error(
    '下载白名单：仅允许 bilibili.com / b23.tv 的链接，该链接的主机不在其中。' +
    '确需下载其它直链，请传 allowDirectUrl:true（或在配置里把 download.allowDirectUrl 设为 true）。'
  )
}

function normalizeSource(raw) {
  const text = String(raw || '').trim().replace(/^"(.*)"$/, '$1').trim()
  if (!text) return null
  if (/^file:\/\//i.test(text)) {
    try {
      const p = fileURLToPath(text)
      // 2026-12-07：图片在 kind 上仍算 local（调用方都按 local 取 path），
      // 但加 isImage 标记，让识图流水线知道该走哪条路。
      return { kind: 'local', path: p, isImage: isImagePath(p) }
    } catch {
      return null
    }
  }
  if (text.startsWith('~')) {
    const p = path.join(homedir(), text.slice(1))
    return { kind: 'local', path: p, isImage: isImagePath(p) }
  }
  if (/^[a-zA-Z]:[\\/]/.test(text) || text.startsWith('\\\\') || text.startsWith('/')) {
    return { kind: 'local', path: text, isImage: isImagePath(text) }
  }
  if (/^BV[0-9A-Za-z]+$/.test(text)) return { kind: 'url', url: 'https://www.bilibili.com/video/' + text }
  try {
    const url = new URL(text)
    if (url.protocol === 'http:' || url.protocol === 'https:') return { kind: 'url', url: url.toString() }
  } catch {
    /* not a URL */
  }
  try {
    const resolved = path.resolve(text)
    if (existsSync(resolved)) return { kind: 'local', path: resolved, isImage: isImagePath(resolved) }
  } catch {
    /* unresolvable */
  }
  return null
}

export { normalizeInput, isAllowedHost, assertDownloadHostAllowed, normalizeSource }

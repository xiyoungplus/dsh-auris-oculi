/**
 * src/core/media.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { FFPROBE } from './runtime.js'
import { IMAGE_EXTS } from '../contracts/media.js'
import { spawn, spawnSync } from 'node:child_process'
import path from 'node:path'


/** 路径是不是图片文件（按扩展名判断）。 */
function isImagePath(p) {
  if (!p) return false
  return IMAGE_EXTS.has(path.extname(String(p)).toLowerCase())
}

function parseSeconds(value) {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  const text = String(value).trim()
  if (!text) return null
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text)
  const parts = text.split(':').map((piece) => piece.trim())
  if (parts.length < 2 || parts.length > 3) return null
  const nums = parts.map((piece) => Number(piece))
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null
  return parts.length === 3
    ? nums[0] * 3600 + nums[1] * 60 + nums[2]
    : nums[0] * 60 + nums[1]
}

function formatClock(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0))
  const hh = Math.floor(total / 3600)
  const mm = Math.floor((total % 3600) / 60)
  const ss = total % 60
  const pad = (n) => String(n).padStart(2, '0')
  return (hh > 0 ? pad(hh) + ':' : '') + pad(mm) + ':' + pad(ss)
}

/** 同步探测时长（毫秒级，用于参数校验）。探测失败返回 0。 */
function probeDurationSync(file) {
  if (!FFPROBE) return 0
  try {
    const res = spawnSync(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration',
      '-of', 'default=nw=1:nk=1', file], { timeout: 15000, windowsHide: true, encoding: 'utf8' })
    if (res.status !== 0) return 0
    const value = Number(String(res.stdout || '').trim())
    return Number.isFinite(value) && value > 0 ? value : 0
  } catch {
    return 0
  }
}

function probeMedia(file) {
  return new Promise((resolve) => {
    if (!FFPROBE) return resolve(null)
    let out = ''
    let child
    try {
      child = spawn(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { windowsHide: true })
    } catch {
      return resolve(null)
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { out += chunk })
    child.on('error', () => resolve(null))
    child.on('close', () => {
      try {
        const data = JSON.parse(out || '{}')
        const streams = Array.isArray(data.streams) ? data.streams : []
        const video = streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic))
        const audio = streams.find((s) => s.codec_type === 'audio')
        resolve({
          duration: Number(data.format && data.format.duration) || 0,
          size: Number(data.format && data.format.size) || 0,
          formatName: (data.format && data.format.format_name) || '',
          hasVideo: Boolean(video),
          hasAudio: Boolean(audio),
          width: video ? Number(video.width) || 0 : 0,
          height: video ? Number(video.height) || 0 : 0,
          videoCodec: video ? String(video.codec_name || '') : '',
          audioCodec: audio ? String(audio.codec_name || '') : ''
        })
      } catch {
        resolve(null)
      }
    })
  })
}

function safeFileName(raw) {
  const base = String(raw || '').trim().replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '')
  return base.slice(0, 80)
}

export { isImagePath, parseSeconds, formatClock, probeDurationSync, probeMedia, safeFileName }

/**
 * src/contracts/media.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */

const MAX_CLIP_SECONDS = 3600
const MEDIA_EXT = new Set(['.mp4', '.mkv', '.webm', '.mov', '.avi', '.flv', '.ts', '.m4v', '.mp3', '.m4a', '.aac', '.wav', '.flac', '.ogg', '.opus', '.wma'])

/**
 * 图片后缀（2026-12-07 识图入口）。
 * 只认扩展名——图片和音频/视频靠扩展名区分，这是唯一可靠的判据。
 */
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif', '.tif', '.tiff'])

export { MAX_CLIP_SECONDS, MEDIA_EXT, IMAGE_EXTS }

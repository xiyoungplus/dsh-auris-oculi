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

export { DOWNLOADABLE_MODELS }

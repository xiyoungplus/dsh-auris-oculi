/**
 * src/core/paths.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import path from 'node:path'


const SCRIPT = fileURLToPath(new URL('../../lib/video_watch.py', import.meta.url))
// 2026-12-07 识图入口：图片走自己的脚本，不复用 video_watch.py
//（它的入口假定输入是视频，喂图片会被 ffmpeg 当成视频流报错）。
const IMAGE_SCRIPT = fileURLToPath(new URL('../../lib/image_watch.py', import.meta.url))

// ---------------------------------------------------------------------------
// 模型能力探测（2026-11-29）
//
// 为什么需要：DSH 的 health.dshModels 里 canSeeImage 只是**声明**，
// 实测 22 个标着 true 的模型里只有 10 个真能识图。
//
// 最典型：loomy 的三个模型全标 canSeeImage=true，实际全部拒答
//        （"我是一个纯文本模型，无法查看图片"）。
//
// 所以必须**真的发一张图**，看它能不能完成任务。
//
// 探测图是插件自带的 assets/probe-sheet.jpg：
//   2×2 四格，四色背景 + 中央大字 + 左上时间戳 + 右下编号
//   实测三个可用模型都是 9/9 全对，拒答的模型 0/9。
//
// 判据只在「能不能干这活」，不管准确率——
// 实测小字识别极不稳定（同一水印 60 张里 14 种读法），
// 但那是能力边界问题，不是「能不能用」的问题。
// ---------------------------------------------------------------------------
const PROBE_SHEET = fileURLToPath(new URL('../../assets/probe-sheet.jpg', import.meta.url))

// DSH 的数据根目录：优先用它自己的 DSH_HOME，回退到 ~/.dsh。
// 写死 homedir()/.dsh 在自定义安装位置（或换了 DSH_HOME）时会指错地方。
const DSH_HOME = process.env.DSH_HOME || path.join(homedir(), '.dsh')
// 0.40.0 命名迁移：数据目录 ~/.dsh/xiyoungtools → ~/.dsh/auris-oculi。
// TOOLBOX_HOME 导出名保留，避免大量 import 改动；它现在指向 AURIS_HOME。
const AURIS_HOME = path.join(DSH_HOME, 'auris-oculi')
const TOOLBOX_HOME = AURIS_HOME

const CONFIG_PATH = process.env.XIYOUNG_CONFIG
  ? path.resolve(process.env.XIYOUNG_CONFIG)
  : path.join(TOOLBOX_HOME, 'config.json')

// 旧数据目录（按新→旧顺序迁移）：0.2.0 的 xiyoungtools 与更早的 xiyoung-toolbox。
const LEGACY_TOOLBOX_HOME = path.join(DSH_HOME, 'xiyoungtools')
const LEGACY_HOME = path.join(DSH_HOME, 'xiyoung-toolbox')
const LEGACY_HOMES = [LEGACY_TOOLBOX_HOME, LEGACY_HOME]
const WORK_ROOT = process.env.XIYOUNG_WORK_ROOT || path.join(TOOLBOX_HOME, 'runs')

// ---------------------------------------------------------------------------
// 一站式分析：一个视频/音频文件，同时做画面和声音
//
// 原来的问题：想做视频+音频得调两次工具、传两次同样的路径，
// 还得自己拼两份报告。
//
// 现在一个调用：
//   toolbox_analyze({ source: "D:\\video.mp4" })
//   → 画面：逐帧观看 + 摘要
//   → 声音：转写 + 韵律 + 变化点 + 说话人
//   → 一份合并报告
//
// 只给本地文件或直链；B 站链接仍建议用 video_summary（它有下载和元信息）。
// ---------------------------------------------------------------------------

const ANALYZE_ROOT = process.env.XIYOUNG_ANALYZE_ROOT || path.join(TOOLBOX_HOME, 'analyze')
// ---------------------------------------------------------------------------
// 片段截取：本地文件 / 直链 / B 站链接 → 截取指定起始与长度的片段
// ---------------------------------------------------------------------------

const CLIP_ROOT = process.env.XIYOUNG_CLIP_ROOT || path.join(TOOLBOX_HOME, 'clips')


// ---------------------------------------------------------------------------
// 韵律分析（第二层）：响度 + 基频 + 微颤 + 清浊三分类，全部本机算
// ---------------------------------------------------------------------------

const PROSODY_ROOT = process.env.XIYOUNG_PROSODY_ROOT || path.join(TOOLBOX_HOME, 'prosody')
const PROSODY_SCRIPT = fileURLToPath(new URL('../../lib/prosody.py', import.meta.url))
// P2：韵律结果复用索引。任务输出目录单独按内容哈希映射，索引本身只存小元数据。
const PROSODY_CACHE_ROOT = process.env.XIYOUNG_PROSODY_CACHE_DIR
  ? path.resolve(String(process.env.XIYOUNG_PROSODY_CACHE_DIR))
  : path.join(TOOLBOX_HOME, 'cache', 'prosody')
const PROSODY_REUSE_INDEX_PATH = path.join(PROSODY_CACHE_ROOT, 'reuse-index.json')

// ---------------------------------------------------------------------------
// used_flag 回填（2026-12-05，《坚耳方案》3.2 / 4.1 E2 / 4.2 T2）
//
// 锚点表已经在 prosody.py 里落地（commit 850ea8b），但 used_flag 固定 null：
// 没有回填机制，耳朵就不知道「这次生成到底取用了哪几个单元」，
// 于是 T2（锚点错配 / 假听见）永远检测不出来——4.2 要求它「主动报得出」，
// 报不出的原因不是判据不够，而是那份「用了没用」的账根本没人记。
//
// 三条设计约束，都是为了「回填」这两个字不作假：
//
//   1. 回填只发生在生成之后。插件绝不预填（「不要在生成前预填」）——
//      生成前写下的 used_flag 只能是从生成文本里猜的，那是编数据。
//   2. 这份账与锚点表本身分开存。anchors/ 只放「哪几个用上了」，
//      prosody.json 里 build_anchor_table 的字段定义一个字不动（3.2 是规范）。
//   3. 没标记 = null，不是 false。「未判定」和「明确没用上」是两件事：
//      false 会让 T2 把一个从没被核过的单元判成「错配」，那是假故障。
// ---------------------------------------------------------------------------

const ANCHOR_ROOT = process.env.XIYOUNG_ANCHOR_ROOT || path.join(TOOLBOX_HOME, 'anchors')

// ---------------------------------------------------------------------------
// 标注：给一段声音打上"催 / 试探 / 随口"之类的标签，攒成第三层的对照样本
// ---------------------------------------------------------------------------

const LABEL_ROOT = process.env.XIYOUNG_LABEL_ROOT || path.join(TOOLBOX_HOME, 'labels')
const LABELS_FILE = path.join(LABEL_ROOT, 'labels.json')

/** kind → 根目录。labels 故意不在这里：标注是唯一不可再生数据，任何清理都不碰它。 */
// 下载缓存（0.21.0 新增）。结构和其他任务目录不同：
// 别的 root/ 下每个子目录是一次任务，这里 root/ 下直接是平铺的 mp4。
// 所以用单独的清理函数，不塞进 cleanKind。
const VIDEO_CACHE_ROOT = process.env.XIYOUNG_VIDEO_CACHE_DIR
  ? path.resolve(String(process.env.XIYOUNG_VIDEO_CACHE_DIR))
  : path.join(TOOLBOX_HOME, 'cache', 'video')
const COMPARE_SCRIPT = fileURLToPath(new URL('../../lib/speaker_compare.py', import.meta.url))
// ---------------------------------------------------------------------------
// 单条音频的说话人分离
// ---------------------------------------------------------------------------

const DIARIZE_SCRIPT = fileURLToPath(new URL('../../lib/speaker_diarize.py', import.meta.url))
const DIARIZE_ROOT = process.env.XIYOUNG_DIARIZE_ROOT || path.join(TOOLBOX_HOME, 'diarize')

export { SCRIPT, IMAGE_SCRIPT, PROBE_SHEET, DSH_HOME, AURIS_HOME, TOOLBOX_HOME, CONFIG_PATH, LEGACY_TOOLBOX_HOME, LEGACY_HOME, LEGACY_HOMES, WORK_ROOT, ANALYZE_ROOT, CLIP_ROOT, PROSODY_ROOT, PROSODY_SCRIPT, PROSODY_CACHE_ROOT, PROSODY_REUSE_INDEX_PATH, ANCHOR_ROOT, LABEL_ROOT, LABELS_FILE, VIDEO_CACHE_ROOT, COMPARE_SCRIPT, DIARIZE_SCRIPT, DIARIZE_ROOT }

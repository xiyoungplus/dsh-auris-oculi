/**
 * src/contracts/cache.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { clips } from '../modules/media-clip/jobs.js'


const CLEAN_KEEP = {
  // ⚠️ 这些文件名全部来自 python 源码里的实际产出，不是猜的。
  // 改任何 python 脚本的写盘名字，必须同步改这里，否则会漏删或误删。
  //
  //    video_watch.py   → report.md summary.md analysis.json sheets_manifest.json
  //                       sheets/sheet_NNN.jpg frames/frame_NNNNN.jpg video.mp4
  //    prosody.py       → prosody.json prosody.md decoded.wav _cmp/（--compare 临时）
  //    batch_import.py  → batch.json batch.md _work/decoded.wav
  //    speaker_cluster.py  → clusters.json clusters.md dec_<tag>.wav
  //    speaker_diarize.py  → diarization.json diarization.md input.wav
  //    benchmark.py     → benchmark.json benchmark.md b_<tag>.wav

  // 视频分析：报告、摘要、拼图、清单都留；源视频和抽出的帧删
  runs: {
    keep: [/\.md$/, /^job\.(json|log)$/, /^analysis\.json$/, /^sheets_manifest\.json$/, /^sheets$/],
    drop: [/^video\./, /^frames$/, /\.(mp4|mkv|webm|flv|ts)$/]
  },
  // 截取：成品片段 + 元数据留；下载的源素材删。
  // 注意成品和源素材都可能是 mp4，所以不能靠扩展名区分——keep 用 clip.* 和成品名，
  // drop 只认 source.* 前缀（pruneDir 里 drop 优先于 keep，这条才能生效）。
  clips: {
    keep: [/^clip\.(json|log)$/],
    drop: [/^source\./]
  },
  // 韵律：结果留；解码 wav 和 compare 临时目录删
  prosody: {
    keep: [/^prosody\.(json|md)$/, /^job\.(json|log)$/],
    drop: [/^decoded\.wav$/, /^source\./, /^_cmp$/]
  },
  // 一站式分析：audio/ 与 video/ 两个子目录，各自一套产物
  analyze: {
    keep: [/\.md$/, /^job\.(json|log)$/, /^sheets$/],
    drop: [/^source\./, /^decoded\.wav$/, /^_cmp$/, /^frames$/, /\.(mp4|mkv|webm)$/]
  },
  // 批量导入：batch.json / batch.md 留；_work 整目录删（里面是逐条 decoded.wav）
  batches: {
    keep: [/^batch\.(json|md)$/, /^job\.(json|log)$/],
    drop: [/^source\./, /^_work$/]
  },
  // 说话人聚类：clusters.json / clusters.md 留；抽出来的 dec_*.wav 删
  clusters: {
    keep: [/^clusters\.(json|md)$/, /^job\.(json|log)$/],
    drop: [/^source\./, /^dec_[^/]*\.wav$/]
  },
  // 说话人分离：diarization.json / diarization.md 留；解码的 input.wav 删
  diarize: {
    keep: [/^diarization\.(json|md)$/, /^job\.(json|log)$/],
    drop: [/^source\./, /^input\.wav$/]
  },
  // 特征评测：benchmark.json / benchmark.md 留；解码的 b_*.wav 删
  bench: {
    keep: [/^benchmark\.(json|md)$/, /^job\.(json|log)$/],
    drop: [/^source\./, /^b_[^/]*\.wav$/]
  }
}

export { CLEAN_KEEP }

/**
 * src/modules/toolbox/tools.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { dshLlmAvailable } from '../../core/models.js'
import { jobs } from '../../core/jobs.js'
import { JOB_KINDS, cancelJob, findJobAnyKind } from './job-kinds.js'
import { activeAnalyze, analyzeToolResult, startAnalyze, waitForAnalyze } from './analyze.js'
import { clips } from '../media-clip/jobs.js'
import { normalizeSource } from '../../core/sources.js'
import { singingSegmentLines, soundEventLines, soundMapLines } from '../prosody/render.js'
import { dirSize } from '../../core/fs.js'
import { VIDEO_CACHE_ROOT } from '../../core/paths.js'
import { cleanAll, cleanKind } from '../maintenance/cache.js'
import { collectHealth, probePythonDeps } from '../../core/health.js'
import { cfg } from '../../core/config.js'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { perceptionSummaryLines } from '../../../lib/perception-summary.mjs'


const analyzeTool = {
  name: 'toolbox_analyze',
  description:
    '一次问全「这个视频讲了什么、哪里变了、这张图里有什么」时用：视频做画面（逐帧观看 + 摘要）+ 声音（转写 + 韵律 + 变化点 + 说话人）；'
    + '图片直接交给视觉模型识别并返回描述。'
     + '**只想单独测声音用 prosody_analyze，只想截一段用 media_clip，只想比两段是不是同一个人用 speaker_compare。**'
    + '⚠️ 画面与音频会交给所选模型服务：本机 Ollama 不出本机，远端 OpenAI 兼容或 DSH 模型会离开本机（去向见 docs/网络去向.md）。'
    + '适合「这个视频讲了什么、什么语气、哪里变了」「这张图里有什么」这类一次问全的需求。'
    + 'source 支持本地路径、file://、直链，以及 B 站链接（会先自动下载）。'
    + '图片按扩展名识别（png/jpg/webp/bmp/gif/tif 等），走单独的识图流水线，不抽帧、不跑音频。'
    + '两条流水线并行跑，声音通常更快出结果。'
    + '可以用 only 指定只做画面或只做声音；传图片时 only 无意义。'
    + '要整片先找歌/找人声可用 only:"audio", soundMap:true（2 秒/格，跳过转写）。'
    + '声音侧默认给 perceptionSummary（声音类型、转写是否可用、结构/变化、边界）和转写，不铺开全部数字；'
    + '需要完整指标用 prosody_analyze({ source, detail:"full" })。声音侧默认复用同内容、同参数、同脚本/依赖条件的结果；'
    + 'audio.reused=true 会标明来源，传 reuse:false 强制重算。',
  parameters: {
    type: 'object',
    properties: {
      source: {
    type: 'string',
    description: '本地文件路径、file://、直链，或 B 站链接/BV 号；也接受图片路径（png/jpg/webp/bmp/gif/tif）。'
      + 'B 站链接会先自动下载（约几秒到几分钟，看视频长度），然后两条流水线并行。'
  },
      prompt: {
        type: 'string',
        description: '图片识别的提示词（仅图片有效）。默认让模型描述画面内容与关键细节；'
          + '想问特定问题（比如「图里的表格第三行是什么」）就写在这里。',
      },
      only: {
        type: 'string',
        enum: ['both', 'video', 'audio'],
        description: '只做哪一路，默认 both。传图片时此项无意义。',
      },
      soundMap: {
        type: 'boolean',
        description: '只做整条音频的 2 秒声音地图（跳过转写、声纹、MFCC），适合两小时影片先找歌/找人声；配合 only:"audio" 使用。',
      },
      soundEventQuery: {
        type: 'object',
        description: '可选：只返回匹配的声音事件。kind 支持 tone（稳定音调）或 quiet（低电平/静音段）；minHz/maxHz 只过滤 tone；start/end 秒按时间重叠过滤；limit 默认 50（上限 200）。结果仍是候选，不判断声源。',
        properties: {
          kind: { type: 'string', enum: ['tone', 'quiet'] },
          minHz: { type: 'number' },
          maxHz: { type: 'number' },
          start: { type: 'number' },
          end: { type: 'number' },
          limit: { type: 'integer', minimum: 1, maximum: 200 },
        },
        additionalProperties: false,
      },
      // 2026-12-02：去掉写死的 enum ['qwen3.5:4b']。
      // 之前 agent 没法选别的已装视觉模型（用户本机装了 Qwen3-vl:8b-instruct，
      // 只有配置页能选）。schema 是静态的、拿不到运行时模型列表，
      // 所以放宽成 string：不传就用配置里的 model.name。
      model: { type: 'string', description: '本地视觉模型名（默认取配置 model.name）。留空即用配置。' },
      start: { oneOf: [{ type: 'string' }, { type: 'number' }], description: '只看这一段：起点。' },
      end: { oneOf: [{ type: 'string' }, { type: 'number' }], description: '只看这一段：终点。' },
      duration: { oneOf: [{ type: 'string' }, { type: 'number' }], description: '只看这一段：长度。' },
      maxSheets: { type: 'integer', minimum: 1, maximum: 500, description: '画面最多拼图张数，默认 48（约 0.5–1 帧/秒，对齐 GDELT 实测推荐）。想看得更全就调大——本机不怕慢的话给 100 也不过分。' },
      interval: { type: 'number', minimum: 0.05, maximum: 3600, description: '抽帧间隔秒数。给了就严格按它走（不再被 1 秒下限夹住），0.5 表示每半秒看一帧。' },
      minInterval: { type: 'number', minimum: 0.05, maximum: 60, description: '自动规划时的间隔下限，默认取配置（1.0）。配合 density:"max" 用。' },
      density: {
        type: 'string',
        enum: ['budget', 'max', 'smart'],
        description: 'budget=在 maxSheets 预算内均匀铺满（默认）；max=不管预算，抽到 minInterval 那么密；'
          + 'smart=按画面变化抽帧。'
          + '⚠️ smart 会漏字幕：GDELT 用 1 小时新闻实测，场景检测即使 1% 阈值也会丢掉'
          + '滚动字幕的中间部分，且时间间隔不均匀（有的隔 1 帧、有的隔几十帧），'
          + '不利于和转写做时间对照。需要完整字幕时用 budget。'
      },
      framesPerSheet: { type: 'integer', minimum: 1, maximum: 12, description: '每张拼图放几帧，默认 4。9 能一屏看更多但每格更小。' },
      perRow: { type: 'integer', minimum: 1, maximum: 4, description: '拼图每行几格，默认 2。' },
      sheetWidth: { type: 'integer', minimum: 256, maximum: 2400, description: '拼图总宽，默认取配置（1000）。单格宽 = 这个值 ÷ perRow。' },
      frameWidth: { type: 'integer', minimum: 256, maximum: 2400, description: '单帧缩放后的宽度，默认取配置（1000）。' },
      height: { type: 'integer', minimum: 120, maximum: 2160, description: '本地文件不用下载，此项无意义；直链时控制下载短边上限。' },
      concurrency: { type: 'integer', minimum: 1, maximum: 8, description: '画面并发数，默认 1。' },
      allowDirectUrl: { type: 'boolean', description: '下载白名单开关：默认只允许 B 站（bilibili.com / b23.tv）链接；其它 http/https 直链需显式传 true 才下载（避免任意地址被拉取）。' },
      // 模型推理参数（2026-11-30 补）。execute 里一直在传，但 schema 没声明，
      // 导致 agent 调不动，配置项只能靠配置页改。
      numCtx: { type: 'integer', minimum: 512, maximum: 131072, description: '上下文窗口，默认取配置（8192）。调大能塞更多拼图，但更吃显存。' },
      numPredict: { type: 'integer', minimum: 64, maximum: 8192, description: '单次最多生成多少 token，默认取配置（600）。' },
      timeoutSec: { type: 'integer', minimum: 30, maximum: 7200, description: '单次模型调用超时秒数，默认取配置（600）。' },
      summary: { type: 'boolean', description: '画面是否让模型写摘要，默认 true。' },
      waitSeconds: { type: 'integer', minimum: 30, maximum: 3600, description: '最多等多少秒，默认 900。' },
      reuse: { type: 'boolean', description: '默认 true：同一条本地内容、同一组参数/脚本/模型条件可复用声音侧已有结果；传 false 强制重新分析声音。' },
    },
    required: ['source'],
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        ok: { type: 'boolean' },
        analyzeId: { type: 'string' },
        status: { type: 'string' },
        stage: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        source: { type: 'string' },
          // 2026-11-28：视频标题和 UP 主（从报告里提的）
          title: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          uploader: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        audio: { oneOf: [{ type: 'object' }, { type: 'null' }] },
          video: { oneOf: [{ type: 'object' }, { type: 'null' }] },
      // 音视频互相印证：有没有画面佐证、几格有字幕
      crossCheck: { oneOf: [{ type: 'object' }, { type: 'null' }] },
      videoCoverage: { oneOf: [{ type: 'object' }, { type: 'null' }] },
      videoLiveness: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        // 拼图清单（2026-12-02 恢复）：file 列表 + 每张的逐格文字。
        sheets: { type: 'array' },
        sheetTexts: { type: 'array' },
        outDir: { type: 'string' },
        log: { type: 'array' },
        error: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        note: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      },
    },
    render: (_args, value) => {
      if (!value) return [{ type: 'text', text: '没有结果' }]
      if (!value.ok) {
        return [{ type: 'text', text: '分析未完成（' + String(value.status || '') + '）：' + String(value.error || value.note || '') }]
      }
      // 2026-11-28：标题优先用视频本身的，不是文件名。
      // 之前只显示 path.basename(source)，B 站链接就显示成 BV 号，
      // 本地文件显示成 xxx.mp4。
      const shownTitle = value.title
        || (value.source && !/^https?:/i.test(value.source) ? path.basename(value.source) : null)
        || value.analyzeId
      const lines = ['分析完成：' + shownTitle]
      if (value.uploader) lines.push('UP 主：' + value.uploader)

      // 图片侧（2026-12-07 识图入口）。
      // 图片任务没有音频/视频，只有这一段——必须独立渲染，
      // 否则回执会走到下面的 a / v 判断里，什么都不显示。
      if (value.image) {
        const im = value.image
        lines.push('')
        lines.push('【图片】')
        if (im.model) lines.push('  模型 ' + im.model
          + (im.elapsed ? ' · ' + im.elapsed + ' 秒' : '')
          + (im.attempts > 1 ? ' · 第 ' + im.attempts + ' 档' : ''))
        if (im.ok && im.description) {
          lines.push('')
          for (const l of String(im.description).split(/\r?\n/)) lines.push('  ' + l)
        } else if (im.error) {
          lines.push('  识别失败：' + im.error)
        }
        lines.push('')
        lines.push('  注：这是本机视觉模型看到的画面描述，不是原文考证；')
        lines.push('      图里的文字、数字如需准确引用，请对照原图。')
        return [{ type: 'text', text: lines.join('\n') }]
      }

      const a = value.audio
      if (a) {
        lines.push('')
        lines.push('【声音】')
        if (a.reused) lines.push('  ♻ 复用已有声音结果（来源任务 ' + (a.reuseFromJob || '-') + '，key ' + (a.reuseKey || '-') + '）')
        if (a.soundMap) {
          for (const line of soundMapLines(a.soundMap)) lines.push('  ' + line)
        } else if (a.perceptionSummary) {
          for (const line of perceptionSummaryLines(a.perceptionSummary)) lines.push('  ' + line)
        } else {
          if (a.duration) lines.push('  时长 ' + Number(a.duration).toFixed(1) + ' 秒')
          if (a.contentClass && a.contentClass.kind !== 'speech') {
            lines.push('  ⚠ ' + a.contentClass.kind + '：' + (a.contentClass.note || ''))
          }
          if (a.changeSummary && a.changeSummary.count > 0) {
            lines.push('  ' + a.changeSummary.note)
            for (const c of (a.changes || []).slice(0, 4)) lines.push('    ' + c.at.toFixed(2) + 's ' + c.note)
          }
        }
        if (!a.soundMap && Array.isArray(a.soundEvents) && a.soundEvents.length) {
          for (const line of soundEventLines(a.soundEvents, { total: a.soundEventsTotal, truncated: a.soundEventsTruncated, query: a.soundEventQuery })) lines.push('  ' + line)
        }
        if (a.transcript) {
    // 2026-11-28：不再截断到 200 字。
    // 使用者反馈「转写印一句就断了」——截断会让人误以为只说了这些。
          lines.push('  文本：' + String(a.transcript))
          lines.push('  （自动识别，同音字可能错，引用前请核对音频）')
        }
        {
          const singLines = (Array.isArray(a.segments) && a.segments.some((s) => s && s.singingLike === true))
            ? singingSegmentLines(a.segments) : []
          if (singLines.length) lines.push('', ...singLines)
        }
      }
      const v = value.video
      if (v && v.report) {
        lines.push('')
        lines.push('【画面】')
        const body = v.report.split('\n').filter((l) => l.trim() && !l.startsWith('#')).slice(0, 8)
        for (const l of body) lines.push('  ' + l.replace(/^[-*]\s+/, '').slice(0, 100))
      }
      // 音视频互相印证（B+C）。放在画面之后——读者刚看完画面内容，
      // 正好判断「这些画面文字和转写对不对得上」。
      const cc = value.crossCheck
      if (cc) {
        lines.push('')
        lines.push('【文字 vs 画面】')
        lines.push('  ' + cc.note)
        if (Array.isArray(cc.subtitles) && cc.subtitles.length) {
          lines.push('')
          lines.push('  画面字幕（' + cc.withSubtitle + ' 格有字）：')
          for (const sub of cc.subtitles.slice(0, 10)) {
            lines.push('    ' + (sub.time || '?') + '  ' + String(sub.text).slice(0, 50))
          }
          if (cc.subtitles.length > 10) {
            lines.push('    …还有 ' + (cc.subtitles.length - 10) + ' 格，见报告')
          }
          lines.push('')
          lines.push('  注：画面是 OCR、转写是 ASR，两边都可能错。')
          lines.push('      不一致时不要直接判定谁对——看原文。')
        }
      }

      if (Array.isArray(value.sheets) && value.sheets.length) {
        lines.push('')
        lines.push('拼图 ' + value.sheets.length + ' 张已生成（' + value.outDir
          + '\\video\\sheets），逐格文字在 sheetTexts 里。')
      }
      // 画面活跃度（2026-12-05，锐评第 3 条）：结构化数字进回执。
      // 拼图只回答「这一刻有什么」，答不了「这段动没动」。
      const liv = value.videoLiveness
      if (liv && (liv.bitrateKbps != null || liv.sceneP50 != null)) {
        lines.push('')
        lines.push('【画面活跃度】')
        if (liv.bitrateKbps != null) {
          lines.push('  视频流码率：' + liv.bitrateKbps + ' kbps')
        }
        if (liv.sceneP50 != null) {
          lines.push('  帧间差：P50 ' + liv.sceneP50 + ' / P90 ' + (liv.sceneP90 ?? '?')
            + ' / 最大 ' + (liv.sceneMax ?? '?'))
        }
        if (liv.staticRatio != null) {
          lines.push('  几乎不动的帧占比：' + (liv.staticRatio * 100).toFixed(1) + '%'
            + (liv.staticRatio > 0.7
              ? '（⚠ 超过 70%——拼图可能很规整，但这片子本身接近静态）'
              : ''))
        }
      }
      lines.push('')
      lines.push('输出：' + value.outDir)
      return [{ type: 'text', text: lines.join('\n') }]
    },
  },
  async execute(args) {
    const raw = String((args && args.source) || '').trim().replace(/^"(.*)"$/, '$1').trim()
    if (!raw) throw new Error('toolbox_analyze: 需要 source（本地路径或直链）')
    const parsed = normalizeSource(raw)
    if (!parsed) throw new Error('toolbox_analyze: 无法识别的来源：' + raw)
    if (parsed.kind === 'local' && !existsSync(parsed.path)) {
      throw new Error('toolbox_analyze: 找不到文件 ' + parsed.path)
    }
    // 2026-11-28：B 站链接现在直接支持。
    //
    // 之前这里抛错，让人自己去 video_summary 下、再喂本地文件——
    // 使用者反馈：「我跑的六步里，只有这一步是在替两个工具之间的缝付账」。
    //
    // 现在内部先预下载，再跑两条流水线（见 startAnalyze 里的 biliSource 分支）。
    const isBili = parsed.kind === 'url' && /bilibili\.com|b23\.tv/i.test(parsed.url)
    const running = activeAnalyze()
    if (running) throw new Error('toolbox_analyze: 已有分析在跑（' + running.id + '），请用 toolbox_job 查询')

    const only = String((args && args.only) || 'both')
    const job = await startAnalyze(parsed.kind === 'local' ? parsed.path : parsed.url, {
      // B 站链接需要预下载（prosody 读不了 http，video_watch 能下）
      biliSource: isBili ? parsed.url : null,
      // 下载白名单：非 B 站直链需显式放行（2026-12-10）
      allowDirectUrl: args && args.allowDirectUrl === true,
      // 2026-12-07：图片不走音频/视频流水线，走识图流水线
      isImage: parsed.isImage === true,
      video: only !== 'audio',
      audio: only !== 'video',
      model: args && args.model,
      // M9（2026-12-30 审查）：图片识别的 prompt 之前在 execute 里被丢掉了，
      // startAnalyze 的图片分支读 options.prompt 永远是 undefined。
      prompt: args && args.prompt,
      summary: !(args && args.summary === false),
      start: args && args.start,
      end: args && args.end,
      duration: args && args.duration,
      maxSheets: args && args.maxSheets,
      interval: args && args.interval,
      minInterval: args && args.minInterval,
      density: args && args.density,
      framesPerSheet: args && args.framesPerSheet,
      perRow: args && args.perRow,
      sheetWidth: args && args.sheetWidth,
      frameWidth: args && args.frameWidth,
      height: args && args.height,
      numCtx: args && args.numCtx,
      numPredict: args && args.numPredict,
      timeoutSec: args && args.timeoutSec,
      concurrency: args && args.concurrency,
      soundMap: args && args.soundMap === true,
      soundEventQuery: args && args.soundEventQuery,
      reuse: args && args.reuse !== false,
    })
    const waitSeconds = Math.max(30, Math.min(3600, Number(args && args.waitSeconds) || 900))
    const finished = await waitForAnalyze(job, waitSeconds * 1000)
    return analyzeToolResult(finished)
  },
}

const toolboxJobTool = {
  name: 'toolbox_job',
  description:
    '查任意一个工具箱任务的进度或结果。给 id 就行，自动判断任务类型（视频分析 / 截取 / 韵律 / 声纹分离 / 一站式分析）。'
    + '**启动任务用各自的工具（toolbox_analyze / media_clip / prosody_analyze / speaker_diarize），这个只查进度和拿结果，不启动任务。**'
    
    + '正在跑的任务返回进度和日志；已完成返回结果。'
    + '另外可以用 list: true 列出最近的任务。'
    + '传 cancel: true（或 kill: true）可以取消一个仍在内存中运行/排队的任务；'
    + '只支持 video/clip/prosody/diarize/analyze 的进行中任务，已结束或磁盘历史任务不可取消。',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string', description: '任务 id（任何类型的都行）。' },
      includeDetail: {
        type: 'boolean',
        description: '是否带完整细节（视频的完整报告、韵律的逐帧曲线），默认 true。',
      },
      detail: {
        type: 'string',
        enum: ['brief', 'full'],
        description: '只对 prosody 任务有效：brief 默认只看感知摘要；full 看完整指标。',
      },
      list: { type: 'boolean', description: 'true 时列出最近的任务，不需要 id。' },
      kind: {
        type: 'string',
        enum: ['video', 'clip', 'prosody', 'diarize', 'analyze'],
        description: '和 list 一起用，只列某一类。',
      },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'list 时最多列几条，默认 20。' },
      cancel: {
        type: 'boolean',
        description: 'true 时取消这个仍在内存中运行/排队的任务（kill 子进程，状态置为 cancelled）。'
          + '已结束的任务和磁盘上的历史任务不可取消，会返回 ok:false + error。',
      },
      kill: { type: 'boolean', description: 'cancel 的别名（兼容旧叫法）。' },
    },
    required: [],
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        ok: { type: 'boolean' },
        kind: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        id: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        status: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        stage: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        progress: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        // 2026-11-29 修：原来声明 array，但按 id 查询时返回 null，
        // 宿主按 schema 校验直接拦下 -> 这条调用 100% 失败。
        // 而每个工具的回执都写「用 toolbox_job({id}) 查进度」，
        // 等于工具在教用户一个错的用法。
        jobs: { oneOf: [{ type: 'array' }, { type: 'null' }] },
        result: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        error: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        note: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        cancelled: { type: 'boolean' },
      },
    },
    render: (_args, value) => {
      if (!value) return [{ type: 'text', text: '没有结果' }]
      if (Array.isArray(value.jobs)) {
        if (!value.jobs.length) return [{ type: 'text', text: '没有任务' }]
        const lines = ['最近 ' + value.jobs.length + ' 个任务：']
        for (const j of value.jobs) {
          lines.push('  ' + (j.kind || '?') + '  ' + j.id + '  ' + (j.status || '') + (j.stage ? ' · ' + j.stage : ''))
        }
        return [{ type: 'text', text: lines.join('\n') }]
      }
      if (value.cancelled === true) {
        const parts = [value.kind + ' 任务 ' + value.id, '已取消']
        if (value.note) parts.push(value.note)
        return [{ type: 'text', text: parts.join(' · ') }]
      }
      if (!value.ok) {
        return [{ type: 'text', text: '任务 ' + (value.id || '') + '（' + (value.kind || '?') + '）未完成：' + String(value.error || value.note || '') }]
      }
      const p = value.progress
      const parts = [value.kind + ' 任务 ' + value.id, String(value.status || '')]
      if (p && p.total) parts.push(p.done + '/' + p.total)
      if (value.stage) parts.push(value.stage)
      return [{ type: 'text', text: parts.join(' · ') }]
    },
  },
  async execute(args) {
    const wantList = Boolean(args && args.list)
    if (wantList) {
      const limit = Math.max(1, Math.min(100, Number(args && args.limit) || 20))
      const onlyKind = args && args.kind ? String(args.kind) : null
      const rows = []
      for (const item of JOB_KINDS) {
        if (onlyKind && item.kind !== onlyKind) continue
        let map
        try {
          map = item.map()
        } catch {
          continue
        }
        if (!map || typeof map.values !== 'function') continue
        for (const job of map.values()) {
          let pub
          try {
            pub = item.public(job)
          } catch {
            continue
          }
          rows.push({
            kind: item.kind,
            id: pub.id,
            status: pub.status,
            stage: pub.stage || null,
            createdAt: pub.createdAt || 0,
          })
        }
      }
      rows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      return { ok: true, jobs: rows.slice(0, limit), kind: onlyKind, id: null, status: null, stage: null, progress: null, result: null, error: null, note: null }
    }

    const id = String((args && args.id) || '').trim()
    if (!id) throw new Error('toolbox_job: 需要 id，或者传 list: true 列任务')
    const found = findJobAnyKind(id)
    if (!found) throw new Error('toolbox_job: 找不到任务 ' + id + '（任何类型都没有这个 id）')

    // B11：按任务取消。在读取结果之前处理——被取消的任务没有结果可读。
    const wantCancel = Boolean(args && (args.cancel === true || args.kill === true))
    if (wantCancel) {
      const outcome = cancelJob(found)
      if (!outcome.ok) {
        return {
          ok: false,
          kind: found.kind,
          id,
          status: found.job && found.job.status ? found.job.status : null,
          stage: found.job && found.job.stage ? found.job.stage : null,
          progress: null,
          result: null,
          error: outcome.error,
          note: null,
          jobs: null,
          cancelled: false,
        }
      }
      const pub = (() => {
        try {
          return found.spec.public(found.job)
        } catch {
          return null
        }
      })()
      return {
        ok: true,
        kind: found.kind,
        id,
        status: 'cancelled',
        stage: '已取消',
        progress: pub && pub.progress ? pub.progress : null,
        result: null,
        error: '用户取消',
        note: '已取消：子进程已结束，任务不会再产出结果',
        jobs: null,
        cancelled: true,
      }
    }

    const includeDetail = !(args && args.includeDetail === false)
    let detail = null
    try {
      detail = found.spec.result(found.job, includeDetail, 1, false,
        args && args.detail === 'full' ? 'full' : 'brief')
    } catch (err) {
      detail = null
    }

    const pub = found.source === 'memory'
      ? (() => {
          try {
            return found.spec.public(found.job)
          } catch {
            return null
          }
        })()
      : found.job

    return {
      ok: Boolean(pub && (pub.status === 'done')),
      kind: found.kind,
      id,
      status: pub ? pub.status : null,
      stage: pub ? pub.stage : null,
      progress: pub && pub.progress ? pub.progress : null,
      result: detail,
      error: pub ? (pub.error || null) : null,
      note: found.source === 'disk'
        ? '这条是从磁盘读的历史任务，进程重启后内存里没有它'
        : (pub && pub.status === 'cancelled' ? '任务已被用户取消' : null),
      jobs: null,
      cancelled: Boolean(pub && pub.status === 'cancelled'),
    }
  },
}

/**
 * 递归清理成「可无损 JSON」的值（2026-12-30，B5）。
 *
 * 事故：doctor 的 transcribeModel 里写了
 *   packages: pkg.ok ? undefined : ['sherpa-onnx']
 * 对象属性存在但值是 undefined；JSON.stringify 会把键丢掉，DSH 的
 * lossless JSON 校验直接拒绝整个返回值（`value is not lossless JSON`），
 * 于是「环境体检」这个专门用来排查问题的工具自己先失败了。
 *
 * 约定：
 *   - 对象里值为 undefined 的键直接删掉（不是改成 null，避免凭空多出字段）
 *   - 数组里的 undefined / 函数 / symbol 变成 null（保持下标）
 *   - NaN / Infinity / -Infinity 变成 null（JSON 没有这几个值）
 *   - bigint 转字符串（JSON.stringify 遇到 bigint 会抛）
 *   - 循环引用变成 null（不无限递归）
 *
 * 这是「清理」而不是「断言」：doctor 是排查工具，不能因为某个探测字段
 * 意外带了 undefined 就整体失败；测试里再断言结果确实没有这些值。
 */
function toLosslessJson(value, seen) {
  const stack = seen || new WeakSet()
  if (value === null) return null
  const type = typeof value
  if (type === 'string' || type === 'boolean') return value
  if (type === 'number') return Number.isFinite(value) ? value : null
  if (type === 'bigint') return String(value)
  if (type === 'undefined' || type === 'function' || type === 'symbol') return undefined
  if (Array.isArray(value)) {
    if (stack.has(value)) return null
    stack.add(value)
    // Array.from 会把稀疏数组的空洞当成 undefined 访问（map 会跳过空洞），
    // 于是空洞被补成 null，序列化后不会丢下标。
    const out = Array.from(value, (item) => {
      const cleaned = toLosslessJson(item, stack)
      return cleaned === undefined ? null : cleaned
    })
    stack.delete(value)
    return out
  }
  if (type === 'object') {
    if (value instanceof Date) {
      return Number.isFinite(value.getTime()) ? value.toISOString() : null
    }
    if (stack.has(value)) return null
    stack.add(value)
    const out = {}
    for (const key of Object.keys(value)) {
      const cleaned = toLosslessJson(value[key], stack)
      if (cleaned === undefined) continue
      // 用 defineProperty 而不是 out[key] = ...：
      // 键名是 "__proto__" 时普通赋值会改原型而不是写自有属性（原型污染 +
      // 键在 JSON 里消失）；defineProperty 保留为普通自有键。
      Object.defineProperty(out, key, {
        value: cleaned,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    stack.delete(value)
    return out
  }
  return undefined
}

/**
 * 按与 Python `auris.features.voice_activity.resolve_vad_backend()` 完全相同的
 * 规则，算出「配置的 VAD 后端」和「实际会用的后端」（2026-12-30 复核补修）。
 *
 * Python 规则：
 *   rms        → 直接 rms（不看依赖）
 *   silero     → silero_vad 可用则 silero，否则 rms（不会自动换 webrtcvad）
 *   webrtcvad  → webrtcvad 可用则 webrtcvad，否则 rms
 *   auto       → silero > webrtcvad > rms
 *   其他值     → 按 auto 处理
 *
 * 纯函数：doctor 用它报告，测试直接喂各种组合。
 */
function resolveVadBackendState(options = {}) {
  const raw = String(options.want == null ? 'auto' : options.want).trim().toLowerCase()
  const configured = ['auto', 'silero', 'webrtcvad', 'rms'].includes(raw) ? raw : 'auto'
  const silero = Boolean(options.silero)
  const webrtc = Boolean(options.webrtc)
  let backend
  if (configured === 'rms') backend = 'rms'
  else if (configured === 'silero') backend = silero ? 'silero' : 'rms'
  else if (configured === 'webrtcvad') backend = webrtc ? 'webrtcvad' : 'rms'
  else backend = silero ? 'silero' : (webrtc ? 'webrtcvad' : 'rms')
  return { configured, backend, silero, webrtc }
}

/**
 * 环境体检（2026-11-27）。
 *
 * 和 health 端点的区别：health 是给页面渲染用的（列原始事实），
 * doctor 是给 agent 用的（说清缺什么会导致什么不可用，以及磁盘占多少）。
 */
const toolboxDoctorTool = {
  name: 'toolbox_doctor',
  description:
    '环境出问题、功能用不了、或想确认本机能不能跑某项功能时，先调它体检（**日常正常分析不用调，它只体检不干活**）：依赖是否齐全、哪些功能因此不可用、各部分占多少磁盘。'
    + '遇到「找不到 ffmpeg」「模型不可用」「磁盘满了」这类问题，先调它，不用让用户去翻页面底部。'
    + '返回 dependencies（每项是否可用 + 缺了影响什么）、features（每个功能能不能用）、'
    + 'disk（各目录占用）、suggestion（一句话建议，没有问题时为 null）。',
  parameters: { type: 'object', properties: {} },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        ok: { type: 'boolean' },
        dependencies: { type: 'object' },
        features: { type: 'object' },
        disk: { type: 'object' },
        diskTotalMB: { type: 'number' },
        suggestion: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        paths: { type: 'object' }
      }
    },
    render: (_args, v) => {
      if (!v || !v.ok) return [{ type: 'text', text: '体检失败：' + String((v && v.error) || '') }]
      const lines = []
      const deps = v.dependencies || {}
      // optional 的项缺了不算「必须装」——单独一栏说，免得用户以为全坏了。
      const missing = Object.keys(deps).filter((k) => !deps[k].ok && !deps[k].optional)
      const missingOptional = Object.keys(deps).filter((k) => !deps[k].ok && deps[k].optional)
      if (missing.length === 0) {
        lines.push('依赖齐全')
      } else {
        lines.push('缺 ' + missing.length + ' 项依赖：')
        for (const k of missing) {
          lines.push('  · ' + deps[k].label + ' — ' + (deps[k].blocks || []).join('、') + ' 不可用')
          if (deps[k].fix) lines.push('    装法：' + deps[k].fix)
        }
      }
      // 可选依赖（Ollama 那档、转写模型）缺了不影响主流程，但要说清楚缺什么。
      if (missingOptional.length) {
        lines.push('')
        lines.push('可选组件缺失（不影响别的功能，只少这几样）：')
        for (const k of missingOptional) {
          const d = deps[k]
          lines.push('  · ' + d.label + '：' + (d.value || '不可用'))
          if (d.fix) lines.push('    修法：' + d.fix)
        }
      }
      const feats = v.features || {}
      const off = Object.keys(feats).filter((k) => !feats[k])
      if (off.length) {
        lines.push('')
        lines.push('不可用的功能：' + off.join('、'))
      }
      if (v.disk && Object.keys(v.disk).length) {
        lines.push('')
        lines.push('磁盘占用（合计 ' + Math.round(v.diskTotalMB || 0) + ' MB）：')
        for (const k of Object.keys(v.disk)) {
          const mb = v.disk[k]
          if (mb >= 1) lines.push('  ' + k + ': ' + Math.round(mb) + ' MB')
        }
      }
      if (v.suggestion) {
        lines.push('')
        lines.push('建议：' + v.suggestion)
      }
      return [{ type: 'text', text: lines.join('\n') }]
    }
  },
  async execute() {
    const h = await collectHealth()
    // M5/M14（2026-12-30 审查）：模型后端要先算出来，dshModel 和 features 都要用。
    const modelProvider = String(cfg('model', 'provider', 'ollama') || 'ollama').trim().toLowerCase()
    const modelHost = String(cfg('model', 'host', '') || '').trim()
    const modelName = String(cfg('model', 'name', '') || '').trim()
    const pyDeps = h.pythonDeps || {}
    const pyDepOK = (name) => Boolean(pyDeps[name] && pyDeps[name].ok)

    // ---------------------------------------------------------------- 依赖
    const dependencies = {
      ffmpeg: {
        ok: Boolean(h.ffmpegExists),
        label: 'ffmpeg',
        value: h.ffmpeg,
        blocks: ['视频逐帧观看', '片段截取', '韵律分析', '一站式分析'],
        fix: '对 DSH 说一句「帮我装 ffmpeg」，它会用系统包管理器装。'
        + '（手动装：winget install Gyan.FFmpeg）',
        autoInstall: false
      },
      python: {
        ok: Boolean(h.pythonExists),
        label: 'Python 运行时',
        value: h.python,
        blocks: ['韵律分析', '批量导入', '声纹比对', '说话人聚类/分离', '特征评测'],
        fix: '通常随 DSH 自带；确认 DSH 安装完整'
      },
      librosa: (() => {
        const p = probePythonDeps()
        const lib = p.librosa || { ok: false, err: '未探测' }
        return {
          ok: Boolean(lib.ok),
          label: 'librosa',
          value: lib.ok ? '可 import' : (lib.err || null),
          blocks: ['韵律分析', '批量导入'],
          fix: '点下面的按钮自动装（约 400 MB，1-2 分钟）',
        autoInstall: true,
        packages: ['librosa', 'soundfile', 'scipy', 'numpy']
        }
      })(),
      ytdlp: {
        ok: Boolean(h.ytdlpExists),
        label: 'yt-dlp',
        value: h.ytdlp,
        blocks: ['B 站链接下载'],
        fix: '点下面的按钮自动装（约 15 MB）',
        autoInstall: true,
        packages: ['yt-dlp']
      },
      ollama: {
        ok: Boolean(h.ollamaOK),
        label: 'Ollama（省 token 那档）',
        value: h.ollama,
        blocks: ['视频逐帧观看（走本地模型时）'],
        // 2026-11-29：把时间成本写出来。
        // 之前只写「帮我装 Ollama」，用户以为是几分钟，
        // 实测有人装了 1-2 小时还没完，直接放弃。
        fix: '装 Ollama + 拉模型大约要 1-2 小时（安装包约 100 MB，模型约 3 GB），'
          + '网络慢更久。装完要重启一次 DSH。'
          + '——如果已配置 OpenAI 兼容端点，把 model.provider 改成 openai 也能看视频；'
          + 'DSH 模型只支持文字，不能替代视觉模型。',
        autoInstall: false,
        // 这一项不是「必须」，是「选这条路才要」
        optional: true
      },
      // 「花 token」那一档：DSH 自带的模型（2026-11-29 新增）
      //
      // 放在 Ollama 前面，因为它是**快的那条路**。
      // doctor 的列表顺序本身就是引导：先说快的，再说慢的。
      //
      // 2026-12-30（B8）：DSH 只接了文字用途（语义分析），没有视频/图片桥接。
      // 以前这里写「视频逐帧观看（走 DSH 模型时）」，与 video_watch.py 的实际
      // 能力不符——provider=dsh 时视频会直接报错。这里改成文字用途。
      dshModel: {
        // M14（2026-12-30 审查）：DSH 模型只有 model.provider='dsh' 时才会被
        // dshGenerate/dshProviderId 使用；后端是 ollama/openai 时报「可用」会误导。
        ok: Boolean(h.dshLlmAvailable && Array.isArray(h.dshModels) && h.dshModels.length > 0
          && modelProvider === 'dsh'),
        label: 'DSH 自带的模型（文字用途；花 token 那档）',
        value: (() => {
          if (!Array.isArray(h.dshModels) || !h.dshModels.length) return null
          const names = h.dshModels.map((m) => m && m.model).filter(Boolean)
          const head = names.slice(0, 3).join(', ') || (h.dshModels.length + ' 个模型')
          return head + (h.dshModels.length > 3 ? ' 等 ' + h.dshModels.length + ' 个' : '')
        })(),
        // 只有语义分析真的走 DSH（转写后处理是本机 sherpa-onnx/zhconv，不依赖 DSH）。
        blocks: ['语义分析（prosody_analyze 的 semantic:true）'],
        fix: h.dshLlmAvailable
          ? (modelProvider === 'dsh'
              ? '在配置页选一个文字模型。'
                + '不需要装任何东西，立即能用，但会消耗你 DSH 账号的 token。'
                + '注意：DSH 模型只支持文字，视频逐帧观看请用 Ollama 或 OpenAI 兼容端点。'
              : 'DSH 模型服务本身可用，但当前「模型后端」是 ' + modelProvider
                + '，语义分析不会走 DSH；把 model.provider 改成 dsh 并选一个文字模型后才会生效。'
                + '注意：DSH 模型只支持文字，视频逐帧观看请用 Ollama 或 OpenAI 兼容端点。')
          : '这台 DSH 没有模型服务，只能走 Ollama 那一档。',
        autoInstall: false,
        optional: true
      },
      visionModel: {
        ok: Array.isArray(h.models) && h.models.length > 0,
        label: '本地视觉模型',
        value: (h.models || []).slice(0, 3).join(', ') || null,
        blocks: ['视频逐帧观看（走本地模型时）'],
        fix: '对 DSH 说一句「帮我拉 qwen3.5:4b 模型」。'
          + '约 3 GB，下载时间看网速（可能几十分钟到几小时）。'
          + '——DSH 模型只支持文字，不能替代视觉模型。',
        autoInstall: false,
        optional: true
      },
      resemblyzer: {
        ok: Boolean(h.speakerModelAvailable),
        label: '声纹模型',
        value: h.speakerModelAvailable ? '可用' : null,
        blocks: ['声纹比对', '说话人聚类/分离'],
        fix: '点下面的按钮自动装（约 20 MB）',
        autoInstall: true,
        packages: ['resemblyzer', 'webrtcvad-wheels']
      },
      // 语音活动检测（2026-12-30，B2，因 RMS 兜底根因提高优先级）。
      //
      // 用户机器上 silero_vad / webrtcvad 都 import 不了、torch 也没装，
      // audio.vadBackend=auto 时 resolve_vad_backend() 返回 rms：
      // 人声切分退回「RMS 能量阈值」，唱歌/旁白会被误判（歌被当 background、
      // 旁白被大量标成 singingLike）。这是分析结论出错的根因，不只是缺个包。
      //
      // 但它不能进 CORE_DEPS：没 VAD 时 RMS 仍能跑，不能因此阻塞所有分析。
      // 所以只在 doctor 里列为「可选但强烈建议」并给出轻量安装包。
      // webrtcvad-wheels 在 Python 3.12 有现成 wheel（2.0.14.post1 支持
      // CPython 3.10–3.14），不需要 torch；不要推荐需要编译的 webrtcvad。
      vad: (() => {
        const py = probePythonDeps()
        const state = resolveVadBackendState({
          want: cfg('audio', 'vadBackend', 'auto'),
          silero: Boolean(py.silero_vad && py.silero_vad.ok),
          webrtc: Boolean(py.webrtcvad && py.webrtcvad.ok),
        })
        const { configured, backend } = state
        // 手动配 rms 是「按用户选择生效」，算 ok；其余回退到 rms 都算没生效。
        const ok = backend !== 'rms' || configured === 'rms'
        let value
        if (backend === 'silero' || backend === 'webrtcvad') {
          value = '可用（实际后端：' + backend + '；配置：' + configured + '）'
        } else if (configured === 'rms') {
          value = '已按配置使用 RMS 能量阈值兜底（不是 VAD 模型；唱歌/旁白可能误判）'
        } else if (configured === 'auto') {
          value = 'silero_vad / webrtcvad 都不可用，实际回退 RMS 能量阈值；唱歌/旁白可能误判'
        } else {
          value = '配置 audio.vadBackend=' + configured + '，但 '
            + (configured === 'silero' ? 'silero_vad' : 'webrtcvad')
            + ' 不可用，实际回退 RMS 能量阈值；唱歌/旁白可能误判'
        }
        let fix = null
        let packages = null
        if (backend === 'rms' && configured !== 'rms') {
          if (configured === 'silero' && state.webrtc) {
            fix = '把 audio.vadBackend 改成 auto 或 webrtcvad 即可用现有的 webrtcvad（无需再装包）；'
              + '或安装 silero-vad + torch（体积大，不推荐）。'
          } else if (configured === 'silero') {
            fix = '点下面的按钮装 webrtcvad-wheels（轻量，无需 torch），'
              + '并把 audio.vadBackend 改成 auto 或 webrtcvad；'
              + '不要装 webrtcvad（Python 3.12 编译失败）。'
            packages = ['webrtcvad-wheels']
          } else if (configured === 'webrtcvad') {
            fix = '点下面的按钮装 webrtcvad-wheels（轻量，无需 torch）；'
              + '不要装 webrtcvad（Python 3.12 编译失败）。'
            packages = ['webrtcvad-wheels']
          } else {
            fix = '点下面的按钮装 webrtcvad-wheels（轻量，无需 torch）；'
              + '不要装 webrtcvad（Python 3.12 编译失败）。'
              + '装完保持 audio.vadBackend=auto 或设为 webrtcvad 即可。'
            packages = ['webrtcvad-wheels']
          }
        }
        const item = {
          ok,
          label: '语音活动检测（VAD）',
          value,
          // 把配置值和实际后端都报出来，排查时不用猜。
          configured,
          backend,
          blocks: ok
            ? []
            : ['人声/静音切分的准确性（仍可分析，但用 RMS 能量阈值兜底）'],
          fix,
          autoInstall: Boolean(packages),
          optional: true
        }
        // 只在有安装包时给 packages —— 值为 undefined 的键会让 DSH 判非无损 JSON。
        if (packages) item.packages = packages
        return item
      })(),
      // 转写模型（2026-12-16 补，用户反馈）。
      //
      // 之前 doctor 只查 python 包、不查模型文件：包都在 → 不报缺 →
      // 第一次跑 prosody_analyze 才蹦 no_model，部署方无从下手。
      // 这一项同时看两件事（缺哪个说哪个）：
      //   包 sherpa_onnx 不在  → 走 install-deps
      //   包在但模型不在      → 走 download-models（约 240 MB，优先 ModelScope，有自动按钮）
      transcribeModel: (() => {
        const py = probePythonDeps()
        const pkg = py.sherpa_onnx || { ok: false, err: '未探测' }
        const detail = h.modelFiles && h.modelFiles.sensevoiceDetail ? h.modelFiles.sensevoiceDetail : null
        const modelOK = Boolean(detail && detail.ok)
        const blocked = []
        if (!pkg.ok) blocked.push('sherpa-onnx 包没装')
        if (!modelOK) blocked.push('模型文件不在' + (detail && detail.missing && detail.missing.length
          ? '（缺 ' + detail.missing.join('、') + '）' : ''))
        // 两条路都通才算可用
        const ok = Boolean(pkg.ok) && modelOK
        let value = null
        if (ok) {
          value = '可用' + (detail && detail.dir ? '（' + detail.dir + '）' : '')
        } else {
          value = blocked.join('；')
        }
        const item = {
          ok,
          label: '转写模型（SenseVoice）',
          value,
          // 缺了这两样，这几件事做不了。转写本身是 prosody_analyze 的可选步骤，
          // 所以不列进 features 的硬门槛，但要在 doctor 里明确说出来。
          blocks: ok ? [] : ['语音转文字（prosody_analyze 的 transcript）', 'toolbox_analyze 的声音部分'],
          fix: ok ? null
            : (!pkg.ok
                ? '点下面的按钮装 sherpa-onnx 包（约 40 MB）；装完如果还报模型缺，再用下面的「下载模型」。'
                : '点下面的按钮下载 SenseVoice 模型（约 240 MB，优先 ModelScope 国内源，失败自动回退官方 tar 约 163 MB），会自动解包到位：'
                  + (detail && detail.dir ? detail.dir : '~/.dsh/speech-to-text/sensevoice/models/sensevoice-onnx')),
          autoInstall: !pkg.ok,
          optional: true
        }
        // 2026-12-30（B5）：只在需要时加属性。
        // 之前写成 packages: pkg.ok ? undefined : [...]，属性存在但值是
        // undefined，JSON 序列化丢键后 DSH 判 `value is not lossless JSON`。
        if (!pkg.ok) item.packages = ['sherpa-onnx']
        // 模型可以走 download-models 路由（前端「下载模型」按钮）
        if (!ok) item.modelKey = 'sensevoice'
        return item
      })(),
      transcriptPostprocess: (() => {
        const py = probePythonDeps()
        const pkg = Boolean(py.sherpa_onnx && py.sherpa_onnx.ok)
        const convert = Boolean(py.zhconv && py.zhconv.ok)
        const modelOK = Boolean(h.modelFiles && h.modelFiles.punctuation)
        const ok = pkg && convert && modelOK
        const item = {
          ok,
          label: '转写后处理（简体 + 标点）',
          value: ok ? '可用' : [pkg ? null : 'sherpa-onnx 包', convert ? null : 'zhconv 包', modelOK ? null : 'CT-Transformer 模型'].filter(Boolean).join('；') + '缺失',
          blocks: ok ? [] : ['转写后处理（原转写仍可用；回执会标明降级）'],
          fix: ok ? null : '安装 sherpa-onnx、zhconv；CT-Transformer 模型（约 280 MB，ModelScope 源，可用「下载模型」按钮自动下载）放到 '
            + ((h.modelFiles && h.modelFiles.punctuationDir) || '~/.dsh/xiyoungtools/models/punct-ct-transformer') + '（model.onnx 与 tokens.json）。',
          optional: true,
        }
        // 模型缺失时告诉前端可以走 download-models 路由（punct 条目）。
        // 只在缺的时候加：值为 undefined 的属性会让 DSH 判非无损 JSON。
        if (!modelOK) item.modelKey = 'punct'
        return item
      })()
    }

    // ---------------------------------------------------------------- 功能
    // B8：视频逐帧观看能不能用，取决于配置的模型后端，不能只看「有没有 Ollama」。
    //   ollama → 看 ollamaOK；
    //   openai → 配了 host + model 就算可用；
    //   dsh    → 只支持文字，视频不可用（video_watch.py 不接 DSH）；
    //   其他/未知 → 不可用（video_watch.py 只认 ollama / openai）。
    const videoModelOK = modelProvider === 'ollama'
      ? Boolean(h.ollamaOK)
      : (modelProvider === 'openai' ? Boolean(modelHost && modelName) : false)
    // M5（2026-12-30 审查）：功能可用性要按真实依赖算，不能一刀切。
    //   - 视频逐帧观看：本地文件只要 ffmpeg + 视觉模型，不需要 yt-dlp；
    //     链接（B 站/直链）才额外需要 yt-dlp，单列成「视频链接观看」。
    //   - 韵律分析：需要 numpy/scipy/librosa/soundfile（probePythonDeps）。
    //   - 声纹比对：CAM++ 模型或 resemblyzer 任一可用即可。
    const prosodyDepsOK = ['numpy', 'scipy', 'librosa', 'soundfile'].every(pyDepOK)
    const speakerCompareOK = Boolean(h.speakerModelAvailable)
      || Boolean(h.modelFiles && h.modelFiles.campplus)
    const features = {
      '视频逐帧观看': Boolean(h.ffmpegExists) && videoModelOK,
      '视频链接观看': Boolean(h.ffmpegExists) && Boolean(h.ytdlpExists) && videoModelOK,
      '片段截取': Boolean(h.ffmpegExists),
      '韵律分析': Boolean(h.ffmpegExists) && Boolean(h.pythonExists) && prosodyDepsOK,
      '转写后处理': Boolean(h.modelFiles && h.modelFiles.punctuation)
        && Boolean(h.pythonDeps && h.pythonDeps.sherpa_onnx && h.pythonDeps.sherpa_onnx.ok
          && h.pythonDeps.zhconv && h.pythonDeps.zhconv.ok),
      '批量导入': Boolean(h.ffmpegExists) && Boolean(h.pythonExists) && prosodyDepsOK,
      '声纹比对': Boolean(h.pythonExists) && speakerCompareOK,
      '说话人聚类/分离': Boolean(h.pythonExists) && Boolean(h.speakerModelAvailable),
      '特征评测': Boolean(h.pythonExists)
    }

    // ---------------------------------------------------------------- 磁盘
    // 2026-12-02：只统计还在产出的目录。
    // batches / clusters / bench 是已砍工具的目录，h.*Root 已经是 undefined，
    // 留着只会误导（看起来像还有这三类任务）。analyze 之前漏了，补上。
    const roots = {
      runs: h.workRoot,
      clips: h.clipRoot,
      prosody: h.prosodyRoot,
      analyze: h.analyzeRoot,
      diarize: h.diarizeRoot,
      cache: VIDEO_CACHE_ROOT
    }
    const disk = {}
    let diskTotalMB = 0
    for (const [k, p] of Object.entries(roots)) {
      if (!p) continue
      try {
        if (!existsSync(p)) continue
        const mb = dirSize(p) / (1024 * 1024)
        disk[k] = Math.round(mb * 10) / 10
        diskTotalMB += mb
      } catch {
        /* 目录不存在或没权限 */
      }
    }
    diskTotalMB = Math.round(diskTotalMB)

    // ---------------------------------------------------------------- 建议
    let suggestion = null
    const missingDeps = Object.keys(dependencies).filter((k) => !dependencies[k].ok)
    if (missingDeps.includes('ffmpeg')) {
      suggestion = '先装 ffmpeg——没有它所有音视频功能都用不了。'
    } else if (missingDeps.includes('python')) {
      suggestion = 'Python 运行时不可用，DSH 安装可能不完整。'
    } else if (modelProvider === 'ollama' && (missingDeps.includes('ollama') || missingDeps.includes('visionModel'))) {
      suggestion = '视频逐帧观看需要 Ollama + 视觉模型；其他功能不受影响。'
    } else if (modelProvider === 'openai' && !features['视频逐帧观看']) {
      suggestion = 'OpenAI 兼容端点没配齐（model.host / model.name），或缺少 ffmpeg，'
        + '视频逐帧观看不可用；其他功能不受影响。'
    } else if (modelProvider === 'dsh' && !features['视频逐帧观看']) {
      suggestion = 'DSH 模型只支持文字（语义分析/转写后处理）；'
        + '视频逐帧观看要改用 Ollama 或 OpenAI 兼容端点（配置页 model.provider）；其他功能不受影响。'
    } else if (missingDeps.includes('ytdlp')) {
      suggestion = '没有 yt-dlp，只能处理本地文件，B 站链接不可用。'
    } else if (missingDeps.includes('resemblyzer')) {
      suggestion = '声纹相关功能需要 resemblyzer；韵律和截取不受影响。'
    } else if (missingDeps.includes('vad')) {
      suggestion = 'VAD 未生效：' + String(dependencies.vad.value || '')
        + (dependencies.vad.fix ? '；修法：' + dependencies.vad.fix : '')
    } else if (disk.cache && disk.cache > 2048) {
      suggestion = '下载缓存已占 ' + Math.round(disk.cache) + ' MB，'
        + '可以用 toolbox_cache_clean({ kind: "cache" }) 清理。'
    } else if (diskTotalMB > 10240) {
      suggestion = '中间产物累计超过 10 GB，'
        + '可以用 toolbox_cache_clean({ kind: "all", maxAgeDays: 7 }) 清掉 7 天前的。'
    }

    // 2026-12-30（B5）：返回前统一清理，保证没有 undefined / NaN / Infinity。
    // DSH 要求工具返回值是 lossless JSON；undefined 属性在 JSON 里会丢键，
    // 校验直接拒绝（`value is not lossless JSON`）。
    return toLosslessJson({
      ok: true,
      dependencies,
      features,
      disk,
      diskTotalMB,
      suggestion,
      paths: {
        toolboxHome: h.toolboxHome,
        labelFile: h.labelFile,
        cache: VIDEO_CACHE_ROOT
      }
    })
  }
}

const cacheCleanTool = {
  name: 'toolbox_cache_clean',
  description:
    '磁盘被中间产物占满、想腾地方时用。**它只删中间产物，报告和成品片段默认保留；别当删除工具乱清。**清理工具箱的中间产物：视频分析只保留报告/摘要/拼图，删掉下载的源视频和抽出的帧；'
    + '截取保留成品片段，删掉下载的源素材；韵律分析保留 prosody.json，删掉解码出来的 wav。'
    + '默认只清中间产物；all=true 连任务目录一起删（includeOutputs=true 时连成品片段也删）。'
    + 'maxAgeDays 可以只清多少天以前的。返回释放的字节数。',
  parameters: {
    type: 'object',
    properties: {
      kind: {
        type: 'string',
        enum: ['all', 'runs', 'clips', 'prosody', 'analyze', 'diarize', 'cache'],
        description: '清哪一类，默认 all。'
      },
      all: { type: 'boolean', description: '连任务目录一起删，默认只清中间产物。' },
      includeOutputs: { type: 'boolean', description: 'all=true 时是否连成品片段（mp4/mp3）也删，默认 false。' },
      maxAgeDays: { type: 'number', description: '只清多少天以前的，默认全部。' }
    }
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        ok: { type: 'boolean' },
        freedBytes: { type: 'number' },
        touched: { type: 'number' },
        removedJobs: { type: 'number' },
        parts: { type: 'array' }
      }
    },
    render: (_args, value) => [{
      type: 'text',
      text: '已清理，释放 ' + Math.max(1, Math.round(((value && value.freedBytes) || 0) / 1024)) + ' KB'
        + (value && value.removedJobs ? '，删除 ' + value.removedJobs + ' 个任务' : '')
    }]
  },
  async execute(args) {
    const kind = String((args && args.kind) || 'all')
    const options = {
      all: args && args.all === true,
      includeOutputs: args && args.includeOutputs === true,
      maxAgeDays: Number(args && args.maxAgeDays) || 0
    }
    return kind === 'all' ? cleanAll(options) : cleanKind(kind, options)
  }
}

export { analyzeTool, toolboxJobTool, toolboxDoctorTool, cacheCleanTool, toLosslessJson, resolveVadBackendState }

/**
 * src/modules/speakers/tools.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { PYTHON, runProcess } from '../../core/runtime.js'
import { normalizeSource, assertDownloadHostAllowed } from '../../core/sources.js'
import { COMPARE_SCRIPT } from '../../core/paths.js'
import { activeDiarize, startDiarize, waitForDiarize } from './jobs.js'
import { diarizeToolResult } from './render.js'
import { existsSync } from 'node:fs'
import path from 'node:path'


/**
 * 两段音频的声纹比对。
 *
 * 这是一个**同步**工具（不走任务队列）：两段音频算嵌入只要几秒，
 * 没有排队/轮询的必要，直接返回结果更好用。
 */
const speakerCompareTool = {
  name: 'speaker_compare',
  description:
    '要判断两段音频是不是同一个人时用（这个可靠）。**要分清一段录音里有几个人各说了哪段，这个做不到，用 speaker_diarize（但要先读它的警告）。**比两段音频是不是同一个人：算说话人嵌入，给原始余弦和去中心化余弦。'
    + '支持两个后端（backend 参数，或配置 speaker.backend）：\n'
    + '  auto（默认）——有 CAM++ 模型就用它，没有就退回 resemblyzer\n'
    + '  campplus——3D-Speaker 中文模型，192 维。实测异人基准低得多（0.26 vs 0.52），'
    + '  同人/异人比值 2.02 vs 1.44，判「不像」时可靠得多。需要 .onnx 模型文件\n'
    + '  resemblyzer——256 维，装了就能用，但有各向异性（raw 普遍虚高）\n'
    + '⚠️ 两个后端的 raw 坐标系完全不同，不能混用阈值：campplus 异人通常 0.1~0.4、'
    + '同人 0.4~0.8；resemblyzer 异人可到 0.5+。跨后端比较会被拒绝。\n'
    + '传 extra 多带几条音频一起比较，会用这批数据的均值做去中心化，判据更稳（rel 排位）。'
    + '只回答「像不像」，不做身份识别；不做男女/年龄判断。',
  parameters: {
    type: 'object',
    properties: {
      a: { type: 'string', description: '第一段音频：本地路径、直链或 B 站链接。' },
      b: { type: 'string', description: '第二段音频。' },
      extra: {
        type: 'array',
        items: { type: 'string' },
        description: '额外加入比较的音频（可选）。给了就用这批数据做去中心化基准，判据更稳；建议至少凑够 3 条。'
      },
      allowDirectUrl: { type: 'boolean', description: '下载白名单开关：默认只允许 B 站链接；其它 http/https 直链需显式传 true 才下载。' },
      start: { type: 'number', description: '只取 a/b 的这一段：起点秒（可选）。' },
      duration: { type: 'number', description: '只取 a/b 的这一段：长度秒（可选）。' },
      backend: {
        type: 'string',
        enum: ['auto', 'resemblyzer', 'campplus'],
        description: '说话人嵌入用哪个模型，默认跟随配置（auto）。'
          + 'campplus 更准但需要 .onnx 模型文件；resemblyzer 装了就能用。'
          + 'auto = 有 CAM++ 就用，没有退回 resemblyzer。'
      }
    },
    required: ['a', 'b']
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        ok: { type: 'boolean' },
        backend: { type: 'string' },
        raw: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        centered: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        rankPercentile: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        verdictRaw: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        verdictRelative: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        caveats: { type: 'array' },
        baseline: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        error: { oneOf: [{ type: 'string' }, { type: 'null' }] }
      }
    },
    render: (_args, value) => {
      if (!value || !value.ok) {
        return [{ type: 'text', text: '声纹比对失败：' + String((value && value.error) || '未知原因') }]
      }
      const lines = []
      lines.push('原始相似度：' + (value.raw == null ? '—' : value.raw.toFixed(4))
        + (value.verdictRaw ? '（' + value.verdictRaw + '）' : ''))
      if (value.centered != null) {
        lines.push('去中心化：' + value.centered.toFixed(4)
          + (value.rankPercentile != null ? '，本批次排位 ' + Math.round(value.rankPercentile * 100) + '%' : ''))
      }
      if (value.verdictRelative) lines.push('结论：' + value.verdictRelative)
      if (value.relativeNote) lines.push('注：' + value.relativeNote)
      if (value.baseline && value.baseline.n) {
        lines.push('基准：n=' + value.baseline.n
          + '，中位 ' + (value.baseline.centeredMedian == null ? '—' : value.baseline.centeredMedian.toFixed(4))
          + '，P90 ' + (value.baseline.centeredP90 == null ? '—' : value.baseline.centeredP90.toFixed(4)))
      }
      for (const c of (value.caveats || [])) lines.push('! ' + c)
      return [{ type: 'text', text: lines.join('\n') }]
    }
  },
  async execute(args) {
    const a = String((args && args.a) || '').trim()
    const b = String((args && args.b) || '').trim()
    if (!a || !b) throw new Error('speaker_compare: 需要 a 和 b 两段音频')
    if (!existsSync(COMPARE_SCRIPT)) throw new Error('speaker_compare: 找不到 speaker_compare.py')

    const allowDirect = args && args.allowDirectUrl === true
    const resolveOne = (raw) => {
      // 下载白名单：a/b/extra 都可能走 yt-dlp，非 B 站直链默认拒绝。
      assertDownloadHostAllowed(raw, allowDirect)
      const parsed = normalizeSource(raw)
      if (!parsed) throw new Error('speaker_compare: 无法识别的来源：' + raw)
      if (parsed.kind === 'local' && !existsSync(parsed.path)) {
        throw new Error('speaker_compare: 找不到文件 ' + parsed.path)
      }
      return parsed.kind === 'local' ? parsed.path : parsed.url
    }

    const extra = []
    const rawExtra = args && Array.isArray(args.extra) ? args.extra : []
    for (const x of rawExtra) {
      if (x && String(x).trim()) extra.push(resolveOne(String(x).trim()))
    }

    const cmdArgs = [COMPARE_SCRIPT, resolveOne(a), resolveOne(b), '--json-only']
    for (const x of extra) cmdArgs.push('--extra', x)
    if (Number.isFinite(Number(args && args.start)) && args.start) {
      cmdArgs.push('--start', String(Number(args.start)))
    }
    if (Number.isFinite(Number(args && args.duration)) && args.duration) {
      cmdArgs.push('--duration', String(Number(args.duration)))
    }
    // backend：只有明确指定且不是 auto 时才传，auto 交给 python 自己按配置决定
    // （python 那边会看 XIYOUNG_SPEAKER_BACKEND 和模型文件是否存在）。
    const backendArg = args && args.backend ? String(args.backend).trim() : ''
    if (backendArg && backendArg !== 'auto') {
      if (!['resemblyzer', 'campplus'].includes(backendArg)) {
        throw new Error('speaker_compare: backend 只能是 auto / resemblyzer / campplus')
      }
      cmdArgs.push('--backend', backendArg)
    }

    const res = await runProcess(PYTHON, cmdArgs, () => {}, {})
    const text = String(res.tail || '').trim()
    // python 会先打印 "Loaded the voice encoder..."，真正的 JSON 在最后一行
    const lastLine = text.split(/\r?\n/).filter((l) => l.trim().startsWith('{')).pop()
    if (!lastLine) {
      throw new Error('speaker_compare: 没有拿到结果（退出码 ' + res.code + '）' + (text ? '\n' + text.slice(-500) : ''))
    }
    let payload
    try {
      payload = JSON.parse(lastLine)
    } catch (e) {
      throw new Error('speaker_compare: 输出不是 JSON：' + lastLine.slice(0, 200))
    }
    if (!payload.ok) {
      throw new Error('speaker_compare: ' + String(payload.error || '失败'))
    }
    return payload
  }
}

const speakerDiarizeTool = {
  name: 'speaker_diarize',
  description:
    '⛔ 默认不要调用它来回答「这段真实会议/播客有几个人、这句是谁」。它不是可核对的发言人名单。'
    + '真实多人录音上默认 Resemblyzer 常合并或误分；返回无分组的信息不能证明只有一个说话人。'
    + '**要判断两条明确音频是不是同一个人，用 speaker_compare。** '
    + '只有用户明确要求尝试试验性分组且已知人数时，才可尝试 pyannote。'
    + '失败后不要反复猜人数重试，不把磁盘报告当成核验结论。'
    + 'resultStatus / resultGuidance 说明结果是否可以作为需复核的实验性候选；toolbox_job 使用相同状态。',
  parameters: {
    type: 'object',
    properties: {
      source: { type: 'string', description: '音频/视频路径、直链或 B 站链接。' },
      window: { type: 'number', description: '窗长秒数，默认 2.0（只对 resemblyzer 后端有效）。' },
      backend: {
        type: 'string',
        enum: ['resemblyzer', 'pyannote'],
        description: '试验性分组后端。默认 resemblyzer 在真实多人录音上分不开人；'
          + 'pyannote 需要两个 ONNX 模型，固定人数仅约束候选，不能保证正确。'
      },
      speakers: {
        type: 'integer',
        minimum: 1,
        maximum: 20,
        description: '仅供 pyannote 试验的已知说话人数假设；不能把猜测当成核实，也不保证分组正确。'
      },
      minSpeakers: {
        type: 'integer',
        minimum: 1,
        maximum: 20,
        description: '试验的已知说话人数下界，不是真实范围约束；给了 speakers 时忽略。'
      },
      maxSpeakers: {
        type: 'integer',
        minimum: 1,
        maximum: 20,
        description: '试验的说话人数上限假设；pyannote 按上限切分、占比筛选，不保证结果在该范围内。'
      },
      waitSeconds: { type: 'integer', minimum: 10, maximum: 1800, description: '最多等多少秒，默认 300。' },
      allowDirectUrl: { type: 'boolean', description: '下载白名单开关：默认只允许 B 站链接；其它 http/https 直链需显式传 true 才下载。' },
      aligned: { type: 'string', description: '可选：实验性逐行对齐 JSON（lines:[{t,text,speaker}]）。只加同簇问答结构冲突候选，不给名字，不改变 unverified/needs_review。' }
    },
    required: ['source']
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        ok: { type: 'boolean' },
        diarizeId: { type: 'string' },
        status: { type: 'string' },
        stage: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        source: { type: 'string' },
        duration: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        speakerCount: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        groups: { type: 'array' },
        segments: { type: 'array' },
        overlaps: { type: 'array' },
        overlapCount: { type: 'integer' },
        tracks: { type: 'array' },
        trackCount: { type: 'integer' },
        qaPairs: { type: 'array' },
        qaConflicts: { type: 'array' },
        clusterHints: { type: 'object' },
        qaError: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        // 2026-12-01 补：之前 schema 没写这些字段，宿主校验会剥掉它们
        caveats: { type: 'array' },
        resultStatus: { type: 'string' },
        resultGuidance: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        nativeStatus: { type: 'string' },
        alternativeTool: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        trustworthy: { oneOf: [{ type: 'boolean' }, { type: 'null' }] },
        effectiveSpeakerCount: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        overSplit: { type: 'boolean' },
        diarizeBackend: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        minCohesion: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        contrast: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        pairSpan: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        outDir: { type: 'string' },
        reportPath: { type: 'string' },
        error: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        note: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        log: { type: 'array' }
      }
    },
    render: (_args, value) => {
      if (!value || !value.ok) {
        const hint = value && value.resultGuidance
        const why = String((value && (value.error || value.note)) || '')
        return [{ type: 'text', text: '说话人分离无可用最终结果：' + why + (hint?.entryAction === 'compare_audio' ? '\n替代工具：speaker_compare（比较两条明确音频是否同一人）。' : '') }]
      }
      const lines = ['实验性候选分组（非最终归属，非核实人数）', value.resultGuidance?.text || '']
      lines.push('')
      // 2026-12-01：caveats 必须进渲染正文。之前它们只在 description 里，
      // 结果出来之后读的人只看得到 speakerCount，看不到「可能分不出来」。
      if (value.caveats && value.caveats.length) {
        lines.push('⚠ 解释与限制（不要据此确认真实人数）：')
        for (const c of value.caveats) lines.push('  · ' + c)
        lines.push('')
      }
      if (value.tracks && value.tracks.length) {
        lines.push('匿名候选组摘要（不是身份；编号只在本次运行内有效）：')
        for (const t of value.tracks.slice(0, 12)) {
          lines.push('  候选组 ' + (Number(t.speaker) + 1) + '：' + Number(t.segmentCount || 0)
            + ' 段，共 ' + Number(t.totalSec || 0).toFixed(1) + ' 秒，跨度 '
            + Number(t.start || 0).toFixed(2) + '–' + Number(t.end || 0).toFixed(2) + 's')
        }
        lines.push('')
      }
      for (const seg of value.segments || []) {
        lines.push('  ' + seg.start.toFixed(2) + 's – ' + seg.end.toFixed(2) + 's  候选组 ' + (seg.speaker + 1))
      }
      if (value.overlaps && value.overlaps.length) {
        lines.push('')
        lines.push('重叠候选（只表示匿名候选组在同一时段有发言，不判断身份或谁打断谁）：')
        for (const o of value.overlaps.slice(0, 12)) {
          lines.push('  ' + Number(o.start || 0).toFixed(2) + 's – ' + Number(o.end || 0).toFixed(2)
            + 's  候选组 ' + (o.speakers || []).map((x) => Number(x) + 1).join(' / '))
        }
        if (value.overlaps.length > 12) lines.push('  …还有 ' + (value.overlaps.length - 12) + ' 处，见 overlaps。')
      }
      if (value.qaConflicts && value.qaConflicts.length) {
        lines.push('')
        lines.push('同簇问答结构冲突（实验性提示；可能是混簇，不确认真实身份）：')
        for (const q of value.qaConflicts.slice(0, 8)) {
          lines.push('  行 ' + q.questionId + ' → 行 ' + q.answerId + '（候选组 '
            + (Number(q.questionCluster) + 1) + '）：“' + String(q.questionText || '').slice(0, 40)
            + '” → “' + String(q.answerText || '').slice(0, 40) + '”')
        }
      }
      const hintEntries = Object.entries(value.clusterHints || {})
      if (hintEntries.length) {
        lines.push('')
        lines.push('候选组结构提示（低置信，仅表示可能是混簇，不是身份）：')
        for (const [cid, h] of hintEntries.slice(0, 8)) {
          lines.push('  候选组 ' + (Number(cid) + 1) + ': mixed=true; 行 '
            + (h.lineIds || []).join(' / ') + '; ' + (h.reason || '结构冲突'))
        }
      }
      if (value.qaError) lines.push('  问答结构检查未完成：' + value.qaError)
      lines.push('')
      lines.push('候选时间边界和人数须人工核对，不是确定的说话人名单；要比较两条明确音频，用 speaker_compare。')
      lines.push('原始诊断文件：' + value.reportPath + '（不构成核验结论）')
      return [{ type: 'text', text: lines.join('\n') }]
    }
  },
  async execute(args) {
    const raw = String((args && args.source) || '').trim().replace(/^"(.*)"$/, '$1').trim()
    if (!raw) throw new Error('speaker_diarize: 需要一个音频路径、直链或 B 站链接')
    // 下载白名单：非 B 站直链默认拒绝（避免把内网/任意地址交给 yt-dlp）。
    assertDownloadHostAllowed(raw, args && args.allowDirectUrl === true)
    const parsed = normalizeSource(raw)
    if (!parsed) throw new Error('speaker_diarize: 无法识别的来源：' + raw)
    if (parsed.kind === 'local' && !existsSync(parsed.path)) {
      throw new Error('speaker_diarize: 找不到文件 ' + parsed.path)
    }
    const running = activeDiarize()
    if (running) throw new Error('speaker_diarize: 已有分离在跑（' + running.id + '），请用 toolbox_job({ id }) 查询')
    const waitSeconds = Math.max(10, Math.min(1800, Number(args && args.waitSeconds) || 300))
    // aligned 是相对/带引号的路径时，子进程 cwd 是 DIARIZE_ROOT，会静默找不到；
    // 在这里先归一化为绝对路径并确认存在，避免只写进 qaError 而无人察觉。
    let alignedPath = ''
    if (args && args.aligned) {
      const alignedRaw = String(args.aligned).trim().replace(/^"(.*)"$/, '$1').trim()
      if (alignedRaw) {
        alignedPath = path.resolve(alignedRaw)
        if (!existsSync(alignedPath)) {
          throw new Error('speaker_diarize: 找不到 aligned JSON 文件 ' + alignedPath)
        }
      }
    }
    const job = startDiarize(parsed.kind === 'local' ? parsed.path : parsed.url, {
      window: args && args.window,
      backend: args && args.backend,
      speakers: args && args.speakers,
      minSpeakers: args && args.minSpeakers,
      maxSpeakers: args && args.maxSpeakers,
      aligned: alignedPath,
    })
    const finished = await waitForDiarize(job, waitSeconds * 1000)
    return diarizeToolResult(finished)
  }
}

export { speakerCompareTool, speakerDiarizeTool }

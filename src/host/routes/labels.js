/**
 * src/host/routes/labels.js
 *
 * HTTP 路由（原 apply() 内注册，路径契约见 src/contracts/routes.js）。
 */
import { ROUTES } from '../../contracts/routes.js'
import { BadRequestError, contentTypeOK, originOK, readBody, sendJson } from '../../core/http.js'
import { prosodies, readProsodyCurves } from '../../modules/prosody/jobs.js'
import { LABELS_FILE } from '../../core/paths.js'
import { addLabel, datasetTally, filterByDataset, isOwnNote, readLabels, writeLabels } from '../../core/labels.js'

/** 注册本组路由。register(routePath, handler, label) 由装配层注入。 */
export function registerLabelsRoutes(register) {
  register(ROUTES.labels, async (req, res) => {
    if (req.method === 'GET') {
      const url = new URL(req.url || '/', 'http://localhost')
      const want = url.searchParams.get('label')
      const dataset = url.searchParams.get('dataset')
      const onlyMine = url.searchParams.get('mine') === '1'
      const all = readLabels()
      let scoped = filterByDataset(all, dataset)
      // mine=1 只看自己的观察笔记（排除 CASIA 那类评测语料）
      if (onlyMine) scoped = scoped.filter(isOwnNote)
      const tally = {}
      for (const item of scoped) {
        const key = String(item.label || '未标')
        tally[key] = (tally[key] || 0) + 1
      }
      const labels = want ? scoped.filter((item) => String(item.label) === want) : scoped
      // 按时间倒序：笔记按"最近写的"看最有用
      const sorted = labels.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      return sendJson(res, 200, {
        labels: sorted,
        count: scoped.length,
        total: all.length,
        ownCount: all.filter(isOwnNote).length,
        tally,
        datasets: datasetTally(all),
        file: LABELS_FILE
      })
    }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
    try {
      const body = await readBody(req)
      const label = String(body.label || '').trim()
      const note = String(body.note || '').trim()
      // 笔记为主：只要有一边内容就能存
      if (!label && !note) {
        return sendJson(res, 400, { error: '至少写点东西：笔记正文或一个标签' })
      }
      const record = addLabel({
        dataset: body.dataset ? String(body.dataset) : 'tone',
        label,
        note,
        prosodyId: body.prosodyId ? String(body.prosodyId) : null,
        source: body.source ? String(body.source) : null,
        start: Number.isFinite(Number(body.start)) ? Number(body.start) : null,
        end: Number.isFinite(Number(body.end)) ? Number(body.end) : null,
        text: body.text ? String(body.text) : null
      })
      sendJson(res, 200, { ok: true, label: record })
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })

  register(ROUTES.labelFindSimilar, async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
    try {
      const body = await readBody(req)
      const id = String(body.prosodyId || '').trim()
      if (!id) return sendJson(res, 400, { error: '需要 prosodyId' })
      const job = prosodies.get(id)
      if (!job) return sendJson(res, 404, { error: '找不到韵律分析 ' + id })
      const data = readProsodyCurves(job)
      const target = data && Array.isArray(data.speaker) ? data.speaker : null
      if (!target) return sendJson(res, 400, { error: '这次分析没有说话人嵌入（可能没装 resemblyzer 或用了 noSpeaker）' })

      const limit = Math.max(1, Math.min(50, Number(body.limit) || 10))
      const all = readLabels().filter((x) => Array.isArray(x.speaker) && x.speaker.length === target.length)
      // 目标本身也在池子里的话跳过，别自己跟自己比出 1.0
      const pool = all.filter((x) => x.prosodyId !== id)

      const cos = (a, b) => {
        let dot = 0, na = 0, nb = 0
        for (let i = 0; i < a.length; i++) {
          dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]
        }
        if (na <= 0 || nb <= 0) return null
        return dot / (Math.sqrt(na) * Math.sqrt(nb))
      }

      const scored = []
      for (const rec of pool) {
        const s = cos(target, rec.speaker)
        if (s === null) continue
        scored.push({
          id: rec.id,
          similarity: Math.round(s * 10000) / 10000,
          label: rec.label || '',
          note: String(rec.note || '').slice(0, 200),
          dataset: rec.dataset || null,
          prosodyId: rec.prosodyId || null,
          source: rec.source || null,
          createdAt: rec.createdAt || null,
        })
      }
      scored.sort((a, b) => b.similarity - a.similarity)

      // 本池子的分布，用来给"像不像"一个相对位置
      const vals = scored.map((x) => x.similarity)
      const median = vals.length ? vals[Math.floor(vals.length / 2)] : null

      return sendJson(res, 200, {
        ok: true,
        total: scored.length,
        median,
        hits: scored.slice(0, limit),
        caveats: [
          '相似度是原始余弦，resemblyzer 嵌入有各向异性，绝对值普遍偏高',
          '只看相对排序更可靠：排最前的那几条才值得深究',
          '跨录音设备 / 跨来源的比较要谨慎；同一批录音之间更可信',
        ],
      })
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })

  register(ROUTES.labelFromProsody, async (req, res) => {
    // 从一次韵律分析里"摘一段"存成笔记。
    // 分析完看着某段曲线觉得有意思，一键把那段连同数字和你的话一起存下来，
    // 比手抄数字有用。顺带存下 256 维嵌入，以后能回查"哪两条像"。
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
    try {
      const body = await readBody(req)
      const id = String(body.prosodyId || '').trim()
      if (!id) return sendJson(res, 400, { error: '需要 prosodyId' })
      const job = prosodies.get(id)
      if (!job) return sendJson(res, 404, { error: '找不到韵律分析 ' + id })

      const start = Number(body.start) || 0
      const end = Number(body.end) || 0
      if (end > 0 && end <= start) {
        return sendJson(res, 400, { error: '结束时间必须晚于起始时间' })
      }

      // 从 prosody.json 里摘这一段的数字，附在笔记上，以后回看得懂
      const data = readProsodyCurves(job)
      const summary = (data && data.summary) || null
      const features = {}
      if (summary) {
        for (const k of ['f0Median', 'semitoneRange', 'trendSemitone',
          'pitchOscillationMedian', 'pitchOscillationP90',
          'voicedRatio', 'silenceRatio', 'dbMedian']) {
          if (summary[k] !== undefined && summary[k] !== null) features[k] = summary[k]
        }
        if (summary.duration) features.duration = summary.duration
      }
      // 段落内的逐句文本（如果时间范围落在某些句子里）
      let segText = ''
      if (data && Array.isArray(data.segments)) {
        const hits = data.segments.filter((sg) => {
          const a = Number(sg.start) || 0
          const b = Number(sg.end) || 0
          return b > start && (end === 0 || a < end)
        })
        segText = hits.map((sg) => String(sg.text || '').trim()).filter(Boolean).join(' ')
      }

      // 说话人指纹：把 256 维嵌入也存进笔记，以后能回查「这些笔记里哪两条像」
      // 只存不展示——256 个小数对人没意义，但能让 speaker_compare 免去重算
      let speaker = null
      if (data && Array.isArray(data.speaker) && data.speaker.length === 256) {
        speaker = data.speaker
      }

      const record = addLabel({
        dataset: 'note',
        label: String(body.label || '').trim(),
        note: String(body.note || '').trim(),
        prosodyId: id,
        source: job.source || null,
        start,
        end: end || null,
        text: segText || null,
        features: Object.keys(features).length ? features : undefined,
        speaker: speaker || undefined
      })
      sendJson(res, 200, { ok: true, label: record })
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })

  register(ROUTES.labelDelete, async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
    try {
      const body = await readBody(req)
      const id = String(body.id || '')
      const list = readLabels()
      const next = list.filter((item) => item.id !== id)
      if (next.length === list.length) return sendJson(res, 404, { error: '找不到这条标签' })
      writeLabels(next)
      sendJson(res, 200, { ok: true })
    } catch (error) {
      const status = error instanceof BadRequestError ? 400 : 500
      sendJson(res, status, { error: String(error && error.message ? error.message : error) })
    }
  })
}

// 音频页 · 韵律与转写：曲线图 + 指标卡 + 逐句转写。
module.exports = function createProsodyCard(ctx) {
  const {
    h, React, S, C, api,
    readStorage, writeStorage, statusColor, shortUrl,
    PROSODY_SOURCE_KEY
  } = ctx
  const { useState, useEffect, useRef } = React

  /** 把一条曲线画成 SVG path。null 值断开。 */
  function curvePath(values, times, w, h, min, max, tmax) {
    if (!values || !values.length) return ''
    const span = max - min || 1
    const tx = tmax > 0 ? tmax : 1
    let d = ''
    let pen = false
    for (let i = 0; i < values.length; i++) {
      const v = values[i]
      if (v === null || v === undefined || !isFinite(v)) {
        pen = false
        continue
      }
      const x = (times[i] / tx) * w
      const y = h - ((v - min) / span) * h
      d += (pen ? 'L' : 'M') + x.toFixed(1) + ' ' + y.toFixed(1) + ' '
      pen = true
    }
    return d
  }

  function ProsodyChart(props) {
    const curves = props.curves
    if (!curves || !curves.times || !curves.times.length) return null
    const W = 100
    const H = 26
    const times = curves.times
    const tmax = times[times.length - 1] || 1

    // 半音曲线：固定 -12..+12
    const semi = curvePath(curves.semitone, times, W, H, -12, 12, tmax)
    // 能量：-60..0
    const db = curvePath(curves.db, times, W, H, -60, 0, tmax)
    // 抖动：0..2 半音
    const jit = curvePath(curves.jitter, times, W, H, 0, 2, tmax)

    // 状态带
    const stateColor = { voiced: '#4f7cff', unvoiced: '#b58cff', silence: 'rgba(255,255,255,0.10)' }
    const bands = []
    const state = curves.state || []
    let i = 0
    while (i < state.length) {
      const s = state[i]
      let j = i
      while (j + 1 < state.length && state[j + 1] === s) j++
      bands.push({
        x: (times[i] / tmax) * W,
        w: Math.max(0.05, ((times[j] - times[i]) / tmax) * W),
        color: stateColor[s] || stateColor.silence
      })
      i = j + 1
    }

    const viewBox = '0 0 ' + W + ' ' + H
    const line = { fill: 'none', strokeWidth: 0.5, vectorEffect: 'non-scaling-stroke' }

    const block = (label, path, color) => h('div', { style: { marginTop: 8 } },
      h('div', { style: { fontSize: 11, color: C.faint, marginBottom: 2 } }, label),
      h('svg', {
        viewBox: viewBox,
        preserveAspectRatio: 'none',
        style: { width: '100%', height: 54, display: 'block', background: C.layer1, borderRadius: 8, border: '1px solid ' + C.border }
      }, h('path', { d: path, style: Object.assign({}, line, { stroke: color }) }))
    )

    return h('div', { style: { marginTop: 12 } },
      block('音高（半音，相对说话人中位 ' + Math.round(curves.refHz || 0) + ' Hz）', semi, '#4f7cff'),
      block('响度（dB）', db, '#3ecf8e'),
      block('微颤（半音标准差）', jit, '#ffb84d'),
      h('div', { style: { marginTop: 8 } },
        h('div', { style: { fontSize: 11, color: C.faint, marginBottom: 2 } }, '浊音 / 清音 / 静音'),
        h('svg', {
          viewBox: '0 0 ' + W + ' 4',
          preserveAspectRatio: 'none',
          style: { width: '100%', height: 14, display: 'block', borderRadius: 6, overflow: 'hidden' }
        }, bands.map((b, idx) => h('rect', {
          key: idx, x: b.x, y: 0, width: b.w, height: 4, fill: b.color
        })))
      )
    )
  }

  function ProsodyCard(props) {
    const compact = !!(props && props.compact)
    const [busy, setBusy] = useState(false)
    const [job, setJob] = useState(null)
    const [source, setSource] = useState(() => readStorage(PROSODY_SOURCE_KEY, ''))
    const [data, setData] = useState(null)
    const [error, setError] = useState('')
    const alive = useRef(true)
    const timer = useRef(null)
    const activeId = useRef(null)

    const poll = async (id) => {
      try {
        const next = await api('/xiyoungtools/prosody?id=' + encodeURIComponent(id))
        if (!alive.current || activeId.current !== id) return
        setJob(next)
        if (next.status === 'running' || next.status === 'queued') {
          setBusy(true)
          timer.current = setTimeout(() => { poll(id) }, 900)
          return
        }
        setBusy(false)
        if (next.status === 'done') {
          const curves = await api('/xiyoungtools/prosody-curves?id=' + encodeURIComponent(id))
          if (alive.current && activeId.current === id) setData(curves)
        } else {
          setError(next.error || '分析失败')
        }
      } catch (err) {
        if (!alive.current) return
        setBusy(false)
        setError(String(err && err.message ? err.message : err))
      }
    }

    useEffect(() => {
      alive.current = true
      // 从截取页跳过来时，直接接那一条，不用再找
      if (props && props.initialId) {
        activeId.current = props.initialId
        poll(props.initialId)
        return () => {
          alive.current = false
          if (timer.current) clearTimeout(timer.current)
        }
      }
      ;(async () => {
        try {
          const res = await api('/xiyoungtools/prosodies')
          if (!alive.current) return
          const list = res.prosodies || []
          const latest = list.find((entry) => entry.status === 'running' || entry.status === 'queued') || list[0]
          if (latest) {
            activeId.current = latest.id
            setJob(latest)
            if (latest.status === 'done') {
              const curves = await api('/xiyoungtools/prosody-curves?id=' + encodeURIComponent(latest.id))
              if (alive.current) setData(curves)
            } else if (latest.status === 'running') {
              poll(latest.id)
            }
          }
        } catch {
          /* nothing yet */
        }
      })()
      return () => {
        alive.current = false
        if (timer.current) clearTimeout(timer.current)
      }
    }, [])

    const start = async () => {
      const text = String(source || '').trim()
      if (!text) {
        setError('请填写本地文件路径、直链或 B 站链接')
        return
      }
      writeStorage(PROSODY_SOURCE_KEY, text)
      setError('')
      setBusy(true)
      setData(null)
      setJob(null)
      try {
        const res = await api('/xiyoungtools/prosody', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ source: text })
        })
        activeId.current = res.prosodyId
        await poll(res.prosodyId)
      } catch (err) {
        setBusy(false)
        setError(String(err && err.message ? err.message : err))
      }
    }

    const cancel = async () => {
      if (!job) return
      try {
        await api('/xiyoungtools/prosody-cancel', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: job.id })
        })
      } catch (err) {
        setError(String(err && err.message ? err.message : err))
      }
    }

    const s = data && data.summary ? data.summary : (job && job.summary ? job.summary : null)
    const isRunning = job && (job.status === 'running' || job.status === 'queued')

    const body = h('div', {},
      h('section', { style: S.card },
        h('div', { style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 } },
          h('div', {},
            h('h2', { style: S.h2 }, compact ? '韵律分析（这段截取）' : '韵律分析'),
            h('p', { style: S.cardDesc }, '第二层：基频曲线、半音走向、微颤、清浊三分类。全部本机算，不上传。')
          ),
          h('span', { style: S.tag }, '本地')
        ),
        h('div', { style: S.row },
          h('input', {
            style: S.input,
            value: source,
            placeholder: 'D:\\media\\voice.wav 或 https://... 或 BV 号',
            onChange: (event) => { setSource(event.target.value) },
            onKeyDown: (event) => { if (event.key === 'Enter' && !busy) start() }
          }),
          h('button', {
            style: busy ? Object.assign({}, S.button, S.buttonDisabled) : S.button,
            disabled: busy,
            onClick: start
          }, busy ? '分析中…' : '开始分析')
        ),
        h('div', { style: { marginTop: 8, fontSize: 11.5, color: C.faint, lineHeight: 1.6 } },
          '只给数字，不给"这句话是催还是试探"的判断——那需要下面的标注样本。'
        ),
        error ? h('div', { style: S.error }, error) : null,

        job ? h('div', { style: S.status },
          h('span', { style: Object.assign({}, S.dot, { background: statusColor(job.status) }) }),
          h('span', {}, (job.stage || job.status) + (job.source ? ' · ' + shortUrl(job.source) : '')),
          h('div', { style: { marginLeft: 'auto', display: 'flex', gap: 8 } },
            isRunning ? h('button', { style: S.secondarySmall, onClick: cancel }, '取消') : null,
            h('span', { style: { color: C.faint, fontFamily: C.mono, fontSize: 10.5 } }, job.id)
          )
        ) : null,

        s ? h('div', { style: { marginTop: 14 } },
          // 疑似非人声：警告放在数字前面
          s.suspectedNonSpeech ? h('div', {
            style: { marginBottom: 12, padding: '10px 12px', borderRadius: 9, border: '1px solid rgba(255,107,107,0.45)', background: 'rgba(255,107,107,0.10)', color: C.error, fontSize: 12.5, lineHeight: 1.65 }
          },
            h('div', { style: { fontWeight: 650, marginBottom: 4 } }, '⚠ 疑似非人声——下面的数字不可信'),
            (s.nonSpeechReasons || []).map((r, i) => h('div', { key: i }, '· ' + r)),
            h('div', { style: { marginTop: 6, color: C.muted } }, '这段可能是噪声（雨声、风声、纯背景音），基频和微颤都是追踪器猜出来的。不要当成声音素材导入样本库。')
          ) : null,
          h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 8 } },
            [
              ['时长', (s.duration || 0).toFixed(2) + ' 秒'],
              ['基频中位', (s.f0Median || 0).toFixed(1) + ' Hz'],
              ['音域跨度', (s.semitoneRange || 0).toFixed(1) + ' 半音'],
              ['走向', (s.trendSemitone || 0) > 0.5 ? '往上 +' + (s.trendSemitone).toFixed(1)
                : (s.trendSemitone || 0) < -0.5 ? '沉下去 ' + (s.trendSemitone).toFixed(1)
                : '持平'],
              ['微颤中位', (s.jitterMedian || 0).toFixed(2) + ' 半音'],
              ['浊音占比', Math.round((s.voicedRatio || 0) * 100) + '%'],
              // 标准响度（2026-12-02）：跨录音可比的绝对量。
              // 上面的 dbRange/dbSwing 都是相对本段峰值的，不能横向比。
              ['响度', s.lufsIntegrated != null
                ? s.lufsIntegrated.toFixed(1) + ' LUFS'
                : '—'],
              ['动态范围', s.lufsRange != null
                ? s.lufsRange.toFixed(1) + ' LU'
                : '—']
            ].map((pair) => h('div', {
              key: pair[0],
              style: { background: C.layer1, border: '1px solid ' + C.border, borderRadius: 9, padding: '8px 10px' }
            },
              h('div', { style: { fontSize: 10.5, color: C.faint } }, pair[0]),
              h('div', { style: { fontSize: 14, marginTop: 2, fontFamily: C.mono } }, pair[1])
            ))
          ),
          // 指标口径随数走（功能缺口 #5）：数字旁标注可比范围，工具注入、模型不参与
          data && data.comparabilityNote
            ? h('div', { style: { marginTop: 8, fontSize: 10.5, color: C.faint, lineHeight: 1.6 } },
                '口径：' + data.comparabilityNote)
            : null,
          // 转写文本：和数字并排看，才知道"抖"落在哪个字上
          data && data.transcript ? h('div', {
            style: { marginTop: 12, padding: '10px 12px', background: C.layer1, border: '1px solid ' + C.border, borderRadius: 9 }
          },
            h('div', { style: { fontSize: 10.5, color: C.faint, marginBottom: 4 } }, '语音转写'),
            h('div', { style: { fontSize: 13.5, lineHeight: 1.7, color: C.text } }, data.transcript)
          ) : null,
          data && data.segments && data.segments.length ? h('div', { style: { marginTop: 10 } },
            h('div', { style: { fontSize: 10.5, color: C.faint, marginBottom: 4 } }, '逐句对照（' + data.segments.length + ' 句）'),
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
              data.segments.map((seg, i) => h('div', {
                key: i,
                style: { display: 'flex', gap: 10, alignItems: 'baseline', padding: '5px 9px', background: C.layer2, borderRadius: 7, fontSize: 12 }
              },
                h('span', { style: { fontFamily: C.mono, fontSize: 10.5, color: C.faint, flex: '0 0 auto' } },
                  seg.start.toFixed(2) + '–' + seg.end.toFixed(2) + 's'),
                h('span', { style: { flex: 1, minWidth: 0 } }, seg.text),
                seg.f0Median ? h('span', { style: { fontFamily: C.mono, fontSize: 10.5, color: C.muted, flex: '0 0 auto' } },
                  seg.f0Median.toFixed(0) + 'Hz · 抖' + (seg.jitterMedian || 0).toFixed(2)) : null
              ))
            )
          ) : null,
          data && data.curves ? h(ProsodyChart, { curves: data.curves }) : null,
          job ? h('audio', {
            controls: true,
            style: { width: '100%', marginTop: 12 },
            src: '/xiyoungtools/prosody-audio?id=' + encodeURIComponent(job.id)
          }) : null,
          // 存笔记 / 找相似：分析完最想做的两件事
        ) : null
      ),

    )
    return body
  }

  return { curvePath, ProsodyChart, ProsodyCard }
}

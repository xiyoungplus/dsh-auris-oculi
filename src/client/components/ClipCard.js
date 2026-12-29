// 音频页 · 截取：按起始时间 / 长度截取本地文件、直链或 B 站链接。
module.exports = function createClipCard(ctx) {
  const {
    h, React, S, C, api,
    readStorage, writeStorage,
    statusColor, statusLabel, shortUrl, timeLabel, formatBytes, formatClock,
    CLIP_SOURCE_KEY, CLIP_START_KEY, CLIP_LEN_KEY
  } = ctx
  const { useState, useEffect, useRef } = React

  function ClipCard(props) {
    const [busy, setBusy] = useState(false)
    const [source, setSource] = useState(() => readStorage(CLIP_SOURCE_KEY, ''))
    const [start, setStart] = useState(() => readStorage(CLIP_START_KEY, '00:00'))
    const [length, setLength] = useState(() => readStorage(CLIP_LEN_KEY, '00:30'))
    const [mode, setMode] = useState('precise')
    const [clip, setClip] = useState(null)
    const [history, setHistory] = useState([])
    const [error, setError] = useState('')
    const alive = useRef(true)
    const timer = useRef(null)
    const activeId = useRef(null)

    const refreshHistory = async () => {
      try {
        const data = await api('/xiyoungtools/clips')
        if (alive.current) setHistory(data.clips || [])
      } catch {
        /* history is a convenience */
      }
    }

    const poll = async (id) => {
      try {
        const next = await api('/xiyoungtools/clip?id=' + encodeURIComponent(id))
        if (!alive.current || activeId.current !== id) return
        setClip(next)
        if (next.status === 'running' || next.status === 'queued') {
          setBusy(true)
          timer.current = setTimeout(() => { poll(id) }, 900)
          return
        }
        setBusy(false)
        await refreshHistory()
        if (next.status === 'error') setError(next.error || '截取失败')
      } catch (err) {
        if (!alive.current) return
        setBusy(false)
        setError(String(err && err.message ? err.message : err))
      }
    }

    useEffect(() => {
      alive.current = true
      ;(async () => {
        try {
          const data = await api('/xiyoungtools/clips')
          if (!alive.current) return
          const list = data.clips || []
          setHistory(list)
          const latest = list.find((entry) => entry.status === 'running' || entry.status === 'queued') || list[0]
          if (latest) {
            activeId.current = latest.id
            setClip(latest)
            if (latest.status === 'running' || latest.status === 'queued') poll(latest.id)
          }
        } catch {
          /* no clips yet */
        }
      })()
      return () => {
        alive.current = false
        if (timer.current) clearTimeout(timer.current)
      }
    }, [])

    const startClip = async () => {
      const text = String(source || '').trim()
      if (!text) {
        setError('请填写本地文件路径、直链或 B 站链接')
        return
      }
      if (!String(start || '').trim()) {
        setError('请填写起始时间')
        return
      }
      writeStorage(CLIP_SOURCE_KEY, text)
      writeStorage(CLIP_START_KEY, start)
      writeStorage(CLIP_LEN_KEY, length)
      setError('')
      setBusy(true)
      setClip(null)
      try {
        const result = await api('/xiyoungtools/clip', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ source: text, start: start, duration: length, mode: mode })
        })
        await refreshHistory()
        activeId.current = result.clipId
        await poll(result.clipId)
      } catch (err) {
        setBusy(false)
        setError(String(err && err.message ? err.message : err))
      }
    }

    const cancel = async () => {
      if (!clip) return
      try {
        await api('/xiyoungtools/clip-cancel', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: clip.id })
        })
        setClip(Object.assign({}, clip, { stage: '取消中' }))
      } catch (err) {
        setError(String(err && err.message ? err.message : err))
      }
    }

    const attach = async (id) => {
      activeId.current = id
      setError('')
      await poll(id)
    }

    const statusText = !clip ? ''
      : (clip.stage || (clip.status === 'done' ? '已完成' : clip.status === 'error' ? '失败' : '处理中'))
    const isAudio = clip && clip.outputName ? clip.outputName.toLowerCase().endsWith('.mp3') : false

    return h('section', { style: S.card },
      h('div', { style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 } },
        h('div', {},
          h('h2', { style: S.h2 }, '视频 / 音频截取'),
          h('p', { style: S.cardDesc }, '本地文件、直链或 B 站链接 → 按起始时间与长度截一段；有画面出 mp4，纯音频出 mp3')
        ),
        h('span', { style: S.tag }, '新')
      ),

      h('div', { style: S.row },
        h('input', {
          style: S.input,
          value: source,
          placeholder: 'D:\\media\\a.mp4 或 https://... 或 BV 号',
          onChange: (event) => { setSource(event.target.value) },
          onKeyDown: (event) => { if (event.key === 'Enter' && !busy) startClip() }
        })
      ),

      h('div', { style: S.options },
        h('label', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
          '起始',
          h('input', {
            style: Object.assign({}, S.select, { width: 88, fontFamily: C.mono }),
            value: start,
            placeholder: '00:30',
            onChange: (event) => { setStart(event.target.value) }
          })
        ),
        h('label', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
          '长度',
          h('input', {
            style: Object.assign({}, S.select, { width: 88, fontFamily: C.mono }),
            value: length,
            placeholder: '00:30',
            onChange: (event) => { setLength(event.target.value) }
          })
        ),
        h('label', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
          '模式',
          h('select', {
            style: S.select,
            value: mode,
            onChange: (event) => { setMode(event.target.value) }
          },
            h('option', { value: 'precise' }, '精确（重编码）'),
            h('option', { value: 'fast' }, '快速（流复制）')
          )
        ),
        h('button', {
          style: busy ? Object.assign({}, S.button, S.buttonDisabled) : S.button,
          disabled: busy,
          onClick: startClip
        }, busy ? '截取中…' : '开始截取')
      ),

      h('div', { style: { marginTop: 8, fontSize: 11.5, color: C.faint, lineHeight: 1.6 } },
        '时间可写秒数（83.5）或 mm:ss / hh:mm:ss；长度留空表示截到结尾。快速模式起点会对齐到最近关键帧。'
      ),
      h('div', { style: { marginTop: 6, fontSize: 11.5, color: C.faint, lineHeight: 1.6 } },
        '截完会自动做一次韵律分析——听语气用音频就够，这里不显示画面。'
      ),

      error ? h('div', { style: S.error }, error) : null,

      clip ? h('div', { style: { marginTop: 16 } },
        h('div', { style: S.status },
          h('span', { style: Object.assign({}, S.dot, { background: statusColor(clip.status) }) }),
          h('span', {}, statusText + ' · ' + formatClock(clip.start) + ' 起 ' + formatClock(clip.duration || 0)
            + (clip.outputBytes ? ' · ' + formatBytes(clip.outputBytes) : '')),
          h('div', { style: { marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8 } },
            (clip.status === 'running' || clip.status === 'queued')
              ? h('button', { style: S.secondarySmall, onClick: cancel }, '取消')
              : null,
            h('span', { style: { color: C.faint, fontFamily: C.mono, fontSize: 10.5 } }, clip.id)
          )
        ),
        (clip.log || []).length ? h('div', { style: S.log },
          clip.log.slice(-40).map((line, index) => h('div', { key: index }, line))
        ) : null,
        clip.status === 'done' && clip.outputPath ? h('div', { style: { marginTop: 14 } },
          // 只放音频：这一段是用来听语气的，画面在这里没有用
          h('audio', {
            controls: true,
            style: { width: '100%' },
            src: '/xiyoungtools/clip-preview?id=' + encodeURIComponent(clip.id)
          }),
          h('div', { style: Object.assign({}, S.actions, { marginTop: 10 }) },
            h('a', {
              style: S.secondaryLink,
              href: '/xiyoungtools/clip-file?id=' + encodeURIComponent(clip.id)
            }, '下载 ' + (clip.outputName || '片段')),
            clip.prosodyId
              ? h('button', {
                style: S.secondary,
                onClick: () => { props.onAnalyze(clip.prosodyId) }
              }, '看韵律分析')
              : null,
            h('span', { style: { fontSize: 11, color: C.faint, wordBreak: 'break-all' } }, clip.outputPath)
          )
        ) : null
      ) : null,

      history.length ? h('div', { style: { marginTop: 16 } },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 } },
          h('div', { style: { fontSize: 12, color: C.muted } }, '最近截取'),
          h('button', { style: S.secondarySmall, onClick: refreshHistory }, '刷新')
        ),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 } },
          history.slice(0, 6).map((entry) => h('button', {
            key: entry.id,
            style: Object.assign({}, S.historyRow, clip && clip.id === entry.id ? { borderColor: C.accent } : null),
            onClick: () => { attach(entry.id) },
            title: entry.source
          },
            h('span', { style: Object.assign({}, S.dot, { background: statusColor(entry.status) }) }),
            h('span', { style: { fontFamily: C.mono, fontSize: 10.5, color: C.faint, flex: '0 0 auto' } }, entry.id.slice(0, 15)),
            h('span', { style: { fontSize: 11.5, color: C.muted, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, shortUrl(entry.source)),
            h('span', { style: { fontSize: 11, color: C.faint, flex: '0 0 auto' } }, statusLabel(entry.status)),
            h('span', { style: { fontSize: 10.5, color: C.faint, flex: '0 0 auto' } }, timeLabel(entry.createdAt))
          ))
        )
      ) : null
    )
  }

  return { ClipCard }
}

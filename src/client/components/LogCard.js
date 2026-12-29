// 运行页 · 运行日志：四个任务家族的实时输出。
module.exports = function createLogCard(ctx) {
  const { h, React, S, C, api, statusColor, statusLabel, shortUrl } = ctx
  const { useState, useEffect, useRef } = React

  // ---------------------------------------------------------------------
  // 运行日志（2026-12-09 新增）
  //
  // 主机侧每个任务家族都返回 log 字段（analyze/clip/prosody/diarize 都有）。
  // 以前界面只在「分析」卡片里画进度条，日志一条都没露出来——
  // 任务卡住时用户看不到卡在哪，只能去翻 $TEMP 里的 job.log。
  //
  // 这里做成只读的日志视图：左边选任务，右边看日志尾部和进度。
  // 覆盖全部四个任务家族，不引入任何新的主机接口。
  // ---------------------------------------------------------------------
  function LogCard() {
    const [list, setList] = useState([])
    const [activeId, setActiveId] = useState(null)
    const [autoRefresh, setAutoRefresh] = useState(true)
    const [loading, setLoading] = useState(false)
    const [error, setError] = useState('')
    const alive = useRef(true)

    const load = async (keep) => {
      setLoading(true)
      try {
        // 四个任务家族一起拉，合并成一个列表，按创建时间倒序
        const [a, c, p, d] = await Promise.all([
          api('/xiyoungtools/analyzes').catch(() => ({ analyzes: [] })),
          api('/xiyoungtools/clips').catch(() => ({ clips: [] })),
          api('/xiyoungtools/prosodies').catch(() => ({ prosodies: [] })),
          api('/xiyoungtools/diarizes').catch(() => ({ diarizes: [] })),
        ])
        const rows = []
        for (const x of (a.analyzes || [])) rows.push(Object.assign({ __kind: 'analyze' }, x))
        for (const x of (c.clips || [])) rows.push(Object.assign({ __kind: 'clip' }, x))
        for (const x of (p.prosodies || [])) rows.push(Object.assign({ __kind: 'prosody' }, x))
        for (const x of (d.diarizes || [])) rows.push(Object.assign({ __kind: 'diarize' }, x))
        rows.sort((p, q) => (q.createdAt || 0) - (p.createdAt || 0))
        if (!alive.current) return
        setList(rows)
        setError('')
        // 默认选中第一个还在跑的；都在跑完了就选最新的
        setActiveId((prev) => {
          if (keep && prev && rows.some((r) => r.id === prev)) return prev
          const running = rows.find((r) => r.status === 'running' || r.status === 'queued')
          return running ? running.id : (rows[0] ? rows[0].id : null)
        })
      } catch (err) {
        if (alive.current) setError(String(err && err.message ? err.message : err))
      } finally {
        if (alive.current) setLoading(false)
      }
    }

    useEffect(() => {
      alive.current = true
      load(false)
      return () => { alive.current = false }
    }, [])

    // 有任务在跑时自动刷新，免得用户以为界面卡死了
    useEffect(() => {
      if (!autoRefresh) return undefined
      const anyRunning = list.some((r) => r.status === 'running' || r.status === 'queued')
      if (!anyRunning) return undefined
      const t = setTimeout(() => { load(true) }, 2000)
      return () => { clearTimeout(t) }
    }, [list, autoRefresh])

    const cur = list.find((r) => r.id === activeId) || null
    const log = cur && Array.isArray(cur.log) ? cur.log : []
    const kindLabel = (k) => ({
      analyze: '分析',
      clip: '截取',
      prosody: '韵律',
      diarize: '分离',
    })[k] || k

    // 进度行：不同任务家族的字段略有差异，按 kind 取
    const progressLine = (cur) => {
      if (!cur) return null
      if (cur.__kind === 'analyze') {
        const pv = cur.progress || {}
        const vst = pv.video, ast = pv.audio
        return h('div', { style: { fontSize: 11.5, color: C.muted, marginTop: 2 } },
          '画面：' + (vst ? (vst.done || 0) + ' / ' + (vst.total || 0) : '—')
          + ' · ' + (vst ? (vst.stage || vst.status || '') : '')
          + ' · 声音：' + (ast ? (ast.done || 0) + ' / ' + (ast.total || 0) : '—')
          + ' · ' + (ast ? (ast.stage || ast.status || '') : ''))
      }
      if (cur.__kind === 'clip') {
        return h('div', { style: { fontSize: 11.5, color: C.muted, marginTop: 2 } },
          '区间：' + (cur.start || '—') + ' +' + (cur.duration || '—')
          + ' · ' + (cur.stage || cur.status || ''))
      }
      return h('div', { style: { fontSize: 11.5, color: C.muted, marginTop: 2 } },
        cur.stage || cur.status || '')
    }

    return h('section', { style: S.card },
      h('div', { style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 } },
        h('div', {},
          h('h2', { style: S.h2 }, '运行日志'),
          h('p', { style: S.cardDesc }, '所有任务的实时输出。任务卡住时先看这里，比翻临时目录快')
        ),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
          h('label', {
            style: { display: 'flex', alignItems: 'center', gap: 5, fontSize: 11.5, color: C.muted, cursor: 'pointer' }
          },
            h('input', {
              type: 'checkbox',
              checked: autoRefresh,
              onChange: (e) => { setAutoRefresh(e.target.checked) }
            }),
            '自动刷新'
          ),
          h('button', { style: S.secondarySmall, onClick: () => load(true), disabled: loading }, loading ? '刷新中…' : '刷新')
        )
      ),

      error ? h('div', { style: S.error }, error) : null,

      !list.length ? h('div', { style: { marginTop: 14, fontSize: 11.5, color: C.faint } },
        '还没有任何任务记录。')
        : h('div', { style: { display: 'flex', gap: 12, marginTop: 14, alignItems: 'flex-start', flexWrap: 'wrap' } },
            // 左边：任务清单
            h('div', { style: { flex: '0 0 240px', minWidth: 200, display: 'flex', flexDirection: 'column', gap: 5 } },
              list.slice(0, 30).map((r) => h('button', {
                key: r.__kind + r.id,
                style: Object.assign({}, S.historyRow, r.id === activeId ? { borderColor: C.accent } : null),
                onClick: () => { setActiveId(r.id) },
                title: r.source || r.label || r.url
              },
                h('span', { style: Object.assign({}, S.dot, { background: statusColor(r.status) }) }),
                h('span', { style: { fontSize: 10, color: C.faint, flex: '0 0 auto' } }, kindLabel(r.__kind)),
                h('span', {
                  style: {
                    fontSize: 11, color: C.muted, flex: 1, minWidth: 0,
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'
                  }
                }, shortUrl(r.source || r.label || r.url)),
                h('span', { style: { fontSize: 10.5, color: C.faint, flex: '0 0 auto' } }, statusLabel(r.status))
              ))
            ),
            // 右边：选中任务的进度 + 日志
            h('div', { style: { flex: '1 1 320px', minWidth: 260 } },
              cur ? h('div', {},
                h('div', { style: { fontSize: 11, color: C.faint, fontFamily: C.mono, wordBreak: 'break-all' } },
                  kindLabel(cur.__kind) + ' · ' + String(cur.id) + (cur.error ? '  · ' + cur.error : '')),
                progressLine(cur),
                log.length
                  ? h('pre', {
                      style: Object.assign({}, S.report, { maxHeight: 380, marginTop: 10, fontSize: 10.5, lineHeight: 1.6 })
                    }, log.join('\n'))
                  : h('div', { style: { marginTop: 10, fontSize: 11.5, color: C.faint } }, '这个任务还没有日志输出。')
              ) : h('div', { style: { fontSize: 11.5, color: C.faint } }, '左侧选一个任务。')
            )
          )
    )
  }

  return { LogCard }
}

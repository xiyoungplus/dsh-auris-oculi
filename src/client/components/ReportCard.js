// 报告页：历史任务 + 结果查看（只读）。
module.exports = function createReportCard(ctx) {
  const { h, React, S, C, api, statusColor, statusLabel, shortUrl } = ctx
  const { useState, useEffect, useRef } = React

  // ---------------------------------------------------------------------
  // 统一分析入口
  //
  // 之前分两套：B 站链接走 video_summary（在"视频逐帧观看"tab），
  // 本地文件走 toolbox_analyze（在"分析"tab）。用户得记住哪个走哪。
  //
  // 现在一个输入框，按内容自动分流：
  //   BV 号 / bilibili.com / b23.tv  → video_summary（有下载和视频元信息）
  //   本地路径 / file://            → toolbox_analyze（本地文件，画面+声音一起）
  // ---------------------------------------------------------------------
  // ---------------------------------------------------------------------
  // 分析报告（只读）
  //
  // 2026-12-09 聚合改造：原来的 AnalyzeCard 同时承担三件事——
  //   ① 发起分析（输入框 + 「开始」按钮）
  //   ② 轮询任务、展示进度
  //   ③ 看历史、看结果
  // 用户决定把「发起分析」整个撤掉：一般人不会在设置页里手填路径发起任务，
  // 需要分析时在对话里调 toolbox_analyze 就够了。
  //
  // 所以这里只剩 ②③ 的「看」的部分：历史列表 + 点开看报告。
  // 原来的 start()/only/source 等发起相关状态全部移除，
  // 但 attach()/poll() 原样保留——它们是「看已经跑过的任务」，还要用。
  // ---------------------------------------------------------------------
  function ReportCard() {
    const [busy, setBusy] = useState(false)
    const [job, setJob] = useState(null)
    const [result, setResult] = useState(null)
    const [history, setHistory] = useState([])
    const [error, setError] = useState('')
    const alive = useRef(true)
    const timer = useRef(null)
    const activeId = useRef(null)

    const refreshHistory = async () => {
      try {
        const [a, b] = await Promise.all([
          api('/xiyoungtools/analyzes').catch(() => ({ analyzes: [] })),
          api('/xiyoungtools/jobs').catch(() => ({ jobs: [] }))
        ])
        // 新建的 analyze 任务都在 /analyzes 里，查询走 analyze 路径；
        // 只有旧 jobs 表里的遗留条目才走 bili 的 /report 路径。
        const rows = []
        for (const x of (a.analyzes || [])) {
          rows.push({
            kind: /^BV[0-9A-Za-z]+$/.test(String(x.source || '')) || /bilibili\.com|b23\.tv/i.test(String(x.source || '')) ? 'bili' : 'local',
            q: 'local',
            id: x.id, status: x.status, label: x.source, createdAt: x.createdAt
          })
        }
        for (const x of (b.jobs || [])) {
          rows.push({
            kind: 'bili', q: 'bili',
            id: x.id, status: x.status, label: x.url, createdAt: x.createdAt
          })
        }
        rows.sort((p, q) => (q.createdAt || 0) - (p.createdAt || 0))
        if (alive.current) setHistory(rows.slice(0, 8))
      } catch {
        /* 历史只是便利功能 */
      }
    }

    const poll = async (id, jobKind) => {
      try {
        const endpoint = jobKind === 'local' ? '/xiyoungtools/analyze?id=' : '/xiyoungtools/job?id='
        const next = await api(endpoint + encodeURIComponent(id))
        if (!alive.current || activeId.current !== id) return
        const j = next.job || next
        setJob(Object.assign({}, j, { __kind: jobKind }))
        if (j.status === 'running' || j.status === 'queued') {
          setBusy(true)
          timer.current = setTimeout(() => { poll(id, jobKind) }, 1500)
          return
        }
        setBusy(false)
        if (j.status === 'done') {
          const resEndpoint = jobKind === 'local' ? '/xiyoungtools/analyze-result?id=' : '/xiyoungtools/report?id='
          const res = await api(resEndpoint + encodeURIComponent(id))
          if (alive.current && activeId.current === id) setResult(Object.assign({ __kind: jobKind }, res))
        } else {
          setError(j.error || '分析失败')
        }
        refreshHistory()
      } catch (err) {
        if (!alive.current) return
        setBusy(false)
        setError(String(err && err.message ? err.message : err))
      }
    }

    useEffect(() => {
      alive.current = true
      refreshHistory()
      return () => {
        alive.current = false
        if (timer.current) clearTimeout(timer.current)
      }
    }, [])

    const attach = async (id, k) => {
      activeId.current = id
      setBusy(true); setError(''); setResult(null)
      setJob(null)
      await poll(id, k === 'bili' ? 'bili' : 'local')
    }

    const audio = result && result.__kind === 'local' ? result.audio : null
    const video = result && result.__kind === 'local' ? result.video : null
    const sheets = result && Array.isArray(result.sheets) ? result.sheets : []
    const sheetTexts = result && Array.isArray(result.sheetTexts) ? result.sheetTexts : []
    const coverage = result ? result.videoCoverage : null
    const biliReport = result && result.__kind === 'bili' ? result : null

    return h('section', { style: S.card },
      h('div', { style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 } },
        h('div', {},
          h('h2', { style: S.h2 }, '分析报告'),
          h('p', { style: S.cardDesc }, '历史任务与结果。发起分析请在对话里让 agent 跑 toolbox_analyze')
        ),
        h('button', { style: S.secondarySmall, onClick: refreshHistory }, '刷新')
      ),

      error ? h('div', { style: S.error }, error) : null,

      job ? h('div', { style: S.status },
        h('span', { style: Object.assign({}, S.dot, { background: statusColor(job.status) }) }),
        h('span', {}, job.stage || job.status || ''),
        h('div', { style: { marginLeft: 'auto', color: C.faint, fontFamily: C.mono, fontSize: 10.5 } }, job.id)
      ) : null,

      audio ? h('div', { style: { marginTop: 14 } },
        h('div', { style: { fontSize: 12, color: C.accent, fontWeight: 600, marginBottom: 6 } }, '声音'),
        audio.transcript
          ? h('div', { style: { fontSize: 12.5, color: C.text, lineHeight: 1.7, marginBottom: 6 } }, audio.transcript)
          : h('div', { style: { fontSize: 12, color: C.faint } },
              audio.transcriptStatus === 'no_model' ? '转写模型不可用'
              : audio.transcriptStatus === 'punct' ? '只识别到标点或语气词'
              : '没有识别到说话内容'),
        audio.contentClass && audio.contentClass.kind !== 'speech'
          ? h('div', { style: { fontSize: 11.5, color: C.warn, marginTop: 4 } }, '⚠ ' + audio.contentClass.note)
          : null,
        audio.changeSummary && audio.changeSummary.count > 0
          ? h('div', { style: { fontSize: 11.5, color: C.muted, marginTop: 6 } }, audio.changeSummary.note)
          : null
      ) : null,

      // 画面覆盖度：用户看到「48 帧」不会自己换算成「只看了 20%」。
      coverage ? h('div', {
        style: {
          marginTop: 12, padding: '8px 10px', borderRadius: 8,
          background: C.layer1,
          border: '1px solid ' + (coverage.framesPerSecond < coverage.recommendedFramesPerSecond * 0.6
            ? C.warn : C.border),
          fontSize: 11.5, lineHeight: 1.7
        }
      },
        h('div', { style: { fontWeight: 600, marginBottom: 2 } }, '画面覆盖度'),
        h('div', { style: { color: C.muted } },
          '看了 ' + coverage.frames + ' 帧 / ' + coverage.durationSec + ' 秒，每 '
            + coverage.secondsPerFrame + ' 秒一帧'
            + '（业界推荐 ' + coverage.recommendedFramesPerSecond + ' 帧/秒）'),
        h('div', {
          style: {
            marginTop: 4,
            color: coverage.framesPerSecond < coverage.recommendedFramesPerSecond * 0.6
              ? C.warn : C.muted
          }
        }, coverage.note)
      ) : null,

      // 拼图网格
      sheets.length ? h('div', { style: { marginTop: 16 } },
        h('div', { style: { fontSize: 12, color: C.accent, fontWeight: 600, marginBottom: 8 } },
          '拼图（' + sheets.length + ' 张）'),
        h('div', {
          style: {
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))',
            gap: 8
          }
        },
          sheets.map((s) => {
            const txt = sheetTexts.find((t) => t.file === s.file)
            return h('div', {
              key: s.file,
              style: {
                background: C.layer1,
                border: '1px solid ' + C.border,
                borderRadius: 8,
                overflow: 'hidden'
              }
            },
              h('img', {
                src: '/xiyoungtools/sheet?id=' + encodeURIComponent(job ? job.id : '') + '&file=' + encodeURIComponent(s.file),
                alt: s.range || s.file,
                style: { width: '100%', display: 'block' },
                loading: 'lazy'
              }),
              h('div', {
                style: {
                  padding: '5px 8px', fontSize: 10.5, color: C.faint,
                  fontFamily: C.mono, borderTop: '1px solid ' + C.border
                }
              }, s.range || s.file),
              txt && Array.isArray(txt.items) ? h('div', {
                style: { padding: '6px 8px', borderTop: '1px solid ' + C.border }
              },
                txt.items.map((it) => h('div', {
                  key: it.time,
                  style: { marginTop: 4, fontSize: 11, lineHeight: 1.55 }
                },
                  h('span', { style: { fontFamily: C.mono, color: C.faint, marginRight: 5 } }, it.time || ''),
                  h('span', { style: { color: C.muted } }, it.scene || ''),
                  (it.characters || '无') !== '无' ? h('div', { style: { color: C.faint, fontSize: 10.5 } }, '角色：' + (it.characters || '')) : null,
                  (it.action || '无') !== '无' ? h('div', { style: { color: C.faint, fontSize: 10.5 } }, '动作：' + (it.action || '')) : null,
                  (it.text || '无') !== '无' ? h('div', { style: { color: C.text, fontSize: 11, marginTop: 1 } }, '字幕：' + (it.text || '')) : null
                ))
              ) : null
            )
          })
        )
      ) : null,

      video && video.report ? h('div', { style: { marginTop: 14 } },
        h('div', { style: { fontSize: 12, color: C.accent, fontWeight: 600, marginBottom: 6 } }, '画面'),
        h('pre', { style: Object.assign({}, S.report, { maxHeight: 320 }) }, String(video.report).slice(0, 4000))
      ) : null,

      biliReport && biliReport.report ? h('div', { style: { marginTop: 14 } },
        h('div', { style: { fontSize: 12, color: C.accent, fontWeight: 600, marginBottom: 6 } },
          '画面 · ' + (biliReport.analyzed || 0) + '/' + (biliReport.total || 0) + ' 张'),
        biliReport.summary
          ? h('details', { style: { marginBottom: 8 } },
              h('summary', { style: { cursor: 'pointer', fontSize: 12, color: C.muted } }, '模型摘要'),
              h('pre', { style: Object.assign({}, S.report, { maxHeight: 200 }) }, biliReport.summary)
            )
          : null,
        h('pre', { style: Object.assign({}, S.report, { maxHeight: 360 }) }, String(biliReport.report).slice(0, 4000))
      ) : null,

      result && result.outDir ? h('div', {
        style: { marginTop: 10, fontSize: 11, color: C.faint, fontFamily: C.mono, wordBreak: 'break-all' }
      }, result.outDir) : null,

      history.length ? h('div', { style: { marginTop: 18, paddingTop: 14, borderTop: '1px solid ' + C.border } },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between' } },
          h('span', { style: { fontSize: 12, color: C.muted } }, '最近任务'),
          busy ? h('span', { style: { fontSize: 11, color: C.faint } }, '加载中…') : null
        ),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 } },
          history.map((entry) => h('button', {
            key: entry.q + entry.id,
            style: Object.assign({}, S.historyRow, job && job.id === entry.id ? { borderColor: C.accent } : null),
            onClick: () => attach(entry.id, entry.q || entry.kind),
            title: entry.label
          },
            h('span', { style: Object.assign({}, S.dot, { background: statusColor(entry.status) }) }),
            h('span', { style: { fontSize: 10, color: C.faint, flex: '0 0 auto' } }, entry.kind === 'bili' ? 'B站' : '本地'),
            h('span', { style: { fontFamily: C.mono, fontSize: 10.5, color: C.faint, flex: '0 0 auto' } }, String(entry.id).slice(0, 13)),
            h('span', { style: { fontSize: 11.5, color: C.muted, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, shortUrl(entry.label)),
            h('span', { style: { fontSize: 11, color: C.faint, flex: '0 0 auto' } }, statusLabel(entry.status))
          ))
        )
      ) : h('div', { style: { marginTop: 14, fontSize: 11.5, color: C.faint } },
        '还没有分析任务。在对话里让 agent 用 toolbox_analyze 分析一段视频或音频，跑完会出现在这里。'
      )
    )
  }

  return { ReportCard }
}

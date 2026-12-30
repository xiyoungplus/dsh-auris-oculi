// 运行页 · 缓存：按任务家族统计中间产物并清理。
module.exports = function createCacheCard(ctx) {
  const { h, S, C, formatBytes } = ctx

  function CacheCard(props) {
    const stats = props.stats
    // 任务目录 + 标注。之前只列了 3 个，其余（含 analyze）在页面上
    // 看不见，也就永远清不掉——只增不减。已砍功能（批量/聚类/评测）的残留不再单列。
    const rows = stats ? [
      ['视频分析', stats.runs, '报告、摘要、拼图会保留；源视频和抽出的帧会清掉'],
      ['音频截取', stats.clips, '成品片段保留；下载的源素材会清掉'],
      ['韵律分析', stats.prosody, 'prosody.json / prosody.md 保留；解码的 wav 会清掉'],
      ['一站式分析', stats.analyze, '报告保留；源视频和解码的 wav 会清掉'],
      ['说话人分离', stats.diarize, 'diarize.json / diarize.md 保留'],
      ['声音笔记', stats.labels, '笔记永远不会被清理']
    ].filter((row) => row[1]) : []

    const total = stats
      ? rows.reduce((sum, row) => sum + (row[1].bytes || 0), 0)
      : 0

    return h('section', { style: S.card },
      h('div', { style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' } },
        h('div', {},
          h('h2', { style: S.h2 }, '缓存'),
          h('p', { style: S.cardDesc }, '报告生成后，中间产物就没用了。清理只删这些，报告和成品都留着。')
        ),
        h('button', { style: S.secondarySmall, onClick: props.onRefresh }, '刷新')
      ),

      props.error ? h('div', { style: S.error }, props.error) : null,
      props.notice ? h('div', {
        style: { marginTop: 10, padding: '8px 10px', background: C.layer1, border: '1px solid ' + C.border, borderRadius: 8, fontSize: 11.5, color: C.success, lineHeight: 1.6 }
      }, props.notice) : null,

      stats ? h('div', { style: { marginTop: 12 } },
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8 } },
          rows.map((row) => h('div', {
            key: row[0],
            style: { background: C.layer1, border: '1px solid ' + C.border, borderRadius: 9, padding: '10px 12px' }
          },
            h('div', { style: { fontSize: 10.5, color: C.faint } },
              row[0] + ' · ' + (row[1].count == null ? '数量未知' : row[1].count + ' 个')),
            h('div', { style: { fontSize: 15, marginTop: 3, fontFamily: C.mono } }, formatBytes(row[1].bytes)),
            h('div', { style: { fontSize: 10.5, color: C.faint, marginTop: 4, lineHeight: 1.5 } }, row[2])
          ))
        ),
        h('div', { style: { marginTop: 12, fontSize: 12, color: C.muted } },
          '合计 ' + formatBytes(total)),
        h('div', { style: Object.assign({}, S.actions, { marginTop: 12 }) },
          h('button', {
            style: props.cleaning ? Object.assign({}, S.button, S.buttonDisabled) : S.button,
            disabled: props.cleaning,
            onClick: () => props.onClean({ all: false })
          }, props.cleaning ? '清理中…' : '清理中间产物'),
          h('button', {
            style: S.secondary,
            disabled: props.cleaning,
            onClick: () => props.onClean({ all: true })
          }, '删掉整个任务目录'),
          h('button', {
            style: S.secondary,
            disabled: props.cleaning,
            onClick: () => props.onClean({ all: true, includeOutputs: true })
          }, '连成品片段一起删')
        ),
        h('div', { style: { marginTop: 10, fontSize: 11, color: C.faint, lineHeight: 1.6 } },
          '「删掉整个任务目录」会移除任务记录（报告也跟着没）；「连成品片段一起删」还会删掉截取出来的 mp4/mp3。标注样本永远不动。')
      ) : h('div', { style: { marginTop: 12, fontSize: 12, color: C.faint } }, '读取中…')
    )
  }

  return { CacheCard }
}

// 音频页 · 声纹：两段音频像不像同一个人（raw + centered）。
module.exports = function createSpeakerCompareCard(ctx) {
  const { h, React, S, C, api } = ctx
  const { useState } = React

  // ---------------------------------------------------------------------
  // 声纹：两段音频像不像同一个人
  //
  // 这是这个插件里少数**产出可验证结论**的功能之一。阈值不是拍脑袋：
  //   CASIA 同人 0.70 / 异人 0.58（实测）
  //   但 resemblyzer 嵌入各向异性严重 —— 所有嵌入挤在同一锥角，
  //   原始余弦普遍偏高。实测 49 段音频里 29.4% 的配对会被误判成"同一人"，
  //   去中心化后降到 5.5%。
  // 所以界面同时给 raw 和 centered，并强调"看相对排序"。
  // ---------------------------------------------------------------------
  function SpeakerCompareCard() {
    const [a, setA] = useState('')
    const [b, setB] = useState('')
    const [extras, setExtras] = useState('')
    const [busy, setBusy] = useState(false)
    const [result, setResult] = useState(null)
    const [error, setError] = useState('')

    const run = async () => {
      const sa = String(a || '').trim()
      const sb = String(b || '').trim()
      if (!sa || !sb) { setError('两条音频都要填'); return }
      setError(''); setBusy(true); setResult(null)
      try {
        const res = await api('/xiyoungtools/speaker-compare', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            a: sa,
            b: sb,
            extra: String(extras || '').split('\n').map((x) => x.trim()).filter(Boolean)
          })
        })
        setResult(res)
      } catch (err) {
        setError(String(err && err.message ? err.message : err))
      } finally {
        setBusy(false)
      }
    }

    const pct = (v) => (v == null ? '—' : Math.round(v * 100) + '%')

    return h('section', { style: S.card },
      h('div', { style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' } },
        h('div', {},
          h('h2', { style: S.h2 }, '声纹比对'),
          h('p', { style: S.cardDesc },
            '两段音频像不像同一个人。只回答「像不像」，不做身份识别，也不判断男女/年龄。')
        ),
        h('span', { style: S.tag }, '本地计算')
      ),

      // 原理说明：把"为什么不能只看一个数"讲在前面，避免误读
      h('div', {
        style: {
          marginTop: 10, padding: '8px 10px', background: C.layer1,
          border: '1px solid ' + C.border, borderRadius: 8,
          fontSize: 11.5, color: C.faint, lineHeight: 1.65
        }
      },
        'auto 后端有 CAM++ 模型时优先用 CAM++，否则用 Resemblyzer；两者 raw 基准不同，别拿同一套阈值硬套。',
        'resemblyzer 的嵌入有各向异性：所有声音都挤在同一个锥角里，原始相似度天然偏高，',
        '实测拿毫不相干的两段声音也常拿到 0.6 以上。所以这里同时给「原始」和「去中心化」两个值，',
        '并强调看相对排序——凑够 3 条以上一起比，排在最前面的才值得深究。'),

      error ? h('div', { style: S.error }, error) : null,

      h('div', { style: { marginTop: 14 } },
        h('div', { style: S.row },
          h('input', {
            style: S.input, value: a,
            placeholder: '音频 A：本地路径 / 直链 / BV 号',
            onChange: (e) => setA(e.target.value)
          })
        ),
        h('div', { style: S.row },
          h('input', {
            style: S.input, value: b,
            placeholder: '音频 B',
            onChange: (e) => setB(e.target.value)
          })
        ),
        h('div', { style: { marginTop: 10 } },
          h('div', { style: { fontSize: 11.5, color: C.muted, marginBottom: 5 } },
            '参考音频（可选，一行一条）。凑 3 条以上会算去中心化基准，判据更稳'),
          h('textarea', {
            style: Object.assign({}, S.input, {
              width: '100%', height: 60, padding: '8px 12px',
              resize: 'vertical', boxSizing: 'border-box', fontFamily: C.mono, fontSize: 12
            }),
            value: extras,
            placeholder: 'E:\\录音\\人声1.wav\nE:\\录音\\雨声.wav',
            onChange: (e) => setExtras(e.target.value)
          })
        ),
        h('div', { style: Object.assign({}, S.actions, { marginTop: 12 }) },
          h('button', {
            style: busy ? Object.assign({}, S.button, S.buttonDisabled) : S.button,
            disabled: busy,
            onClick: run
          }, busy ? '计算中…' : '比对')
        )
      ),

      result && result.ok ? h('div', { style: { marginTop: 16, paddingTop: 14, borderTop: '1px solid ' + C.border } },
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 8 } },
          [
            ['原始相似度', result.raw == null ? '—' : result.raw.toFixed(4)],
            ['去中心化', result.centered == null ? '—' : result.centered.toFixed(4)],
            ['本批次排位', result.rankPercentile == null ? '样本不足' : pct(result.rankPercentile)],
            ['参与音频', String((result.baseline && result.baseline.n) || 2) + ' 条']
          ].map((pair) => h('div', {
            key: pair[0],
            style: { background: C.layer1, border: '1px solid ' + C.border, borderRadius: 9, padding: '10px 12px' }
          },
            h('div', { style: { fontSize: 10.5, color: C.faint } }, pair[0]),
            h('div', { style: { fontSize: 15, marginTop: 3, fontFamily: C.mono } }, pair[1])
          ))
        ),

        result.verdictRaw ? h('div', { style: { marginTop: 10, fontSize: 12.5, color: C.text } },
          '原始判据：' + result.verdictRaw) : null,
        result.verdictRelative ? h('div', { style: { marginTop: 4, fontSize: 12.5, color: C.accent } },
          '相对判据：' + result.verdictRelative) : null,
        result.relativeNote ? h('div', { style: { marginTop: 4, fontSize: 11.5, color: C.warn } },
          '注：' + result.relativeNote) : null,

        result.baseline && result.baseline.centeredMedian != null
          ? h('div', { style: { marginTop: 8, fontSize: 11.5, color: C.faint, fontFamily: C.mono } },
            '基准：中位 ' + result.baseline.centeredMedian.toFixed(4)
            + ' · P90 ' + (result.baseline.centeredP90 == null ? '—' : result.baseline.centeredP90.toFixed(4)))
          : null,

        (result.caveats || []).length ? h('div', { style: { marginTop: 10, fontSize: 11.5, color: C.warn, lineHeight: 1.7 } },
          result.caveats.map((c, i) => h('div', { key: i }, '⚠ ' + c))
        ) : null
      ) : null
    )
  }

  return { SpeakerCompareCard }
}

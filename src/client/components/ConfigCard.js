// ---------------------------------------------------------------------
// 配置面板
//
// 设计原则：能用选的就不用输的。
//   - 模型：从后端扫描出来的列表里选（带"是否支持视觉"标记）
//   - 后端：下拉选 ollama / openai 兼容
//   - 数值：范围合理的用滑块，离散的用下拉
//   - 布尔：勾选框
//   - 只有地址、路径这类才用输入框
// ---------------------------------------------------------------------
module.exports = function createConfigCard(ctx) {
  const { h, React, S, C, api } = ctx
  const { useState, useEffect, useRef } = React

  function ConfigCard({ health, healthError, onChanged, onProvider, onRecheck }) {
    const [data, setData] = useState(null)
    const [models, setModels] = useState(null)
    const [scanning, setScanning] = useState(false)
    // 模型能力探测状态（2026-11-29）
    // 为什么需要：health.dshModels 的 canSeeImage 只是**声明**，
    // 实测 22 个标 true 里只有 10 个真能识图（loomy 三个全标 true 但全部拒答）。
    const [probeState, setProbeState] = useState(null)
    const [probing, setProbing] = useState('')
    const [probeMsg, setProbeMsg] = useState('')

    // 拉探测缓存
    const loadProbe = async () => {
      try {
        const d = await api('/xiyoungtools/model-probe')
        setProbeState(d)
        return d
      } catch {
        return null
      }
    }

    // 测一个模型
    const probeOne = async (provider, model) => {
      setProbing('one')
      setProbeMsg('正在检测 ' + model + '…')
      try {
        const d = await api('/xiyoungtools/model-probe', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ provider, model }),
        })
        if (d && d.ok) {
          const v = d.result && d.result.verdict
          const okv = v === 'ok'
          setProbeMsg(okv ? '检测通过：' + model : '检测未通过：' + model + '（' + (d.result.why || v) + '）')
        } else {
          setProbeMsg('检测失败：' + ((d && d.error) || '未知原因'))
        }
        await loadProbe()
      } catch (e) {
        setProbeMsg('检测出错：' + String(e && e.message ? e.message : e))
      } finally {
        setProbing('')
      }
    }

    // 测全部（要先确认，会消耗 token）
    const probeAll = async () => {
      const total = (probeState && probeState.total) || 0
      const ok = window.confirm(
        '将检测 ' + total + ' 个模型，预计 ' + Math.ceil(total * 12 / 60) + ' 分钟。\n\n'
        + '每个模型都会真的发一张图并要它描述，会消耗你 DSH 账号的 token。\n'
        + '（实测每个约 1400 字输出）\n\n确定开始吗？'
      )
      if (!ok) return
      setProbing('all')
      setProbeMsg('正在检测全部…')
      try {
        const d = await api('/xiyoungtools/model-probe', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        })
        if (d && d.ok) {
          setProbeMsg('已开始，共 ' + d.total + ' 个模型')
        } else {
          setProbeMsg('启动失败：' + ((d && d.error) || '未知原因'))
          setProbing('')
        }
      } catch (e) {
        setProbeMsg('启动出错：' + String(e && e.message ? e.message : e))
        setProbing('')
      }
    }

    // 轮询进度
    useEffect(() => {
      loadProbe()
    }, [])
    useEffect(() => {
      if (probing !== 'all') return undefined
      const timer = setInterval(async () => {
        const d = await loadProbe()
        if (!d) return
        if (d.running) {
          setProbeMsg('正在检测：' + d.running.done + '/' + d.running.total
            + '（当前 ' + (d.running.current || '') + '）')
        } else {
          setProbeMsg('检测完成：' + (d.tested || 0) + '/' + (d.total || 0) + ' 个已测')
          setProbing('')
        }
      }, 3000)
      return () => clearInterval(timer)
    }, [probing])

    // 查一个模型的探测状态
    const probeOf = (provider, model) => {
      if (!probeState || !probeState.results) return null
      return probeState.results[provider + '|' + model] || null
    }

    // 状态 → 标记
    const probeMark = (r) => {
      if (!r) return { icon: '⚠️', text: '未检测', color: C.faint }
      switch (r.verdict) {
        case 'ok':
          return { icon: '✅', text: '可用', color: '#3fb950' }
        case 'refused':
          return { icon: '❌', text: '拒答', color: '#f85149' }
        case 'rateLimited':
          return { icon: '🚫', text: '限流', color: '#d29922' }
        case 'noSegments':
          return { icon: '❌', text: '不能分格', color: '#f85149' }
        case 'empty':
          return { icon: '❌', text: '无输出', color: '#f85149' }
        default:
          return { icon: '⚠️', text: '出错', color: '#d29922' }
      }
    }
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    const [note, setNote] = useState('')
    // 滑块 / 输入框的本地草稿：拖动或打字只改这里，松手 / 失焦 / 回车才提交。
    const [drafts, setDrafts] = useState({})
    // 防重入：提交时输入框会被 disabled，浏览器可能补一个 blur 事件，
    // 不挡住的话同一个值会 POST 两次。
    const committing = useRef({})
    const alive = useRef(true)

    const load = async () => {
      try {
        const res = await api('/xiyoungtools/config')
        if (alive.current) setData(res)
      } catch (err) {
        if (alive.current) setError(String(err && err.message ? err.message : err))
      }
    }

    const scanModels = async () => {
      setScanning(true)
      try {
        const res = await api('/xiyoungtools/models')
        if (alive.current) setModels(res)
      } catch (err) {
        if (alive.current) setModels({ ok: false, models: [], error: String(err && err.message ? err.message : err) })
      } finally {
        if (alive.current) setScanning(false)
      }
    }

    useEffect(() => {
      alive.current = true
      load().then(() => scanModels())
      return () => { alive.current = false }
    }, [])

    // 把当前模型后端告诉父组件（EnvCard 据此判断 Ollama / 视觉模型是否可选）。
    const providerValue = data && data.config && data.config.model ? data.config.model.provider : ''
    useEffect(() => {
      if (onProvider) onProvider(providerValue)
    }, [providerValue])

    const save = async (patch, okNote) => {
      setBusy(true); setError(''); setNote('')
      try {
        const res = await api('/xiyoungtools/config', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ patch })
        })
        if (!alive.current) return false
        setData(Object.assign({}, data, { config: res.config }))
        await load()
        // 换后端或地址后要重新扫
        const changedModel = Object.keys(patch).includes('model')
        if (changedModel) await scanModels()
        if (okNote) setNote(okNote)
        if (onChanged) onChanged()
        return true
      } catch (err) {
        if (alive.current) setError(String(err && err.message ? err.message : err))
        return false
      } finally {
        if (alive.current) setBusy(false)
      }
    }

    const applyPreset = async (key) => {
      setBusy(true); setError(''); setNote('')
      try {
        const res = await api('/xiyoungtools/config', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ preset: key })
        })
        if (!alive.current) return
        if (res.note) setNote(res.note)
        await load()
        setDrafts({})
        committing.current = {}
        if (onChanged) onChanged()
      } catch (err) {
        if (alive.current) setError(String(err && err.message ? err.message : err))
      } finally {
        if (alive.current) setBusy(false)
      }
    }

    const reset = async () => {
      setBusy(true); setError(''); setNote('')
      try {
        await api('/xiyoungtools/config', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ reset: true })
        })
        await load()
        await scanModels()
        setDrafts({})
        committing.current = {}
        if (onChanged) onChanged()
        setNote('已恢复默认')
      } catch (err) {
        if (alive.current) setError(String(err && err.message ? err.message : err))
      } finally {
        if (alive.current) setBusy(false)
      }
    }

    const cfg = data && data.config
    const m = cfg ? cfg.model : null
    const v = cfg ? cfg.video : null
    const a = cfg ? cfg.audio : null
    const ch = cfg ? cfg.changes : null
    const sp = cfg ? cfg.speaker : null
    const l = cfg ? cfg.limits : null
    const d = cfg ? cfg.download : null
    const presets = (data && data.presets) || []
    const currentPreset = cfg && cfg.__meta ? cfg.__meta.preset : null

    // 可折叠分组（2026-12-02）。
    //
    // 为什么需要：配置页原来把 39 个控件全平铺，常用项和「变化点合并间隔」
    // 这种一辈子不改一次的项混在一起。用户找不到该改的，也容易被一堆
    // 听都没听过的参数劝退。
    //
    // 用法：foldSection(key, 标题, 说明, [控件列表])
    //   key 用来记住展开状态，刷新后保持。
    const [folded, setFolded] = useState({})
    const foldSection = (key, title, hint, children) => {
      const open = Boolean(folded[key])
      return h('div', {
        style: {
          marginTop: 12,
          border: '1px solid ' + C.border,
          borderRadius: 10,
          overflow: 'hidden',
          background: C.layer1
        }
      },
        h('button', {
          style: {
            display: 'flex', alignItems: 'center', gap: 8, width: '100%',
            padding: '9px 12px', border: 'none', cursor: 'pointer',
            background: 'transparent', textAlign: 'left',
            fontSize: 12, color: C.muted, fontFamily: 'inherit'
          },
          onClick: () => setFolded(Object.assign({}, folded, { [key]: !open }))
        },
          h('span', {
            style: {
              display: 'inline-block', transition: 'transform 160ms ease-out',
              transform: open ? 'rotate(90deg)' : 'rotate(0deg)',
              fontSize: 10, color: C.faint
            }
          }, '▶'),
          h('span', { style: { fontWeight: 600, color: open ? C.accent : C.muted } }, title),
          hint ? h('span', { style: { fontSize: 10.5, color: C.faint } }, '· ' + hint) : null
        ),
        open ? h('div', { style: { padding: '2px 12px 12px' } }, children) : null
      )
    }

    // 分组标题（2026-12-02 美化）。
    // 原来每个分组各写一遍 h('div', { fontSize: 12.5, ... })，样式分散。
    // 统一成一处，加一条细分隔线，让层次能一眼看出来。
    const sectionHeader = (text, hint) =>
      h('div', { style: { marginBottom: 10 } },
        h('div', {
          style: {
            display: 'flex', alignItems: 'baseline', gap: 8,
            paddingBottom: 6, borderBottom: '1px solid ' + C.border
          }
        },
          h('span', { style: { fontSize: 12.5, color: C.accent, fontWeight: 600 } }, text),
          hint ? h('span', { style: { fontSize: 10.5, color: C.faint } }, hint) : null
        )
      )

    // 常用行：标签 + 控件 + 提示
    const row = (label, control, hint) =>
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginTop: 8, flexWrap: 'wrap' } },
        h('span', { style: { fontSize: 11.5, color: C.muted, width: 132, flex: '0 0 auto' } }, label),
        control,
        hint ? h('span', { style: { fontSize: 11, color: C.faint } }, hint) : null
      )

    // 下拉框。options 里如果带 group 字段，就按 group 分到 <optgroup> 里。
    //
    // 2026-11-29：DSH 后端有 171 个模型（10 个 provider），
    // 平铺在一个 select 里根本没法选。分组后每组 2-40 个，能找了。
    const select = (value, options, onChange, width) => {
      // 按 group 分桶，保持首次出现顺序
      const order = []
      const buckets = new Map()
      for (const o of options) {
        const g = o.group || ''
        if (!buckets.has(g)) {
          buckets.set(g, [])
          order.push(g)
        }
        buckets.get(g).push(o)
      }
      const hasGroups = order.some((g) => g)
      const renderOption = (o) => h('option', {
        key: String(o.value),
        value: String(o.value),
        selected: String(o.value) === String(value)
      }, o.label)

      const children = hasGroups
        ? order.map((g) => (g
            ? h('optgroup', { key: 'g:' + g, label: g }, buckets.get(g).map(renderOption))
            : buckets.get(g).map(renderOption)))
        : options.map(renderOption)

      return h('select', {
        style: Object.assign({}, S.select, { width: width || 200 }),
        value: String(value),
        disabled: busy,
        onChange: (event) => onChange(event.target.value)
      }, children)
    }

    const _unusedSelectLegacy = (value, options, onChange, width) =>
      h('select', {
        style: Object.assign({}, S.select, { width: width || 200 }),
        value: String(value),
        disabled: busy,
        onChange: (event) => onChange(event.target.value)
      }, options.map((o) => h('option', { key: String(o.value), value: String(o.value) }, o.label)))

    // 本地草稿的读写。拖动 / 输入时只改草稿，提交成功后才清掉；
    // 保存失败时保留草稿，用户能看到自己刚改的值，同时错误提示照常显示。
    const hasDraft = (key) => Object.prototype.hasOwnProperty.call(drafts, key)
    const draftOf = (key, fallback) => (hasDraft(key) ? drafts[key] : fallback)
    const setDraft = (key, value) => {
      committing.current[key] = false
      setDrafts((prev) => Object.assign({}, prev, { [key]: value }))
    }
    const clearDraft = (key) => setDrafts((prev) => {
      if (!Object.prototype.hasOwnProperty.call(prev, key)) return prev
      const next = Object.assign({}, prev)
      delete next[key]
      return next
    })
    const commitDraft = async (key, parse, apply) => {
      if (!hasDraft(key) || committing.current[key]) return
      const parsed = parse(drafts[key])
      if (parsed === undefined) { clearDraft(key); return }
      committing.current[key] = true
      try {
        const ok = await apply(parsed)
        if (ok) clearDraft(key)
        else committing.current[key] = false
      } catch (error) {
        committing.current[key] = false
        throw error
      }
    }

    const slider = (key, value, min, max, step, onCommit, unit) => {
      const base = value === undefined || value === null ? min : value
      const shown = draftOf(key, base)
      const commit = () => commitDraft(key, (raw) => {
        const n = Number(raw)
        return Number.isFinite(n) ? n : undefined
      }, async (n) => (n === base ? true : onCommit(n)))
      return h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
        h('input', {
          type: 'range',
          min, max, step,
          value: shown,
          style: { width: 170 },
          disabled: busy,
          'aria-label': key,
          onChange: (event) => setDraft(key, Number(event.target.value)),
          // 拖动结束 / 失焦 / 键盘操作后才提交，拖动过程中不再逐次 POST。
          onPointerUp: commit,
          onMouseUp: commit,
          onTouchEnd: commit,
          onBlur: commit,
          onKeyUp: (event) => {
            if (['Enter', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) commit()
          }
        }),
        h('span', { style: { fontSize: 12, color: C.text, width: 60, fontFamily: C.mono } },
          String(shown) + (unit || ''))
      )
    }

    // 数字输入：打字只改本地草稿，失焦 / 回车才保存并夹到合法范围。
    const numberInput = (key, value, min, max, onCommit, style, extra) => {
      const base = value === undefined || value === null ? 0 : value
      const shown = draftOf(key, String(base))
      const commit = () => commitDraft(key, (raw) => {
        const n = Number(raw)
        if (!Number.isFinite(n)) return undefined
        return Math.max(min, Math.min(max, Math.round(n)))
      }, async (n) => (n === base ? true : onCommit(n)))
      return h('input', Object.assign({
        type: 'number', min, max,
        value: shown,
        style: Object.assign({}, S.input, style || {}),
        disabled: busy,
        'aria-label': key,
        onChange: (e) => setDraft(key, e.target.value),
        onBlur: commit,
        onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); commit() } }
      }, extra || {}))
    }

    // 文本输入（路径这类）：同样失焦 / 回车才保存。
    const textInput = (key, value, onCommit, style, extra) => {
      const base = value === undefined || value === null ? '' : String(value)
      const shown = draftOf(key, base)
      const commit = () => commitDraft(key, (raw) => String(raw), async (val) => (val === base ? true : onCommit(val)))
      return h('input', Object.assign({
        type: 'text',
        value: shown,
        style: Object.assign({}, S.input, style || {}),
        disabled: busy,
        'aria-label': key,
        onChange: (e) => setDraft(key, e.target.value),
        onBlur: commit,
        onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); commit() } }
      }, extra || {}))
    }

    const checkbox = (checked, onChange, label) =>
      h('label', { style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 12 } },
        h('input', { type: 'checkbox', checked: Boolean(checked), disabled: busy, onChange: (e) => onChange(e.target.checked) }),
        label
      )

    // 模型下拉：优先用扫描结果；扫不到就退回手输
    const visionModels = models && models.ok
      ? (models.models || []).filter((x) => x.vision !== false)
      : []
    // 模型选项：按后端分开（2026-11-29）。
    //
    // provider=ollama 时用扫描到的本地模型；
    // provider=dsh   时用 DSH 自己配的模型（health.dshModels）。
    //
    // 之前只有第一路，所以「用 DSH 的模型」这一档在界面上根本不存在。
    const dshModels = (health && Array.isArray(health.dshModels)) ? health.dshModels : []
    const dshLlmOK = Boolean(health && health.dshLlmAvailable)
    // 环境状态三态：loading（还没读到）/ error（请求失败）/ ready。
    // 之前 health=null 时直接按「没有模型服务」渲染，会误导用户。
    const healthState = health ? 'ready' : (healthError ? 'error' : 'loading')
    // m 可能为 null（config 还没加载完）——不能直接取 m.provider。
    // 实测：tab=config 一进去就崩在 m.provider 上。
    const providerNow = (m && m.provider) || 'ollama'
    // 模型分工（2026-11-29）：语义 / 画面分开选。
    //
    // 语义分析只要文字能力，便宜的模型就够；
    // 画面理解必须能看图片。实测 171 个模型里只有 135 个能看图。
    //
    // 这里把「能看图的」单独算成一份列表，画面那个下拉只列这些。
    const visionOnlyOptions = dshModels
      .filter((x) => x.canSeeImage === true)
      .map((x) => ({
        value: x.model,
        label: (x.name && x.name !== x.model ? x.name : x.model)
          + (x.contextWindow ? ' · ' + (
              x.contextWindow >= 1048576
                ? Math.round(x.contextWindow / 1048576) + 'M'
                : Math.round(x.contextWindow / 1024) + 'K') : ''),
        group: x.provider || '其它',
      }))

    // DSH 后端的模型：按 provider 分组（2026-11-29）。
    //
    // 实测 171 个模型 / 10 个 provider（workbuddy 40、trae 38、buddy 25…），
    // 平铺在一个 select 里根本没法选。
    //
    // provider 提到 optgroup 当分组标题，模型行里只留差异信息。
    const dshModelLabel = (x) => {
      // 上下文大小：1048576 → 1M，131072 → 128K
      let ctxLabel = ''
      const cw = x.contextWindow
      if (cw) {
        ctxLabel = cw >= 1048576
          ? (' · ' + Math.round(cw / 1048576) + 'M上下文')
          : cw >= 1024
            ? (' · ' + Math.round(cw / 1024) + 'K上下文')
            : (' · ' + cw + '上下文')
      }
      // 探测状态（2026-11-29）：每个模型后面标它到底能不能用。
      // 不能用 canSeeImage——那只是声明，实测 22 个里只有 10 个真的能。
      const pr = probeOf(x.provider, x.model)
      const pm = probeMark(pr)
      // 用 name（DSH 给的显示名）优先，它比 model id 好读
      return pm.icon + ' '
        + (x.name && x.name !== x.model ? x.name : x.model)
        + (pm.text !== '未检测' ? ' · ' + pm.text : ' · 未检测')
        + ctxLabel
    }

    const modelOptions = providerNow === 'dsh'
      ? dshModels.map((x) => ({
          value: x.model,
          label: dshModelLabel(x),
          group: x.provider || '其它'
        }))
      : (visionModels.length
          ? visionModels.map((x) => ({
              value: x.name,
              label: x.name
                + (x.size ? ' · ' + (x.size / 1e9).toFixed(1) + 'GB' : '')
                + (x.vision === true ? ' · 视觉' : '')
            }))
          : [])

    // 语义模型的下拉值带上 provider（provider|model）。
    // models.js 只有一个 model.dshProvider，dshGenerate 用它去调 text 模型；
    // 只存 dshTextModel 会让模型和 provider 对不上（以前就是这个 bug）。
    const textModelOptions = dshModels.map((x) => ({
      value: (x.provider || '') + '|' + x.model,
      label: dshModelLabel(x),
      group: x.provider || '其它'
    }))
    const currentTextModelValue = (() => {
      if (!m || !m.dshTextModel) return ''
      const exact = textModelOptions.find((o) => o.value === ((m.dshProvider || '') + '|' + m.dshTextModel))
      if (exact) return exact.value
      const byModel = textModelOptions.find((o) => o.value.slice(o.value.indexOf('|') + 1) === m.dshTextModel)
      return byModel ? byModel.value : ''
    })()

    return h('section', { style: S.card },
      h('div', { style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 } },
        h('div', {},
          h('h2', { style: S.h2 }, '配置'),
          h('p', { style: S.cardDesc }, '按你的机器和模型服务调整')
        ),
        h('span', { style: S.tag }, data && data.configExists ? '已自定义' : '默认')
      ),

      error ? h('div', { style: S.error }, error) : null,
      note ? h('div', { style: { marginTop: 10, padding: '8px 10px', background: C.layer1, border: '1px solid ' + C.border, borderRadius: 8, fontSize: 11.5, color: C.warn, lineHeight: 1.6 } }, note) : null,

      // 页面引导（2026-12-02 整理）。
      // 用户反馈「UI 凌乱」：39 个控件平铺，不知道先看哪个。
      // 现在：常用项直接可见，不常用的收进折叠组；环境依赖在底部环境卡。
      h('div', {
        style: {
          marginTop: 2, padding: '8px 12px', borderRadius: 8,
          background: C.layer1, border: '1px solid ' + C.border,
          fontSize: 11.5, color: C.muted, lineHeight: 1.7
        }
      },
        '常用项直接改；「视频分析」「变化点检测」「嵌入模型」「高级」'
        + '这四个折叠组平时不用动。缺什么依赖翻到最底下的环境检查。'
      ),

      // ===== 模型服务 =====
      cfg ? h('div', { style: { marginTop: 14 } },
        sectionHeader('模型服务'),

        // health 还没读到 / 读取失败时先给占位，别把「未知」说成「没有」。
        healthState !== 'ready' ? h('div', {
          style: {
            marginBottom: 8, padding: '8px 10px', borderRadius: 8,
            background: C.layer1, border: '1px solid ' + C.border,
            fontSize: 11.5, color: C.muted, lineHeight: 1.7,
            display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap'
          }
        },
          h('span', { style: { color: healthState === 'error' ? C.warn : C.muted } },
            healthState === 'loading'
              ? '正在读取环境状态（DSH 模型服务可用性检查中）…'
              : ('环境检查失败：' + (healthError || '未知原因'))),
          healthState === 'error' && onRecheck
            ? h('button', { style: S.secondarySmall, onClick: onRecheck }, '重新检查')
            : null
        ) : null,

        row('后端',
          select(m.provider, [
            // dsh 放第一个（2026-11-29）。
            // 列表顺序就是引导：先说「不用装东西」的那档。
            {
              value: 'dsh',
              label: healthState !== 'ready'
                ? 'DSH 自带的模型（' + (healthState === 'loading' ? '正在检查…' : '环境检查失败') + '）'
                : (dshLlmOK
                    ? 'DSH 自带的模型（快，消耗 token）'
                    : 'DSH 自带的模型（这台 DSH 没有）')
            },
            { value: 'ollama', label: 'Ollama（省 token，但装起来要 1-2 小时）' },
            { value: 'openai', label: 'OpenAI 兼容（LM Studio / vLLM / 云端）' }
          ], (val) => {
            // 切后端时给个合理默认地址
            const patch = { model: { provider: val } }
            if (val === 'ollama' && !m.host) patch.model.host = 'http://127.0.0.1:11434'
            if (val === 'dsh') {
              // 切到 dsh 时，如果还没选过模型，自动挑第一个能看图的
              if (!m.dshProvider || !m.dshModel) {
                const vision = dshModels.filter((x) => x.canSeeImage === true)
                const pick = vision[0] || dshModels[0]
                if (pick) {
                  patch.model.dshProvider = pick.provider
                  patch.model.dshModel = pick.model
                }
              }
            }
            save(patch, '后端已切换' + (val === 'dsh' ? '' : '，正在重新扫描模型…'))
          }),
          m.provider === 'openai' ? '需要填地址和 API Key。⚠️ 画面帧与提示词会发给这个地址，离开本机'
            : m.provider === 'dsh'
              ? (healthState !== 'ready'
                  ? (healthState === 'loading'
                      ? '正在读取环境状态，稍后确认 DSH 模型服务是否可用…'
                      : '环境检查失败，暂时无法确认 DSH 模型服务是否可用' + (healthError ? '：' + healthError : ''))
                  : (dshLlmOK
                      ? '用你 DSH 账号的额度，消耗 token。DSH 仅用于文字语义分析；视频/画面请切 Ollama 或 OpenAI 兼容端点'
                      : '这台 DSH 没有模型服务；可以改用 Ollama，或配置 OpenAI 兼容端点'))
              : '默认本机 127.0.0.1，画面不离开本机；host 改成别的机器则画面会发过去'
        ),

        m.provider === 'dsh' ? null : row('服务地址',
          h('input', {
            style: Object.assign({}, S.input, { width: 280, padding: '5px 9px', fontSize: 12 }),
            defaultValue: m.host,
            placeholder: m.provider === 'openai' ? 'https://api.example.com' : 'http://127.0.0.1:11434',
            disabled: busy,
            onBlur: (event) => {
              const val = String(event.target.value).trim()
              if (val !== m.host) save({ model: { host: val } }, '地址已更新，重新扫描中…')
            }
          })
        ),

        m.provider === 'openai' ? row('API Key',
          h('input', {
            type: 'password',
            style: Object.assign({}, S.input, { width: 280, padding: '5px 9px', fontSize: 12 }),
            // 不回显明文：服务端只给 apiKeySet，输入框留空
            defaultValue: '',
            placeholder: m.apiKeySet ? '已设置（留空不修改）' : 'sk-...',
            disabled: busy,
            onBlur: (event) => {
              const val = String(event.target.value).trim()
              // 已设置时留空 = 不修改，不能把空值写回去清掉
              if (val === '' && m.apiKeySet) return
              if (val !== (m.apiKey || '')) save({ model: { apiKey: val } })
            }
          }),
          m.apiKeySet ? '已设置（不回显明文；留空不修改，重填即覆盖）' : '只存本地配置文件'
        ) : null,

        // 模型选择（2026-11-29 改成分工模式）。
        //
        // dsh 后端下分两个角色：
        //   语义分析 —— 只要文字能力，便宜的模型就够
        //   画面理解 —— 必须能看图片（全库 171 个里只有 135 个能看）
        //
        // 两个都留空 = 用「通用模型」，行为和之前完全一样。
        providerNow === 'dsh'
          ? h('div', {},
              // 通用模型：两者都没配时用这个（保持向后兼容）
              row('模型',
                healthState !== 'ready'
                  ? h('span', { style: { fontSize: 12, color: healthState === 'error' ? C.warn : C.faint, width: 280 } },
                      healthState === 'loading' ? '正在读取 DSH 模型列表…' : '读取 DSH 模型列表失败，暂时无法选择模型')
                  : (modelOptions.length
                      ? select(m.dshModel, modelOptions, (val) => {
                          const picked = dshModels.find((x) => x.model === val && x.provider === m.dshProvider)
                            || dshModels.find((x) => x.model === val)
                          // 语义模型不在新 provider 下时清掉，回退到通用模型，避免 provider 与模型对不上。
                          const keepText = !m.dshTextModel || !picked
                            || dshModels.some((x) => x.model === m.dshTextModel && x.provider === picked.provider)
                          save({
                            model: {
                              dshModel: val,
                              dshProvider: (picked && picked.provider) || m.dshProvider,
                              dshTextModel: keepText ? m.dshTextModel : '',
                            },
                          }, '模型已更新')
                        }, 280)
                      : h('span', { style: { fontSize: 12, color: C.faint, width: 280 } },
                          dshLlmOK
                            ? '这台 DSH 里还没有可用的模型。先在 DSH 设置里配一个。'
                            : '这台 DSH 没有模型服务，改用 Ollama 或 OpenAI 兼容接口。')),
                '两者都没单独指定时用这个'
              ),
              // 语义分析用（可选）
              row('语义分析用',
                healthState !== 'ready'
                  ? h('span', { style: { fontSize: 12, color: healthState === 'error' ? C.warn : C.faint, width: 280 } },
                      healthState === 'loading' ? '正在读取 DSH 模型列表…' : '读取 DSH 模型列表失败')
                  : select(currentTextModelValue, [
                      { value: '', label: '（同上，不单独指定）' },
                      ...textModelOptions,
                    ], (val) => {
                      if (!val) {
                        save({ model: { dshTextModel: '' } }, '语义分析改为跟随通用模型')
                        return
                      }
                      const sep = String(val).indexOf('|')
                      const provider = sep >= 0 ? String(val).slice(0, sep) : ''
                      const model = sep >= 0 ? String(val).slice(sep + 1) : String(val)
                      const patch = { dshTextModel: model, dshProvider: provider }
                      // models.js 只有一个 model.dshProvider：通用模型不在这个 provider 下就一起换过去，
                      // 否则 provider 与模型会对不上（调用时会报 no adapter registered）。
                      if (!dshModels.some((x) => x.model === m.dshModel && x.provider === provider)) {
                        patch.dshModel = model
                      }
                      save({ model: patch }, '语义分析模型已更新（同时保存了对应 provider）')
                    }, 280),
                '只做文字任务，便宜的模型就够。选模型会同时记住它所属的 DSH 服务（provider）'
              ),
              // 画面理解用：DSH 没有画面调用方，控件停用但保留字段（兼容旧配置）。
              row('画面理解用',
                h('select', {
                  style: Object.assign({}, S.select, { width: 280, opacity: 0.6, cursor: 'not-allowed' }),
                  value: m.dshVisionModel || '',
                  disabled: true,
                  'aria-label': '画面理解用（已停用）',
                  // 保留这个保存表达式只为兼容旧配置字段；控件已禁用，用户改不了。
                  onChange: (event) => save({ model: { dshVisionModel: event.target.value } })
                }, [
                  { value: '', label: '（已停用，不启用）' },
                  ...visionOnlyOptions,
                  ...(m.dshVisionModel && !visionOnlyOptions.some((o) => o.value === m.dshVisionModel)
                    ? [{ value: m.dshVisionModel, label: m.dshVisionModel + '（旧配置）' }]
                    : [])
                ].map((o) => h('option', {
                  key: String(o.value),
                  value: String(o.value),
                  selected: String(o.value) === String(m.dshVisionModel || '')
                }, o.label))),
                'DSH 仅用于文字语义分析，不会接收画面帧；视频/画面请切 Ollama，或配置 OpenAI 兼容端点。此选项已停用，仅为兼容旧配置保留'
              )
              ,
              // 能力探测（2026-11-29）
              //
              // 为什么必须有：canSeeImage 只是模型自己声明的，
              // 实测 22 个标 true 里只有 10 个真能识图。
              // 用户选了 loomy 的模型只会得到「无法查看图片」。
              probeState ? h('div', {
                style: {
                  marginTop: 12, padding: '10px 12px', borderRadius: 10,
                  background: C.layer1, fontSize: 11.5, color: C.muted, lineHeight: 1.75,
                  marginLeft: 142,
                },
              },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                  h('span', { style: { fontWeight: 600, color: C.text } }, '能力检测'),
                  h('span', { style: { color: C.faint } },
                    (probeState.tested || 0) + '/' + (probeState.total || 0) + ' 个已测'),
                  probing
                    ? h('span', { style: { color: C.accent } }, '进行中…')
                    : h('button', {
                        style: S.secondarySmall,
                        // 缺 provider 时探测会拿空 provider 去调，可能触发全量探测/浪费 token。
                        disabled: !probeState.llmAvailable || !m.dshModel || !m.dshProvider,
                        onClick: () => {
                          if (!m.dshProvider || !m.dshModel) {
                            setProbeMsg('先在「模型」里选一个模型（会同时记下 provider）')
                            return
                          }
                          probeOne(m.dshProvider, m.dshModel)
                        },
                      }, '检测当前模型'),
                  !probing ? h('button', {
                    style: S.secondarySmall,
                    disabled: !probeState.llmAvailable,
                    onClick: probeAll,
                  }, '检测全部') : null
                ),
                !m.dshProvider || !m.dshModel
                  ? h('div', { style: { marginTop: 6, color: C.warn } },
                      '先在「模型」里选一个模型（会同时记下 provider），再检测当前模型。')
                  : null,
                probeMsg ? h('div', { style: { marginTop: 6, color: C.text } }, probeMsg) : null,
                h('div', { style: { marginTop: 6, color: C.faint } },
                  'canSeeImage 只是模型自己声明的，实测有一半是假的。'
                  + '「检测当前模型」会真的发一张测试图（约 10 秒）。'
                  + '「检测全部」要几分钟，会消耗 token。')
              ) : null
            )
          : row('模型',
              modelOptions.length
                ? select(m.name, modelOptions, (val) => save({ model: { name: val } }), 280)
                : h('input', {
                    style: Object.assign({}, S.input, { width: 280, padding: '5px 9px', fontSize: 12 }),
                    defaultValue: m.name,
                    disabled: busy,
                    onBlur: (event) => {
                      const val = String(event.target.value).trim()
                      if (val && val !== m.name) save({ model: { name: val } })
                    }
                  }),
              h('button', {
                style: Object.assign({}, S.secondarySmall, scanning ? S.buttonDisabled : null),
                disabled: scanning,
                onClick: scanModels
              }, scanning ? '扫描中…' : '重新扫描')
            ),

        // 这行只在 ollama/openai 下有意义（那是它们的扫描结果）。
        // 2026-11-29：dsh 下也显示过，于是界面自相矛盾——
        // 上面说「这台 DSH 没有模型服务」，下面说「扫描到 3 个模型」。
        providerNow === 'dsh'
          ? (dshModels.length
              ? h('div', {
                  style: { fontSize: 11, marginTop: 4, marginLeft: 142, color: C.faint, lineHeight: 1.6 }
                },
                  'DSH 里有 ' + dshModels.length + ' 个模型'
                  + (dshModels.filter((x) => x.canSeeImage === true).length
                      ? '，其中 ' + dshModels.filter((x) => x.canSeeImage === true).length + ' 个能看图片'
                      : '，但都不支持图片（画面理解需要一个能看图的）'))
              : null)
          : (models ? h('div', {
              style: { fontSize: 11, marginTop: 4, marginLeft: 142, color: models.ok ? C.faint : C.warn, lineHeight: 1.6 }
            },
              models.ok
                ? ('扫描到 ' + (models.models || []).length + ' 个模型'
                   + ((models.models || []).filter((x) => x.vision === true).length
                      ? '，其中 ' + (models.models || []).filter((x) => x.vision === true).length + ' 个支持视觉'
                      : ''))
                : ('扫描失败：' + String(models.error || '')).slice(0, 160)
            ) : null)
      ) : null,

      // ===== 机况预设 =====
      h('div', { style: { marginTop: 18 } },
        sectionHeader('机况预设'),
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 } },
          presets.map((p) => h('button', {
            key: p.key,
            style: Object.assign({},
              S.secondarySmall,
              currentPreset === p.key ? { borderColor: C.accent, color: C.accent } : null,
              busy ? S.buttonDisabled : null),
            disabled: busy,
            title: p.note || '',
            onClick: () => applyPreset(p.key)
          }, p.label))
        ),
        h('div', { style: { fontSize: 11, color: C.faint, marginTop: 6, lineHeight: 1.6 } },
          '选一个当起点，下面还能逐项改')
      ),

      // ===== 视频 =====
      // 视频分析（折叠：不常用）
      cfg ? foldSection('video', '视频分析', '分辨率 / 拼图 / 张数', [

        row('下载分辨率',
          select(v.height, [
            { value: 240, label: '240p · 最省' },
            { value: 360, label: '360p · 省' },
            { value: 480, label: '480p · 均衡（推荐）' },
            { value: 720, label: '720p · 清晰' },
            { value: 1080, label: '1080p · 最清晰' }
          ], (val) => save({ video: { height: Number(val) } })),
          '下载清晰度，越高越慢、越大。B 站 480p 足够看清字幕'
        ),

        row('拼图宽度',
          select(v.sheetWidth, [
            { value: 512, label: '512px · 小' },
            { value: 640, label: '640px' },
            { value: 800, label: '800px · 均衡' },
            { value: 1000, label: '1000px · 清晰（推荐）' },
            { value: 1280, label: '1280px · 大' },
            { value: 1600, label: '1600px · 很大' }
          ], (val) => save({ video: { sheetWidth: Number(val) } })),
          '单格实际像素 = 这个值 ÷ 每行格数'
        ),

        row('最多拼图张数',
          slider('video.maxSheets', v.maxSheets, 1, 200, 1, (val) => save({ video: { maxSheets: val } }), ' 张'),
          '越多覆盖越细（200 x 4 格 = 800 帧）'
        ),

        // ===== 抽帧密度（0.12.0 新增）=====
        row('抽帧策略',
          select(v.density || 'budget', [
            { value: 'budget', label: '按预算均匀铺满（默认，快）' },
            { value: 'max', label: '抽到最密（细，慢很多）' },
            { value: 'smart', label: '按画面变化抽帧（smart）' }
          ], (val) => save({ video: { density: val } })),
          'max 会一直抽到「最小间隔」为止，不看张数预算；smart 按场景检测阈值挑画面变化'
        ),

        row('最小间隔',
          select(v.minInterval != null ? v.minInterval : 1.0, [
            { value: 0.2, label: '0.2 秒 · 极密（5 帧/秒）' },
            { value: 0.5, label: '0.5 秒 · 很密' },
            { value: 1, label: '1 秒 · 默认' },
            { value: 2, label: '2 秒' },
            { value: 5, label: '5 秒 · 稀疏' }
          ], (val) => save({ video: { minInterval: Number(val) } })),
          '自动规划时不会比这个更密'
        ),

        row('每张拼图帧数',
          select(v.framesPerSheet || 4, [
            { value: 4, label: '4 格（2x2）· 默认' },
            { value: 6, label: '6 格（2x3）' },
            { value: 9, label: '9 格（3x3）· 一屏看更多' }
          ], (val) => save({ video: { framesPerSheet: Number(val) } })),
          '一张拼图放几帧。格数越多单格越小，小字会认不出'
        ),

        row('每行格数',
          select(v.perRow || 2, [
            { value: 2, label: '2 格/行 · 默认' },
            { value: 3, label: '3 格/行 · 适合宽画面' }
          ], (val) => save({ video: { perRow: Number(val) } })),
          '拼图每行几格，决定单格宽高比。2×2 的格子是竖的'
        ),

        row('单帧宽度',
          select(v.frameWidth || 1000, [
            { value: 640, label: '640px' },
            { value: 800, label: '800px' },
            { value: 1000, label: '1000px · 默认' },
            { value: 1280, label: '1280px' },
            { value: 1600, label: '1600px' }
          ], (val) => save({ video: { frameWidth: Number(val) } })),
          '抽帧时单帧缩放到的宽度'
        ),

        row('场景检测阈值',
          slider('video.sceneThreshold', v.sceneThreshold ?? 0.3, 0.01, 0.9, 0.01, (val) => save({ video: { sceneThreshold: val } }), ''),
          'smart 抽帧的画面变化阈值，越高越挑（0.3 默认）'
        ),

        row('并发数',
          select(v.concurrency, [
            { value: 1, label: '1 · 串行（最稳）' },
            { value: 2, label: '2' },
            { value: 3, label: '3' },
            { value: 4, label: '4' }
          ], (val) => save({ video: { concurrency: Number(val) } })),
          health && health.gpuFit
            ? (health.gpuFit.vramRatio >= 90
                ? '显存 ' + health.gpuFit.vramRatio + '%，可开'
                : '显存仅 ' + health.gpuFit.vramRatio + '%，建议 1')
            : null
        ),

        row('拼图安全上限',
          slider('video.maxSheetsHardCap', v.maxSheetsHardCap ?? 200, 12, 500, 1, (val) => save({ video: { maxSheetsHardCap: val } }), ' 张'),
          '超过会被自动夹回，回执里会说明。防止一次抽几百张把机器拖垮'
        )
      ]) : null,

      // ===== 下载白名单（2026-12-10 新增）=====
      // 下载（折叠：默认不动）
      foldSection('download', '下载白名单', '控制哪些链接允许被下载', [
        h('p', { style: { margin: '4px 0 0', fontSize: 11.5, color: C.faint, lineHeight: 1.6 } },
          '默认只允许 B 站（bilibili.com / b23.tv）链接被下载。' +
          '其它 http/https 直链默认拒绝，避免任意地址（含内网）被 yt-dlp 拉取。'),
        row('允许非 B 站直链',
          checkbox(d && d.allowDirectUrl === true, (val) => save({ download: { allowDirectUrl: val } }), ''),
          '打开后，任意 http/https 直链都可下载（谨慎：会访问你给的任意地址）'
        )
      ]),

      // ===== 变化点检测（0.12.0 新增：以前这 6 项只有配置文件能改）=====
      // 变化点检测（折叠：不常用）
      ch ? foldSection('changes', '变化点检测', '6 个阈值，一般不用改', [
        h('p', { style: { margin: '4px 0 0', fontSize: 11.5, color: C.faint, lineHeight: 1.6 } },
          '这组参数决定「哪里变了」有多敏感。调小更敏感但误报更多。'),

        row('音高突变阈值',
          slider('changes.pitchJumpSemitone', ch.pitchJumpSemitone, 2, 24, 1, (val) => save({ changes: { pitchJumpSemitone: val } }), ' 半音'),
          '默认 6，小于它的跳变不算'
        ),

        row('响度变化下限',
          slider('changes.loudnessFloorDb', ch.loudnessFloorDb, 3, 40, 1, (val) => save({ changes: { loudnessFloorDb: val } }), ' dB'),
          '低于它的音量变化不算变化点。调小更敏感、误报多'
        ),

        row('响度变化上限',
          slider('changes.loudnessCeilDb', ch.loudnessCeilDb, 5, 60, 1, (val) => save({ changes: { loudnessCeilDb: val } }), ' dB'),
          '高于它的音量变化会被截断。调大能看出大喊大叫'
        ),

        row('停顿判定',
          select(ch.minPauseSec, [
            { value: 0.2, label: '0.2 秒 · 敏感' },
            { value: 0.4, label: '0.4 秒 · 默认' },
            { value: 0.8, label: '0.8 秒' },
            { value: 1.5, label: '1.5 秒 · 只算明显停顿' }
          ], (val) => save({ changes: { minPauseSec: Number(val) } })),
          '多长的静音才算一次停顿'
        ),

        row('变化点合并间隔',
          select(ch.minGapSec != null ? ch.minGapSec : 5.0, [
            { value: 0.35, label: '0.35 秒' },
            { value: 1, label: '1 秒' },
            { value: 3, label: '3 秒' },
            { value: 5, label: '5 秒 · 默认' },
            { value: 10, label: '10 秒 · 只留大的' }
          ], (val) => save({ changes: { minGapSec: Number(val) } })),
          '同类变化挨得比这更近就合成一条'
        ),

        row('换腔判定上限',
          slider('changes.registerMaxSemitone', ch.registerMaxSemitone, 4, 30, 1, (val) => save({ changes: { registerMaxSemitone: val } }), ' 半音'),
          '换腔判定的偏移上限。超过这个半音数就不算换了个发声位置'
        )
      ]) : null,

      // ===== 说话人（0.12.0 新增）=====
      sp ? h('div', { style: { marginTop: 18 } },
        sectionHeader('说话人'),

        // 分离后端（2026-12-02）。两种后端在真实多人录音上差别巨大：
        // resemblyzer 是「一句话一个向量」，10 分钟播客 552 句全挤成一簇；
        // pyannote 是业界验证配方，同段音频指定 2 人能分出 140 段。
        row('分离后端',
          select(sp.diarizeBackend || 'resemblyzer', [
            { value: 'resemblyzer', label: 'Resemblyzer · 默认，真实多人录音分不开' },
            { value: 'pyannote', label: 'pyannote · 业界配方，需两个模型' }
          ], (val) => save({ speaker: { diarizeBackend: val } })),
          String(sp.diarizeBackend || '') === 'pyannote'
            ? 'CPU 约 3 倍实时。需要 models/ 下两个 ONNX 模型'
            : '真实多人录音上它把所有人并成一个，只能证明「做不到」'
        ),

        // 人数（2026-12-02）。pyannote 官方：the count is only estimated
        // when you do not provide it —— 给了人数，估计环节直接跳过。
        row('已知人数',
          numberInput('speaker.diarizeSpeakers', sp.diarizeSpeakers || 0, 0, 20,
            (val) => save({ speaker: { diarizeSpeakers: val } }), { width: 80 }),
          '0 = 自动估计。填了会显著更准（业界实测自动估计只有 50-70% 猜对）'
        ),

        row('人数范围',
          h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
            numberInput('speaker.diarizeMinSpeakers', sp.diarizeMinSpeakers || 0, 0, 20,
              (val) => save({ speaker: { diarizeMinSpeakers: val } }), { width: 70 }, { placeholder: 'min' }),
            h('span', { style: { color: C.faint } }, '~'),
            numberInput('speaker.diarizeMaxSpeakers', sp.diarizeMaxSpeakers || 0, 0, 20,
              (val) => save({ speaker: { diarizeMaxSpeakers: val } }), { width: 70 }, { placeholder: 'max' })
          ),
          '只知道大概几个人时用。底层按 max 切分后看占比，不是严格范围'
        ),

        // 后端选择（0.20.0）。两个模型的 raw 坐标系完全不同，所以要把
        // 各自的「不同人通常多少」写出来，否则用户会拿旧阈值套新数字。


        // 嵌入模型细节（折叠）：只在换模型或排查时才动
        foldSection('emb', '嵌入模型', '换模型时才会改', [
        row('分离窗口',
          select(sp.diarizeWindow, [
            { value: 1.0, label: '1.0 秒 · 细但抖' },
            { value: 1.5, label: '1.5 秒' },
            { value: 2.0, label: '2.0 秒 · 默认' },
            { value: 3.0, label: '3.0 秒 · 稳但粗' }
          ], (val) => save({ speaker: { diarizeWindow: Number(val) } })),
          '小于 1.5 秒嵌入会不稳'
        ),

        row('嵌入模型',
          select(sp.backend, [
            { value: 'auto', label: '自动 · 有 CAM++ 就用' },
            { value: 'campplus', label: 'CAM++ · 更准，需模型' },
            { value: 'resemblyzer', label: 'Resemblyzer · 装了就能用' }
          ], (val) => save({ speaker: { backend: val } })),
          sp.backend === 'resemblyzer'
            ? '不同人通常 0.3~0.5，基准偏高'
            : '不同人通常 0.1~0.4，更分得开'
        ),

        row('CAM++ 模型路径',
          textInput('speaker.modelPath', sp.modelPath || '',
            (val) => save({ speaker: { modelPath: val } }), { width: 220 },
            { placeholder: '留空自动查找 models/ 或 datasets/speaker-models/' }),
          '选 campplus 又找不到模型时会退回 resemblyzer'
        )

        ])
      ) : null,

      // ===== 音频 =====
      cfg ? h('div', { style: { marginTop: 18 } },
        sectionHeader('音频与转写'),

        // VAD 后端（2026-12-02）。静音判定原来是纯能量阈值（rms），
        // Google Research 2026 实测 Silero 显著优于 WebRTC 和 RMS。
        // 关键差别：能量阈值答「有没有声音」，VAD 答「是不是人在说话」。
        row('语音检测',
          select(a.vadBackend || 'auto', [
            { value: 'auto', label: '自动 · 有 Silero 就用' },
            { value: 'silero', label: 'Silero · 最准（约 145 倍实时）' },
            { value: 'webrtcvad', label: 'WebRTC · 中等' },
            { value: 'rms', label: '能量阈值 · 旧方案' }
          ], (val) => save({ audio: { vadBackend: val } })),
          String(a.vadBackend || '') === 'rms'
            ? '纯能量阈值：只答「有没有声音」，不区分说话和噪声'
            : '影响暂停比例、背景分段、非言语检测——这些全建在它上面'
        ),

        row('转写后端',
          select(a.transcribeBackend || 'auto', [
            { value: 'auto', label: '自动 · 有 SenseVoice 就用它' },
            { value: 'sensevoice', label: 'SenseVoice · 快' },
            { value: 'whisper', label: 'Whisper · 最准' }
          ], (val) => save({ audio: { transcribeBackend: val } })),
          'Whisper 更准但 CPU 上慢'
        ),

        row('Whisper 模型',
          select(a.whisperModel || 'medium', [
            { value: 'small', label: 'small · 约 0.5GB 快' },
            { value: 'medium', label: 'medium · 约 1.4GB 推荐' },
            { value: 'large-v3', label: 'large-v3 · 约 3GB 最准' }
          ], (val) => save({ audio: { whisperModel: val } })),
          'Whisper 模型，首次用会自动下载。small 快但错字多，medium 均衡'
        ),

        row('词级时间戳',
          select(a.whisperWordTimestamps ?? '1', [
            { value: '1', label: '开 · 时间戳更准（慢约 60%）' },
            { value: '0', label: '关 · 快，但可能出现整秒占位' }
          ], (val) => save({ audio: { whisperWordTimestamps: val } })),
          '开：段边界按真实词边界算，修「13 个字铺在 20 秒上」。关：省时间但可能有假长段'
        ),

        row('转写后处理',
          select(a.postprocess !== false, [
            { value: true, label: '开 · 默认简体 + 补标点' },
            { value: false, label: '关 · 保留识别器原样' }
          ], (val) => save({ audio: { postprocess: val === true || val === 'true' } })),
          '用本地 CT-Transformer 和 zhconv；标点由文本预测、不逐字校对。缺组件会降级，不中断分析。'
        ),

        row('静音跳过转写',
          select(a.skipTranscribeOnSilence ?? '1', [
            { value: '1', label: '开 · 全程没人声就不转（省很多时间）' },
            { value: '0', label: '关 · 一律转（纯环境音会转出幻觉）' }
          ], (val) => save({ audio: { skipTranscribeOnSilence: val } })),
          'VAD 判定这段全程没人说话时，直接跳过转写。实测菜市场 110 秒能省 310 秒'
        ),

        row('转写块长',
          select(a.chunkSec, [
            { value: 5, label: '5 秒 · 最细' },
            { value: 8, label: '8 秒 · 推荐' },
            { value: 10, label: '10 秒' },
            { value: 12, label: '12 秒 · 省' },
            { value: 20, label: '20 秒 · 最省' }
          ], (val) => save({ audio: { chunkSec: Number(val) } })),
          '转写切块长度。块太长上下文漂移，太短每句没头没尾'
        ),

        row('说话人基频范围',
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            select(a.f0Min, [
              { value: 50, label: '50 Hz' },
              { value: 60, label: '60 Hz' },
              { value: 75, label: '75 Hz · 默认' },
              { value: 100, label: '100 Hz' }
            ], (val) => save({ audio: { f0Min: Number(val) } }), 110),
            h('span', { style: { fontSize: 11, color: C.faint } }, '到'),
            select(a.f0Max, [
              { value: 300, label: '300 Hz' },
              { value: 400, label: '400 Hz · 默认' },
              { value: 500, label: '500 Hz · 女声/童声' },
              { value: 800, label: '800 Hz' }
            ], (val) => save({ audio: { f0Max: Number(val) } }), 130)
          ),
          '男声可 60，女声可 500'
        ),

        row('转写语言',
          select(a.language, [
            { value: 'zh', label: '中文' },
            { value: 'en', label: '英文' },
            { value: 'ja', label: '日文' },
            { value: 'ko', label: '韩文' },
            { value: 'auto', label: '自动' }
          ], (val) => save({ audio: { language: val } }))
        ),

        row('切块重叠',
          slider('audio.overlapSec', a.overlapSec ?? 0.5, 0, 2, 0.1, (val) => save({ audio: { overlapSec: val } }), ' 秒'),
          '相邻转写块重叠多少。重叠区会去重，但时间会重叠'
        ),

        row('韵律帧长',
          select(a.hop ?? 0.01, [
            { value: 0.01, label: '10ms · 默认' },
            { value: 0.02, label: '20ms' },
            { value: 0.05, label: '50ms' }
          ], (val) => save({ audio: { hop: Number(val) } })),
          '韵律分析的帧长。调小更细但更慢、文件更大'
        )
      ) : null,

      // ===== 高级 =====
      // ===== 高级（折叠：模型推理细节）=====
      cfg ? foldSection('advanced', '高级', '上下文 / token / 超时 / 保留', [
            row('上下文长度',
              select(m.numCtx, [
                { value: 2048, label: '2048' },
                { value: 4096, label: '4096 · 省显存' },
                { value: 8192, label: '8192 · 默认' },
                { value: 16384, label: '16384' }
              ], (val) => save({ model: { numCtx: Number(val) } }))
            ),
            row('单次输出上限',
              slider('model.numPredict', m.numPredict, 200, 2000, 100, (val) => save({ model: { numPredict: val } }), ' token')
            ),
            row('请求超时',
              select(m.timeoutSec, [
                { value: 120, label: '2 分钟' },
                { value: 300, label: '5 分钟' },
                { value: 600, label: '10 分钟 · 默认' },
                { value: 1200, label: '20 分钟' },
                { value: 1800, label: '30 分钟' }
              ], (val) => save({ model: { timeoutSec: Number(val) } }))
            ),
            row('日志保留',
              slider('limits.maxLogLines', l.maxLogLines, 100, 2000, 100, (val) => save({ limits: { maxLogLines: val } }), ' 行')
            ),
            row('任务保留',
              slider('limits.maxJobs', l.maxJobs, 10, 200, 10, (val) => save({ limits: { maxJobs: val } }), ' 个')
            ),
            row('模型并发',
              slider('model.maxConcurrency', m.maxConcurrency, 1, 8, 1, (val) => save({ model: { maxConcurrency: val } }), ' 路'),
              '同时分析几张拼图。模型全部进显存时可调高'
            ),
            row('慢模型清单',
              h('input', {
                style: Object.assign({}, S.input, { width: 280, padding: '5px 9px', fontSize: 12 }),
                defaultValue: Array.isArray(m.slowModels) ? m.slowModels.join(', ') : '',
                disabled: busy,
                onBlur: (event) => {
                  const arr = String(event.target.value).split(',').map((x) => x.trim()).filter(Boolean)
                  save({ model: { slowModels: arr } })
                }
              }),
              '逗号分隔。这些模型会提示「慢」，但仍可选用'
            )
      ]) : null,

      // ===== 底部 =====
      h('div', { style: { marginTop: 20, paddingTop: 14, borderTop: '1px solid ' + C.border, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
        h('button', {
          style: busy ? Object.assign({}, S.secondarySmall, S.buttonDisabled) : S.secondarySmall,
          disabled: busy,
          onClick: reset
        }, '恢复默认'),
        data && data.configPath
          ? h('span', { style: { fontSize: 10.5, color: C.faint, fontFamily: C.mono, wordBreak: 'break-all' } }, data.configPath)
          : null
      )
    )
  }

  return { ConfigCard }
}

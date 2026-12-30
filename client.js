// Auris Oculi 感知工具箱 — browser half.
//
// ⚠ 本文件由 scripts/build-client.mjs 从 src/client/ 组装生成，不要直接手改。
//   改完 src/client/ 后运行：node scripts/build-client.mjs
//
// 源码是手写 JS，无 JSX、无第三方依赖；构建只做分层拼装，不做转译。
//
// 2026-12-09 起它注册的是「设置 → 感知工具箱」那一节（settings.section），
// 不再占用左侧快捷位。原先这里还注册 sidebar.panellist（侧栏一格）和 main
// （整页独立面板），两者已随聚合改造撤掉：
//   - 日常没人会在设置页里手填路径发起分析，需要时对话里跑 toolbox_analyze；
//   - 侧栏位应该留给每天要看的东西，这个插件是「按需 → 去设置里取」。
//
// 页面四块，按职能分（2026-12-11 方案 A）：报告（只读）、运行（日志+缓存）、
// 音频（截取/韵律/声纹操作）、配置（纯设置）。
// Job state lives on the Host; this page restores the latest job when it is
// re-entered, including the log.

window.__ModuleLoader__.load({
  id: 'dsh-auris-oculi',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef } = React

    const __ctx = { React, h, useState, useEffect, useRef }

    // ---- src/client/constants.js ----
    const __mod_constants = (function () {
      const module = { exports: {} }
      // 面板标识与 localStorage 键。
      // 这些键**故意保留旧前缀**：用户已经存了模型名、clip 参数，改键名等于清空配置。
      module.exports = function createConstants() {
        const PANEL_ID = 'dsh-auris-oculi'
        // localStorage 的键**故意保留旧前缀**：用户已经存了模型名、clip 参数，
        // 改键名等于把他们的配置清空。这些键不出现在任何对外接口里。
        //
        // 2026-12-09：「发起分析」撤掉后 URL_KEY（xiyoungtools:url）没有任何引用了，
        // 已删。旧用户 localStorage 里那个键留着不用，不影响任何东西。
        const MODEL_KEY = 'xiyoungtools:model'

        const CLIP_SOURCE_KEY = 'xiyoungtools:clip-source'
        const CLIP_START_KEY = 'xiyoungtools:clip-start'
        const CLIP_LEN_KEY = 'xiyoungtools:clip-length'

        const PROSODY_SOURCE_KEY = 'xiyoungtools:prosody-source'

        return {
          PANEL_ID,
          MODEL_KEY,
          CLIP_SOURCE_KEY,
          CLIP_START_KEY,
          CLIP_LEN_KEY,
          PROSODY_SOURCE_KEY
        }
      }
      return module.exports
    })()
    Object.assign(__ctx, __mod_constants(__ctx))

    // ---- src/client/styles.js ----
    const __mod_styles = (function () {
      const module = { exports: {} }
      // 主题颜色变量（C）与页面内联样式表（S）。
      module.exports = function createStyles() {
        const C = {
          bg: 'var(--dsw-alias-bg-base, #101014)',
          card: 'var(--dsw-alias-card-fill, rgba(255,255,255,0.045))',
          border: 'var(--dsw-alias-border-l2, rgba(255,255,255,0.12))',
          layer1: 'var(--dsw-alias-bg-layer-1, rgba(255,255,255,0.035))',
          layer2: 'var(--dsw-alias-bg-layer-2, rgba(255,255,255,0.065))',
          text: 'var(--dsw-alias-label-primary, #ececf1)',
          muted: 'var(--dsw-alias-label-secondary, #a0a0aa)',
          faint: 'var(--dsw-alias-label-tertiary, #6f6f7a)',
          accent: 'var(--dsw-alias-brand-primary, #4f7cff)',
          onAccent: 'var(--dsw-alias-label-on-color, #ffffff)',
          error: 'var(--dsw-alias-label-error, #ff6b6b)',
          warn: 'var(--dsw-alias-label-warning, #e0a33e)',
          success: 'var(--dsw-alias-label-success, #3ecf8e)',
          mono: 'var(--dsh-font-mono, ui-monospace, SFMono-Regular, Consolas, monospace)'
        }

        const S = {
          // 2026-12-09：页面从「整页独立面板」改成「设置页里的一节」。
          // 原来那套 height:100% + 48px 顶部避让是给 main 槽用的（要躲开窗口标题栏），
          // 嵌进设置页会把内容顶下去一大截、还多出一块自己的背景色。
          // 现在只留正常的块级留白——设置页自己负责滚动和外边距。
          page: {
            color: C.text,
            boxSizing: 'border-box',
            padding: '2px 0 16px'
          },
          inner: { maxWidth: 980, margin: '0 auto' },
          header: { display: 'flex', alignItems: 'center', gap: 14 },
          brand: {
            width: 44,
            height: 44,
            borderRadius: 13,
            background: 'rgba(79,124,255,0.14)',
            color: C.accent,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            flex: '0 0 auto'
          },
          title: { margin: 0, fontSize: 24, lineHeight: 1.2, fontWeight: 650, letterSpacing: '-0.02em' },
          subtitle: { margin: '4px 0 0', fontSize: 13, color: C.muted },
          back: {
            marginLeft: 'auto',
            height: 34,
            padding: '0 12px',
            borderRadius: 9,
            border: '1px solid ' + C.border,
            background: 'transparent',
            color: C.muted,
            fontSize: 12.5,
            cursor: 'pointer'
          },
            cardTitle: {
              fontSize: 14,
              fontWeight: 600,
              color: C.text,
              display: 'flex',
              alignItems: 'baseline',
              gap: 6,
              marginBottom: 2
            },
          card: {
            background: C.card,
            border: '1px solid ' + C.border,
            borderRadius: 16,
            padding: 20,
            marginTop: 18
          },
          h2: { margin: 0, fontSize: 16, fontWeight: 620 },
          cardDesc: { margin: '5px 0 0', fontSize: 12.5, lineHeight: 1.6, color: C.muted, wordBreak: 'break-word' },
          tag: {
            flex: '0 0 auto',
            fontSize: 11,
            color: C.accent,
            background: 'rgba(79,124,255,0.12)',
            border: '1px solid rgba(79,124,255,0.28)',
            padding: '3px 9px',
            borderRadius: 999
          },
          row: { display: 'flex', gap: 10, marginTop: 14 },
          input: {
            flex: 1,
            minWidth: 0,
            height: 40,
            borderRadius: 10,
            border: '1px solid ' + C.border,
            background: C.layer1,
            color: C.text,
            padding: '0 12px',
            fontSize: 13.5,
            outline: 'none'
          },
          button: {
            height: 40,
            padding: '0 18px',
            borderRadius: 10,
            border: 'none',
            background: C.accent,
            color: C.onAccent,
            fontSize: 13.5,
            fontWeight: 600,
            cursor: 'pointer',
            whiteSpace: 'nowrap'
          },
          buttonDisabled: { opacity: 0.55, cursor: 'default' },
          options: {
            display: 'flex',
            gap: 18,
            alignItems: 'center',
            marginTop: 12,
            fontSize: 12.5,
            color: C.muted,
            flexWrap: 'wrap'
          },
          select: {
            height: 32,
            borderRadius: 8,
            border: '1px solid ' + C.border,
            background: C.layer1,
            color: C.text,
            padding: '0 8px',
            fontSize: 12.5
          },
          error: {
            marginTop: 12,
            padding: '9px 12px',
            borderRadius: 9,
            border: '1px solid rgba(255,107,107,0.35)',
            background: 'rgba(255,107,107,0.08)',
            color: C.error,
            fontSize: 12.5,
            lineHeight: 1.5,
            wordBreak: 'break-word'
          },
          status: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 16, fontSize: 12.5, color: C.muted },
          dot: { width: 8, height: 8, borderRadius: 999, flex: '0 0 auto' },
          bar: { height: 6, borderRadius: 999, background: C.layer2, overflow: 'hidden', marginTop: 10 },
          barFill: { height: '100%', borderRadius: 999, background: C.accent, transition: 'width .3s ease' },
          log: {
            marginTop: 12,
            background: C.layer1,
            border: '1px solid ' + C.border,
            borderRadius: 10,
            padding: '10px 12px',
            maxHeight: 200,
            overflow: 'auto',
            fontFamily: C.mono,
            fontSize: 11.5,
            lineHeight: 1.65,
            color: C.muted,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word'
          },
          actions: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' },
          secondary: {
            height: 32,
            padding: '0 12px',
            borderRadius: 8,
            border: '1px solid ' + C.border,
            background: 'transparent',
            color: C.text,
            fontSize: 12.5,
            cursor: 'pointer'
          },
          secondarySmall: {
            height: 26,
            padding: '0 9px',
            borderRadius: 7,
            border: '1px solid ' + C.border,
            background: 'transparent',
            color: C.muted,
            fontSize: 11.5,
            cursor: 'pointer'
          },
          secondaryLink: {
            height: 32,
            padding: '0 12px',
            borderRadius: 8,
            border: '1px solid ' + C.border,
            background: 'transparent',
            color: C.text,
            fontSize: 12.5,
            textDecoration: 'none',
            display: 'inline-flex',
            alignItems: 'center'
          },
          thumbs: { display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 8, marginTop: 14 },
          thumb: { width: '100%', borderRadius: 8, border: '1px solid ' + C.border, display: 'block' },
          report: {
            marginTop: 14,
            background: C.layer1,
            border: '1px solid ' + C.border,
            borderRadius: 12,
            padding: 16,
            maxHeight: 440,
            overflow: 'auto',
            fontSize: 12.5,
            lineHeight: 1.7,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            color: C.text,
            fontFamily: 'var(--dsh-font-family-text, inherit)'
          },
          historyRow: {
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            width: '100%',
            background: C.layer1,
            border: '1px solid ' + C.border,
            borderRadius: 8,
            padding: '7px 10px',
            color: C.text,
            cursor: 'pointer',
            textAlign: 'left',
            fontFamily: 'inherit'
          },
          more: {
            border: '1px dashed ' + C.border,
            borderRadius: 14,
            padding: '18px 20px',
            marginTop: 16,
            color: C.faint,
            fontSize: 12.5,
            lineHeight: 1.6
          },
          footer: { marginTop: 18, fontSize: 11.5, lineHeight: 1.7, color: C.faint, wordBreak: 'break-word' },
          tabs: {
            display: 'flex',
            gap: 4,
            marginTop: 20,
            padding: 4,
            background: C.layer1,
            border: '1px solid ' + C.border,
            borderRadius: 12,
            overflowX: 'auto'
          },
          tab: {
            flex: '0 0 auto',
            height: 34,
            padding: '0 14px',
            borderRadius: 9,
            border: 'none',
            background: 'transparent',
            color: C.muted,
            fontSize: 12.5,
            fontWeight: 550,
            cursor: 'pointer',
            whiteSpace: 'nowrap'
          },
          tabActive: {
            background: C.accent,
            color: C.onAccent,
            fontWeight: 620
          }
        }

        return { C, S }
      }
      return module.exports
    })()
    Object.assign(__ctx, __mod_styles(__ctx))

    // ---- src/client/storage.js ----
    const __mod_storage = (function () {
      const module = { exports: {} }
      // localStorage 读写：存储不可用时静默降级（隐私模式 / 配额满）。
      module.exports = function createStorage() {
        function readStorage(key, fallback) {
          try {
            return window.localStorage.getItem(key) || fallback
          } catch {
            return fallback
          }
        }

        function writeStorage(key, value) {
          try {
            window.localStorage.setItem(key, value)
          } catch {
            /* storage is optional */
          }
        }

        return { readStorage, writeStorage }
      }
      return module.exports
    })()
    Object.assign(__ctx, __mod_storage(__ctx))

    // ---- src/client/api.js ----
    const __mod_api = (function () {
      const module = { exports: {} }
      // 主机接口的薄封装：非 2xx 时抛出带 jobId / status 的 Error。
      module.exports = function createApi() {
        async function api(pathname, options) {
          const response = await fetch(pathname, options)
          const data = await response.json().catch(() => ({}))
          if (!response.ok) {
            const error = new Error(data.error || ('HTTP ' + response.status))
            error.jobId = data.jobId
            error.status = response.status
            throw error
          }
          return data
        }

        return { api }
      }
      return module.exports
    })()
    Object.assign(__ctx, __mod_api(__ctx))

    // ---- src/client/utils.js ----
    const __mod_utils = (function () {
      const module = { exports: {} }
      // 纯展示辅助函数（不依赖组件状态）。
      module.exports = function createUtils({ C }) {
        function shortUrl(url) {
          return String(url || '').replace(/^https?:\/\//, '').replace(/\/$/, '').slice(0, 64)
        }

        function statusColor(status) {
          if (status === 'done') return C.success
          if (status === 'error') return C.error
          if (status === 'running' || status === 'queued') return C.accent
          return C.faint
        }

        function statusLabel(status) {
          if (status === 'done') return '完成'
          if (status === 'error') return '失败'
          if (status === 'running') return '进行中'
          if (status === 'queued') return '排队'
          return ''
        }

        function timeLabel(ts) {
          try {
            return new Date(ts).toLocaleString('zh-CN', {
              month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false
            })
          } catch {
            return ''
          }
        }

        function formatBytes(bytes) {
          const size = Number(bytes) || 0
          if (size >= 1024 * 1024 * 1024) return (size / (1024 * 1024 * 1024)).toFixed(2) + ' GB'
          if (size >= 1024 * 1024) return (size / (1024 * 1024)).toFixed(1) + ' MB'
          if (size >= 1024) return Math.round(size / 1024) + ' KB'
          return size + ' B'
        }

        function formatClock(seconds) {
          const total = Math.max(0, Math.round(Number(seconds) || 0))
          const hh = Math.floor(total / 3600)
          const mm = Math.floor((total % 3600) / 60)
          const ss = total % 60
          const pad = (n) => String(n).padStart(2, '0')
          return (hh > 0 ? pad(hh) + ':' : '') + pad(mm) + ':' + pad(ss)
        }

        return { shortUrl, statusColor, statusLabel, timeLabel, formatBytes, formatClock }
      }
      return module.exports
    })()
    Object.assign(__ctx, __mod_utils(__ctx))

    // ---- src/client/components/ToolboxIcon.js ----
    const __mod_toolboxIcon = (function () {
      const module = { exports: {} }
      // 设置页「感知工具箱」用的工具箱图标（内联 SVG）。
      module.exports = function createToolboxIcon({ h }) {
        function ToolboxIcon(props) {
          const size = props && props.size ? props.size : 18
          const active = !!(props && props.active)
          return h('svg', {
            width: size,
            height: size,
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.8,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            style: { opacity: active ? 1 : 0.82 },
            'aria-hidden': true
          },
            h('rect', { x: 3, y: 7, width: 18, height: 13, rx: 2.5 }),
            h('path', { d: 'M8 7V5.5A1.5 1.5 0 0 1 9.5 4h5A1.5 1.5 0 0 1 16 5.5V7' }),
            h('path', { d: 'M3 11h18' }),
            h('path', { d: 'M10 13.5h4' })
          )
        }

        return { ToolboxIcon }
      }
      return module.exports
    })()
    Object.assign(__ctx, __mod_toolboxIcon(__ctx))

    // ---- src/client/components/ClipCard.js ----
    const __mod_clipCard = (function () {
      const module = { exports: {} }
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
      return module.exports
    })()
    Object.assign(__ctx, __mod_clipCard(__ctx))

    // ---- src/client/components/ProsodyCard.js ----
    const __mod_prosodyCard = (function () {
      const module = { exports: {} }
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
                  placeholder: 'D:\media\voice.wav 或 https://... 或 BV 号',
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
      return module.exports
    })()
    Object.assign(__ctx, __mod_prosodyCard(__ctx))

    // ---- src/client/components/SpeakerCompareCard.js ----
    const __mod_speakerCompareCard = (function () {
      const module = { exports: {} }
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
              'resemblyzer 的嵌入有各向异性：所有声音都挤在同一个锥角里，原始相似度天然偏高。',
              '实测拿毫不相干的两段声音也常拿到 0.6 以上。所以这里同时给「原始」和「去中心化」两个值，',
              '并强调看**相对排序**——凑够 3 条以上一起比，排在最前面的才值得深究。'),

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
      return module.exports
    })()
    Object.assign(__ctx, __mod_speakerCompareCard(__ctx))

    // ---- src/client/components/CacheCard.js ----
    const __mod_cacheCard = (function () {
      const module = { exports: {} }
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
                  h('div', { style: { fontSize: 10.5, color: C.faint } }, row[0] + ' · ' + row[1].count + ' 个'),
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
      return module.exports
    })()
    Object.assign(__ctx, __mod_cacheCard(__ctx))

    // ---- src/client/components/ReportCard.js ----
    const __mod_reportCard = (function () {
      const module = { exports: {} }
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
      return module.exports
    })()
    Object.assign(__ctx, __mod_reportCard(__ctx))

    // ---- src/client/components/EnvCard.js ----
    const __mod_envCard = (function () {
      const module = { exports: {} }
      // 配置页 · 环境检查：依赖 / 模型缺失与安装入口。
      module.exports = function createEnvCard(ctx) {
        const { h, React, S, C, api } = ctx
        const { useState } = React

        /**
         * 环境检查卡片（2026-11-27）。
         *
         * 为什么要这个：依赖多（Python 包 + ffmpeg + yt-dlp + Ollama），
         * 以前只显示一行 "ffmpeg: 缺失"，用户不知道下一步做什么。
         *
         * 三种状态分清楚：
         *   auto   —— 点按钮就能装
         *   manual —— 必须人来（要包管理器或管理员权限）
         *   ok     —— 已就绪
         */
        function EnvCard({ health, onRecheck }) {
          const [busy, setBusy] = useState('')
          const [log, setLog] = useState([])
          const [err, setErr] = useState('')

          const items = []
          if (health) {
            items.push({
              key: 'ffmpeg', name: 'ffmpeg',
              ok: Boolean(health.ffmpegExists),
              affects: '视频、音频、截取，几乎所有音视频功能',
              mode: 'manual',
              how: '对 DSH 说一句「帮我装 ffmpeg」，它会用系统包管理器装。'
            })
            const py = (health && health.pythonDeps) || {}
            const pyMissing = ['librosa', 'scipy', 'soundfile', 'numpy']
              .filter((m) => py[m] && py[m].ok === false)
            items.push({
              key: 'python', name: '音频分析组件',
              ok: pyMissing.length === 0,
              affects: '韵律分析、说话人比对',
              mode: 'auto',
              packages: ['librosa', 'soundfile', 'scipy', 'numpy'],
              how: '点按钮安装，约 400 MB，1-2 分钟。',
              detail: pyMissing.length ? '缺：' + pyMissing.join(', ') : ''
            })
            // VAD（2026-12-30）：silero_vad / webrtcvad 都没有时会回退 RMS 能量阈值，
            // 唱歌/旁白容易误判。webrtcvad-wheels 轻量、无需 torch。
            items.push({
              key: 'vad', name: '语音活动检测（VAD）',
              ok: Boolean((py.silero_vad && py.silero_vad.ok) || (py.webrtcvad && py.webrtcvad.ok)),
              affects: '人声/静音切分（缺它回退 RMS 能量阈值，唱歌/旁白可能误判）',
              mode: 'auto',
              packages: ['webrtcvad-wheels'],
              how: '点按钮安装 webrtcvad-wheels（约 1 MB，无需 torch）；不要装 webrtcvad（Python 3.12 编译失败）。'
            })
            // 语音转写模型（2026-12-02）。之前环境卡完全不查：
            // sherpa_onnx 装了、模型没装，跑 prosody 时 transcriptStatus=no_model 才知道。
            items.push({
              key: 'sensevoice', name: '语音转写模型（SenseVoice）',
              ok: Boolean(health.modelFiles && health.modelFiles.sensevoice),
              affects: 'prosody_analyze 的 transcript（不装则语速/文本缺失）',
              mode: 'download',
              model: 'sensevoice',
              how: '点下载（优先 ModelScope 国内源，约 240 MB；失败自动回退官方 tar 约 163 MB），解包到 DSH speech-to-text 目录，语音输入插件共用'
            })
            // 标点模型（2026-12-30）：CT-Transformer，ModelScope 源两个文件。
            items.push({
              key: 'punct', name: '标点模型（CT-Transformer）',
              ok: Boolean(health.modelFiles && health.modelFiles.punctuation),
              affects: '转写后处理（简体 + 标点；缺它原转写仍可用，回执会标明降级）',
              mode: 'download',
              model: 'punct',
              how: '点下载（约 280 MB，ModelScope 源：model.onnx + tokens.json），装到 ~/.dsh/xiyoungtools/models/punct-ct-transformer'
            })
            items.push({
              key: 'pyannote', name: '说话人分离模型（pyannote 后端）',
              ok: Boolean(health.modelFiles && health.modelFiles.pyannoteSeg && health.modelFiles.pyannoteEmb),
              affects: 'speaker_diarize 的 pyannote 后端（分不开人时才需要）',
              mode: 'download',
              model: 'pyannote',
              how: '两个 ONNX 约 32 MB：分段模型优先 ModelScope，ERes2Net 走官方源，下载到插件 models/ 目录'
            })
            items.push({
              key: 'ytdlp', name: 'yt-dlp',
              ok: Boolean(health.ytdlpExists),
              affects: '下载 B 站视频（本地文件不受影响）',
              mode: 'auto',
              packages: ['yt-dlp'],
              how: '点按钮安装，约 15 MB。'
            })
            items.push({
              key: 'ollama', name: 'Ollama',
              ok: Boolean(health.ollamaOK),
              affects: '画面分析（toolbox_analyze 的 OCR / 视觉描述）',
              mode: 'manual',
              how: '对 DSH 说「帮我装 Ollama」，装完重启一次 DSH。'
            })
            items.push({
              key: 'vision', name: '视觉模型',
              ok: Boolean(health.models && health.models.length),
              affects: '画面分析、画面 OCR（toolbox_analyze）',
              mode: 'manual',
              how: '对 DSH 说「帮我拉 qwen3.5:4b 模型」，约 3 GB。'
            })
          }

          const missing = items.filter((it) => !it.ok)

          // health 还没读到时先给个占位 + 重查按钮（放在最前面，别让长列表把它挤没）。
          if (!health) {
            return h('div', { style: S.card },
              h('div', { style: S.cardTitle }, '环境检查'),
              h('div', { style: { fontSize: 12.5, color: C.muted, marginTop: 8 } },
                '还没读到环境状态。'),
              h('button', {
                style: Object.assign({}, S.button, { marginTop: 10 }),
                onClick: onRecheck
              }, '重新检查')
            )
          }

          // 下载模型（2026-12-02）。大文件直链，和 pip 安装分开。

          async function doInstall(item) {
            if (busy) return
            setBusy(item.key)
            setErr('')
            setLog(['正在安装 ' + item.name + '…'])
            try {
              const res = await api('/xiyoungtools/install-deps', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ packages: item.packages })
              })
              // 严格判 true。后端可能返回 {ok:false} 或字符串，
              // 宽松判断会把失败当成功——这个坑在测试脚本里踩过。
              if (res && res.ok === true) {
                setLog(['装好了：' + item.name])
                if (onRecheck) await onRecheck()
              } else {
                setErr((res && res.message) || '安装失败，原因不明')
                setLog([])
              }
            } catch (e) {
              setErr(String(e && e.message ? e.message : e))
              setLog([])
            } finally {
              setBusy('')
            }
          }

          async function doDownload(item) {
            if (busy) return
            setBusy('dl-' + item.model)
            setErr('')
            setLog(['开始下载 ' + item.name + '…'])
            try {
              const res = await api('/xiyoungtools/download-models', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ model: item.model })
              })
              if (res && res.ok === true) {
                setLog(['下载完成（' + Math.round((res.bytes || 0) / 1e6) + ' MB）'])
                if (onRecheck) await onRecheck()
              } else {
                setErr((res && res.error) || '下载失败，原因不明')
                setLog([])
              }
            } catch (e) {
              setErr(String(e && e.message ? e.message : e))
              setLog([])
            } finally {
              setBusy('')
            }
          }

          return h('div', { style: S.card },
            h('div', { style: S.cardTitle },
              '环境检查',
              h('span', {
                style: { marginLeft: 8, fontSize: 12, color: missing.length ? C.accent : C.muted }
              }, missing.length ? (missing.length + ' 项待处理') : '全部就绪')
            ),
            h('div', { style: { fontSize: 12, color: C.faint, marginTop: 6, lineHeight: 1.7 } },
              '缺了不影响插件本身，只影响对应功能。'),

            h('div', { style: { marginTop: 12 } },
              items.map((it) => h('div', {
                key: it.key,
                style: {
                  display: 'flex', alignItems: 'flex-start', gap: 10,
                  padding: '10px 0', borderTop: '1px solid ' + C.border
                }
              },
                h('div', {
                  style: {
                    flex: '0 0 auto', width: 7, height: 7, borderRadius: 4, marginTop: 6,
                    background: it.ok ? '#3fb950' : (it.mode === 'auto' ? C.accent : '#d29922')
                  }
                }),
                h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
                  h('div', { style: { fontSize: 13, fontWeight: 550 } },
                    it.name,
                    h('span', {
                      style: {
                        marginLeft: 8, fontSize: 11.5, fontWeight: 400,
                        color: it.ok ? C.faint : C.accent
                      }
                    }, it.ok ? '已就绪' : (it.mode === 'auto' ? '可自动安装' : (it.mode === 'download' ? '可下载' : '需要手动')))
                  ),
                  h('div', { style: { fontSize: 11.5, color: C.muted, marginTop: 3 } },
                    it.ok ? ('用于 ' + it.affects) : ('缺它：' + it.affects)),
                  !it.ok && it.detail ? h('div', {
                    style: { fontSize: 11, color: C.faint, marginTop: 2, fontFamily: C.mono }
                  }, it.detail) : null,
                  !it.ok ? h('div', {
                    style: { fontSize: 11.5, color: C.faint, marginTop: 4 }
                  }, it.how) : null
                ),
                !it.ok && (it.mode === 'auto' || it.mode === 'download') ? h('button', {
                  style: Object.assign({}, S.button, {
                    flex: '0 0 auto',
                    opacity: busy && busy !== it.key && busy !== 'dl-' + it.model ? 0.4 : 1,
                    cursor: busy ? 'not-allowed' : 'pointer'
                  }),
                  disabled: Boolean(busy),
                  onClick: () => (it.mode === 'download' ? doDownload(it) : doInstall(it))
                }, busy === it.key || busy === 'dl-' + it.model
                  ? '处理中…'
                  : (it.mode === 'download' ? '下载' : '帮我装')) : null
              ))
            ),

            log.length ? h('div', {
              style: {
                marginTop: 10, padding: '8px 10px', borderRadius: 8,
                background: C.layer1, fontSize: 11.5, color: C.muted,
                fontFamily: C.mono, lineHeight: 1.7
              }
            }, log.map((l, i) => h('div', { key: i }, l))) : null,

            err ? h('div', {
              style: { marginTop: 10, fontSize: 12, color: '#f85149', lineHeight: 1.7 }
            },
              err,
              h('div', { style: { marginTop: 6 } },
                h('button', {
                  style: S.button,
                  onClick: () => { setErr(''); if (onRecheck) onRecheck() }
                }, '重新检查')
              )
            ) : null,

            h('div', { style: { marginTop: 14 } },
              h('button', {
                style: S.button,
                disabled: Boolean(busy),
                onClick: onRecheck
              }, '重新检查')
            )
          )
        }

        return { EnvCard }
      }
      return module.exports
    })()
    Object.assign(__ctx, __mod_envCard(__ctx))

    // ---- src/client/components/ConfigCard.js ----
    const __mod_configCard = (function () {
      const module = { exports: {} }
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

        function ConfigCard({ health, onChanged }) {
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

          const save = async (patch, okNote) => {
            setBusy(true); setError(''); setNote('')
            try {
              const res = await api('/xiyoungtools/config', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ patch })
              })
              if (!alive.current) return
              setData(Object.assign({}, data, { config: res.config }))
              await load()
              // 换后端或地址后要重新扫
              const changedModel = Object.keys(patch).includes('model')
              if (changedModel) await scanModels()
              if (okNote) setNote(okNote)
              if (onChanged) onChanged()
            } catch (err) {
              if (alive.current) setError(String(err && err.message ? err.message : err))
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

          const slider = (value, min, max, step, onChange, unit) =>
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
              h('input', {
                type: 'range',
                min, max, step,
                value: value === undefined || value === null ? min : value,
                style: { width: 170 },
                disabled: busy,
                onChange: (event) => onChange(Number(event.target.value))
              }),
              h('span', { style: { fontSize: 12, color: C.text, width: 60, fontFamily: C.mono } },
                String(value) + (unit || ''))
            )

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
          const modelOptions = providerNow === 'dsh'
            ? dshModels.map((x) => {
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
                return {
                  value: x.model,
                  // 用 name（DSH 给的显示名）优先，它比 model id 好读
                  label: pm.icon + ' '
                    + (x.name && x.name !== x.model ? x.name : x.model)
                    + (pm.text !== '未检测' ? ' · ' + pm.text : ' · 未检测')
                    + ctxLabel,
                  group: x.provider || '其它'
                }
              })
            : (visionModels.length
                ? visionModels.map((x) => ({
                    value: x.name,
                    label: x.name
                      + (x.size ? ' · ' + (x.size / 1e9).toFixed(1) + 'GB' : '')
                      + (x.vision === true ? ' · 视觉' : '')
                  }))
                : [])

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

              row('后端',
                select(m.provider, [
                  // dsh 放第一个（2026-11-29）。
                  // 列表顺序就是引导：先说「不用装东西」的那档。
                  {
                    value: 'dsh',
                    label: dshLlmOK
                      ? 'DSH 自带的模型（快，消耗 token）'
                      : 'DSH 自带的模型（这台 DSH 没有）'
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
                    ? (dshLlmOK
                        ? '用你 DSH 账号的额度，消耗 token。⚠️ 画面帧、以及 semantic 开启时的转写文本，会发给 DSH 模型服务'
                        : '这台 DSH 没有模型服务，只能选下面两档')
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
                      modelOptions.length
                        ? select(m.dshModel, modelOptions, (val) => save({
                            model: {
                              dshModel: val,
                              dshProvider: (dshModels.find((x) => x.model === val) || {}).provider || m.dshProvider,
                            },
                          }), 280)
                        : h('span', { style: { fontSize: 12, color: C.faint, width: 280 } },
                            dshLlmOK
                              ? '这台 DSH 里还没有可用的模型。先在 DSH 设置里配一个。'
                              : '这台 DSH 没有模型服务，改用 Ollama 或 OpenAI 兼容接口。'),
                      '两者都没单独指定时用这个'
                    ),
                    // 语义分析用（可选）
                    row('语义分析用',
                      select(m.dshTextModel || '', [
                        { value: '', label: '（同上，不单独指定）' },
                        ...modelOptions,
                      ], (val) => save({ model: { dshTextModel: val } }), 280),
                      '只做文字任务，便宜的模型就够'
                    ),
                    // 画面理解用（可选，只列能看图的）
                    row('画面理解用',
                      visionOnlyOptions.length
                        ? select(m.dshVisionModel || '', [
                            { value: '', label: '（同上，不单独指定）' },
                            ...visionOnlyOptions,
                          ], (val) => save({ model: { dshVisionModel: val } }), 280)
                        : h('span', { style: { fontSize: 12, color: C.warn, width: 280 } },
                            '没有能看图的模型'),
                      '只列支持图片的模型'
                        + (visionOnlyOptions.length ? '（' + visionOnlyOptions.length + ' 个）' : '')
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
                              disabled: !probeState.llmAvailable || !m.dshModel,
                              onClick: () => probeOne(m.dshProvider, m.dshModel),
                            }, '检测当前模型'),
                        !probing ? h('button', {
                          style: S.secondarySmall,
                          disabled: !probeState.llmAvailable,
                          onClick: probeAll,
                        }, '检测全部') : null
                      ),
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
                slider(v.maxSheets, 1, 200, 1, (val) => save({ video: { maxSheets: val } }), ' 张'),
                '越多覆盖越细（200 x 4 格 = 800 帧）'
              ),

              // ===== 抽帧密度（0.12.0 新增）=====
              row('抽帧策略',
                select(v.density || 'budget', [
                  { value: 'budget', label: '按预算均匀铺满（默认，快）' },
                  { value: 'max', label: '抽到最密（细，慢很多）' }
                ], (val) => save({ video: { density: val } })),
                'max 会一直抽到「最小间隔」为止，不看张数预算'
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
                slider(v.sceneThreshold ?? 0.3, 0.01, 0.9, 0.01, (val) => save({ video: { sceneThreshold: val } }), ''),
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
                slider(v.maxSheetsHardCap ?? 200, 12, 500, 1, (val) => save({ video: { maxSheetsHardCap: val } }), ' 张'),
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
                slider(ch.pitchJumpSemitone, 2, 24, 1, (val) => save({ changes: { pitchJumpSemitone: val } }), ' 半音'),
                '默认 6，小于它的跳变不算'
              ),

              row('响度变化下限',
                slider(ch.loudnessFloorDb, 3, 40, 1, (val) => save({ changes: { loudnessFloorDb: val } }), ' dB'),
                '低于它的音量变化不算变化点。调小更敏感、误报多'
              ),

              row('响度变化上限',
                slider(ch.loudnessCeilDb, 5, 60, 1, (val) => save({ changes: { loudnessCeilDb: val } }), ' dB'),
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
                select(ch.minGapSec != null ? ch.minGapSec : 0.35, [
                  { value: 0.35, label: '0.35 秒 · 默认' },
                  { value: 1, label: '1 秒' },
                  { value: 3, label: '3 秒' },
                  { value: 5, label: '5 秒 · 只留大的' }
                ], (val) => save({ changes: { minGapSec: Number(val) } })),
                '同类变化挨得比这更近就合成一条'
              ),

              row('换腔判定上限',
                slider(ch.registerMaxSemitone, 4, 30, 1, (val) => save({ changes: { registerMaxSemitone: val } }), ' 半音'),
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
                h('input', {
                  type: 'number', min: 0, max: 20,
                  value: String(sp.diarizeSpeakers || 0),
                  style: Object.assign({}, S.input, { width: 80 }),
                  onChange: (e) => save({ speaker: { diarizeSpeakers: Number(e.target.value) || 0 } })
                }),
                '0 = 自动估计。填了会显著更准（业界实测自动估计只有 50-70% 猜对）'
              ),

              row('人数范围',
                h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
                  h('input', {
                    type: 'number', min: 0, max: 20,
                    value: String(sp.diarizeMinSpeakers || 0),
                    placeholder: 'min',
                    style: Object.assign({}, S.input, { width: 70 }),
                    onChange: (e) => save({ speaker: { diarizeMinSpeakers: Number(e.target.value) || 0 } })
                  }),
                  h('span', { style: { color: C.faint } }, '~'),
                  h('input', {
                    type: 'number', min: 0, max: 20,
                    value: String(sp.diarizeMaxSpeakers || 0),
                    placeholder: 'max',
                    style: Object.assign({}, S.input, { width: 70 }),
                    onChange: (e) => save({ speaker: { diarizeMaxSpeakers: Number(e.target.value) || 0 } })
                  })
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
                h('input', {
                  type: 'text',
                  value: sp.modelPath || '',
                  placeholder: '留空自动查找 models/ 或 datasets/speaker-models/',
                  style: Object.assign({}, S.input, { width: 220 }),
                  onChange: (e) => save({ speaker: { modelPath: e.target.value } })
                }),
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
                slider(a.overlapSec ?? 0.5, 0, 2, 0.1, (val) => save({ audio: { overlapSec: val } }), ' 秒'),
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
                    slider(m.numPredict, 200, 2000, 100, (val) => save({ model: { numPredict: val } }), ' token')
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
                    slider(l.maxLogLines, 100, 2000, 100, (val) => save({ limits: { maxLogLines: val } }), ' 行')
                  ),
                  row('任务保留',
                    slider(l.maxJobs, 10, 200, 10, (val) => save({ limits: { maxJobs: val } }), ' 个')
                  ),
                  row('模型并发',
                    slider(m.maxConcurrency, 1, 8, 1, (val) => save({ model: { maxConcurrency: val } }), ' 路'),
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
      return module.exports
    })()
    Object.assign(__ctx, __mod_configCard(__ctx))

    // ---- src/client/components/LogCard.js ----
    const __mod_logCard = (function () {
      const module = { exports: {} }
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
      return module.exports
    })()
    Object.assign(__ctx, __mod_logCard(__ctx))

    // ---- src/client/pages/ToolboxPage.js ----
    const __mod_toolboxPage = (function () {
      const module = { exports: {} }
      // 页面骨架：报告 / 运行 / 音频 / 配置四个页签。
      module.exports = function createToolboxPage(ctx) {
        const {
          h, React, S, C, api, formatBytes,
          ToolboxIcon, ClipCard, ProsodyCard, SpeakerCompareCard, CacheCard,
          ReportCard, EnvCard, ConfigCard, LogCard
        } = ctx
        const { useState, useEffect, useRef } = React

        function ToolboxPage(props) {
          // 2026-12-11 结构重排（方案 A）：页签按「职能」分，操作与配置彻底分离——
          //   report —— 报告（只读，历史 + 结果）
          //   run    —— 运行（运行日志 + 缓存清理，都是「运维/看」）
          //   audio  —— 音频（截取 / 韵律与转写 / 声纹，纯操作）
          //   config —— 配置（只留纯设置：环境检查 + 各配置项）
          //
          // 之前把音频操作、缓存清理挂在「配置」页里，操作和设置混在一起；
          // 现在按「先做任务 → 再看结果 → 最后改设置」的顺序分页。
          // 「发起分析」入口整个撤掉了，原因见 ReportCard 上方注释。
          const [tab, setTab] = useState('report')
          const [prosodyTarget, setProsodyTarget] = useState(null)
          // 音频页子标签：截取 / 韵律 / 声纹一次挂会太长
          const [audioTab, setAudioTab] = useState('clip')
          // 批量页两种用途：装填评测语料 / 看有几个人
          // 缓存清理的反馈（这个页面唯一的错误/成功展示位）
          const [error, setError] = useState('')
          const [notice, setNotice] = useState('')
          const [cache, setCache] = useState(null)
          const [cleaning, setCleaning] = useState(false)
          const [health, setHealth] = useState(null)
          const [healthError, setHealthError] = useState('')

          const refreshCache = async () => {
            try {
              const res = await api('/xiyoungtools/cache')
              setCache(res.stats || null)
            } catch {
              /* cache info is optional */
            }
          }

          // 环境自检：之前这个页面从不请求 /health，导致 health 恒为 null，
          // 于是底部环境状态条、显存并发建议、模型下拉全都拿不到数据。
          //
          // 2026-11-27：抽成 reloadHealth，因为环境检查卡片装完依赖后要能主动重查。
          const alive = useRef(true)
          const reloadHealth = async () => {
            try {
              const h = await api('/xiyoungtools/health')
              if (alive.current) {
                setHealth(h)
                setHealthError('')
              }
              return h
            } catch (err) {
              if (alive.current) setHealthError(String(err && err.message ? err.message : err))
              return null
            }
          }
          useEffect(() => {
            alive.current = true
            reloadHealth()
            refreshCache()
            return () => { alive.current = false }
          }, [])

          const cleanCache = async (options) => {
            setCleaning(true)
            setError('')
            setNotice('')
            try {
              const res = await api('/xiyoungtools/cache-clean', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(options || {})
              })
              await refreshCache()
              if (res && res.freedBytes !== undefined) {
                setNotice('已释放 ' + formatBytes(res.freedBytes)
                  + (res.removedJobs ? '，删除 ' + res.removedJobs + ' 个任务目录' : ''))
              }
            } catch (err) {
              // 之前这个错误只进了 setError，而 ToolboxPage 从不渲染 error，
              // 于是点「清理」失败时界面完全没有反应。
              setError('清理失败：' + String(err && err.message ? err.message : err))
            } finally {
              setCleaning(false)
            }
          }

          return h('div', { style: S.page },
            h('div', { style: S.inner },
              // 2026-12-09：改成设置页的一节之后，section 标题由设置页自己给（「感知工具箱」），
              // 这里再写一遍大标题是重复的。只留一句说明，把头部压缩掉。
              h('header', { style: S.header },
                h('div', { style: S.brand }, h(ToolboxIcon, { size: 22 })),
                h('div', {},
                  h('p', { style: S.subtitle }, '本地小工具集合 · 默认本机运行，模型服务可选本地或远端')
                ),
                props && props.onBack ? h('button', { style: S.back, onClick: props.onBack }, '返回对话') : null
              ),

              h('div', { style: S.tabs },
                [
                  ['report', '报告'],
                  ['run', '运行'],
                  ['audio', '音频'],
                  ['config', '配置']
                ].map((pair) => h('button', {
                  key: pair[0],
                  style: Object.assign({}, S.tab, tab === pair[0] ? S.tabActive : null),
                  onClick: () => { setTab(pair[0]) }
                }, pair[1]))
              ),

              tab === 'report' ? h(ReportCard, null) : null,

              // 运行：日志 + 缓存清理，都是「运维/看」，不涉及配置
              tab === 'run' ? h('div', {},
                h(LogCard, null),
                h('div', { style: { marginTop: 14 } },
                  h(CacheCard, { stats: cache, onRefresh: refreshCache, onClean: cleanCache, cleaning: cleaning, error: error, notice: notice })
                )
              ) : null,

              // 音频：截取 / 韵律与转写 / 声纹，纯操作，从配置页独立出来。
              // 子标签一次只看一件事。
              tab === 'audio' ? h('div', {},
                h('div', { style: Object.assign({}, S.tabs, { marginBottom: 12 }) },
                  [
                    ['clip', '截取'],
                    ['prosody', '韵律与转写'],
                    ['voice', '声纹'],
                  ].map((pair) => h('button', {
                    key: pair[0],
                    style: Object.assign({}, S.tab, audioTab === pair[0] ? S.tabActive : null),
                    onClick: () => { setAudioTab(pair[0]) }
                  }, pair[1]))
                ),
                audioTab === 'clip' ? h(ClipCard, { onAnalyze: (id) => {
                  setProsodyTarget(id)
                  setAudioTab('prosody')
                } }) : null,
                audioTab === 'prosody' ? h(ProsodyCard, { initialId: prosodyTarget }) : null,
                audioTab === 'voice' ? h(SpeakerCompareCard, null) : null,
              ) : null,

              // 配置：只留纯设置——环境检查在最上面（缺什么一眼看到，能装的直接点），
              // 下面是各配置项。
              tab === 'config' ? h('div', {},
                h(EnvCard, { health: health, onRecheck: reloadHealth }),
                h(ConfigCard, { health: health })
              ) : null,
              h('section', { style: S.more },
                h('div', { style: { fontWeight: 600, color: C.muted, marginBottom: 4 } }, '会话工具（8 个）'),
                h('div', { style: { fontFamily: C.mono, fontSize: 11, lineHeight: 1.9, color: C.faint } },
                  'toolbox_analyze   一站式：视频+音频',
                  h('br'),
                  'media_clip        片段截取',
                  h('br'),
                  'prosody_analyze   韵律+转写+语义',
                  h('br'),
                  'speaker_compare   声纹比对',
                  h('br'),
                  'speaker_diarize   说话人分离（不可靠）',
                  h('br'),
                  'toolbox_job       统一查任务',
                  h('br'),
                  'toolbox_cache_clean  清理缓存',
                  h('br'),
                  'toolbox_doctor    环境体检'
                  // 2026-11-29 semantic-first：砍掉 5 个工具
                  //   video_summary      → 合并进 toolbox_analyze
                  //   prosody_label      → 为训练情绪模型而建
                  //   prosody_batch      → 同上
                  //   speaker_cluster    → 53-75 簇过分割
                  //   toolbox_benchmark  → 评测对象已废

                )
              ),

              // 环境状态：哪一项缺失比"全部正常"更值得看
              health ? h('div', {
                style: { marginTop: 10, fontSize: 10.5, color: C.faint, fontFamily: C.mono, lineHeight: 1.8 }
              },
                'ffmpeg: ' + (health.ffmpegExists ? 'OK' : '缺失')
                + ' · yt-dlp: ' + (health.ytdlpExists ? 'OK' : '缺失')
                + ' · 会话工具可用'
              ) : (healthError ? h('div', { style: S.error }, healthError) : null)
            )
          )
        }

        return { ToolboxPage }
      }
      return module.exports
    })()
    Object.assign(__ctx, __mod_toolboxPage(__ctx))

    // ---- src/client/plugin.js ----
    const __mod_plugin = (function () {
      const module = { exports: {} }
      // 插件入口（原 client.js 的 footer）：只注册 settings.section 槽。
      module.exports = function createPlugin({ PANEL_ID, ToolboxPage }) {
        // 2026-12-09 聚合改造：撤掉左侧快捷位，收进「设置 → 感知工具箱」。
        //
        // 原来这里注册两个槽：
        //   main                —— 一个占满整页的独立面板（可从侧栏进入）
        //   sidebar.panellist   —— 左侧那一格快捷入口（order 60）
        // 用户认为它不值得长期占一个侧栏位：日常根本不会手填路径发起分析，
        // 需要时在对话里让 agent 跑 toolbox_analyze 就行。
        //
        // 现在只注册 settings.section，和 dsh-image-studio 用的是同一套接法：
        //   ctx.slots.inject('settings.section', () => ctx.slots.register({...}))
        // 该槽只需要 slots 注入，不需要 layout —— 所以 inject 里的 layout 一并去掉。
        return {
          name: PANEL_ID,
          inject: ['slots'],
          apply(ctx) {
            ctx.slots.inject('settings.section', () => ctx.slots.register({
              name: 'settings.section',
              id: 'auris-oculi',
              order: 46,
              label: () => '感知工具箱'
            }, ToolboxPage))
          }
        }
      }
      return module.exports
    })()
    return __mod_plugin(__ctx)
  }
})

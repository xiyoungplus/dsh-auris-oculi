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
    // 当前模型后端（ollama / dsh / openai）。ConfigCard 读配置后回传，
    // EnvCard 据此把 Ollama / 本地视觉模型标成可选，而不是一律算「待处理」。
    const [provider, setProvider] = useState('')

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

        h('div', { style: S.tabs, role: 'tablist', 'aria-label': '感知工具箱页签' },
          [
            ['report', '报告'],
            ['run', '运行'],
            ['audio', '音频'],
            ['config', '配置']
          ].map((pair) => h('button', {
            key: pair[0],
            style: Object.assign({}, S.tab, tab === pair[0] ? S.tabActive : null),
            role: 'tab',
            'aria-selected': tab === pair[0],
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
          h('div', { style: Object.assign({}, S.tabs, { marginBottom: 12 }), role: 'tablist', 'aria-label': '音频子页签' },
            [
              ['clip', '截取'],
              ['prosody', '韵律与转写'],
              ['voice', '声纹'],
            ].map((pair) => h('button', {
              key: pair[0],
              style: Object.assign({}, S.tab, audioTab === pair[0] ? S.tabActive : null),
              role: 'tab',
              'aria-selected': audioTab === pair[0],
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
          h(EnvCard, { health: health, healthError: healthError, provider: provider, onRecheck: reloadHealth }),
          h(ConfigCard, { health: health, healthError: healthError, onProvider: setProvider, onRecheck: reloadHealth })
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

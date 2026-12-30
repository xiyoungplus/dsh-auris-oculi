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
  function EnvCard({ health, healthError, provider, onRecheck }) {
    const [busy, setBusy] = useState('')
    const [log, setLog] = useState([])
    const [err, setErr] = useState('')

    const items = []
    // 当前后端不是 Ollama 时，Ollama / 本地视觉模型属于「可选」：
    // 用 DSH 时视频/画面可以改走 OpenAI 兼容端点；用 OpenAI 兼容端点时画面由它处理。
    const optionalBackend = provider === 'dsh' || provider === 'openai'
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
      // 转写 / 后处理 / 声纹：health 早就探测了，环境卡以前漏查。
      // install_deps 支持任意 pip 包名，缺哪个就只装哪个。
      items.push({
        key: 'sherpa', name: '语音转写组件（sherpa-onnx）',
        ok: Boolean(py.sherpa_onnx && py.sherpa_onnx.ok),
        affects: '语音转写（SenseVoice）、pyannote 说话人分离、CAM++ 声纹',
        mode: 'auto',
        packages: ['sherpa-onnx'],
        how: '点按钮安装 sherpa-onnx（约 30 MB）。'
      })
      items.push({
        key: 'zhconv', name: '简繁转换（zhconv）',
        ok: Boolean(py.zhconv && py.zhconv.ok),
        affects: '转写后处理的简体归一（缺它后处理会降级为原文）',
        mode: 'auto',
        packages: ['zhconv'],
        how: '点按钮安装 zhconv（约 100 KB）。'
      })
      const campplusModel = Boolean(health.modelFiles && health.modelFiles.campplus)
      const sherpaOK = Boolean(py.sherpa_onnx && py.sherpa_onnx.ok)
      const campplusReady = campplusModel && sherpaOK
      items.push({
        key: 'speaker', name: '声纹嵌入（Resemblyzer / CAM++）',
        ok: Boolean(health.speakerModelAvailable) || campplusReady,
        affects: '声纹比对、说话人分离（auto 后端有 CAM++ 就用 CAM++，否则 Resemblyzer）',
        mode: 'auto',
        packages: ['resemblyzer'],
        how: '两者都没有时点按钮安装 resemblyzer（会一并装 torch，体积较大）；也可以下载下面的 CAM++ 模型（更准）。'
      })
      items.push({
        key: 'campplus', name: 'CAM++ 声纹模型',
        ok: campplusReady,
        affects: '声纹比对 / 说话人分离的 CAM++ 后端（更准）',
        // 模型在、只缺 sherpa-onnx 时按钮去装包；模型不在时按钮去下模型。
        mode: campplusModel ? 'auto' : 'download',
        packages: campplusModel ? ['sherpa-onnx'] : undefined,
        model: campplusModel ? undefined : 'campplus',
        how: campplusModel
          ? '模型已就位，还缺 sherpa-onnx：点按钮安装。'
          : (sherpaOK
              ? '点下载（约 27 MB，官方源），装到插件 models/ 目录。'
              : '点下载模型（约 27 MB）；还需要在上面装好 sherpa-onnx 才能用。'),
        detail: campplusModel && !sherpaOK ? '缺：sherpa-onnx' : ''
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
        how: '点下载（约 280 MB，ModelScope 源：model.onnx + tokens.json），装到 DSH_HOME/xiyoungtools/models/punct-ct-transformer'
          + (health.dshHome ? '（当前 DSH_HOME = ' + health.dshHome + '）' : '')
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
        optional: optionalBackend,
        affects: '画面分析（toolbox_analyze 的 OCR / 视觉描述）；用 DSH 或 OpenAI 兼容端点时可不装',
        mode: 'manual',
        how: '对 DSH 说「帮我装 Ollama」，装完重启一次 DSH；或在配置页把后端切到 OpenAI 兼容端点。'
      })
      items.push({
        key: 'vision', name: '视觉模型',
        ok: Boolean(health.models && health.models.length),
        optional: optionalBackend,
        affects: '画面分析、画面 OCR（toolbox_analyze）；用 DSH/OpenAI 端点时可不装本地视觉模型',
        mode: 'manual',
        how: '对 DSH 说「帮我拉 qwen3.5:4b 模型」，约 3 GB；或在配置页配置 OpenAI 兼容端点。'
      })
    }

    const missing = items.filter((it) => !it.ok && !it.optional)
    const optionalMissing = items.filter((it) => !it.ok && it.optional)

    // health 还没读到时先给个占位 + 重查按钮（放在最前面，别让长列表把它挤没）。
    if (!health) {
      return h('div', { style: S.card },
        h('div', { style: S.cardTitle }, '环境检查'),
        h('div', { style: { fontSize: 12.5, color: C.muted, marginTop: 8 } },
          healthError ? ('环境检查失败：' + healthError) : '正在读取环境状态…'),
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
          // Host 可能返回 {message}，也可能返回 {error}；两个都显示，别吞掉真实原因。
          setErr((res && (res.message || res.error)) || '安装失败，原因不明')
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
          setErr((res && (res.error || res.message)) || '下载失败，原因不明')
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
        }, missing.length
          ? (missing.length + ' 项待处理')
          : (optionalMissing.length ? ('核心就绪 · ' + optionalMissing.length + ' 项可选') : '全部就绪'))
      ),
      h('div', { style: { fontSize: 12, color: C.faint, marginTop: 6, lineHeight: 1.7 } },
        '缺了不影响插件本身，只影响对应功能。'),
      optionalBackend ? h('div', {
        style: {
          marginTop: 8, padding: '8px 10px', borderRadius: 8,
          background: C.layer1, border: '1px solid ' + C.border,
          fontSize: 11.5, color: C.muted, lineHeight: 1.65
        }
      }, provider === 'dsh'
        ? '当前模型后端是 DSH（只做文字语义分析）。Ollama / 本地视觉模型为可选：要分析视频/画面，请装 Ollama，或在配置页把后端切到 OpenAI 兼容端点。'
        : '当前模型后端是 OpenAI 兼容端点。Ollama / 本地视觉模型为可选；画面分析走你配置的端点。') : null,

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
              background: it.ok
                ? '#3fb950'
                : (it.optional ? C.faint : (it.mode === 'auto' ? C.accent : '#d29922'))
            }
          }),
          h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
            h('div', { style: { fontSize: 13, fontWeight: 550 } },
              it.name,
              h('span', {
                style: {
                  marginLeft: 8, fontSize: 11.5, fontWeight: 400,
                  color: it.ok ? C.faint : (it.optional ? C.faint : C.accent)
                }
              }, it.ok
                ? '已就绪'
                : (it.optional
                    ? '可选'
                    : (it.mode === 'auto' ? '可自动安装' : (it.mode === 'download' ? '可下载' : '需要手动'))))
            ),
            h('div', { style: { fontSize: 11.5, color: C.muted, marginTop: 3 } },
              it.ok
                ? ('用于 ' + it.affects)
                : (it.optional ? ('可选：' + it.affects) : ('缺它：' + it.affects))),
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
        err
      ) : null,

      h('div', { style: { marginTop: 14 } },
        h('button', {
          style: S.button,
          disabled: Boolean(busy),
          // 错误/日志在重查时一起清掉；全卡片只保留这一个「重新检查」按钮。
          onClick: () => { setLog([]); setErr(''); if (onRecheck) onRecheck() }
        }, '重新检查')
      )
    )
  }

  return { EnvCard }
}

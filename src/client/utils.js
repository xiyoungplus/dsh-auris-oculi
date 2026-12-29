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

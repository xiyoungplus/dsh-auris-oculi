// 主机接口的薄封装：非 2xx 时抛出带 jobId / status 的 Error。
module.exports = function createApi() {
  async function api(pathname, options) {
    const response = await fetch(pathname, options)
    const data = await response.json().catch(() => ({}))
    if (!response.ok) {
      // Host 路由有的返回 {error}，有的返回 {message}（如 install-deps）。
      // 两个都看，别把真实原因吞成一句 HTTP 500。
      const error = new Error((data && (data.error || data.message)) || ('HTTP ' + response.status))
      error.jobId = data && data.jobId
      error.status = response.status
      throw error
    }
    return data
  }

  return { api }
}

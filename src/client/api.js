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

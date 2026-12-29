/**
 * src/core/http.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */


const MAX_BODY = 1024 * 1024

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  })
  res.end(body)
}

/** 请求体不合法时抛这个，路由据此回 400 而不是 500。 */
class BadRequestError extends Error {
  constructor(message) {
    super(message)
    this.name = 'BadRequestError'
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new BadRequestError('请求体过大（上限 1MB）'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim()
        resolve(text ? JSON.parse(text) : {})
      } catch {
        reject(new BadRequestError('请求体不是有效 JSON'))
      }
    })
    req.on('error', reject)
  })
}

function originOK(req) {
  const origin = req.headers.origin
  if (!origin) return true
  try {
    const host = new URL(origin).hostname
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1'
  } catch {
    return false
  }
}

function contentTypeOK(req) {
  return String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')
}

export { MAX_BODY, sendJson, BadRequestError, readBody, originOK, contentTypeOK }

/**
 * src/host/routes/health.js
 *
 * HTTP 路由（原 apply() 内注册，路径契约见 src/contracts/routes.js）。
 */
import { ROUTES } from '../../contracts/routes.js'
import { DOWNLOADABLE_MODELS, modelDownloadUrls, modelDownloadFileName, fetchFirstAvailable } from '../../modules/maintenance/download-models.js'
import { resetPythonDepsCache } from '../../core/health.js'
import { DSH_HOME, PROSODY_SCRIPT } from '../../core/paths.js'
import { PYTHON, pythonEnv } from '../../core/runtime.js'
import { contentTypeOK, originOK, readBody, sendJson } from '../../core/http.js'
import { collectHealth } from '../../core/health.js'
import { spawn } from 'node:child_process'
import { createWriteStream, mkdirSync, unlinkSync } from 'node:fs'
import path from 'node:path'

/** 注册本组路由。register(routePath, handler, label) 由装配层注入。 */
export function registerHealthRoutes(register) {
  register(ROUTES.health, async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    sendJson(res, 200, await collectHealth())
  })

  /**
   * 装 Python 依赖（2026-11-27）。
   *
   * 设计依据（都有实测）：
   *   - 装到**全局**解释器，不加 --target：实测往 DSH 的 Python 装包，
   *     0 个已有包被改版本、payloadDigest 不变、DSH 一切正常。
   *     装到插件私有目录会让每个插件各存一份 numpy/scipy（几百 MB 重复）。
   *   - **不锁版本**：实测 numpy 2.3.5 与 2.5.5 在 26-27 个特征上逐位相同。
   *     锁死版本反而和其他插件冲突、丢掉修复。
   *   - 只装缺的。
   *
   * 同步返回（pip 通常 30-90 秒）。前端显示「正在装」再加等待。
   */

  /**
   * 下载模型文件（2026-12-02，环境卡「下载」按钮用）。
   *
   * 和 install-deps 分开：pip 包给包名就行，模型是 163 MB 大文件直链，
   * 要落到特定目录。下载用流式写盘，不把整包塞内存。
   */

  register(ROUTES.downloadModels, async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
    try {
      const body = await readBody(req)
      const modelKey = String(body.model || '')
      const model = DOWNLOADABLE_MODELS[modelKey]
      if (!model) return sendJson(res, 400, { error: '未知模型：' + modelKey })
      const dir = model.to(DSH_HOME)
      mkdirSync(dir, { recursive: true })
      // 2026-12-30（B3）：支持 XIYOUNG_MODEL_MIRROR / XIYOUNG_MODEL_URL_<KEY>
      // 覆盖或镜像，按优先级依次尝试，官方地址兜底。
      const urls = modelDownloadUrls(modelKey, model)
      const picked = await fetchFirstAvailable(urls)
      if (!picked.resp) {
        return sendJson(res, 502, {
          ok: false,
          error: '下载失败（已尝试 ' + urls.length + ' 个源）：' + (picked.error || ''),
        })
      }
      const resp = picked.resp
      const usedUrl = picked.url
      // 用 pathname 取 basename：带 ?token=... 的完整 URL 不会被当成文件名。
      const fileName = modelDownloadFileName(usedUrl, model)
      const outFile = path.join(dir, fileName)
      const out = createWriteStream(outFile)
      let bytes = 0
      if (resp.body && typeof resp.body.getReader === 'function') {
        const reader = resp.body.getReader()
        for (;;) {
          const chunk = await reader.read()
          if (chunk.done) break
          const buf = Buffer.from(chunk.value)
          bytes += buf.length
          if (!out.write(buf)) await new Promise((r) => out.once('drain', r))
        }
      } else if (resp.body && typeof resp.body.pipe === 'function') {
        await new Promise((resolve, reject) => {
          resp.body.on('data', (c) => { bytes += c.length })
          resp.body.pipe(out)
          resp.body.on('error', reject)
          out.on('finish', resolve)
        })
      } else {
        const arr = new Uint8Array(await resp.arrayBuffer())
        bytes = arr.length
        out.end(Buffer.from(arr))
        await new Promise((r) => out.once('finish', r))
      }
      out.end()

      // tar 包解压（用 python 的 tarfile，Windows 上对 bz2 也稳）
      if (model.after === 'tar' && (fileName.endsWith('.tar.bz2') || fileName.endsWith('.tar.gz'))) {
        const pyScript = 'import tarfile,sys\nwith tarfile.open(sys.argv[1],"r:*") as t: t.extractall(sys.argv[2])'
        const p = spawn(PYTHON, ['-c', pyScript, outFile, dir], { windowsHide: true, env: pythonEnv() })
        await new Promise((r) => p.on('close', r))
        try { unlinkSync(outFile) } catch { /* 删不掉就留着 */ }
      }

      sendJson(res, 200, { ok: true, model: modelKey, bytes, dir, url: usedUrl })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String(error && error.message ? error.message : error) })
    }
  })

  register(ROUTES.installDeps, async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
    try {
      const body = await readBody(req)
      const want = Array.isArray(body.packages) ? body.packages.map(String) : null
      const script = PROSODY_SCRIPT
      // 交给 python 侧做，因为「缺什么」的判断逻辑在那边，避免两套漂移
      const args = ['--install-deps']
      if (want && want.length) {
        args.push('--packages', want.join(','))
      }
      const result = await new Promise((resolve) => {
        const child = spawn(PYTHON, [script].concat(args), {
          windowsHide: true,
          env: pythonEnv(),
        })
        let out = ''
        let err = ''
        child.stdout.on('data', (d) => { out += String(d) })
        child.stderr.on('data', (d) => { err += String(d) })
        child.on('close', (code) => resolve({ code, out, err }))
        child.on('error', (e) => resolve({ code: -1, out, err: String(e && e.message) }))
      })
      // 装完清缓存，让下次 health 重新探测
      resetPythonDepsCache()
      const ok = result.code === 0
      sendJson(res, ok ? 200 : 500, {
        ok,
        installed: ok,
        message: ok ? (result.out.trim() || '装好了').slice(-400) : (result.err || result.out || '').slice(-600),
      })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String(error && error.message ? error.message : error) })
    }
  })
}

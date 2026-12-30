/**
 * src/host/routes/health.js
 *
 * HTTP 路由（原 apply() 内注册，路径契约见 src/contracts/routes.js）。
 */
import { ROUTES } from '../../contracts/routes.js'
import { DOWNLOADABLE_MODELS, modelDownloadUrls, resolveModelPlan } from '../../modules/maintenance/download-models.js'
import { resetPythonDepsCache } from '../../core/health.js'
import { DSH_HOME, PROSODY_SCRIPT } from '../../core/paths.js'
import { PYTHON, pythonEnv } from '../../core/runtime.js'
import { contentTypeOK, originOK, readBody, sendJson } from '../../core/http.js'
import { collectHealth } from '../../core/health.js'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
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
   * 下载模型文件（2026-12-02；2026-12-30 改为多文件 + 校验 + 换源）。
   *
   * 和 install-deps 分开：pip 包给包名就行，模型是 239/294 MB 大文件，
   * 要落到特定目录。逐文件流式写临时文件（边下边算 sha256 / 字节数），
   * 校验通过后原子 rename；某个文件失败会按候选源依次重试，
   * SenseVoice 的两个 ModelScope 文件都失败时回退官方 tar 解包。
   * 大文件不整包读入内存；下载期间有 60 秒无数据超时，客户端断开即取消。
   */
  register(ROUTES.downloadModels, async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    if (!originOK(req)) return sendJson(res, 403, { error: 'origin not allowed' })
    if (!contentTypeOK(req)) return sendJson(res, 415, { error: 'content-type must be application/json' })
    let controller = null
    const onClose = () => {
      if (controller && !res.writableEnded) controller.abort(new Error('客户端已断开'))
    }
    try {
      const body = await readBody(req)
      const modelKey = String(body.model || '')
      const model = DOWNLOADABLE_MODELS[modelKey]
      if (!model) return sendJson(res, 400, { error: '未知模型：' + modelKey })
      // bundle 条目（pyannote = pyannoteSeg + eres2net）拆成组件逐个下。
      const keys = Array.isArray(model.bundle) ? model.bundle : [modelKey]
      controller = new AbortController()
      if (typeof res.on === 'function') res.on('close', onClose)
      const results = []
      for (const key of keys) {
        const item = DOWNLOADABLE_MODELS[key]
        if (!item) {
          results.push({
            key, ok: false, dir: null, files: [], usedUrls: [], bytes: 0,
            errors: [{ name: key, tried: [], error: '未定义的模型：' + key }],
          })
          continue
        }
        const r = await materializeModel(key, item, { signal: controller.signal })
        results.push(Object.assign({ key }, r))
      }
      const files = results.flatMap((r) => r.files.map((f) => Object.assign({ model: r.key }, f)))
      const usedUrls = results.flatMap((r) => r.usedUrls)
      const errors = results.flatMap((r) => r.errors.map((e) => Object.assign({ model: r.key }, e)))
      const bytes = results.reduce((sum, r) => sum + (r.bytes || 0), 0)
      if (!results.every((r) => r.ok)) {
        return sendJson(res, 502, {
          ok: false,
          model: modelKey,
          bytes,
          dir: results[0] ? results[0].dir : null,
          files,
          usedUrls,
          errors,
          error: '下载失败（' + errors.length + ' 个文件/整包未完成）：' + summarizeModelErrors(errors),
        })
      }
      sendJson(res, 200, {
        ok: true,
        model: modelKey,
        bytes,
        dir: results[0] ? results[0].dir : null,
        // 兼容旧字段：最后一次成功使用的地址
        url: usedUrls[usedUrls.length - 1] || null,
        usedUrls,
        files,
      })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String(error && error.message ? error.message : error) })
    } finally {
      if (typeof res.off === 'function') res.off('close', onClose)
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
      const message = ok ? (result.out.trim() || '装好了').slice(-400) : (result.err || result.out || '').slice(-600)
      const payload = {
        ok,
        installed: ok,
        message,
      }
      // 失败时同时给 error：前端 api.js 统一读 error 字段展示原因。
      if (!ok) payload.error = message || '安装依赖失败'
      sendJson(res, ok ? 200 : 500, payload)
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String(error && error.message ? error.message : error) })
    }
  })
}

/* ------------------------------------------------------------------------- *
 * 模型下载实现（2026-12-30：多文件 / 校验 / 换源 / 原子落盘）
 *
 * 单独导出是为了测试能注入假 fetch + 临时目录，不用真的下载 239/294 MB。
 * ------------------------------------------------------------------------- */

/** 流式计算文件 sha256，不把整包读进内存。 */
async function hashFile(filePath) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk)
  return hash.digest('hex')
}

/** 校验一个已存在的文件；spec.size / spec.sha256 有值才校验。 */
async function verifyModelFile(filePath, spec) {
  if (!existsSync(filePath)) return { ok: false, reason: '文件不存在' }
  const st = statSync(filePath)
  if (!st.isFile()) return { ok: false, reason: '不是普通文件' }
  if (spec && Number.isFinite(spec.size) && spec.size > 0 && st.size !== spec.size) {
    return { ok: false, reason: '大小不符（' + st.size + ' ≠ ' + spec.size + '）' }
  }
  if (st.size === 0) return { ok: false, reason: '空文件' }
  if (spec && spec.sha256) {
    const got = await hashFile(filePath)
    if (got.toLowerCase() !== String(spec.sha256).toLowerCase()) {
      return { ok: false, reason: 'sha256 不符' }
    }
  }
  return { ok: true, bytes: st.size }
}

function _removeQuietly(filePath) {
  try { unlinkSync(filePath) } catch { /* 删不掉就算了 */ }
}

function _tempPath(dest) {
  return dest + '.' + process.pid + '.' + Date.now() + '.' + Math.random().toString(16).slice(2) + '.part'
}

/**
 * 流式下载单个 URL 到 dest，边下边算 sha256 / 字节数。
 * 失败（HTTP 非 2xx、大小/哈希不符、超时、取消）会删掉半成品并抛错。
 */
async function downloadToFile(url, dest, spec, opts = {}) {
  const doFetch = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : fetch
  const controller = new AbortController()
  const idleMs = Number.isFinite(opts.idleTimeoutMs) && opts.idleTimeoutMs > 0 ? opts.idleTimeoutMs : 60000
  let timer = null
  const bump = () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(
      () => controller.abort(new Error('下载超时（' + Math.round(idleMs / 1000) + ' 秒无数据）')),
      idleMs,
    )
    if (timer && typeof timer.unref === 'function') timer.unref()
  }
  const onOuterAbort = () => controller.abort(new Error('下载已取消'))
  const outer = opts.signal
  if (outer) {
    if (outer.aborted) controller.abort(new Error('下载已取消'))
    else outer.addEventListener('abort', onOuterAbort, { once: true })
  }
  bump()
  const hash = spec && spec.sha256 ? createHash('sha256') : null
  let bytes = 0
  try {
    const resp = await doFetch(url, { redirect: 'follow', signal: controller.signal })
    if (!resp || !resp.ok) {
      throw new Error('HTTP ' + (resp && resp.status != null ? resp.status : '?'))
    }
    const body = resp.body
    if (!body) throw new Error('响应没有 body')
    let src
    if (typeof body.getReader === 'function') src = Readable.fromWeb(body)
    else if (typeof body.pipe === 'function') src = body
    else throw new Error('不支持的响应 body 类型')
    bump()
    const meter = new Transform({
      transform(chunk, _encoding, callback) {
        try {
          bytes += chunk.length
          if (hash) hash.update(chunk)
          if (spec && Number.isFinite(spec.size) && spec.size > 0 && bytes > spec.size) {
            callback(new Error('文件大小超过预期（已收到 ' + bytes + '，预期 ' + spec.size + '）'))
            return
          }
          if (spec && Number.isFinite(spec.maxBytes) && spec.maxBytes > 0 && bytes > spec.maxBytes) {
            callback(new Error('文件大小超过上限（已收到 ' + bytes + '，上限 ' + spec.maxBytes + '）'))
            return
          }
          bump()
          callback(null, chunk)
        } catch (error) {
          callback(error)
        }
      },
    })
    await pipeline(src, meter, createWriteStream(dest), { signal: controller.signal })
    if (bytes === 0) throw new Error('下载到 0 字节')
    if (spec && Number.isFinite(spec.size) && spec.size > 0 && bytes !== spec.size) {
      throw new Error('文件大小不符（收到 ' + bytes + '，预期 ' + spec.size + '）')
    }
    let digest = null
    if (hash) {
      digest = hash.digest('hex')
      if (digest !== String(spec.sha256).toLowerCase()) {
        throw new Error(
          'sha256 不符（收到 ' + digest.slice(0, 12) + '…，预期 ' + String(spec.sha256).slice(0, 12) + '…）',
        )
      }
    }
    return { bytes, sha256: digest }
  } catch (error) {
    _removeQuietly(dest)
    throw error
  } finally {
    if (timer) clearTimeout(timer)
    if (outer) outer.removeEventListener('abort', onOuterAbort)
  }
}

/**
 * 依次尝试候选 URL；每个源单独校验 size/sha256，失败就删临时文件换下一个源。
 * 返回 { ok, url, bytes, tried:[{url,error}] }。
 */
async function downloadFileWithFallback(urls, dest, spec, opts = {}) {
  const tried = []
  for (const url of Array.isArray(urls) ? urls : []) {
    if (opts.signal && opts.signal.aborted) {
      tried.push({ url, error: '下载已取消' })
      break
    }
    try {
      const result = await downloadToFile(url, dest, spec, opts)
      return { ok: true, url, bytes: result.bytes, tried }
    } catch (error) {
      const message = String(error && error.message ? error.message : error)
      tried.push({ url, error: message })
    }
  }
  return { ok: false, url: null, bytes: 0, tried }
}

/**
 * 整包 tar 的大小上限：优先用精确 size，否则按 sizeMB 估算，留 2 倍余量。
 * SenseVoice 官方 tar 标称 163 MB → 上限约 326 MB，避免被替换成超大文件写满盘。
 */
function archiveSizeLimit(archive) {
  if (archive && Number.isFinite(archive.size) && archive.size > 0) {
    return Math.round(archive.size * 2)
  }
  if (archive && Number.isFinite(archive.sizeMB) && archive.sizeMB > 0) {
    return Math.round(archive.sizeMB * 1024 * 1024 * 2)
  }
  return 1024 * 1024 * 1024
}

/**
 * 用 python tarfile 解包（Windows 上 bz2 也稳），解包失败带 stderr 尾部。
 *
 * 2026-12-30 安全加固：不再无校验 extractall。
 *   - 成员路径不能是绝对路径、不能含 `..`、不能带盘符，且必须落在目标目录内；
 *   - 只接受普通文件与目录，符号链接/硬链接/设备文件一律拒绝；
 *   - 解包总大小有上限（防止压缩包炸弹/无限写盘）。
 * 逐文件写入（而不是 extractall）同时避开 Python 版本对 filter 参数的差异。
 */
function extractTarArchive(archivePath, dir, archive, pythonPath) {
  return new Promise((resolve, reject) => {
    const pyScript = [
      'import os, sys, tarfile, shutil',
      'archive, dest, limit = sys.argv[1], os.path.realpath(sys.argv[2]), int(sys.argv[3])',
      'os.makedirs(dest, exist_ok=True)',
      'with tarfile.open(archive, "r:*") as t:',
      '    members = t.getmembers()',
      '    total = 0',
      '    targets = []',
      '    for m in members:',
      '        raw = m.name.replace("\\\\", "/")',
      '        parts = [p for p in raw.split("/") if p not in ("", ".")]',
      '        if raw.startswith("/") or (parts and ":" in parts[0]) or any(p == ".." for p in parts):',
      '            raise SystemExit("不安全的 tar 成员路径：" + m.name)',
      '        target = os.path.realpath(os.path.join(dest, *parts)) if parts else dest',
      '        if target != dest and os.path.commonpath([dest, target]) != dest:',
      '            raise SystemExit("tar 成员路径逃逸目标目录：" + m.name)',
      '        if not (m.isfile() or m.isdir()):',
      '            raise SystemExit("tar 含不支持的成员类型：" + m.name)',
      '        if m.isfile():',
      '            total += m.size',
      '            if total > limit:',
      '                raise SystemExit("tar 解包总大小超过上限：" + str(total) + " > " + str(limit))',
      '        targets.append((m, target))',
      '    for m, target in targets:',
      '        if m.isdir():',
      '            os.makedirs(target, exist_ok=True)',
      '            continue',
      '        os.makedirs(os.path.dirname(target), exist_ok=True)',
      '        src = t.extractfile(m)',
      '        if src is None:',
      '            raise SystemExit("无法读取 tar 成员：" + m.name)',
      '        with open(target, "wb") as out:',
      '            shutil.copyfileobj(src, out)',
    ].join('\n')
    // 解压后的总量允许比压缩包上限再大一些（SenseVoice 239MB 模型 / 163MB 包），
    // 但仍是有界值，防止压缩包炸弹。
    const extractLimit = archiveSizeLimit(archive) * 2
    const child = spawn(pythonPath || PYTHON, ['-c', pyScript, archivePath, dir, String(extractLimit)], { windowsHide: true, env: pythonEnv() })
    let err = ''
    child.stderr.on('data', (d) => { err += String(d) })
    child.on('error', (error) => reject(error))
    child.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error('tar 解包失败（exit ' + code + '）' + (err ? '：' + err.slice(-300) : '')))
    })
  })
}

/**
 * 在解包目录里递归查找指定文件名（官方 tar 常带顶层目录）。
 * 广度优先、按名称排序，结果确定；跳过符号链接，限制深度与遍历量。
 */
function findExtractedFile(rootDir, wantedName) {
  const wanted = path.basename(String(wantedName || '').replace(/\\/g, '/'))
  if (!wanted) return null
  const queue = [{ dir: rootDir, depth: 0 }]
  let visited = 0
  while (queue.length && visited < 5000) {
    visited += 1
    const { dir: cur, depth } = queue.shift()
    let entries = []
    try {
      entries = readdirSync(cur, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      if (entry.isFile() && entry.name === wanted) return path.join(cur, entry.name)
    }
    if (depth >= 8) continue
    for (const entry of entries) {
      if (entry.isDirectory()) queue.push({ dir: path.join(cur, entry.name), depth: depth + 1 })
    }
  }
  return null
}

/**
 * 把一个模型（或其 bundle 里的一个组件）下载到位：
 *   1. 逐文件：已存在且通过校验就跳过；否则按候选源下载到临时文件 → 校验 → 原子 rename；
 *   2. 任一主文件失败（或 XIYOUNG_MODEL_URL_<KEY> 指定整包）且模型有 archive
 *      （SenseVoice 官方 tar）→ 下载整包 → 校验 → 解包。
 * 返回 { ok, dir, files, usedUrls, bytes, errors }；errors 里每个文件带 tried 摘要。
 */
async function materializeModel(key, model, opts = {}) {
  const dir = opts.dir || model.to(DSH_HOME)
  mkdirSync(dir, { recursive: true })
  const plan = resolveModelPlan(key, model)
  const fetchImpl = opts.fetchImpl
  const signal = opts.signal
  const idleTimeoutMs = opts.idleTimeoutMs
  const outFiles = []
  const usedUrls = []
  const errors = []
  let ok = true

  if (!plan.files.length && !plan.archive) {
    return {
      ok: false, dir, files: [], usedUrls: [], bytes: 0,
      errors: [{ name: key, tried: [], error: '没有可下载的文件' }],
    }
  }

  for (const spec of plan.files) {
    const dest = path.join(dir, spec.name)
    const existing = await verifyModelFile(dest, spec)
    if (existing.ok) {
      outFiles.push({ name: spec.name, bytes: existing.bytes, url: null, reused: true })
      continue
    }
    const candidates = modelDownloadUrls(key, model, spec)
    const tmp = _tempPath(dest)
    const result = await downloadFileWithFallback(candidates, tmp, spec, { fetchImpl, signal, idleTimeoutMs })
    if (result.ok) {
      renameSync(tmp, dest)
      outFiles.push({ name: spec.name, bytes: result.bytes, url: result.url })
      usedUrls.push(result.url)
    } else {
      errors.push({ name: spec.name, tried: result.tried })
      ok = false
      break
    }
  }

  if (plan.archive && (!ok || plan.files.length === 0)) {
    const archive = plan.archive
    const archiveDest = path.join(dir, archive.name)
    const tmp = _tempPath(archiveDest)
    const candidates = modelDownloadUrls(key, model, archive)
    // 整包下载同样受大小上限约束（SenseVoice 163MB → 约 326MB）。
    const archiveSpec = Object.assign({}, archive, { maxBytes: archiveSizeLimit(archive) })
    const result = await downloadFileWithFallback(candidates, tmp, archiveSpec, { fetchImpl, signal, idleTimeoutMs })
    if (!result.ok) {
      errors.push({ name: archive.name, tried: result.tried })
    } else {
      const extract = typeof opts.extractArchive === 'function' ? opts.extractArchive : extractTarArchive
      const moves = Array.isArray(archive.moves) ? archive.moves : []
      const archiveFiles = plan.files.length ? plan.files : (Array.isArray(model.files) ? model.files : [])
      // 一律先解到临时目录，只把需要的文件搬进目标目录：
      //   - 带 moves 的整包（pyannoteSeg）：按 moves 改名搬出，不把 int8/脚本留在 models/；
      //   - 不带 moves 的整包（SenseVoice 官方 tar）：按文件名递归查找并搬平
      //     （官方 tar 可能带顶层目录，直接按根目录找会缺文件）。
      const workDir = mkdtempSync(path.join(dir, '.extract-'))
      try {
        await extract(tmp, workDir, archive)
        _removeQuietly(tmp)
        if (moves.length) {
          for (const move of moves) {
            if (!move || !move.from || !move.to) continue
            let fromPath = path.join(workDir, move.from)
            if (!existsSync(fromPath)) {
              const found = findExtractedFile(workDir, move.from)
              if (found) fromPath = found
            }
            if (!existsSync(fromPath)) continue
            const toPath = path.join(dir, move.to)
            mkdirSync(path.dirname(toPath), { recursive: true })
            try { rmSync(toPath, { force: true }) } catch { /* 覆盖前清理失败就交给 rename 报错 */ }
            renameSync(fromPath, toPath)
          }
        } else {
          for (const spec of archiveFiles) {
            if (!spec || !spec.name) continue
            const dest = path.join(dir, spec.name)
            const found = findExtractedFile(workDir, spec.name)
            if (!found) continue
            mkdirSync(path.dirname(dest), { recursive: true })
            try { rmSync(dest, { force: true }) } catch { /* 覆盖前清理失败就交给 rename 报错 */ }
            renameSync(found, dest)
          }
        }
        // 整包解出来的是 plan.files 里的文件；覆盖模式（plan.files 为空）时
        // 用模型定义里的文件清单核对。
        outFiles.length = 0
        errors.length = 0
        for (const spec of archiveFiles) {
          const p = path.join(dir, spec.name)
          const st = existsSync(p) ? statSync(p) : null
          if (!st || !st.isFile() || st.size === 0) {
            throw new Error('解包后缺少文件：' + spec.name)
          }
          outFiles.push({ name: spec.name, bytes: st.size, url: result.url, fromArchive: true })
        }
        usedUrls.push(result.url)
        ok = true
      } catch (error) {
        _removeQuietly(tmp)
        errors.push({
          name: archive.name,
          tried: result.tried,
          error: '解包失败：' + String(error && error.message ? error.message : error),
        })
      } finally {
        try { rmSync(workDir, { recursive: true, force: true }) } catch { /* 清不掉就算了 */ }
      }
    }
  }

  const bytes = outFiles.reduce((sum, f) => sum + (f.bytes || 0), 0)
  return { ok, dir, files: outFiles, usedUrls, bytes, errors }
}

/** 把 materializeModel 的 errors 拼成人能读的摘要（含每个文件试过的源）。 */
function summarizeModelErrors(errors) {
  return (Array.isArray(errors) ? errors : []).map((item) => {
    const name = item && item.name ? item.name : '文件'
    const tried = Array.isArray(item && item.tried) ? item.tried : []
    const detail = tried.length
      ? tried.map((t) => (t && t.error ? t.error : '失败') + ' → ' + (t && t.url ? t.url : '?')).join('；')
      : '没有候选源'
    return name + (item && item.error ? '（' + item.error + '）' : '') + '：已尝试 ' + tried.length + ' 个源：' + detail
  }).join(' | ')
}

export { materializeModel, downloadToFile, downloadFileWithFallback, verifyModelFile, summarizeModelErrors, extractTarArchive, archiveSizeLimit }

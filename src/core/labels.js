/**
 * src/core/labels.js
 *
 * 由 index.js 拆分而来；声明保持原样，仅移动位置。
 */
import { BadRequestError } from './http.js'
import { LABELS_FILE, LABEL_ROOT } from './paths.js'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'


/**
 * 声音笔记（原「语气标注」）。
 *
 * 定位变了，数据不变：
 *
 * 以前这里是为了"攒语气标注 → 训练/对照出「抖」对应什么情绪"。那条路已经
 * 被实测否掉了（qwen3.5:4b 情绪分类 13.9% < 随机 16.7%，置换检验 A=B=C 100%
 * 相同）——不是特征问题，是模型没有韵律→语义的映射能力。所以继续逼用户
 * 选一个预设标签，是在为一个已证伪的目标收集数据。
 *
 * 但用户真正在做的事是有价值的：他记的是
 *   「男声哭腔 7.76 秒里断了 9 次，平均 0.86 秒一次」
 *   「雨声：停顿 0 段，响度标准差 2.01 dB」
 *   「冷得发抖：自相关 6.94 Hz」
 * 那是**对声音本身的观察**，只是当时被包装成了"训练标签"。
 *
 * 所以：
 *   - label 保留（兼容那 1212 条旧数据，也是快速分类的入口）
 *   - note 升为主角（自由文本，不限制必须从预设里选）
 *   - 旧记录的每个字段原样保留，读取时不做任何迁移或改写
 */
function readLabels() {
  // 只有「文件不存在」才等于「还没有笔记」。
  //
  // 这里原来是个 catch-all 返回 []，代价是一次损坏就会静默抹掉全部历史：
  // addLabel 拿到 [] → push 一条 → 覆盖写回，1212 条笔记没了，而且没有任何报错。
  // 所以现在只把 ENOENT 当作空列表，解析失败 / 读不动 / 顶层不是数组一律抛出。
  let raw
  let data
  try {
    raw = readFileSync(LABELS_FILE, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return []
    throw labelsUnreadable('读不出 labels.json：' + (error && error.message ? error.message : error))
  }
  // M13（2026-12-30 审查）：Windows 记事本/PowerShell 写出的 UTF-8 常带 BOM
  // （\uFEFF），JSON.parse 不认它；只去掉行首 BOM，坏 JSON 仍然照旧拒绝。
  raw = raw.replace(/^\uFEFF/, '')
  try {
    data = JSON.parse(raw)
  } catch (error) {
    throw labelsUnreadable(
      'labels.json 不是合法 JSON，可能已经损坏：' + (error && error.message ? error.message : error)
    )
  }
  if (!Array.isArray(data)) {
    throw labelsUnreadable('labels.json 的顶层不是数组（读到 ' + (data === null ? 'null' : typeof data) + '）')
  }
  return data
}

/**
 * labels.json 不可用时抛的错误。
 *
 * 用 BadRequestError（→ 400）而不是裸 Error（→ 500）：两者的 message 路由都会回给用户，
 * 但 400 说的是「请求没能处理，你的数据没动」，500 说的是「服务内部崩了」。
 * 这里是前者——没有任何内部状态被写坏，只是拒绝对一个读不动的文件做写操作。
 * 区分开来，页面和调用方才能据此提示「先修文件」而不是「重启插件」。
 */
function labelsUnreadable(detail) {
  return new BadRequestError(
    detail + '。文件：' + LABELS_FILE +
    '。为免覆盖丢失历史，本次不做任何写入；请先备份并手工修好该文件（或挪走它），再重试。'
  )
}

function writeLabels(list) {
  mkdirSync(LABEL_ROOT, { recursive: true })
  // 写之前先留一份，笔记是不可再生数据。
  // 以前这里 catch 后注释「备份失败不该阻止写入」——但读不出原文件正是最该阻止写入的时候：
  // 那种情况下的「备份」是空的，紧接着的覆盖写就把原件抹了。所以现在读不出就抛，不写。
  if (existsSync(LABELS_FILE)) {
    let previous
    try {
      previous = readFileSync(LABELS_FILE)
    } catch (error) {
      throw labelsUnreadable(
        '读不出将要覆盖的 labels.json，拒绝写入：' + (error && error.message ? error.message : error)
      )
    }
    try {
      writeFileSync(labelsBackupPath(), previous)
    } catch {
      /* 备份写不进去不该阻止写入——原文件这时是读得动的，至少还在 */
    }
  }
  writeFileSync(LABELS_FILE, JSON.stringify(list, null, 2), 'utf8')
}

/** 备份文件的路径。读不动它的时候也照样能算出来，用来指路。 */
function labelsBackupPath() {
  return LABELS_FILE.replace(/\.json$/, '') + '.bak.json'
}

function addLabel(entry) {
  const list = readLabels()
  // 标签是给人看的一两个词，5000 字一定是哪里传错了
  if (entry.label && String(entry.label).length > 64) {
    throw new BadRequestError('标签太长（上限 64 字），当前 ' + String(entry.label).length + ' 字')
  }
  const note = entry.note === undefined || entry.note === null ? '' : String(entry.note)
  if (note.length > 4000) {
    throw new BadRequestError('笔记太长（上限 4000 字），当前 ' + note.length + ' 字')
  }
  const record = {
    id: 'lb_' + Date.now().toString(36) + '_' + randomUUID().slice(0, 6),
    createdAt: Date.now(),
    dataset: entry.dataset || 'tone',
    ...entry
  }
  if (!record.dataset) record.dataset = 'tone'
  if (!record.label && note) {
    // 允许"只有笔记没有标签"——这才是主要用法
    record.label = ''
  }
  if (!record.label && !note) {
    throw new BadRequestError('至少要有标签或笔记之一')
  }
  list.push(record)
  writeLabels(list)
  return record
}

/** 按数据集过滤；不传就是全部。 */
function filterByDataset(list, dataset) {
  if (!dataset || dataset === 'all') return list
  return list.filter((item) => String(item.dataset || 'tone') === dataset)
}

/** 各数据集的条数。 */
function datasetTally(list) {
  const out = {}
  for (const item of list) {
    const key = String(item.dataset || 'tone')
    out[key] = (out[key] || 0) + 1
  }
  return out
}

/**
 * 把一条笔记按"有没有笔记正文"分类。
 *
 * 旧数据的 note 字段有些是说明性短句（"CASIA 语料，目录名即情绪标签"），
 * 那些不是用户自己的观察。判断依据：带 features 且 dataset=caisa/batch 的是语料，
 * 其余才算自己的笔记。
 */
function isOwnNote(record) {
  const ds = String(record.dataset || '')
  if (ds === 'caisa') return false
  if (record.features && ds && ds !== 'tone') return false
  return Boolean(String(record.note || '').trim() || String(record.label || '').trim())
}

export { readLabels, labelsUnreadable, writeLabels, labelsBackupPath, addLabel, filterByDataset, datasetTally, isOwnNote }

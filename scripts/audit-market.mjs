#!/usr/bin/env node
// 2026-12-19 dsh-plugin.org 提交要求的离线门槛。只核读已准备发布的包，不发布或修改远程。
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (name) => readFileSync(path.join(ROOT, name), 'utf8')
const pkg = JSON.parse(read('package.json'))
const index = read('index.js') + '\n' + read('src/host/index.js')
const readme = read('README.md')
const patch = read('cordis.patch.yml')
const declaration = '本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。'
const install = `dsh plugin --profile web add ${pkg.name}`
const checks = [
  ['入口与身份与发布包一致', pkg.main === 'index.js' && index.includes('export function apply(ctx)') && patch.includes(pkg.name) && pkg.name === 'dsh-auris-oculi'],
  ['中文 README 含提交页要求的收录声明和站点链接', readme.includes(declaration) && read('README.en.md').includes(declaration)],
  ['README 安装命令可复制（web profile + npm 已发布包）', readme.includes('```bash\n' + install + '\n```')],
  ['许可证字段与提交说明匹配、README 没有待填安装占位', pkg.license === 'GPL-3.0-or-later' && !readme.includes('<包名>')],
  ['发布版本存在 CHANGELOG 章节', new RegExp('^## ' + pkg.version.replaceAll('.', '\\.') + '\\s*$', 'm').test(read('CHANGELOG.md'))],
  ['许可证在发布清单内', pkg.files.includes('LICENSE') && read('LICENSE').includes('GNU GENERAL PUBLIC LICENSE') && read('LICENSE').includes('Version 3, 29 June 2007')],
]
let failures = 0
for (const [label, ok] of checks) {
  console.log((ok ? '  ✓ ' : '  ✗ ') + label)
  if (!ok) failures++
}
// 读 npm 的 actual dry-run 清单；控制台输出可能是中文，只解析 JSON 段。
const npmEntry = execSync('npm pack --dry-run --json', { cwd: ROOT, encoding: 'utf8', env: { ...process.env, npm_config_loglevel: 'silent' } })
const packed = JSON.parse(npmEntry.slice(npmEntry.indexOf('['), npmEntry.lastIndexOf(']') + 1))
if (packed.length !== 1 || packed[0].version !== pkg.version) throw Error('npm dry-run 的清单不是当前一版，请先修正发布元信息')
const paths = new Set(packed[0].files.map((entry) => entry.path))
for (const name of ['package.json', 'README.md', 'README.en.md', 'CHANGELOG.md', 'LICENSE', 'index.js', 'client.js', 'cordis.patch.yml', 'src/host/index.js', 'src/client/plugin.js', 'lib/prosody.py', 'lib/auris/cli.py', 'scripts/test_postprocess.py']) {
  const ok = paths.has(name)
  console.log((ok ? '  ✓ ' : '  ✗ ') + '将进入 npm 发布包：' + name)
  if (!ok) failures++
}
if (pkg.files.includes('models')) {
  console.log('  ✗ 模型不能作为发布包数据携带，应随安装准备'); failures++
}
console.log(failures ? `不通过：${failures} 项` : `通过：${checks.length} 项门槛，${paths.size} 个待发布文件`)
process.exit(failures ? 1 : 0)

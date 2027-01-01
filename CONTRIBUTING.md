# 参与开发

这个插件是给 agent 装「耳朵和眼睛」的：让它能听音频、看视频，
并且把听到看到的东西变成**可验证的数字**。

最需要的帮助不是加功能，是**找问题**——尤其是下面「已知问题」之外的那些。

---

## 最快的参与方式：报一个问题

不需要会写代码。用得上这个插件就够。

开 issue 时**最好带上这几样**：

1. **你做了什么**（哪个工具、什么参数）
2. **你期望什么**
3. **实际发生了什么**（贴回执，或截图）
4. **环境**：操作系统、`ffmpeg -version` 第一行、Python 版本

回执里通常有 `caveats` 和 `outDir`，两个都贴上有用。

如果涉及到音频/视频，**能复现的最小文件**最有价值。不用整段，只要能触发问题的那几秒。

---

## 比报 bug 更有用的：报「数字不对」

这个插件输出的是数字，所以「感觉不对」要能落成「这个数不对」。

一个好的报告长这样：

> 同一段录音（附上文件），`prosody_analyze` 给出基频中位 152 Hz，
> 但用 Audacity 看频谱，基频在 220 Hz 附近。
> 音频是 44.1 kHz 立体声，转成 16 kHz 单声道后仍然如此。

这样的报告能直接定位问题。只说「基频不准」就没法查。

---

## 已知问题（这些不用再报）

| 问题 | 状态 | 原因 |
|---|---|---|
| 情绪识别不准 | **不会修** | 真实说话 34.3%（随机 14.3%），信噪比到头 |
| `speaker_diarize` 分错人数 | 已知限制 | 嵌入区分力不足，同人 0.79 / 异人 0.75 |
| 短音频声纹不可靠 | 已在 `caveats` 提示 | 4 秒以下不可信，8 秒才稳定 |
| OCR 偶尔读错字 | 已知限制 | 4B 视觉模型能力边界 |
| `qwen3-vl:4b` 返回空 | 已知 | 请用 `qwen3.5:4b` |
| `webrtcvad` 装不上 | 已知 | 必须用 `webrtcvad-wheels` |

完整历史实验见 [docs 文档索引](docs/README.md) 的「研究、验证与历史快照」。

---

## 开发环境

### 跑起来

```powershell
# 1. 确认依赖（缺什么装什么，见 INSTALL.md）
ffmpeg -version

# 2. 本地 link 到 DSH
$prof = "$env:USERPROFILE\.dsh\profiles\desktop"
New-Item -ItemType Junction -Path "$prof\node_modules\dsh-auris-oculi" `
  -Target "你的插件目录" -Force

# 3. 在 profile 的 dsh.profile.bundles 里加上 dsh-auris-oculi
```

改 `src/client/` 后先运行 `node scripts/build-client.mjs` 生成 `client.js`，刷新页面生效；改 Host 代码（`src/` 下任一 Host 模块，根 `index.js` 只是薄入口）需要重启 DSH。

### 代码结构

先读 [docs/architecture.md](docs/architecture.md) 和 [docs/modules/README.md](docs/modules/README.md)。

- Host：根 `index.js` 只是入口；实现分在 `src/contracts/`、`src/core/`、`src/modules/`、`src/host/`。不要在入口里继续堆业务逻辑。
- Python：`lib/prosody.py` 是兼容 facade + CLI，实现在 `lib/auris/`；其他 `lib/*.py` 保持独立领域入口。
- Client：源码在 `src/client/`，`client.js` 是 `scripts/build-client.mjs` 的生成产物；不要直接手改 `client.js`。
- 工具、路由、回执字段、配置键、Python CLI 输出是公共契约；改这些要更新测试、文档和 CHANGELOG。
- 新功能优先做成独立模块或实验模块；一次改动尽量只碰一个模块。

### 跑测试

**默认回归先跑 `npm test`**（当前包含 smoke、Host、配置审计、P1 分人契约、P5 指标边界、P2 复用、perceptionSummary 测试、P1 声音事件（`test_sound_events`），以及 **client 构建检查**）。完整测试矩阵、已知环境限制和诊断入口见 [docs/TESTING.md](docs/TESTING.md)。涉及 Python、真实模型或发布时再补：

```powershell
npm test
node scripts/build-client.mjs                   # 改 src/client 后生成 client.js（npm run build:client）
node scripts/build-client.mjs --check           # 只校验 client.js 与源码一致
node scripts/test-client-build.mjs              # 构建产物/loader/关键 UI 文案（已含于 npm test）
node scripts/test_sound_events.mjs              # P1 声音事件契约（已含于 npm test）
npm run audit:market                            # 实际 npm dry-run 清单与发布声明
python scripts/test_requirements.py             # 需求回归（语义/非言语/探测等）
python scripts/test_oscillation.py              # 音高振荡 / 滑移
python scripts/test_postprocess.py              # 转写后处理回归
python scripts/test_sound_map.py                # 2 秒声音地图字段/CSV
python scripts/test_diar_backend.py             # 说话人分离后端选择
python scripts/regression_content_class.py      # nonverbal 分类（需要 testdata/）
node scripts/test-envcard.mjs                   # 安装卡片
node scripts/mutate-envcard.mjs                 # 变异测试
npm run test:reuse-e2e                          # 可选，需要带 librosa 的 Python，约 50 秒
```

`regression_content_class.py` 依赖 `testdata/`（44 MB 测试音频），
不在仓库里。没有数据时会跳过，不算失败。

外加语法检查：

```powershell
npm run check                                    # node --check index.js && node --check client.js
python -c "import ast,glob; [ast.parse(open(f,encoding='utf-8').read()) for f in glob.glob('lib/**/*.py', recursive=True)+glob.glob('scripts/*.py')]"
```

### 加配置项必须改三处

这是最容易漏的地方，`audit-config.mjs` 会抓：

1. `src/contracts/config-schema.js` 的 `BUILTIN_DEFAULTS`（默认值、分组；预设见 `PRESETS`）
2. `src/core/config.js` 的 `envOverrides()`（`XIYOUNG_*` 环境变量覆盖）
3. `src/core/runtime.js` 的 `pythonEnv()`（注入到 python 子进程的环境变量）

如果配置页也要能改，再同步 `src/client/components/ConfigCard.js` 并运行 `node scripts/build-client.mjs`。**只改前两处不会报错，但配置完全不生效。** 0.11.x 踩过这个坑。

---

### 命名：哪些已改、哪些还留着旧名

0.40.0 起插件叫 `dsh-auris-oculi`，对外标识统一为新名：

- 插件导出 `name` = `dsh-auris-oculi`
- 路由前缀 `/auris-oculi/*`（旧 `/xiyoungtools/*` 保留一版 deprecated 兼容别名，**新代码一律用新前缀**）
- 数据目录 `~/.dsh/auris-oculi/`（首次启动自动迁移旧目录，迁移逻辑见 `src/core/migrate.js`）
- 文档里的当前示例都用新名

**长期保留旧名的只有 `XIYOUNG_*` 环境变量**（含 `XIYOUNG_CONFIG`、`XIYOUNG_MODEL_*`、`XIYOUNG_FFMPEG` 等）。
它们出现在用户 `config.json` 与 Python 侧约定里，0.40.0 不改名，也不引入 `AURIS_*`。
旧路由别名和旧目录读取兜底只是**一版**的过渡兼容，不在此列。

写代码时不要「顺手」把环境变量也改掉，那会让现有配置全部失效。路由别名只保留一版，别在新代码里继续用旧前缀。详见 `docs/HANDOVER.md` 的「改名的兼容性决定」。

---

## 代码约定

> 尤其「静默失败」和「测试本身的坑」两节：前者不报错只是悄悄变差，
> 后者会让测试假装通过。

### 注释写「为什么」，不写「是什么」

```js
// 不好：这里是判断音域
if (semitoneRange > 18) { ... }

// 好：正常说话音域 8-15 半音，非言语声音要么极窄（磨牙 1.9）
//     要么极宽（打哈欠 23.1），所以取双端判据
if (semitoneRange > 18) { ... }
```

**实测数据和踩过的坑一定要写进注释**，否则下一个人会把同一个坑再踩一遍。

### 硬编码的名字不能随便改

这些是兼容层，改名会让用户数据或调用方失效：

| 保留 | 原因 |
|---|---|
| `XIYOUNG_*` 环境变量 | 用户的 `config.json` 在用（0.40.0 起仍不改名） |
| `toolbox_*` 工具名 | 调用方写死了 |
| `~/.dsh/xiyoungtools/` 的读取兜底 | 0.40.0 迁移后的旧目录仍要能识别（模型、声纹兜底查一次；数据目录本身搬到 `~/.dsh/auris-oculi/`） |
| `/xiyoungtools/*` 兼容别名 | 0.40.0 起只是 deprecated 别名，一版后移除；新代码用 `/auris-oculi/*` |

改名只改「对外标识」（包名、插件 id、显示名）。0.40.0 的迁移清单与迁移策略见 `docs/HANDOVER.md`。

### 不许碰 labels.json

`~/.dsh/auris-oculi/labels/labels.json` 是唯一不可再生的数据。

任何清理逻辑都要跳过它，`test-host.mjs` 有断言检查这一点。
`writeLabels()` 每次写之前会自动存一份 `labels.bak.json`。

---

## 提交

commit message 用中文或英文都行，说清三件事：

```
修 speaker_compare 在 1 秒音频上的误判

原来没检查音频长度，1 秒的录音也会给出「很可能不是同一个人」。
实测同人 8 秒 0.88、1 秒 0.58，差距过大。

现在 < 3 秒时在 caveats 里提示「判成不像时先别信」。
```

改动涉及行为变化时，**同步更新 CHANGELOG.md**，并过一遍下面的 README 自查。

### 每次改完都要更新 README（不是可选项）

README 是插件在 npm 和 DSH Plugins 面板上的**门面**：用户装之前只看到它，
它写错了，用户就要为这个错误自己试一遍、失败一遍、去翻源码一遍。

要改的不只是根目录 `README.md`，**同一份事实存在的每个地方都要一起改**，
少改一处就等于留了一处会骗人的副本：

- [ ] `README.md`（中文）与 `README.en.md`（英文）——两版**内容必须一致**，
      不能只改一个，也不能让两版各自讲一套
- [ ] `package.json` 的 `description`、`dshGo.description.zh/en`、`keywords`——
      这三处也会原样显示给用户，功能砍了/加了同样要动
- [ ] `docs/` 下被 README 链接的文档（`TOOLS.md`、`CONFIG.md`、`INTRO.md`、`UI.md`、`INSTALL.md`），
      README 指向它们就意味着它们也必须对

自查（逐条对着**代码实际行为**核，不照着自己的记忆核）：

- [ ] 工具数、配置项数、路由数——从源码数一遍，别抄上一版
- [ ] 命令、文件路径、链接目标——真的存在；链接点开不是 404
- [ ] 「怎么配置 / 怎么安装」的每一步——在干净环境里**真能走通**
- [ ] 「全部本机运行 / 不联网」这类断言——每一次网络请求都列出来，
      没有例外才敢写「不联网」，有例外就写清楚是哪一步
- [ ] 已删掉/已标记不可靠的功能——README 里**不留**它们的宣传；
      保留的话必须写明限制，不能只留功能名
- [ ] 示例输出的字段名与数字——和代码实际返回的对得上

> 这条规矩是 2026-11-30 那天的代价换来的：代码已经转向「精确转写 + 音色补足 + 音视频印证」，
> README 还在宣传「说话人聚类/分离」「批量导入」「不联网」，`model.provider` 和
> `model.dshProvider` 的分工也从未写在任何地方——结果是照着文档配置的人，
> 配出一个**0 个适配器注册**的值，每个模型调用都失败，而文档和健康检查都显示一切正常。
> 功能改完了、README 没跟上，等于功能没交付。


---

## 许可

GPL-3.0。提交的代码默认按此协议发布。

如果你改进了什么，欢迎提 PR——但按 GPL 的要求，
基于这个插件的衍生作品也需要以 GPL-3.0 开源。

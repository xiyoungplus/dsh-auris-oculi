# 测试与诊断

当前版本 **0.40.0**（发布候选，尚未发布到 npm）。本文是测试矩阵、已知环境限制和诊断入口的单一入口；开发流程见 [CONTRIBUTING](../CONTRIBUTING.md)，结构见 [architecture](architecture.md)。

> 所有测试都不应修改真实用户数据；`test-host.mjs` 等用临时目录 + `DSH_HOME` 隔离。`labels/labels.json` 是唯一不可再生数据，任何测试/清理都不得触碰。

## 1. 快速门槛

```bash
npm test
```

`package.json` 的 `test` 脚本当前按顺序运行：

1. `node scripts/smoke.mjs` — 整页渲染冒烟
2. `node scripts/test-host.mjs` — Host 回归（路由/配置/清理/labels 保护/编码/多后端；含 B3 模型下载多文件与 ModelScope 镜像、B14 `XIYOUNG_FFMPEG`/`XIYOUNG_FFPROBE`、H1/H2/H6 与 M1–M14 审查修复回归）
3. `node scripts/audit-config.mjs` — 配置项 × 工具参数 × 环境变量/UI 通路审计
4. `node scripts/test_diar_contract.mjs` — 说话人分离契约
5. `node scripts/test_metric_guidance.mjs` — 指标边界/`metricWarnings`
6. `node scripts/test_prosody_reuse.mjs` — 结果复用契约
7. `node scripts/test_perception_summary.mjs` — `perceptionSummary` / `localPitch`
8. `node scripts/test_sound_events.mjs` — P1 声音事件契约回归（`soundEventQuery` 归一化与复用键、`soundEvents` 回执渲染、工具 schema/接线）
9. `node scripts/test-client-build.mjs` — **client 构建产物/loader/关键 UI 文案/渲染冒烟**

`test_sound_events.mjs` 自 0.40.0 起已接入 `npm test`；`package.json` 的 `test` 脚本是唯一权威列表。

发布前另外必须跑 `npm run audit:market`（实际 npm dry-run 清单与发布声明）；发布流程见 [INSTALL §2](INSTALL.md#二发布到-npm)。

## 2. 测试矩阵

### 2.1 Host / JS

| 命令 | 覆盖 | 依赖 | 备注 |
|---|---|---|---|
| `npm test` | 上述 9 项 | Node ≥ 20 | 默认回归门槛 |
| `node scripts/smoke.mjs` | `client.js` 真渲染冒烟 | Node | 也在 `npm test` 中 |
| `node scripts/test-host.mjs` | Host 路由/配置/清理/labels 保护/编码/多后端；B3 模型下载（多文件清单、ModelScope 镜像与 `XIYOUNG_MODEL_URL_<KEY>`/`XIYOUNG_MODEL_MIRROR` 解析、sha256/大小校验、换源、tar 兜底改名、断流/超时）；B14 `XIYOUNG_FFMPEG`/`XIYOUNG_FFPROBE` 覆盖与子进程 `PATH`；**2026-12-30 审查修复回归**：H1 下载白名单覆盖 speaker_compare/speaker_diarize/prosody compare、H2 SenseVoice tar 顶层目录搬平、H6 install-deps 失败带 `error`、M1 HTTP 取消统一、M2 重启保留 cancelled、M3 图片分析、M4 diarize 历史、M6 `/selfcheck` 校验、M7 `/clip` 并发 409、M8 `prompt` 与 countSource、M9 cache-clean 保留 clips 成品、M10 tar 安全/大小上限、M11 进程树清理、M12 labels BOM 与 job id 校验、M13 预下载失败收尾、M14 doctor dshModel | Node | 用临时 `DSH_HOME`，不碰真实数据；不触网（假响应/假文件）；本轮新增 86 处 `check()` |
| `node scripts/audit-config.mjs`（`npm run audit`） | 53 个配置键的通路审计 | Node | 改配置必须过 |
| `node scripts/test_diar_contract.mjs` | 分离结果 `resultStatus`/`resultGuidance` 契约 | Node | |
| `node scripts/test_metric_guidance.mjs` | 指标可比性/边界文案 | Node | |
| `node scripts/test_prosody_reuse.mjs` | 复用键/回执字段/失效条件 | Node | |
| `node scripts/test_perception_summary.mjs` | `perceptionSummary`、`localPitch`、brief/full 渲染 | Node | |
| `node scripts/test_sound_events.mjs` | 声音事件 `soundEvents`/`soundEventQuery`：查询归一化、复用键、brief/full 回执、工具 schema 与接线 | Node | 0.40 P1 契约回归；已接入 `npm test` |
| `npm run check` | `node --check index.js && node --check client.js` | Node | 语法检查 |

### 2.2 Client

| 命令 | 覆盖 | 依赖 | 备注 |
|---|---|---|---|
| `node scripts/build-client.mjs`（`npm run build:client`） | 从 `src/client/` 生成根 `client.js` | Node | 改 `src/client/**` 后必须运行；不要手改 `client.js` |
| `node scripts/build-client.mjs --check` | 只校验磁盘上的 `client.js` 是否与源码一致 | Node | 不写文件 |
| `node scripts/test-client-build.mjs`（`npm run test:client`） | 构建可重复/loader 形状/id/关键文案/各页签渲染；2026-12-30 新增 8 项断言（DSH 仅文字文案、`dshVisionModel` 停用、文字模型同时保存 provider、滑块/输入本地草稿、health loading/error、EnvCard 漏查依赖、占位符/星号、`api()` 回退 `data.message`） | Node | **已包含在 `npm test`** |
| `node scripts/smoke.mjs` | 整页渲染冒烟 | Node | 也在 `npm test` 中 |
| `node scripts/test-envcard.mjs` | EnvCard 依赖/操作状态专项；2026-12-30 新增 sherpa_onnx/zhconv/声纹覆盖与 Ollama/视觉模型可选标记 2 项断言 | Node | 不在 `npm test`，改 EnvCard 时跑 |
| `node scripts/mutate-envcard.mjs` | EnvCard 变异测试（故意改坏应报红） | Node | 手动运行，验证测试本身有效 |
| `node scripts/mutate-anchors-use.mjs` | 锚点 used_flag 变异测试 | Node | 手动运行 |

Client 构建说明见 [src/client/README.md](../src/client/README.md)。

### 2.3 Python 回归

| 命令 | 覆盖 | 依赖 | 备注 |
|---|---|---|---|
| `python scripts/test_oscillation.py` | 音高振荡 / 滑移 | Python + numpy/librosa 等 | |
| `python scripts/test_requirements.py` | 需求回归（语义/非言语/探测等）；2026-12-30 新增 7 项 Python 审查修复回归（H3 Whisper-only auto、M1 响度方向、L1 报告走向、L3 `find_ytdlp`、L6 `speaker_compare --backend auto`、L8 CAM++/diar 读 `DSH_HOME`） | Python + 模型/测试音频 | 缺 `testdata/` 时相关用例 SKIP；带齐依赖的 venv 当前全部通过 |
| `python scripts/test_postprocess.py` | 转写后处理（繁简/标点/降级） | Python + `zhconv` + CT-Transformer 标点模型 | 主用例要求真实标点模型；缺模型时按设计降级（`status=degraded`），主用例失败（已知环境限制）；降级分支由 mock 子用例覆盖 |
| `python scripts/test_sound_map.py` | 2 秒声音地图字段/CSV；稳定音调/`quiet` 事件检测与 `soundEventQuery` 过滤；覆盖 rms / silero / webrtcvad 三种 VAD 后端下的 skip、tone 与 singingUnavailable 行为 | Python | 真实音频/模型缺失时相应用例按脚本 SKIP |
| `python scripts/test_diar_backend.py` | 说话人分离后端选择；2026-12-30 补 M7 resemblyzer 显式 `speakers` 跳过 precheck、M8 `countSource`（`resolve_count_source` / publishability / pyannote 各来源） | Python + 可选依赖 | 缺模型/依赖时按脚本 SKIP |
| `python scripts/test_install_deps.py` | B1 安装门槛 + pip 镜像回退：`is_permission_error()` 识别；pip 多源回退（`PIP_MIRRORS` 腾讯→阿里→中科大→清华→官方 PyPI，`XIYOUNG_PIP_INDEX_URL` 最前、`PIP_INDEX_URL` 被尊重）；`--timeout 20 --retries 1`、网络/找不到版本换源、编译失败不换源、权限失败同源 `--user` 重试、全部失败保留首次+最后摘要、超时 kill 子进程与 stdout 未 EOF 时超时仍生效；另含 B4 SenseVoice 候选目录、`--install-deps` 跳过核心依赖守卫、正常 import 仍触发守卫、`prosody.py --install-deps` 快速路径（**20 项**，假 `Popen`，不实际跑 pip） | Python（仅标准库；B4 候选目录一项需 numpy，缺则 SKIP） | 0.40 安装门槛回归；不触网、不改环境 |
| `python scripts/test_video_watch.py` | `video_watch.py`：`XIYOUNG_YTDLP` 优先级、openai host、User-Agent、`parse_items`（`raw_decode`/嵌套/思考草稿/示例 JSON）、`attempts_plan` 解析、少格不算成功与 `partial` 落盘、`strip_reasoning`/`write_summary`、闸门锁 PID 存活/溢出/竞态/并发/损坏回退；2026-12-30 补 M2 ffprobe 专用路径、M3 并发配置、M4 `--force` 清缓存、M5 smart 真实 pts、M6 partial 不被更差重试覆盖（**23 项**） | Python（仅标准库） | 0.40 视频配置回归；不触网、不调用真实模型 |
| `python scripts/regression_content_class.py`（`npm run regress`） | 非言语内容分类未退化 | `testdata/`（44 MB，不入库） | **缺 `testdata/nonverbal` 与 `testdata/noise` 时两个数据集都 skip，实际没有跑内容分类回归；exit 0 不算回归通过** |

Python 语法检查（仓库根执行）：

```powershell
python -c "import ast,glob; [ast.parse(open(f,encoding='utf-8').read()) for f in glob.glob('lib/**/*.py', recursive=True)+glob.glob('scripts/*.py')]"
```

### 2.4 E2E / 真实依赖

| 命令 | 覆盖 | 依赖 | 备注 |
|---|---|---|---|
| `npm run test:reuse-e2e`（`node scripts/test_prosody_reuse_e2e.mjs`） | 真实 Python + librosa 下的复用端到端 | Python + librosa | 可选，约 50 秒 |
| `node scripts/e2e-diagnostic.mjs` | B 站公开素材的端到端功能诊断（`media_clip`、`prosody_analyze` brief/full/soundMap/`soundEvents`+`soundEventQuery`、`toolbox_analyze`（含 `soundEventQuery`）、`speaker_compare`、`speaker_diarize`（含 `aligned` 问答冲突）、`toolbox_job`、`toolbox_cache_clean`、`toolbox_doctor`、配置/health、client 构建） | Node + ffmpeg + yt-dlp + Python + 模型 | 已生成；2026-12-30 快照 **24 步：23 pass / 0 fail / 1 skip**（唯一 skip 为缺真实 CAM++ 模型）。临时目录 `.auris-e2e-tmp/` 不应提交 |

### 2.5 发布前

| 命令 | 作用 |
|---|---|
| `npm test` | 默认回归门槛 |
| `npm run audit:market` | 核对实际 npm dry-run 清单与发布声明 |
| `npm pack --dry-run` | 只列文件，不发布 |
| `node scripts/audit-config.mjs` | 配置通路复核 |
| `node scripts/test-client-build.mjs` | 确认 `client.js` 与 `src/client/` 一致（已含于 `npm test`） |

发布统一走 **npm staged package → 维护者审核 2FA → 核实公开 → GitHub Release**，不要直接 `npm publish`（见 [INSTALL §2.3](INSTALL.md#23-发布)）。`scripts/release.mjs` 的完整路径会调用 `npm publish`，不要直接运行它。

## 3. 已知环境限制

这些不是本轮重构引入的回归；在没有完整本地依赖/数据时会出现，判断测试结果时先对照本节：

- **`scripts/test_requirements.py`**：2026-12-29 诊断已修复 fixture 缺 `state` 与无 testdata 时的误计失败；在带齐依赖的 venv 下当前全部通过（2026-12-30 复跑仍全部通过）。缺 `testdata/` 音频时相关用例按 SKIP，不再算失败。
- **`testdata/` 不在仓库**（约 44 MB）：`regression_content_class.py` 依赖它；没有数据时相关用例跳过、脚本 exit 0，但 **`testdata/nonverbal` 与 `testdata/noise` 两个数据集都会 skip，实际没有跑内容分类回归**，不能把 exit 0 当作回归通过。`test_requirements.py` 中依赖音频的用例同样会跳过。
- **缺标点模型 / `zhconv`**：`~/.dsh/auris-oculi/models/punct-ct-transformer/`（`model.onnx` + `tokens.json`）或 `zhconv` 缺失时，转写后处理会降级为 `transcriptPostprocess.status = "degraded"` 并保留原转写，**不会中断分析**。`scripts/test_postprocess.py` 的主用例要求真实标点模型（断言 `status=applied`），缺模型时按设计降级会让主用例失败，属已知环境限制；降级分支由 mock 子用例覆盖。模型位置可用 `XIYOUNG_PUNCTUATION_DIR` 覆盖。mock 目标已改为 `auris.transcription._postprocess_punct`（2027-01-01）。
- **CAM++ 模型不在仓库**：`speaker_compare` 的 campplus 后端、E2E 的 `speaker_compare_campplus` 步骤与 `check_after_restart.py` 的 CAM++ 检查都需要真实 `.onnx` 模型（`XIYOUNG_SPEAKER_MODEL` 或插件 `models/`）；缺模型时该 E2E 步骤 SKIP、`check_after_restart` 对应项 FAIL，均为环境限制，不是回归。
- **Python 可选依赖缺失**：`librosa`/`numpy`/`scipy` 是韵律分析必需；`sherpa-onnx` + SenseVoice 模型是转写后端之一；`openai-whisper` + 模型是另一转写后端；`resemblyzer` + `webrtcvad-wheels` 是声纹后端之一；`sherpa-onnx` + CAM++ `.onnx` 是更准的声纹后端。缺哪个，对应功能不可用或测试跳过，不是静默通过。
- **外部程序缺失**：`ffmpeg`/`ffprobe` 是音视频工具必需；`yt-dlp` 仅下载 B 站/直链需要；Ollama 或远程模型仅画面理解/语义分析需要。
- **Node 版本**：`package.json` 要求 `node >= 20`；测试只用 Node 内置模块，不需要额外 npm 依赖。
- **Windows 环境**：本文命令按 PowerShell 书写；Linux/macOS 把 `python` 换成 `python3` 即可。Node/Python 不在 PATH 时先用开发环境自带运行时。

## 4. 诊断入口

### 4.1 仓库内可重复运行的诊断

| 入口 | 用途 |
|---|---|
| `node scripts/audit-config.mjs` | 配置项三通路（工具参数 / 环境变量 / 配置页）与死键检查 |
| `npm run audit:market` | npm 发布清单/声明审计 |
| `node scripts/test-client-build.mjs` | Client 构建一致性与渲染诊断 |
| `python scripts/check_after_restart.py` | 重启后自检（编码/运行时修复/后端可用性）；2026-12-30 复跑 5/6（缺 CAM++ 模型），另有 1 项 WARN（无活 DSH，不算通过） |
| 工具 `toolbox_doctor` / 路由 `GET /auris-oculi/health` | 依赖、模型文件、磁盘占用体检 |

### 4.2 诊断任务报告（由诊断任务生成）

以下产物**由对应的诊断任务生成**，不是文档作者手写的结果；如果仓库中不存在，说明该诊断尚未生成/未落盘，不要把它当作“测试通过”的证据，也不要把示例数字写进文档：

| 产物 | 来源 |
|---|---|
| `scripts/e2e-diagnostic.mjs` | B 站端到端功能诊断脚本（诊断任务生成） |
| `scripts/e2e-diagnostic-report.json` | E2E 诊断结果（命令、输出、失败与复现） |
| `scripts/code-diagnostic-report.json` | 代码/契约静态诊断结果（imports/exports、契约、发布清单等） |
| `scripts/python-diagnostic-report.json` | Python 运行时诊断结果（import/compile、CLI、回归结果等） |

这些报告是**某次运行的环境快照**，不是长期契约；复跑请用对应脚本，并以当前代码的实际输出为准。

### 4.3 2027-01-01 全量测试快照

- **2027-01-01 全量复跑（当前 `port/0.40-model-evidence`）**：`npm test`、`npm run audit:market`（170 文件）、`test-envcard.mjs`、`test:reuse-e2e`、`check_after_restart.py`（6/6，1 WARN 活实例未验证）、Python 矩阵（oscillation / sound_map / diar_backend / install_deps / video_watch / requirements / postprocess 38 项 / regression_content_class）全部通过；Bilibili E2E **24/24 pass，0 fail，0 skip**。修复：`test_postprocess.py` 的 mock 目标改到 `auris.transcription._postprocess_punct`；E2E resemblyzer shim 步骤显式 `backend:"resemblyzer"`；E2E P2 素材换到含重叠区间的 90–120 秒片段。报告：`scripts/e2e-diagnostic-report.json`。

- **Bilibili E2E（2026-12-30 复跑）**：`BV1Lc411n7vk`（锵锵三人行，30 秒素材）→ **24 步：23 pass / 0 fail / 1 skip**，`findings=[]`；唯一 skip 是 `speaker_compare_campplus`（仓库没有真实 CAM++ 模型）。报告：`scripts/e2e-diagnostic-report.json`。
  - 0.40 P1/P2 新增 3 步：`p1_prosody_sound_event_query_tone`（ffmpeg 合成 2 秒 880Hz WAV，`soundEvents` 1 条 `tone`、`freqHz≈882.8`，`soundEventQuery` 回显）；`p1_toolbox_analyze_sound_event_query_tone`（`only:"audio"` + `soundEventQuery` 过滤生效，`audio.soundEvents` 非空、`audio.soundEventQuery` 非空、`reused=false`，覆盖 `toolbox_analyze` 未把 `--sound-event-query` 传给 Python 的修复）；`p2_speaker_diarize_aligned_qa`（pyannote `speakers:2` + `aligned`，`resultStatus=needs_review`、`overlaps=4`、`tracks=2`、`qaPairs=2`、`qaConflicts=2`、`clusterHints` 含簇 0/1；渲染含匿名候选组摘要/重叠候选/同簇问答结构冲突/候选组结构提示，且无真实身份确认措辞）。
- **JS 回归（2026-12-30，审查修复前）**：JS 10 项（`package.json` 的 `test` 链 9 项 + `test-envcard.mjs`）全部 exit 0（本机 `npm` CLI 不可用，故用 `node` 逐项运行，未走 `npm test`）。
- **依赖下载镜像回归（2026-12-30，审查修复前）**：`test_install_deps.py` 当时 **17 项全部通过**（pip 镜像顺序/换源/权限同源 `--user`/超时，另 1 条需 numpy 的环境检查按设计 SKIP）；`test-host.mjs` 全量通过（含 B3 多文件 + ModelScope 镜像与 B14 ffmpeg env 用例）。当前脚本已扩到 **20 项**。
- **审查修复回归（2026-12-30 晚，脚本静态核对）**：`test_install_deps.py` 20 项、`test_video_watch.py` 23 项、`test_diar_backend.py` 新增 M7/M8 与 `countSource`（当前共 11 个 `check()`）、`test_requirements.py` 新增 7 项（H3/M1/L1/L3/L6/L8）、`test-host.mjs` 新增 86 处 `check()`（H1/H2/H6、M1–M14、countSource）、`test-client-build.mjs` 新增 8 项、`test-envcard.mjs` 新增 2 项；本轮文档任务未重跑完整测试，通过与否以复跑脚本的实际输出为准。Bilibili E2E 步骤数未变（仍 24 步），修复后未在本轮重跑，上条 23 pass / 0 fail / 1 skip 为修复前快照。
- **P1 CLI 集成（2026-12-30）**：合成纯音在普通模式与 `--sound-map` 模式下 `soundEvents`/`soundEventsTotal`/`soundEventsTruncated`/`soundEventQuery`/`soundMap.events` 断言通过。
- **代码/契约诊断（2026-12-29 快照）**：修复 `src/host/index.js` 清理 effect 引用未定义 `batches`、`lib/auris/speakers.py` CAM++ 根目录/通配过宽、`src/modules/speakers/jobs.js` 不识别 `unverified` 终态、Resemblyzer 在 torch ≥2.6 下的 `weights_only` 兼容、`toolbox_doctor` 只 import 不构造 encoder 的假阳性；报告：`scripts/code-diagnostic-report.json`。
- **Python 诊断（2026-12-29 快照，2026-12-30 复跑）**：24 个 Python 文件编译/导入通过；102 个顶层函数源码逐字节一致、facade 导出/状态代理通过；2026-12-30 复跑 `test_oscillation` / `test_sound_map` / `test_requirements` / `test_diar_backend` / `test_install_deps` / `test_video_watch`（当时 16/16；当前 23 项）/ `regression_content_class` 通过（`testdata/` 相关用例 SKIP，实际未跑内容分类回归）；`test_postprocess` 因缺 CT-Transformer 标点模型失败（已知环境限制；mock 用例 patch 在 `prosody` facade 上的缺陷见 §3）；`check_after_restart.py` 5/6（缺 CAM++ 模型）+ 1 WARN（无活 DSH）。报告：`scripts/python-diagnostic-report.json`。

## 5. 改测试时注意

- 改公共契约（工具名/参数/回执字段/配置键/路由/Python CLI 输出）时，同步更新对应测试与 CHANGELOG。
- 改 `src/client/**` 后必须重新生成 `client.js`，否则 `test-client-build.mjs` 会红。
- 改 `src/**`（Host）后 `scripts/audit-config.mjs` 会重新扫描全部 Host 源码，配置通路不能断。
- 改 `lib/auris/**` 后 Python 源码指纹会变化，旧 prosody 缓存自动失效（预期行为）。
- 测试脚本自身要避免“假通过”：`test-envcard.mjs` / `mutate-*.mjs` 的设计是故意改坏代码确认测试会报红。

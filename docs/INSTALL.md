# 安装指南

两件事：**在别的机器上装起来**，以及**发布到 npm**。

---

# 一、装到另一台机器

## 1.1 插件本身

两种装法。

### A. 从 npm（推荐）

```bash
dsh plugin --profile web add dsh-auris-oculi
```

然后在 DSH 的插件面板里启用；配置与诊断在 **设置 → Auris Oculi 感知工具箱**。

### B. DSH 界面

DSH 插件面板的添加插件入口（以当前宿主版本界面为准）。

### C. 手动 link（开发用，改代码立刻生效）

```powershell
$prof = "$env:USERPROFILE\.dsh\profiles\desktop"
$src  = "你的插件目录绝对路径"   # 例: E:/code/dsh-auris-oculi

# 1) 加依赖 + 加进 bundles
$pkg = Get-Content "$prof\package.json" -Raw | ConvertFrom-Json
$pkg.dependencies | Add-Member -NotePropertyName "dsh-auris-oculi" -NotePropertyValue "link:$src" -Force
if ($pkg.dsh.profile.bundles -notcontains "dsh-auris-oculi") {
  $pkg.dsh.profile.bundles += "dsh-auris-oculi"
}
$pkg | ConvertTo-Json -Depth 20 | Set-Content "$prof\package.json" -Encoding utf8

# 2) 用运行时自带的 pnpm（别用全局 pnpm，版本可能对不上）
$pnpm = "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\node_modules\pnpm\bin\pnpm.cjs"
node $pnpm install --dir $prof
```

> 为什么不能手动往 `node_modules` 里拷文件夹：pnpm 会把不在依赖树里的东西移到 `.ignored\`，重启就没了。

装完**重启 DSH**。

## 1.2 Python 依赖

分三档：**必装**（韵律分析）、**按功能**（转写/声纹）、**可选**（更强模型）。

```powershell
$py = "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe"
```

### 必装（没有它韵律分析跑不了）

```powershell
& $py -m pip install librosa soundfile scipy numpy
```

约 100 MB（含 numba、llvmlite、scikit-learn）。

验证：

```powershell
& $py -c "import librosa, soundfile, scipy, numpy; print('ok', librosa.__version__)"
```

### pip 镜像与自动回退（国内网络）

插件自动装依赖（`install_deps`）默认**先走国内镜像**，一个源不通就自动换下一个：

| 顺序 | 源 | 地址 |
|---|---|---|
| 1 | 腾讯云 | `https://mirrors.cloud.tencent.com/pypi/simple/` |
| 2 | 阿里云 | `https://mirrors.aliyun.com/pypi/simple/` |
| 3 | 中科大 | `https://pypi.mirrors.ustc.edu.cn/simple/` |
| 4 | 清华 | `https://pypi.tuna.tsinghua.edu.cn/simple/` |
| 5 | 官方 PyPI（兜底） | `https://pypi.org/simple` |

- 一个源超时、连不上、被限流（403/429）或找不到版本时，自动换下一个；全部失败时错误信息会同时保留**首次**和**最后**一次失败摘要（不只留最后一次）。
- 每个源都带 `--timeout 20 --retries 1`：坏源快速失败，不会在一个源上干等。
- 顺序来自 2026-12-30 的实测：腾讯最快最稳；阿里偶发慢；中科大 HEAD 返回 403 但 GET/pip 正常；清华实测 403（可能限流），所以放在末位。
- 全部是 HTTPS，**不需要** `--trusted-host`。
- 官方 PyPI 放最后兜底：多数用户没有代理，先试官方往往很慢或直接不通。

**自定义 / 强制官方**：设置环境变量 `XIYOUNG_PIP_INDEX_URL`，该源会排在最前面（失败后仍会回退到上面的列表）：

```powershell
$env:XIYOUNG_PIP_INDEX_URL = "https://pypi.org/simple"          # 强制先走官方
$env:XIYOUNG_PIP_INDEX_URL = "https://pypi.example.com/simple/" # 公司内网源
```

如果环境里已经设置了 pip 的标准变量 `PIP_INDEX_URL`，插件会**尊重它并排在镜像之前**，不会覆盖。手动装也可以直接指定源：

```powershell
& $py -m pip install -i https://mirrors.cloud.tencent.com/pypi/simple/ librosa soundfile scipy numpy
```

### 按功能装

| 功能 | 装什么 | 不装的后果 |
|---|---|---|
| 语音转写 | `sherpa-onnx` + SenseVoice 模型 | 没有 `transcript`，语速四维缺省 |
| 语音活动检测（VAD，强烈建议） | `webrtcvad-wheels` | 回退 RMS 能量阈值；唱歌/旁白容易误判（人声切分不准） |
| 声纹（Resemblyzer） | `resemblyzer` `webrtcvad-wheels` | `speaker_compare` / `speaker_diarize` 报「模型不可用」 |
| 声纹（CAM++，更准） | `sherpa-onnx` + `.onnx` 模型 | 只能退回 Resemblyzer |

```powershell
# 转写 + CAM++ 共用 sherpa-onnx
& $py -m pip install sherpa-onnx

# Resemblyzer 后端
& $py -m pip install resemblyzer webrtcvad-wheels

# 只补 VAD（已经有 resemblyzer 时）
& $py -m pip install webrtcvad-wheels
```

**⚠️ `webrtcvad` 在 Python 3.12 上编译失败，必须用 `webrtcvad-wheels`。**
`webrtcvad-wheels` 2.0.14.post1 提供 CPython 3.10–3.14 的现成 wheel（含 3.12），
约 1 MB，**不需要 torch**。

**⚠️ VAD 不是「可选到可以忽略」的**：`audio.vadBackend` 默认 `auto`，按
`silero_vad` → `webrtcvad` → RMS 的顺序选后端。用户机器实测 silero_vad /
webrtcvad 都 import 不了、torch 未装，`resolve_vad_backend()` 返回 `rms`：
人声切分退回 RMS 能量阈值，唱歌视频会被当背景、旁白会被大量标成「疑似在唱」。
装 `webrtcvad-wheels` 即可避免 RMS 兜底（`toolbox_doctor` 的 `vad` 项会检查并提示）。
**不要**为了 VAD 去装 `torch` + `silero-vad`（体积大、非必需）。
`toolbox_doctor` 的 `vad` 项按与 `resolve_vad_backend()` 相同的规则报告
`configured`（配置值）和 `backend`（实际后端）：`auto` 缺依赖回退 RMS 时 `ok=false`
并给出安装建议；显式配置 `rms` 时 `ok=true`，但 `value` 会说明是能量阈值兜底。
注意显式配置 `silero` 但只有 `webrtcvad` 时 Python 不会自动换后端（仍回退 RMS），
doctor 也会如实报告 `backend=rms`。

**pip 权限失败**：插件安装依赖时默认装到当前 Python（全局）；如果输出里有
`Permission denied` / `Access is denied` / `WinError 5` / `拒绝访问` 等权限特征，
`install_deps` 会先在**同一个源**上用 `pip install --user --no-cache-dir ...` 重试一次，
返回信息会写明「用了 --user」和实际用的源。`--user` 重试若是网络/找不到版本问题，
会继续换下一个源；两次都是权限问题则直接报错（换源也解决不了权限）。手动装也可以直接加 `--user`：

```powershell
& $py -m pip install --user webrtcvad-wheels
```

**⚠️ `resemblyzer` 首次运行会下载 voice encoder（约 200 MB），看起来像卡住。**

### CAM++ 模型（可选，但值得）

比 Resemblyzer 准得多——异人基准 0.26 vs 0.52，错误率 6.4% vs 19.5%。

下载放到插件的 `models/` 目录：

```text
https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx
```

约 27 MB。（URL 里 `recongition` 是官方拼错的，不是笔误）

查找顺序：配置 `speaker.modelPath` → `models/` → `datasets/speaker-models/`
→ `~/.dsh/auris-oculi/speaker-models/`。详见 `models/README.md`。

> **ModelScope 上没有 sherpa-onnx 可用的 CAM++ / ERes2Net ONNX**（只有 PyTorch 文件，
> 不能直接给 sherpa-onnx 用），所以这两项没有内置镜像。
> - **CAM++**：环境卡不提供一键下载，只能走官方 GitHub 手动下载，或用
>   `XIYOUNG_MODEL_URL_CAMPPLUS` 指向内网镜像。
> - **ERes2Net**：环境卡没有单独按钮，但会随「说话人分离模型」按钮（`pyannote` bundle）一起
>   从官方 GitHub 下载；单独放也可以，或用 `XIYOUNG_MODEL_URL_ERES2NET` 指向内网镜像。
>
> 注意官方资产名与落盘名可能不同：ERes2Net 官方叫
> `3dspeaker_speech_eres2net_sv_en_voxceleb_16k.onnx`，插件要求落盘为
> `3dspeaker-eres2net-en.onnx`；CAM++ 两者同名
> （`3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx`）。

### 模型下载：内置 ModelScope 源（环境卡一键下载）

环境检查卡片里的模型「下载」按钮走 `POST /auris-oculi/download-models`：逐文件流式下载
到临时文件、校验字节数与 SHA-256、通过后原子 rename；每个文件按顺序换源，全部失败才报错
（错误里列出每个文件试过的源）。大文件不会整包读进内存，下载有 60 秒无数据超时，客户端
断开即取消。

候选源顺序：`XIYOUNG_MODEL_URL_<KEY>` 单文件覆盖 → 内置 ModelScope 镜像 →
`XIYOUNG_MODEL_MIRROR` → 官方 GitHub（有的话）。

| 模型（key） | 内置源 | 文件 / 大小 / SHA-256 | 落盘位置 |
|---|---|---|---|
| SenseVoice 转写（`sensevoice`） | ModelScope `pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue` | `model.int8.onnx` 239,233,841 B `c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51`；`tokens.txt` 315,894 B `f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc` | `%DSH_HOME%\speech-to-text\sensevoice\models\sensevoice-onnx` |
| 标点 CT-Transformer（`punct`） | ModelScope `csukuangfj/sherpa-onnx-punct-ct-transformer-zh-en-vocab272727-2024-04-12` | `model.onnx` 294,372,519 B `e93593a6dbd69a07f8734ef269dbe861a379755f8d1c8354719432116f2c44bd`；`tokens.json` 4,207,480 B `c960ab87bccea4aa15cf49a59f71973c2c330b46668048cd8da253749ec71ee3` | `%DSH_HOME%\auris-oculi\models\punct-ct-transformer` |
| pyannote 分段（`pyannoteSeg`） | ModelScope `pengzhendong/sherpa-onnx-pyannote-segmentation-3-0` | 远端 `model.onnx` 5,992,913 B `220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079`，**落盘改名** `pyannote-segmentation-3-0.onnx` | 插件 `models/` |
| ERes2Net 嵌入（`eres2net`） | **无 ModelScope**，仅官方 GitHub | 官方资产 `3dspeaker_speech_eres2net_sv_en_voxceleb_16k.onnx`（26,485,264 B），落盘改名 `3dspeaker-eres2net-en.onnx`（无内置 SHA-256） | 插件 `models/` |
| CAM++ 嵌入（`campplus`） | **无 ModelScope**，仅官方 GitHub | `3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx`（28,281,139 B，无内置 SHA-256） | 插件 `models/` |

- SenseVoice 若两个 ModelScope 文件都失败，会自动回退官方 GitHub tar（约 163 MB，
  SHA-256 `7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b952358d83dfd347e`），
  解包出 `model.int8.onnx` + `tokens.txt`。
- pyannote 分段另有官方 GitHub tar 兜底：`sherpa-onnx-pyannote-segmentation-3-0.tar.bz2`
  （6,958,444 B，SHA-256 `24615ee884c897d9d2ba09bb4d30da6bb1b15e685065962db5b02e76e4996488`）。
  包里的 `sherpa-onnx-pyannote-segmentation-3-0/model.onnx` 与 ModelScope 的 `model.onnx`
  同一 SHA-256；下载路由解包到临时目录后只把该文件改名成 `pyannote-segmentation-3-0.onnx`
  放进插件 `models/`（包里的 `model.int8.onnx` 和脚本不会留在插件目录）。
  环境卡的「说话人分离模型」按钮下载 `pyannote` bundle = `pyannoteSeg` + `eres2net`（约 32 MB）。
- **ModelScope resolve URL 模板**：
  `https://www.modelscope.cn/models/<owner>/<repo>/resolve/master/<file>`。
  上表仓库名拼进模板即可，例如 SenseVoice 的
  `.../pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue/resolve/master/model.int8.onnx`。
- **⚠️ CDN 域也要放行**：ModelScope 的大文件会 302 跳到 `cdn-lfs-cn-1.modelscope.cn`
  才真正开始传输。代理/防火墙只放行 `www.modelscope.cn` 不够，还要放行
  `*.modelscope.cn`（至少 `cdn-lfs-cn-1.modelscope.cn`），否则会看到 302 之后失败。
- 以上文件大小与 SHA-256 为 2026-12-30 匿名（无 token）实测值。

**镜像环境变量（可选，不改变默认顺序）**：

- `XIYOUNG_MODEL_URL_<KEY>`：按模型单独覆盖，`<KEY>` 取 `SENSEVOICE` / `PUNCT` /
  `PYANNOTESEG` / `ERES2NET` / `CAMPPLUS`。
  - 单文件模型（`pyannoteSeg` / `eres2net` / `campplus`）：填完整 URL，排在内置源之前；
  - SenseVoice：保持旧语义，填的是**整包 tar** 的完整 URL；设置后直接走整包，不再先试
    ModelScope 分文件；
  - 多文件模型（`punct`）：只支持以 `/` 结尾的目录前缀（会拼上每个文件名）；
    单个文件 URL 无法同时对应两个文件，会被忽略。
- `XIYOUNG_MODEL_MIRROR`：一个或多个镜像项（逗号/分号/换行分隔），对所有模型文件生效：
  - **目录前缀**（以 `/` 结尾，或末段不是同名/同扩展名文件，如 `https://mirror/models/`）：
    自动拼上该文件的本地文件名（如 `model.int8.onnx`、`tokens.txt`）；
  - **完整文件 URL**（末段与文件名相同，或扩展名一致）：原样使用，允许改名和带
    `?token=...` 查询参数；落盘仍用文件清单里的本地名。

`XIYOUNG_MODEL_MIRROR` 与内置 ModelScope 源只作用于模型下载；ffmpeg 没有内置镜像
（见下文「ffmpeg + ffprobe」）。

### SenseVoice 模型（转写用）

`sherpa-onnx` 装好后还需要模型文件。没有的话转写会被跳过，
`transcriptStatus` 会是 `no_model`，韵律数字不受影响。

查找顺序（`toolbox_doctor` 的 `checked` 会列出实际查过的目录）：

1. `XIYOUNG_SENSEVOICE_DIR`（显式覆盖，最优先）
2. `%DSH_HOME%\speech-to-text\sensevoice\models\sensevoice-onnx`（插件下载/DSH 语音输入插件共用）
3. `%DSH_HOME%\auris-oculi\speech-to-text\sensevoice\models\sensevoice-onnx`
   （默认 `DSH_HOME=~\.dsh` 时即 `~\.dsh\auris-oculi\...`，手动解压到这里也能识别）
4. `%DSH_HOME%\xiyoungtools\speech-to-text\sensevoice\models\sensevoice-onnx`
   （0.40.0 改名前的旧数据目录，兼容一版；首次启动的数据迁移通常会把它搬到 `auris-oculi`）
5. `~\.dsh\speech-to-text\sensevoice\models\sensevoice-onnx`（legacy 兜底；
   `DSH_HOME` 被改到别处时，老位置里已有的模型仍能识别）

目录里要有 `model.int8.onnx` 和 `tokens.txt`。`toolbox_doctor` 的「转写模型（SenseVoice）」
项会同时检查 `sherpa-onnx` 包和模型文件，缺哪个说哪个。

环境卡的「下载」按钮会自动下载（优先 ModelScope 两个文件，失败回退官方 tar 解包）。
手动下载或自备镜像见上面的「模型下载：内置 ModelScope 源」。

### 转写后处理（可选，默认开启）

要开箱得到简体、标点：`& $py -m pip install zhconv`（1.4.3），已有 `sherpa-onnx`。
环境卡的「标点模型（CT-Transformer）」按钮可直接从 ModelScope 下载（约 280 MB，
`punct` 条目），或手动从
[ModelScope 仓库](https://www.modelscope.cn/models/csukuangfj/sherpa-onnx-punct-ct-transformer-zh-en-vocab272727-2024-04-12)
下载 `model.onnx`（294,372,519 字节，SHA-256 `e93593a6dbd69a07f8734ef269dbe861a379755f8d1c8354719432116f2c44bd`）和
`tokens.json`（4,207,480 字节，SHA-256 `c960ab87bccea4aa15cf49a59f71973c2c330b46668048cd8da253749ec71ee3`）放到
`~/.dsh/auris-oculi/models/punct-ct-transformer/`（或 `XIYOUNG_PUNCTUATION_DIR` 指向的目录）。
也可以使用本机 `~/.dsh` 自定义的 `DSH_HOME`；`toolbox_doctor` 的「转写后处理」项查依赖与模型。
若仍缺失，不会中断分析，回执会明确报降级并保留原转写。用 `audio.postprocess: false`
或 `XIYOUNG_AUDIO_POSTPROCESS=0` 可关闭；模型推理不下载文件、不上传。

### 一次性装全

```powershell
& $py -m pip install librosa soundfile scipy numpy sherpa-onnx resemblyzer webrtcvad-wheels
```

### 验证

```powershell
# 基础
& $py -c "import librosa, soundfile, scipy, numpy; print('base ok')"
# 转写
& $py -c "import sherpa_onnx; print('sherpa', sherpa_onnx.__version__)"
# 声纹
& $py -c "from resemblyzer import VoiceEncoder; VoiceEncoder('cpu'); print('voice ok')"
```

## 1.2b 可选 Python 包

不是必须的，只有特定场景用得上：

| 包 | 用途 | 装法 |
|---|---|---|
| `openpyxl` | 见下 | `& $py -m pip install openpyxl` |
| `pyarrow` | 见下 | `& $py -m pip install pyarrow` |
| `Pillow` | 见下 | `& $py -m pip install Pillow` |

其中 `$py` 就是 1.2 里定义的那个：

```powershell
$py = "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe"
```

本机实测：openpyxl 3.1.5 / pyarrow 26.0.1 / Pillow 12.3.0，都在。

## 1.3 外部程序

四项，都可以独立装。缺了不致命，对应功能会在页面底部显示为缺失。

### ffmpeg + ffprobe（必须有）

没有它所有音视频工具都用不了。

```powershell
# A. winget（Win10+ 自带）
winget install Gyan.FFmpeg

# B. Chocolatey（本机用的这个）
choco install ffmpeg

# C. 手动
#    https://www.gyan.dev/ffmpeg/builds/  下 release-essentials
#    解压后把 bin 目录加进 PATH
```

验证：

```powershell
ffmpeg -version      # 应输出 ffmpeg version 7.x 以上
ffprobe -version
```

**装在自定义目录 / 不想改 PATH**：设环境变量指向可执行文件本身，插件会优先用它
（Host 侧和 Python 侧都认 `XIYOUNG_FFMPEG`）：

```powershell
[Environment]::SetEnvironmentVariable('XIYOUNG_FFMPEG', 'G:\tools\ffmpeg\bin\ffmpeg.exe', 'User')
[Environment]::SetEnvironmentVariable('XIYOUNG_FFPROBE', 'G:\tools\ffmpeg\bin\ffprobe.exe', 'User')
```

- `XIYOUNG_FFMPEG` 生效后，它所在的目录也会被加进插件调起的子进程 `PATH`，
  yt-dlp 分片下载（DASH）同样能找到 ffmpeg。
- `XIYOUNG_FFPROBE` 不设时，会先在 ffmpeg 所在目录（`XIYOUNG_FFMPEG` 或 PATH 里找到的那个）
  找 ffprobe，再回退固定目录。
- 环境变量指向的文件不存在时会被忽略，继续走 PATH / 固定目录查找——
  路径写错不会让原本能用的 ffmpeg「变没」。
- 设完环境变量要重开终端（或重开 DSH）才生效。

**镜像**：ffmpeg 目前没有可靠的国内镜像（gyan.dev、GitHub Releases 在大陆网络下可能很慢）。
建议自备安装包，后续如有稳定网盘再补充；这里不列具体镜像地址，也不声称任何镜像已验证可用。
（`XIYOUNG_MODEL_MIRROR` 和模型下载路由的内置 ModelScope 镜像只作用于模型文件，
对 ffmpeg 无效。）

**坑**：装完要重开终端 PATH 才刷新。不过插件会额外去
`C:\ProgramData\chocolatey\bin`、`C:\ffmpeg\bin` 等位置直接找，
所以 PATH 没刷新通常也能用。

本机实测：`C:\ProgramData\chocolatey\bin\ffmpeg.exe`，版本 9.0.2。

### yt-dlp（只有下载 B 站链接才需要）

本地文件路径不需要它。

```powershell
# A. 用 DSH 自带的 Python 装（推荐）
$py = "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe"
& $py -m pip install -U yt-dlp

# B. 单独下 exe
#    https://github.com/yt-dlp/yt-dlp/releases  下 yt-dlp.exe
```

验证：

```powershell
& "$env:APPDATA\Python\Python315\Scripts\yt-dlp.exe" --version
```

> 版本号按你机器上的 Python 目录改，可能是 `Python312` / `Python313` 等。

**坑 1**：`pip install yt-dlp` 会装到 Python 的 Scripts 目录，**通常不在 PATH 里**。
插件会主动去 `%APPDATA%\Python\Python*\Scripts\` 找，所以不用手动加 PATH。

**坑 2**：`yt-dlp` 更新很频繁，B 站接口一变就下载失败。
遇到「下载失败」先跑 `yt-dlp -U` 升级，别急着怀疑插件。

**多页 / 合集**：B 站合集（如 `BV1ZDU2zeEJm`，3 页、总长 9:13）当前**不自动合并多页**：音频分析与截取的 yt-dlp 下载带 `--no-playlist`，只处理 P1；`toolbox_analyze` 的 B 站预下载元数据探测也带 `--no-playlist`。需要其他页时在 URL 后加 `?p=N` 单独处理（如 `https://www.bilibili.com/video/BV1ZDU2zeEJm?p=2`），或按页分别调用；返回的时长/转写/声音地图只覆盖所下载的那一页，不能当全片。

**自定义路径**：设环境变量 `XIYOUNG_YTDLP=G:\tools\yt-dlp.exe`。
三处查找都把 `XIYOUNG_YTDLP`（文件存在时）排在第一位：

- JS 侧 `findYtDlp()`（`src/core/runtime.js`）：`XIYOUNG_YTDLP` → `PATH` →
  `%APPDATA%\Python\Python*\Scripts\yt-dlp.exe` → DSH 运行时自带的 `Scripts`；
- 音频路径 `find_ytdlp()`（`lib/auris/audio_io.py`）：`XIYOUNG_YTDLP` → `PATH` →
  `%APPDATA%\Python\Python*\Scripts\yt-dlp.exe`（不查 DSH 运行时 Scripts）；
- 视频路径 `which_ytdlp()`（`lib/video_watch.py`）：`XIYOUNG_YTDLP` → `PATH` →
  `%APPDATA%\Python\Python*\Scripts\yt-dlp.exe` 与
  `%LOCALAPPDATA%\Programs\Python\Python*\Scripts\yt-dlp.exe` → DSH 运行时 `Scripts` →
  旧变量 `YTDLP` → `python -m yt_dlp` 兜底（用当前 Python 的模块）。

该变量属于 `XIYOUNG_*` 命名空间，`pythonEnv()` 会自动透传给 Python 子进程。

本机实测：`%APPDATA%\Python\Python315\Scripts\yt-dlp.exe`，版本 2026.10.26，
**不在 PATH 里**，但插件能找到。

### Ollama（只有视频逐帧观看需要）

```powershell
# 1. 装
winget install Ollama.Ollama
#   或 https://ollama.com/download

# 2. 拉视觉模型（推荐 qwen3.5:4b，3.3 GB）
ollama pull qwen3.5:4b

# 3. 确认服务和模型都在
ollama list
```

**⚠️ 用 `qwen3.5:4b`，不要用 `qwen3-vl:4b`。** 后者在本机实测会返回空内容。

**可选：用远程或别的后端**。配置里改 `model.provider`：

| provider | 协议 | 适用 |
|---|---|---|
| `ollama` | `/api/generate` | 本机或远程 Ollama |
| `openai` | `/v1/chat/completions` | LM Studio / vLLM / OneAPI / 云端 |

`model.host` 填地址，`model.name` 填模型名。模型列表会自动扫描并标出是否支持视觉。

> **DSH 模型不支持视频**：`model.provider = "dsh"` 只用于文字（语义分析 / 转写后处理），
> 视频逐帧观看与识图会明确报错。要看视频请用上表的 `ollama` 或 `openai`。

### Python 侧的 Pillow

`video_watch.py` 拼图需要 Pillow。装 librosa 时通常会带上，
如果单独报「No module named PIL」：

```powershell
& $py -m pip install Pillow
```

本机实测：Pillow 12.3.0（随 librosa 一起装的）。

### 一览表

| 程序 | 缺了会怎样 | 装法 | 验证 |
|---|---|---|---|
| ffmpeg + ffprobe | 全部音视频工具不可用 | `choco install ffmpeg` / `winget install Gyan.FFmpeg` | `ffmpeg -version` |
| yt-dlp | 只能处理本地文件 | `& $py -m pip install -U yt-dlp` | 看 Scripts 目录 |
| Ollama | 视频逐帧观看不可用 | `winget install Ollama.Ollama` | `ollama list` |
| qwen3.5:4b | 同上 | `ollama pull qwen3.5:4b` | `ollama list` |
| Pillow | 拼图失败 | `& $py -m pip install Pillow` | `& $py -c "import PIL"` |

### 转写后端（二选一，或都装）

| 后端 | 怎么装 | 体积 |
|---|---|---|
| SenseVoice | sherpa-onnx + DSH 语音输入插件自带的模型 | 小 |
| Whisper | `pip install openai-whisper`，首次用自动下模型 | medium 1.4 GB |

两个都装时默认走 SenseVoice（快）；想要更准在配置页把「转写后端」改成 Whisper。
只装一个也没问题，另一个会自动跳过。

## 1.4 带数据

全部在 `%USERPROFILE%\.dsh\auris-oculi\`（可用 `DSH_HOME` 改根目录）：

> 0.40.0 改名迁移：数据目录从 `~/.dsh/xiyoungtools/` 改为 `~/.dsh/auris-oculi/`，更早的 `~/.dsh/xiyoung-toolbox/` 也会迁移。首次启动时若新目录不存在，自动把旧目录整体搬过来（标注、配置、任务记录都在内）；若新旧目录并存，**保留旧数据不动并打印警告**，不自动删除或合并。任务记录（`clip.json`/`job.json`）里写死的旧路径前缀也会改写成新目录。

```text
runs/      视频分析（报告、拼图）
clips/     截取出的片段
prosody/   韵律分析结果
labels/    标注池 labels.json   ← 最值得带
diarize/   说话人分离结果
analyze/   一站式分析结果
anchors/   used_flag 回填（哪几个锚点被用过）
cache/     下载缓存（cache/video）与复用索引（cache/prosody/reuse-index.json）
```

只想带标注池的话，拷一个文件就够：

```text
%USERPROFILE%\.dsh\auris-oculi\labels\labels.json
```

## 1.5 验证装好了

重启后：

1. 在 **设置 → 感知工具箱** 出现 **Auris Oculi 感知工具箱** 入口（不再占左侧栏快捷位）
2. 页面底部显示 `ffmpeg: OK · yt-dlp: OK · 会话工具可用`（缺 ffmpeg/yt-dlp 时对应显示「缺失」）
3. 新建会话，工具表里能看到 `toolbox_analyze`、`prosody_analyze` 等 8 个
4. 页面里的**环境检查卡片**逐项列依赖与模型；缺什么直接点对应按钮：

| 卡片条目 | 按钮做什么 |
|---|---|
| 音频分析组件 | 装 `librosa`/`soundfile`/`scipy`/`numpy`（走 pip 多源回退） |
| 语音转写组件（sherpa-onnx） | 装 `sherpa-onnx`（约 30 MB）；SenseVoice、pyannote 与 CAM++ 依赖 |
| 简繁转换（zhconv） | 装 `zhconv`（约 100 KB）；转写后处理繁简归一 |
| 声纹嵌入（Resemblyzer / CAM++） | 显示声纹后端是否可用；CAM++ 更准，resemblyzer 为兜底 |
| CAM++ 声纹模型 | 下载 `campplus`（约 27 MB）；还需 sherpa-onnx，模型缺失时按钮走下载 |
| 语音活动检测（VAD） | 装 `webrtcvad-wheels`（约 1 MB，无需 torch）；缺 `silero_vad`/`webrtcvad` 时才会提示，不要装 `webrtcvad` |
| 语音转写模型（SenseVoice） | 下载 `sensevoice`（优先 ModelScope 两个文件，失败回退官方 tar） |
| 标点模型（CT-Transformer） | 下载 `punct`（约 280 MB，`model.onnx` + `tokens.json`，落 `DSH_HOME/auris-oculi/models/punct-ct-transformer`，默认 `~/.dsh`） |
| 说话人分离模型（pyannote 后端） | 下载 `pyannote` bundle = `pyannoteSeg` + `eres2net`（约 32 MB；分段走 ModelScope，ERes2Net 走官方 GitHub） |
| yt-dlp / Ollama / 视觉模型 / ffmpeg | 见下方「外部程序」；Ollama 与本地视觉模型按当前后端标为「可选」（用 DSH 时只做文字、用 OpenAI 兼容端点时不需本机模型）；ffmpeg 没有一键下载，也没有内置镜像 |

## 1.6 只想要「耳朵」（不用视觉、不用声纹）

插件装好后默认注册 **8 个工具**。如果你的部署**只需要音频能力**，
不用改插件代码——在 DSH 的**工具白名单**里只放行这 4 个即可：

| 工具 | 为什么留 |
|---|---|
| `prosody_analyze` | 转写 + 声学数字 + 逐句锚点，「耳朵」的核心 |
| `media_clip` | 截取音频/视频片段 |
| `toolbox_job` | 查任务进度（分析是异步的） |
| `toolbox_doctor` | **建议保留**：体检依赖和模型文件。不保留的话，SenseVoice 模型缺失要等第一次跑 `prosody_analyze` 报 `no_model` 才知道 |

**在 DSH 里配置白名单**（形如）：

```json
"tools": {
  "allow": [
    "prosody_analyze",
    "media_clip",
    "toolbox_job",
    "toolbox_doctor"
  ]
}
```

这样工具面更小，也不会让人误用视觉工具（`toolbox_analyze`、`toolbox_doctor`
之外的视觉类、声纹类工具都不会出现）。

> 为什么不直接给插件加一个 `audioOnly` 开关：插件本身**不维护**自己的白名单，
> 工具放行是 DSH 宿主这一层的事。在宿主层配一次，比插件里再开一套过滤更不容易冲突，
> 也不用动 `audit-config.mjs`。

---

# 二、发布到 npm

## 2.1 一次性准备

### 注册 / 登录

```bash
npm login
npm whoami        # 确认登录了
```

如果开了两步验证，用 `npm login --auth-type=web` 走浏览器。

### 检查包名没被占

```bash
npm view dsh-auris-oculi version
```

如果返回 404，说明名字可用。如果被占了，改成 `@你的用户名/dsh-auris-oculi`：

```json
{
  "name": "@xiyoung/dsh-auris-oculi",
  "publishConfig": { "access": "public" }
}
```

> scoped 包默认是 private 的，必须显式写 `"access": "public"` 才能公开装。

### 补 `repository` 字段

发布前建议在 `package.json` 里加上（npm 页面的链接会用到）：

```json
"repository": {
  "type": "git",
  "url": "git+https://github.com/你的用户名/dsh-auris-oculi.git"
},
"homepage": "https://github.com/你的用户名/dsh-auris-oculi#readme",
"bugs": { "url": "https://github.com/你的用户名/dsh-auris-oculi/issues" }
```

没有仓库也可以不发这三个字段，只是 npm 页面上少几个链接。

## 2.2 发布前自检

```bash
npm test
npm run audit:market
npm pack --dry-run
```

`npm test` 是默认回归门槛（含 Host/Client 构建检查）；`audit:market` 核对实际 npm dry-run 清单和发布声明。`npm pack --dry-run` 只列文件，不会发布。完整测试矩阵与已知环境限制见 [TESTING.md](TESTING.md)。

## 2.3 发布

统一走 **npm staged package → 用户审核 2FA → 核实公开 → GitHub Release**：

1. 助手先 `npm stage publish --tag latest --access public`，用 `npm stage list --json` 确认 `status: staged` 并记录 stage ID。
2. 由维护者在 npm 的 Staged Packages 页面审核，或自行执行 `npm stage approve <stage-id>` 完成 2FA。助手不直接 `npm publish`、不代审、不接触长期 token。
3. 审核公开后，用 `npm view dsh-auris-oculi version dist-tags.latest gitHead` 核实；再创建正式 GitHub Release，tag 指向对应提交。
4. 只有 npm 已公开才说“已发布”；npm 暂存成功不等于已上线。`scripts/release.mjs` 的完整路径会调用 `npm publish`，不要直接运行它。

## 2.4 之后每次更新

```bash
# 更新版本号与 CHANGELOG → npm test / npm run audit:market → 提交并推送 → 打 tag
# → npm stage publish → 用户审核 2FA → 核实公开版本 → GitHub Release
```

不要直接 `npm publish`，也不要让 npm 与 GitHub Release 出现版本错位。

## 2.5 常见问题

| 报错 | 原因 | 解决 |
|---|---|---|
| `ENEEDAUTH` | 没登录 | `npm login` |
| `403 Forbidden` | 包名被占，或 scoped 包没写 `access: public` | 改名或加 `publishConfig` |
| `402 Payment Required` | scoped 包默认私有，要付费 | 加 `"publishConfig": {"access": "public"}` |
| `E409 Conflict` | 这个版本号已经发过了 | 升版本号，**不能覆盖已发布版本** |
| 发的包里少了文件 | `files` 字段没列全 | 跑 `npm pack --dry-run` 看清单 |

> **已发布的版本不能删除也不能覆盖**（24 小时内可以 `npm unpublish`，但会留记录）。所以发之前一定先 `npm pack --dry-run` 确认。

## 2.6 撤销（谨慎）

```bash
# 24 小时内可以
npm unpublish dsh-auris-oculi@0.1.0

# 或者只标记弃用，让别人看到警告
npm deprecate dsh-auris-oculi@0.1.0 "这个版本有问题，请用 0.1.1"
```

---

# 三、包结构说明

发布出去的包长这样（`package.json` 的 `files` 白名单）：

```text
dsh-auris-oculi/
├── index.js          Host 薄入口：只 re-export src/host（name / inject / apply）
├── client.js         页面构建产物（由 src/client 经 scripts/build-client.mjs 生成）
├── src/
│   ├── contracts/    契约：8 个工具名、39 条路由、53 个配置键与预设等
│   ├── core/         配置、模型、运行时、任务、体检、标注、路径
│   ├── modules/      业务域：prosody / toolbox / media-clip / speakers / maintenance
│   ├── host/         装配入口、工具注册、routes/ 路由
│   └── client/       浏览器源码（components/、pages/、api.js 等）
├── lib/
│   ├── prosody.py            Python 兼容 facade + CLI（实现转发到 lib/auris/）
│   ├── auris/                Python 实现包（analysis/features/transcription/…）
│   ├── video_watch.py        视频逐帧观看
│   ├── image_watch.py        识图
│   ├── speaker_compare.py    声纹比对
│   ├── speaker_diarize.py    说话人分离（实验性）
│   ├── list_models.py        模型列表
│   └── metric-guidance.mjs / perception-summary.mjs / prosody-reuse.mjs   Host 共用纯逻辑
├── scripts/          构建、测试、审计、发布与运维脚本（含 build-client.mjs）
├── docs/             全部文档（本文件在 docs/INSTALL.md）
├── models/README.md  模型放置说明（模型文件本身不入包）
├── cordis.patch.yml  插件注册
├── package.json
├── icon.svg
├── locale/           zh.json / en.json
├── assets/           探测图等资源
├── README.md         中文说明
├── README.en.md      英文说明
├── CHANGELOG.md
├── CONTRIBUTING.md
└── LICENSE
```

关键字段：

| 字段 | 作用 |
|---|---|
| `main` | Host 入口（根 `index.js`） |
| `exports["./client"]` | 页面入口，DSH 靠它加载 `client.js` |
| `exports["./cordis.patch.yml"]` | 插件注册文件 |
| `dsh.bundle.patch` | 指向 cordis.patch.yml |
| `dsh.client.platform` | `web` |
| `files` | 发布白名单，**少列就少发**（含 `src`、`lib`、`scripts`、`docs`、`client.js`） |
| `engines.dsh` | 兼容的 DSH 版本范围 |

---

# 四、开发时怎么改

| 改什么 | 要重启吗 |
|---|---|
| `src/client/**`（页面源码） | 先跑 `node scripts/build-client.mjs` 生成 `client.js`，刷新页面即可（插件是 `link:` 装的） |
| `client.js` | 不要手改；它是 `src/client/` 的构建产物 |
| `src/host/**`、`src/core/**`、`src/modules/**`、`src/contracts/**`（Host、工具） | 要重启 DSH |
| `lib/**/*.py`（分析脚本） | 不用，每次任务启动时重新调用（改 `lib/auris/**` 会使旧 prosody 缓存失效） |

改完想验证：

```bash
npm run check                       # node --check index.js && node --check client.js
node scripts/build-client.mjs       # 改过 src/client 后重新生成
npm test                            # Host/Client 默认回归（含 client 构建检查）
```

完整测试矩阵（Host/Client/Python/E2E）见 [TESTING.md](TESTING.md)。

Host 改动的日志看：

```text
%USERPROFILE%\.dsh\logs\ds-harness-remote\host.log
```

插件自己的错误会用 `console.error` 打上 `dsh-auris-oculi:` 前缀。

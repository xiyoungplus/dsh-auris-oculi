# 集成方接口（给别的插件接「耳朵」用）

> 更新：2026-12-16；2026-12-29 文档审计更新源码位置；2026-12-30 版本同步（当前版本 0.40.0）与命名迁移（路由前缀 `/auris-oculi/*`）
> 适用：**dsh-auris-oculi** ≥ 0.30.1
> 起因：有部署方反馈「集成时直接调 `lib/prosody.py`，能跑，但那是内部实现，
> 插件一升级就可能断」。本文把**已有的稳定入口**写清楚——不需要你猜 CLI。
> 说明：0.40.0 中 `lib/prosody.py` 只是兼容 facade + CLI，实现已拆到 `lib/auris/`；对外契约仍是下面的 HTTP 路由。
> 命名迁移：0.40.0 起路由前缀为 `/auris-oculi/*`（本文所有端点都已换成新前缀）。旧前缀 `/xiyoungtools/*` 在 0.40.0 保留一版兼容别名，**已标 deprecated**，下个版本移除；新集成请直接用 `/auris-oculi/*`。

---

## 0. 一句话

插件在 DSH 的 `webServer` 上挂了一组 `/auris-oculi/*` 路由。
**这是对外契约**（`docs/HANDOVER` 里明确写着「兼容层别动」），
比直接调 `lib/prosody.py` 稳定得多：内部脚本怎么改，路由的入参出参不变。

> 旧前缀 `/xiyoungtools/*` 在 0.40.0 仍可用（一版兼容别名，deprecated），
> 同一条路由同时挂在两个前缀下；它只保证这一版，之后请改用 `/auris-oculi/*`。

---

## 1. 连接方式

### 1.1 基址

路由挂在 **DSH 的 webServer** 上，和 DSH Web GUI 同端口。基址就是：

```
http://127.0.0.1:<DSH web 端口>
```

DSH 启动时会打印实际端口（形如 `http://127.0.0.1:60981`）。**不要写死端口**，从 DSH 的运行环境里取。

### 1.2 鉴权（重要）

所有 POST 路由都做两道检查，**从本机直连时基本无感**：

| 检查 | 规则 | 你该怎么做 |
|---|---|---|
| `Origin` 头 | 没有 Origin → **放行**；有且不是本地 → 403 | 脚本/CLI 直连**别带 Origin 头**即可 |
| `Content-Type` | POST 必须是 `application/json` 开头，否则 415 | 请求头写 `Content-Type: application/json` |

> 换句话说：**本机进程之间的调用不需要任何 token**。这是有意设计的——
> 它只服务本机，不暴露公网。（`originOK` 只防浏览器跨站伪造。）

### 1.3 错误返回

统一形态，HTTP 状态码 + JSON：

```json
{ "error": "人话说明" }
```

| 状态码 | 含义 |
|---|---|
| 400 | 入参不对（路径不存在、来源无法识别） |
| 403 | Origin 不是本地 |
| 404 | 找不到指定的任务/结果 |
| 405 | 方法不对 |
| 409 | 已有分析在跑（同一时刻只允许一个） |
| 415 | Content-Type 不是 JSON |
| 500 / 502 | 服务端/上游失败 |

---

## 2. 核心接口：跑一次韵律分析（= 只要「耳朵」）

### 2.1 提交任务

```
POST /auris-oculi/prosody
Content-Type: application/json
```

**请求体**

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `source` | string | ✅ | 本地文件路径 / http(s) 直链 / B 站链接 / BV 号 |
| `start` | number | | 只分析这一段：起点秒（可选） |
| `duration` | number | | 只分析这一段：长度秒（可选） |

```json
{ "source": "E:\\audio\\meeting.m4a", "start": 0, "duration": 60 }
```

**成功返回（200）**

```json
{ "prosodyId": "20261216143000-a1b2c3d4" }
```

> ⚠️ 这是**异步**接口：立刻返回 id，分析在后台跑。
> 同一时刻只允许一个分析任务（再发会得 409）。

### 2.2 轮询状态

```
GET /auris-oculi/prosody?id=<prosodyId>
```

**返回**（`publicProsody` 的结构，字段稳定）：

```json
{
  "id": "20261216143000-a1b2c3d4",
  "kind": "prosody",
  "source": "E:\\audio\\meeting.m4a",
  "status": "running | done | error | cancelled",
  "stage": "正在转写…",
  "createdAt": 1765948200000,
  "endedAt": null,
  "error": null,
  "summary": { "…一句话摘要…" },
  "outDir": "C:\\Users\\<你>\\.dsh\\auris-oculi\\prosody\\20261216143000-a1b2c3d4",
  "log": ["…最近 120 行…"]
}
```

> `status` 变成 `done` 后，再去拿完整结果（2.3）。

### 2.3 拿完整结果（转写 + 分段 + 数字）

```
GET /auris-oculi/prosody-curves?id=<prosodyId>
```

**返回**：整个 `prosody.json`，以下是**你真正要的字段**：

| 字段 | 类型 | 是什么 |
|---|---|---|
| `transcript` | string | **全文转写** |
| `segments` | array | **逐句分段**，每项 `{ start, end, text }` |
| `anchors` | array | **锚点表**：每句话对应原音频第几秒（把「说了什么」和「怎么说」分开） |
| `comparability` | object | **每个数字的可比范围**（跨录音可比 / 仅本条内），见 §4 |
| `summary` | object | 汇总数字（基频、语速、响度、频谱等） |

> 完整字段定义见 [metrics-guide.md](metrics-guide.md)；锚点表的 `build_anchor_table` 实现在 `lib/auris/anchors.py`（由 `lib/prosody.py` facade 重导出）。

### 2.4 取消

```
POST /auris-oculi/prosody-cancel
Content-Type: application/json

{ "id": "<prosodyId>" }
```

---

## 3. 其它可能有用的路由

### 3.1 体检

```
GET /auris-oculi/health
```

返回依赖是否齐全、模型文件在不在、磁盘占用。
**接「耳朵」之前先调这个**，能提前知道 SenseVoice 模型在不在。

### 3.2 声纹比对

```
POST /auris-oculi/speaker-compare
Content-Type: application/json

{ "a": "<路径或链接>", "b": "<路径或链接>", "extra": ["<可选>"] }
```

同步返回，和 `speaker_compare` 工具同一份实现。

### 3.3 任务列表

```
GET /auris-oculi/prosodies     # 全部韵律分析任务
GET /auris-oculi/jobs          # 全部视频分析任务
GET /auris-oculi/job?id=<id>   # 单个视频任务
```

---

## 4. 两个必须知道的坑

### 4.1 指标不能跨录音比

`summary` 里的数字**不是都能横向比**。`comparability` 字段已经标好每个数字的口径：

| 字段 | 能不能跨录音比 |
|---|---|
| `lufsIntegrated` / `lufsRange` | ✅ **能**（唯一行业标准，ITU-R BS.1770-4） |
| `dbRange` / `dbStd` / `dbSwing` / `dbJitter` | ❌ **不能**（各自除以自己峰值，只反映形状） |
| `pitchOscillation*` | ❌ 不能和 Praat 的 jitter 对照（差一个量级） |
| `semitoneRange` | ❌ 不能直接和文献「音域」比（定义不同） |

**要跨录音比音量，只用 LUFS。** 其余数字只在同一条音频内部有意义。
详见 [metrics-guide.md](metrics-guide.md)。

### 4.2 转写是可选的

`prosody_analyze` 的转写默认依赖 **SenseVoice 模型 + sherpa-onnx 包**；也可以配置 `audio.transcribeBackend: "whisper"` 使用 **openai-whisper + 模型**。
这些依赖缺一个，`transcript` / `segments` 就可能是空的，但**声学数字照常出**。

- 先用 `GET /auris-oculi/health` 看 `modelFiles.sensevoice`
- 或者调 `toolbox_doctor` 工具，它会明确告诉你缺什么、怎么装

> 2026-12-16 之前，doctor 只查 python 包不查模型文件，导致要等第一次分析才报 `no_model`。
> 这个已修：现在 `toolbox_doctor` 会直接列出「转写模型（SenseVoice）」这一项。

---

## 5. 为什么不用 `lib/prosody.py`

| | 直接调 `prosody.py` | 走 `/auris-oculi/prosody` |
|---|---|---|
| 稳定性 | ❌ 内部实现（0.40.0 起是兼容 facade + CLI），升级可能变 | ✅ 兼容层，明确「别动」 |
| 参数 | 要自己拼 CLI（`--start` / `--outdir` …） | ✅ 固定 JSON 入参 |
| 输出 | 要自己找 `prosody.json` 落哪 | ✅ `prosody-curves` 直接给 |
| 任务管理 | 要自己管进程/并发 | ✅ 插件管（含 409 互斥） |
| 日志 | 无 | ✅ `log` 字段 + `outDir` 落盘 |

**结论**：除非你需要插件没暴露的能力，否则直接用 HTTP 路由。

---

## 6. 最小集成示例（Python）

```python
import json, time, urllib.request

BASE = "http://127.0.0.1:60981"   # 换成 DSH 实际端口

def post(path, body):
    req = urllib.request.Request(
        BASE + path,
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req) as r:
        return json.load(r)

def get(path):
    with urllib.request.urlopen(BASE + path) as r:
        return json.load(r)

# 1) 提交
job = post("/auris-oculi/prosody", {"source": r"E:\audio\meeting.m4a", "duration": 60})
pid = job["prosodyId"]

# 2) 轮询
while True:
    st = get("/auris-oculi/prosody?id=" + pid)
    if st["status"] in ("done", "error", "cancelled"):
        break
    time.sleep(2)

# 3) 拿结果
data = get("/auris-oculi/prosody-curves?id=" + pid)
print(data["transcript"])
for seg in data["segments"]:
    print(seg["start"], seg["end"], seg["text"])
```

---

## 7. 关于「只想要耳朵」

如果你只要音频能力（不要视觉、不要声纹），**不需要改插件**——在 DSH 的工具白名单里只放行这几个即可：

```
prosody_analyze   # 转写 + 声学数字 + 锚点
media_clip        # 截取片段
toolbox_job       # 查任务进度
toolbox_doctor    # 体检（强烈建议保留，否则缺模型时要等报错才知道）
```

详见 [INSTALL.md](INSTALL.md) 的「只想要耳朵」一节。

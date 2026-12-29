# 切换到 npm 正式包 / 切回本地开发

把 `dsh-auris-oculi` 从「本地 link」切成「npm 正式依赖」，或反过来。

## 为什么要这个脚本

profile 里 `link:E:/.../dsh-auris-oculi` 意味着 DSH 加载的是**开发目录里的活代码**，
不是发布出去的包。锐评指出：这样「离开开发目录，别人装到的是更旧的版本」。

切到 npm 上的当前版本（如 `^0.32.5`）之后，DSH 装的是 npm 上的包——和别的机器拿到的一模一样。

## 两种模式

| 模式 | profile 依赖 | 适合 |
|---|---|---|
| `dev`  | `link:E:/.../dsh-auris-oculi` | 开发时改完就能测 |
| `npm`  | `^<version>` | 发布前验证「别人装到的那个包」 |

## 用法

**⚠ 切换前必须先关掉 DSH。** 脚本会检查，DSH 在跑就拒绝执行。

```powershell
# 切到 npm 正式包（读当前 package.json 的 version）
node scripts/switch-mode.mjs npm

# 切回本地开发
node scripts/switch-mode.mjs dev

# 只看状态，不改
node scripts/switch-mode.mjs status
```

## 安全措施

1. 改 package.json 前自动备份（`package.json.bak-<时间戳>`）
2. `pnpm install` 失败时自动恢复备份
3. 装完验证 node_modules 里的是真实目录还是 junction
4. 验证版本号对得上

## 典型流程

```
平时：dev 模式写代码、改完直接测
准备发布：
  1. 关 DSH
  2. node scripts/switch-mode.mjs npm
  3. 启动 DSH，在 UI 上验一遍
  4. 关 DSH
  5. node scripts/switch-mode.mjs dev
  6. 启动 DSH，继续开发
```

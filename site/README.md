# 插件索引（site/）

这个目录是 **DSH 插件索引**的发布源，通过 GitHub Pages 托管。

- 索引：`index.json` → 线上地址 `https://xiyoungplus.github.io/dsh-auris-oculi/index.json`
- 图标：`icons/auris-oculi.svg`（相对索引解析，限制 32 KiB 内）

## 用户怎么装

在 DSH 打开「插件 → 实验性插件 → 自定义插件索引」，
然后「发现 → 添加索引源」，填上面的索引 URL。

> DSH 不内置第三方索引源。索引是自行发布的 JSON，DSH 只校验格式、不验证声明内容。

## 发新版本后怎么更新

```bash
node scripts/sync-index.mjs          # 从 npm 拉最新版本列表，重写 site/index.json
git add site/index.json && git commit -m "chore: 刷新插件索引"
git push origin semantic-first
```

`sync-index.mjs` 会：

1. 向 npm 查每个插件的全部版本、发布时间、`engines.dsh`
2. 按版本号倒序写回（新的在前）
3. 校验必填字段、图标是否存在且不超 32 KiB

`--dry-run` 只看结果不写文件。

> **不要手改 `publishTimestamp`** —— 手填时戳一定会错，交给脚本从 npm 取。

## 部署

`.github/workflows/pages.yml` 会在 `site/**` 变动时自动部署。首次需要在仓库设置里：

**Settings → Pages → Source 选「GitHub Actions」**。

workflow 在部署前也会跑一遍同样的 JSON 校验，格式坏了会直接失败，不会把坏索引发上线。

## 索引格式要点

顶格 `format: 1`，插件字段 `name` / `versions` 必填，版本字段
`version`（SemVer）、`publishTimestamp`（Unix 秒）、`source` 必填。
完整规范见 DSH 文档 `docs/user/guide/plugin-market.zh.md`。

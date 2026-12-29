# Auris Oculi 文档索引

当前版本 **0.40.0**。这里区分**当前指南**和**研究/历史记录**；旧实验数据不会自动代表当前接口。

## 先读：当前指南

| 文档 | 用途 |
|---|---|
| [根 README](../README.md) | 定位、安装、八个工具、核心边界 |
| [项目介绍](INTRO.md) | 为什么做、能用在哪些场景、诚实的边界 |
| [安装指南](INSTALL.md) | 依赖、模型、ffmpeg、换机器、发布流程 |
| [工具手册](TOOLS.md) | 8 个工具的参数、返回字段、限制 |
| [界面说明](UI.md) | 四个标签页、报告与操作入口 |
| [配置参考](CONFIG.md) | 53 个配置项、默认值和生效路径 |
| [指标使用指南](metrics-guide.md) | dB/LUFS、音高振荡/Praat jitter 等边界速查 |
| [网络去向](网络去向.md) | 哪些本机、哪些会发给模型服务 |
| [集成方接口](INTEGRATION.md) | 其他插件/程序如何调用 HTTP 路由 |
| [开发与贡献](../CONTRIBUTING.md) | 测试、配置审计、兼容性约束 |

## 实现参考

- [实现细节](DETAIL.md)：基频追踪、非人声判定、内容分类、声纹后端等实现说明。
- [切换 npm 正式包/本地开发](switch-mode.md)：`dev` / `npm` 模式。
- [模型文件说明](../models/README.md)：可选声纹、转写、视觉模型放在哪里。
- [更新日志](../CHANGELOG.md)：每个版本改了什么。

## 研究、验证与历史快照

这些文档保留实验数据和当时的结论，**不是当前 API 规范**；当前行为以根 README、TOOLS、CONFIG、CHANGELOG 为准。

- [说话人声纹可靠性](speaker-reliability.md)：跨人/同人阈值、音频长度、设备边界。
- [情绪可行性实测](emotion-findings.md)：为什么不做情绪判断。
- [主张验证](claims-validation.md)：哪些结论被验证、哪些不能声称。
- [自研指标审计](custom-metrics-audit.md)：自研指标的测量口径和对照。
- [声音研究第二阶段探针](sound-phase2-probes.md)：分离/嵌入实验记录。
- [说话人分离路线](diarization-landscape.md)：业界方案与本地尝试。
- [视频路径审计](video-path-audit.md)：画面覆盖度与旧方案记录。
- [体验报告·文档层面](体验报告-文档层面.md)：0.30.2 的文档体验快照。
- [体验报告·功能层面](体验报告-功能层面.md)：0.30.2 的功能体验快照。
- [项目交接书](HANDOVER.md)：最后对应 0.26.0 / semantic-first 的历史交接资料。

## 发布记录

- 当前 npm `latest` 与 GitHub Release 以 [CHANGELOG.md](../CHANGELOG.md) 和 [GitHub Releases](https://github.com/xiyoungplus/dsh-auris-oculi/releases) 为准。
- 发布前必须跑 `npm test`、`npm run audit:market`；发布使用 npm staged package + 用户 2FA 审核，不能直接 `npm publish`。

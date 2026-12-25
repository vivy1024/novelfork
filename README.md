<p align="center">
  <h1 align="center">NovelFork Studio</h1>
  <p align="center">
    本地优先的中文网文 AI 写作工作台：叙述者对话写章，经纬管设定，叙事记忆管前情，节奏档案管节奏
  </p>
  <p align="center">
    <a href="https://github.com/vivy1024/novelfork/releases/latest"><img src="https://img.shields.io/github/v/release/vivy1024/novelfork?style=flat-square&color=blue" alt="Version"></a>
    <img src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20macOS-0078d4?style=flat-square" alt="Platform">
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green?style=flat-square" alt="License"></a>
    <img src="https://img.shields.io/badge/runtime-Bun%201.4.5-f472b6?style=flat-square" alt="Bun">
    <img src="https://img.shields.io/badge/TypeScript-5.x-3178c6?style=flat-square" alt="TypeScript">
  </p>
</p>

---

[下载](#下载) · [写一章的流程](#写一章的流程) · [源码开发](#源码开发) · [架构](#架构) · [文档](#文档) · [变更日志](CHANGELOG.md)

## 能做什么

- **叙述者写章**：在对话里让叙述者写下一章。它先取写前召回包，再出蓝图请你过目，写完提交入库并自动做章后结算。写作工作台实时显示流式正文。
- **经纬（静态设定）**：角色、世界观、力量体系、卷纲、伏笔，按章号可见窗口、关联级联和 Token 预算注入写作上下文。
- **叙事记忆（动态事实）**：每章写完自动抽取事件、状态、关系与故事时间，长篇写到几百章也能召回前情；抽取的事实直接生效，你在叙事记忆面板核对，可回退或撤销。
- **故事走向由你拍板**：伏笔埋设与回收、人物生死、身份揭晓、阵营反转，叙述者会在对话里问你，不擅自决定；你否决过的建议不会再提。
- **节奏档案与写作法**：剧情断档、压抑上限、高潮间隔、伏笔逾期等阈值按字数存、按本书每章字数换算章数，可选起点网文、起承转合、雪花、故事工程、英雄之旅、麦基三幕、特鲁比 22 步七种写作法。（可在「本书设置 › 本书节奏」按书选档或恢复自定义，见[节奏档案](docs/architecture/节奏档案.md)）
- **人味链**：文风蒸馏 → 本书文风预设 → 写作注入范文与声线 → AI 味自审与人文化润色 → 文风金库记录你的改稿占比。
- **写作工作流**：节点图编排的多步创作方案，可审批、可打回；工作流只能动当前工序允许的写类工具。
- **投稿风险自检**：敏感词、AI 味、格式、连续性证据化汇总，带规则来源与原文定位，只供人工复核，不替平台下结论。
- **拆书库、世界地图、媒体资产**：拆解参考书提取技法与机制卡；世界地图与战争迷雾沙盘；角色立绘与分镜等多模态素材。
- **本地优先**：书稿、数据库与密钥都在本机；支持 Anthropic / OpenAI / DeepSeek / Codex 及兼容 API。

## 下载

普通用户请从 [GitHub Releases](https://github.com/vivy1024/novelfork/releases/latest) 下载对应平台的单个文件，无需安装：

| 平台 | 文件 |
|---|---|
| Windows x64 | `novelfork-vX.Y.Z-windows-x64.exe`（旧 CPU / 部分虚拟机选 `-baseline`） |
| Linux | `novelfork-vX.Y.Z-linux-x64`、`-linux-x64-baseline`、`-linux-arm64` |
| macOS | `novelfork-vX.Y.Z-macos-arm64`、`-macos-x64` |

Windows 版是托盘应用，双击启动后打开产品窗口。每个产物旁有 `.sha256`；`.metadata.json` 供程序内自动更新校验，手动下载不需要。Windows x64 是主要核验平台，其他平台验证到交叉编译成功与目标格式。

首次使用：设置 → AI 供应商 → 填 API Key 并选默认模型 → 新建书籍（建书十一问）或打开叙述者对话。应用内「学习中心」有完整教程。

## 写一章的流程

```text
chapter.preflight   写前预检 + 召回包：经纬、近章摘要、人物状态、到期伏笔、文风与声线、节奏提醒
       ↓
chapter.blueprint   本章蓝图：场景、情节点预算、留白；经计划审批给作者过目
       ↓
Write               叙述者流式写入章节文件，编辑器实时显示
       ↓
chapter.commit      确定性审计（专名泄漏、连续性、技能硬约束）→ 落盘 → 自动派发 memory.settle
       ↓
memory.settle       抽取事件与事实（直接生效）→ 章摘要入经纬 → 卷摘要刷新 → 故事走向由叙述者问作者
```

叙述者可用 27 个小说工具（`chapter.*`、`jingwei.*`、`memory.*`、`hooks.manage`、`outline.volume`、`style.manage`、`writing.method`、`workflow.*`、`media.manage` 等），清单见[架构总览](docs/architecture/README.md) 的「叙述者工具」一节。真实调用链与已知断点见[写作闭环](docs/architecture/写作闭环.md)。

## 源码开发

依赖：Bun 1.4.5（与 Runtime `packageManager` 一致）、pnpm 10.24、Node ≥ 22.5、Chrome 或 Edge。

Runtime 不随本仓库提供，由 `pnpm runtime:sync` 按 `packages/narrafork-runtime-private/UPSTREAM.lock.json` 从公开 fork `NarraFork/novelfork-runtime`（MPL-2.0）导出到本地忽略目录：

```bash
git clone https://github.com/vivy1024/novelfork.git
cd novelfork
git config core.hooksPath .githooks   # 提交 / 推送前做公开边界检查
pnpm install                          # 根工作区只用 pnpm，不要在根目录 bun install
pnpm runtime:sync                     # 首次会克隆 fork 到 packages/.narrafork-runtime-sync/ 再导出
pnpm dev                              # 开发模式
```

| 命令 | 说明 |
|---|---|
| `pnpm dev` / `pnpm dev:frontend` | 开发入口 / 仅 Studio Vite |
| `pnpm build` | 产品前端构建 |
| `pnpm typecheck` | 全量类型检查；最后一段检查 Runtime 物化树恒有报错，只看五个产品包 |
| `pnpm test` | 全量工作区测试（需本地 Runtime） |
| `pnpm verify:changed` | 按改动包增量类型检查 + 测试，高影响改动自动回退全量 |
| `pnpm docs:verify` | 文档治理头、目录登记与相对链接检查 |
| `pnpm check:boundary` | 公开边界检查（不得提交 Runtime 物化树、密钥与用户数据） |
| `pnpm skills:bundle` | 内置写作技能打包 |
| `pnpm compile` / `pnpm compile:all` | Windows x64 单文件 / 全部 7 个平台并生成 `SHA256SUMS` |
| `pnpm runtime:sync [--check]` | 按 lock 导出 Runtime / 只检查不写入 |

需要写数据的本地验证必须用隔离实例：`bun scripts/start-isolated-verify.ts --port=4613`，不要连自己的真实数据目录。开发约定、硬边界与验证纪律见 [CLAUDE.md](CLAUDE.md)，贡献流程见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 架构

NovelFork 不在产品层另写一套通用 Agent 引擎：Agent Loop、权限、会话、工具循环与 WebSocket 由 NarraFork Runtime 承担，NovelFork 只做小说领域。

```text
NovelFork Studio（产品壳）           写作工作台、书籍 / 章节 / 经纬界面、嵌入叙述者面板
        │ /api · WebSocket
NarraFork Runtime（本地物化）        Agent Loop · Provider · 权限 · 会话 · 工具循环
        │ Product Host SPI
NovelFork Product Runtime            可信书籍绑定 · 产品路由 · 产品权限
        │
Novel Plugin + Core                  领域工具 · 写作管线 · 经纬 · 叙事记忆 · 节奏档案 · 存储
```

| 路径 | 说明 | Git |
|---|---|---|
| `packages/core/` | 通用基础设施：模型、SQLite 存储与迁移、插件契约、LLM 抽象 | 公开 |
| `packages/novel-plugin/` | 小说领域：叙述者工具、写作管线、经纬、叙事记忆、节奏档案、写作法、工作台 UI、内置技能 | 公开 |
| `packages/studio/` | 产品前端壳、工具结果卡、设置与会话 | 公开 |
| `packages/novelfork-product-runtime/` | 产品 Runtime 适配、书籍绑定、领域路由挂载 | 公开 |
| `packages/narrafork-runtime-bridge/` | 与 Runtime 的窄契约 | 公开 |
| `packages/fitness-plugin/` | 示例插件 | 公开 |
| `packages/narrafork-runtime-private/` | Runtime 物化树（仅 `UPSTREAM.lock.json` 被跟踪） | 本地忽略 |

技术栈：TypeScript 5 · Bun · pnpm workspace · React 19 · Vite · Tailwind · Hono · SQLite · Bun compile 单文件交付。

## 文档

| 文档 | 内容 |
|---|---|
| [docs/README.md](docs/README.md) | 文档目录与维护规则 |
| [docs/architecture/](docs/architecture/README.md) | 架构总览、写作闭环、节奏档案、角色内核 |
| [docs/learning/](docs/learning/README.md) | 作者教程「用 NovelFork 写书」与「网文写作课」（也在应用内学习中心） |
| [docs/maintainer/](docs/maintainer/README.md) | Runtime 升级、发版流程、视频制作 |
| [docs/planning/路线与任务.md](docs/planning/路线与任务.md) | 阶段任务与完成标准 |
| [CHANGELOG.md](CHANGELOG.md) | 版本变更 |

## 版本

当前发版 **v0.1.1**（2026-11-22）：内嵌 Runtime 升到 NarraFork 0.9.15、NovelFork 自有程序内自动更新、Windows 托盘应用与启动状态页、拆书库与后台文风蒸馏。v0.1.0 用户请手动下载 v0.1.1 替换（v0.1.0 的更新器仍指向上游 NarraFork）。

版本号自 2026-08-11 起从 v0.0.1 重新起算，此前的 v1.x–v3.6.x 追溯视为 Beta；`0.x` 仍是开发期版本。完整记录见 [CHANGELOG.md](CHANGELOG.md)。

## License

本仓库代码以 [MIT](LICENSE) 发布。本仓库不包含 NarraFork Runtime；Releases 中的可执行文件内含 Runtime，其 Runtime 部分按 NarraFork 自身条款授权，不适用 MIT，详见 [NOTICE](NOTICE)。内置技能市场收录的第三方技能按各自许可证分发，来源与许可证见 `packages/novel-plugin/skills/index.json`。

<p align="center">
  <sub>by <a href="https://github.com/vivy1024">vivy1024</a></sub>
</p>

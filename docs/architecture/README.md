**版本**: v0.1.1+
**创建日期**: 2026-12-01
**更新日期**: 2026-12-01
**状态**: current
**文档类型**: current

# 架构

产品行为的事实来源是当前源码；本目录是与之配套的说明。开发约定、硬边界与验证纪律见根 [CLAUDE.md](../../CLAUDE.md)。

| 文档 | 内容 |
|---|---|
| [写作闭环.md](./写作闭环.md) | 一章从写前召回到章后结算的真实链路、参与文件规模与已知断点 |
| [节奏档案.md](./节奏档案.md) | 节奏规则、写作法锚点、取值优先级与未接通清单 |
| [character-kernel.md](./character-kernel.md) | 角色内核设计 |
| [novelfork-frontend-final-board.html](./novelfork-frontend-final-board.html) | 前端信息架构对照板（侧栏页头、卡面纪律等组件注释引用它） |

## 包与职责

```text
NovelFork Studio（产品壳）              packages/studio
  ├─ 写作工作台、书籍 / 章节 / 经纬界面   packages/novel-plugin/src/pages
  ├─ 原生叙述者面板：运行时复用 Runtime 的 EmbeddedNarratorDockHost
  └─ /api 与 WebSocket → Runtime

NarraFork Runtime（本地物化，Git 忽略）  packages/narrafork-runtime-private
  ├─ Agent Loop、Provider、权限、会话、消息、工具循环、WebSocket
  └─ Product Host SPI → 调用产品能力

NovelFork Product Runtime                packages/novelfork-product-runtime
  ├─ 可信书籍与叙述者绑定、产品路由挂载、产品权限
  └─ 调用 Novel Plugin / Core

Novel Plugin                             packages/novel-plugin
  └─ 小说领域：领域工具、写作管线、经纬、叙事记忆、节奏档案、写作法、工作台 UI

Core                                     packages/core
  └─ 通用基础设施：模型与 schema、SQLite 存储与迁移、插件契约、LLM 抽象、通用工具函数
```

| 包 | 主要目录（非测试文件数） |
|---|---|
| `packages/core` | `models`（15）、`storage`（11，含迁移与 `embedded-migrations.ts`）、`state`（15）、`plugins`（7）、`mcp`（7）、`utils`（35）、`registry`、`llm`、`notify`、`relay`、`i18n`；`genres/` 为题材规则 |
| `packages/novel-plugin` | `src/engine`（388）、`src/handlers`（63，叙述者工具实现）、`src/routes`（40，产品 HTTP 路由）、`src/pages`（167，写作工作台）；`builtin-skills/` 为内置 `nf-*` 写作技能源 |
| `packages/studio` | `src/app-next`（119：shell、runtime、tool-results、settings、sessions、market 等）、`src/components`、`src/hooks` |
| `packages/novelfork-product-runtime` | `routes`、`services`、`adapters`（工作流工序闸等）、`db`、`policy`、`websocket` |
| `packages/narrafork-runtime-bridge` | 产品层与 Runtime 之间的类型与宿主契约 |
| `packages/fitness-plugin` | 示例插件 |

`novel-plugin/src/engine` 的主要子目录：`narrative-memory`（召回通道、结算、伏笔、卷摘要）、`jingwei`（经纬条目与仓储）、`writing-resource`（章节文件与索引）、`writing-layers`（文风预设、文风金库、声线、机制卡）、`writing-skills`、`writing-methods`、`pacing-profile`、`workflows`、`narrative-taxonomy`（伏笔债务、故事树、因果画布）、`agents`（审计与校验）、`compliance`、`dissect-library`（拆书库）、`world-map`、`media-*`、`market`、`platform`。

## 叙述者工具（27 个）

| 组 | 工具 |
|---|---|
| 写章与章节 | `book.overview`、`chapter.preflight`、`chapter.blueprint`、`chapter.commit`、`chapter.list`、`chapter.audit`、`chapter.propose_selection`、`chapter.discard_range` |
| 经纬与大纲 | `jingwei.read`、`jingwei.write`、`hooks.manage`、`outline.volume` |
| 叙事记忆 | `memory.read`、`memory.search`、`memory.graph`、`memory.events`、`memory.settle` |
| 专项与工作流 | `character.inspect`、`style.manage`、`mechanism.distill`、`book.import`、`market.radar`、`skills.manage`、`workflow.step`、`workflow.manage`、`media.manage`、`writing.method` |

清单以 `packages/novel-plugin/src/handlers/tool-registry.ts` 的 `NOVEL_READY_RUNTIME_TOOL_NAMES` 为准；线上名把 `.` 换成 `_`。产品叙述者默认不带 Bash / Terminal / Browser，按套路装载。

## 单一权威源

| 信息 | 权威源 | 其他位置 |
|---|---|---|
| 卷纲 | 经纬 `outline` 条目（`fields_json.volumes`） | `story/volume_outline.md` 仅导出 |
| 伏笔 | 经纬 `foreshadowing` 条目 | `story/pending_hooks.md` 仅导出；记忆 hook fact 只作证据 |
| 章摘要 | 经纬 `chapter-summaries` 条目（结算自动写，`layer=dynamic`） | 记忆事件摘要仅在缺失时兜底 |
| 角色 / 关系 / 世界当前设定 | 经纬对应分类 | 拆书 JSON 仅调试快照 |
| 章后事实与事件流 | Narrative Memory（`narrative_fact` / `narrative_event`） | 无 |
| 角色弧 beats | `jingwei_character_arc` | 无 |
| 文风 | 每书 `story/style_preset.json` | 旧 `style_profile.json` 只读兼容 |
| 节奏阈值 | `engine/pacing-profile/rules.ts` 默认 + book.json `pacingOverrides` | 写作法锚点作为中间层 |
| 设计令牌 | 根 `DESIGN.md` | `packages/studio/src/styles/novelfork-themes.css` 由脚本生成 |
| 诊断结果（preflight / publish / audit） | 不落盘，一次性返回 | 无 |

# NovelFork 开发约定

NovelFork 是网文小说 AI 辅助创作工作台。本文件是本仓库唯一维护的项目规则正文，描述开发、验证与发布时的长期约定；根 `AGENTS.md` 仅作为读取本文件的兼容入口，不维护另一套规则。

## 指令优先级

```text
NarraFork 宿主系统与开发者规则
  > 当前用户指令
  > 当前 Dynamic Spec 任务
  > 用户明确指定的当前 Kiro Spec
  > 本文件
  > 历史计划、历史 Spec、历史记忆与上游参考文档
```

- 当前用户指令始终可以覆盖历史架构与计划。
- 始终使用简体中文回复。
- 根 `package.json`、根 `main.ts` 和当前源码是启动、构建及运行行为的事实来源。

## 工作目录与仓库边界

日常开发**只在** `D:\DESKTOP\novelfork`（本仓库根）进行。不要把临时脱敏镜像、公开候选 worktree 或旁路目录当成主开发环境。

```text
本仓库（NovelFork 产品）
├─ 公开跟踪：产品代码、Bridge、构建与发布脚本
└─ 本地存在、Git 忽略：packages/narrafork-runtime-private/（唯一生产 Runtime 来源）

Runtime 源头权威（公开仓库，不在本仓库内）
└─ NarraFork/novelfork-runtime（NarraFork/NarraFork 的 fork，MPL-2.0）
   当前 fork 分支：novelfork/upgrade-0.9.19（头 c942186b，已推送；UPSTREAM.lock.json 指向它）
   v0.2.0 发货树 = MPL 快照 source/v0.2.0 = c942186b（v0.1.1 = a4c7c709）；当前上游锚点 release: v0.9.19 = ae7c9e668

本地辅助（均不提交）
├─ packages/.narrafork-runtime-sync/          宿主 git 库：公开上游镜像 + 公开 fork 分支（worktree 从这里开）
└─ packages/.narrafork-runtime-upgrade-0.9.19/   fork 主线 worktree（novelfork/upgrade-0.9.19）
   （升级或专项时按需开 baseline-<版本>（纯上游对照）/ upgrade-<名> / upstream-pr（经 vivy-public = vivy1024/NarraFork 提上游 PR）/ wt-<名>，用完删除）
   物化目录备份已于 2026-12-01 全部清理；回滚按 UPSTREAM.lock.json 的 commit 从公开 fork 重新 runtime:sync。
```

| 路径 | 角色 | Git |
|---|---|---|
| `packages/core/` | 通用基础设施 | 跟踪（公开） |
| `packages/studio/` | 产品前端与工作台 | 跟踪（公开） |
| `packages/novel-plugin/` | 小说领域逻辑与写作 UI | 跟踪（公开） |
| `packages/novelfork-product-runtime/` | 产品 Runtime 适配、书籍绑定、产品路由 | 跟踪（公开） |
| `packages/narrafork-runtime-bridge/` | Studio/产品层与 Runtime 的窄契约 | 跟踪（公开） |
| `packages/fitness-plugin/` | 示例/扩展插件 | 跟踪（公开） |
| `packages/narrafork-runtime-private/` | 可运行的完整 Runtime 物化树（= 公开 fork 分支内容） | **ignore，仅本地**（例外：`UPSTREAM.lock.json` 作为来源元数据被跟踪） |
| `packages/.narrafork-runtime-sync/` | 宿主 git 库：公开上游镜像 + 公开 fork 分支 | **ignore，仅本地** |
| `NarraFork/novelfork-runtime` | Runtime fork 权威仓库，当前分支 `novelfork/upgrade-0.9.15` | **独立公开仓库（MPL-2.0，不在本仓库内）** |

### 公开边界（硬约束）

- 上游 Runtime 已开源（`NarraFork/NarraFork`，MPL-2.0，2026-02 起），我们的 Runtime 定制也全部公开在 fork `NarraFork/novelfork-runtime`——**「Runtime 源码不可公开」的时代已结束**，公开边界收敛为两条：
  1. **单一权威源**：本仓库不得跟踪物化树（`packages/narrafork-runtime-private/` 仅 `UPSTREAM.lock.json` 例外）。Runtime 改动只能在 fork `NarraFork/novelfork-runtime` 的分支上落下、导出物化；两边同时长就是双权威。
- 不提交密钥、Token、`.env`、用户数据；本地辅助目录（`packages/.narrafork-runtime-*`、`.runtime-backup-*`）不进入 Git。
- 历史遗留的 `NarraFork/novelfork-runtime-private` 已于 2026-10-09 archive 只读封存（**仍存在**：`gh api` 查得 `archived=true, private=true`，`git ls-remote` 仍可读到 HEAD），不再作为 Runtime 远端。本地宿主库 `packages/.narrafork-runtime-sync` 的 `origin` 已于 2026-10-16 改指公开 fork（见 [docs/maintainer/Runtime升级.md](docs/maintainer/Runtime升级.md) 的「已知环境噪声」）。
- 边界检查：`pnpm check:boundary`（当前文件）、`.githooks/`（提交 / 推送前，`git config core.hooksPath .githooks` 启用）、公开 CI（PR 的每个提交）共用 `scripts/check-public-boundary.mjs`。
- 公开 GitHub Actions **不负责**完整 Runtime 构建。发版门禁是：主仓库本地完整测试 + 本地编译发布产物 + 用 Windows EXE 做功能核验（详见「多平台发版」）。

## 架构边界

```text
packages/studio/                     NovelFork 产品前端与通用工作台
packages/novel-plugin/               小说领域：写作、章节、Lore、Narrative Memory、工作台
packages/core/                       通用基础设施
packages/novelfork-product-runtime/  产品 Runtime 适配、书籍绑定与领域路由
packages/narrafork-runtime-bridge/   Runtime 与产品层之间的受控契约（可公开）
packages/narrafork-runtime-private/  本地 ignore：唯一生产 Runtime 物化树
```

- NovelFork 产品前端和写作工作台保持为产品界面。
- NarraFork Runtime 提供 Agent、权限、工具循环、会话持久化和实时通信等后端能力。
- 小说领域逻辑归属 `packages/novel-plugin/`；`core`、`studio` 与 Bridge 仅提供通用契约和宿主能力。
- Runtime 通过受控产品契约及可信书籍绑定访问小说数据；前端或模型不应直接构造书籍路径、项目或 narrator 标识。
- `packages/narrafork-runtime-private/CLAUDE.md` 只是上游迁入树内的参考，**不能**覆盖本文件或当前产品决策。
- 包内目录、叙述者工具清单与写作闭环的说明在 [docs/architecture/](docs/architecture/README.md)；本文件只放约定与硬边界。

## 在 NovelFork 里怎么开发

### 1. 起手必做

1. 工作目录确认在仓库根：`D:\DESKTOP\novelfork`。
2. 需要完整本地可运行能力时，确认 `packages/narrafork-runtime-private/` 已物化存在（唯一生产 Runtime，来源为公开 fork `NarraFork/novelfork-runtime` 的 fork 分支，经 `pnpm runtime:sync` 导出）。
3. 先读当前用户目标与相关源码/报错；不要假设旁路仓库或历史计划就是待办。

### 2. 改哪里

| 目标 | 优先改动位置 |
|---|---|
| 写作工作台 / 书籍章节 UI | `packages/studio/`、`packages/novel-plugin/` |
| 叙述者领域工具 | `packages/novel-plugin/src/handlers/`（注册在 `tool-registry.ts`，入参在 `src/tool-schemas.ts`） |
| 节奏阈值 | `packages/novel-plugin/src/engine/pacing-profile/rules.ts`，业务代码经 `pacingChapters` / `pacingValue` 取值 |
| 内置写作技能 | `packages/novel-plugin/builtin-skills/`（改完 `pnpm skills:bundle`） |
| 作者教程 | `docs/learning/`（改完重新生成 learning-contribution） |
| 书籍绑定、产品权限、产品 API | `packages/novelfork-product-runtime/` |
| 通用模型/存储/插件契约 | `packages/core/` |
| 与 Runtime 的类型/面板契约 | `packages/narrafork-runtime-bridge/` |
| Runtime 通用接入补丁 / 嵌入面板 / Product Host SPI | **公开 fork** `NarraFork/novelfork-runtime` 的 fork 分支（宿主库 `packages/.narrafork-runtime-sync` 开 worktree 改动），提交推送后经 `pnpm runtime:sync` 导出物化目录 |
| Runtime 本体行为 | 上游 `NarraFork/NarraFork`（公开，MPL-2.0）；升级见「Runtime 上游同步与 Fork 升级」，**禁止**为图方便把产品逻辑写进 Runtime fork 层解决（fork 层只放接入补丁） |

### 3. 实现原则

1. 选择当前任务需要的最小改动。
2. 沿用现有模块边界、类型约定和错误处理方式。
3. 需要独立调查或隔离上下文时再使用 subagent；不把 subagent、Skill 或计划流程当成固定步骤。
4. 不以 mock、假数据或临时旁路代替真实能力。
5. 未经授权不 `git reset --hard`、不清理用户工作区、不强制推送、不删除数据库文件。

### 4. 验证

- 后端：真实 HTTP/API、运行日志或目标测试。
- 前端：实际启动应用并用 Browser 验证；必要时保留截图。
- 打包：`pnpm build` / `pnpm compile` 等当前 scripts；发版前用生成的 Windows EXE 做功能核验（见「多平台发版」）。
- 单包检查：`pnpm --dir packages/<包> run typecheck`、`pnpm --dir packages/<包> exec vitest run <文件>`；按改动增量：`pnpm verify:changed`。
- `pnpm typecheck`（= `typecheck:full`）最后会检查 Runtime 物化树，那部分恒有报错（缺构建期生成文件或依赖），只看 core / bridge / novel-plugin / studio / product-runtime 五个包。
- 改了 `docs/` 跑 `pnpm docs:verify`；改了 `docs/learning/` 还要 `bun scripts/generate-learning-contribution.ts`；改了 `builtin-skills/` 要 `pnpm skills:bundle`。
- 类型检查是辅助证据；用户可见功能要有实际运行证据。
- **不要**用公开 CI 代替本地 Runtime 完整能力验证。

#### 隔离验证实例（写数据前必读）

任何需要注册账号、改用户偏好或写数据的验证，**必须**用隔离实例：

```bash
bun scripts/start-isolated-verify.ts --port=4613
# 前端连它：NOVELFORK_RUNTIME_PORT=4613 pnpm run --cwd packages/studio dev
```

只设 `NOVELFORK_PROJECT_ROOT` **不构成隔离**。`main.ts` 把 `NOVELFORK_RUNTIME_DIR` 与 `NOVELFORK_STORAGE_DB_PATH` 默认到 `NOVELFORK_HOME`（未设置时为 `~/.novelfork`；用户可能已把它指向其他盘的真实数据），因此账号、用户偏好仍会写进用户真实的 `<NOVELFORK_HOME>/.runtime/narrafork.db`。历史上已有多个测试账号因此残留在用户库里。必须同时设置的变量：`NOVELFORK_HOME`、`NOVELFORK_PROJECT_ROOT`、`NOVELFORK_BOOKS_ROOT`、`NOVELFORK_RUNTIME_DIR`、`NOVELFORK_SESSION_STORE_DIR`、`NOVELFORK_STORAGE_DB_PATH`（上面的脚本已固化）。

Runtime 的 `NARRAFORK_HOME` 由 `main.ts` 从 `NOVELFORK_RUNTIME_DIR` 推导并强制覆盖；用户环境里继承的 `NARRAFORK_HOME` 属于同机独立运行的 NarraFork 宿主，产品不得读取。直接在 `packages/narrafork-runtime-private/` 里跑 `bun test` 时，先清掉继承的 `NARRAFORK_HOME` 与 `NOVELFORK_HOME`（`env -u NARRAFORK_HOME -u NOVELFORK_HOME bun test ...`）：测试 preload 遇到继承的 `NARRAFORK_HOME` 会报错，但 `bun test` 不会因此中止，后续测试文件会打开那个宿主的真实数据库。`pnpm test` 已处理这一点。

其他约束：

- 端口避开用户常用的 `4567` 与开发 Runtime 的 `7778`；验证前先确认目标端口没有正在运行的实例，不要连到用户自己的进程上。
- 始终带 `NOVELFORK_NO_BROWSER=1`，不弹窗占用用户屏幕。
- 验证结束后停掉自己启动的全部进程并清理临时数据目录。
- 已经写进用户真实数据库的残留数据，属于用户数据：先如实报告并取证（影响了哪些表、哪些行），**取得明确授权后**才能删除，并先导出可回滚的行快照。

### 5. 交付

简要说明：实际修改的文件与行为；实际执行的验证；已知限制或未完成项。

## Skill 使用原则

NarraFork 宿主的 Skill 机制是方法论补充，不是另一套任务或审批系统。宿主规则和当前任务始终优先。

- 顶层对话由宿主处理 `arming-thought`；它只用于建立事实优先的工作方式，不创建额外任务或计划。
- 信息不足、需要一手事实时使用 `investigation-first`；已有明确源码、日志或验收证据时不重复调用。
- 存在多个冲突目标、根因或优先级不清时使用 `contradiction-analysis`；资源和注意力分散时使用 `concentrate-forces`。
- 方案需要真实运行验证或迭代时使用 `practice-cognition`；阶段验收、评审或收到明确反馈时使用简短的 `criticism-self-criticism`。
- 只有确有对应场景时使用 `overall-planning`、`mass-line`、`protracted-strategy` 或 `spark-prairie-fire`。
- UI 实现才使用 `shadcn`；寻找可复用组件时使用 `shadcn-component-discovery`；完成自定义 UI 后使用 `shadcn-component-review`。
- 用户引用某个 slash command 或明确点名 Skill 时，调用对应 Skill。
- 一次选择最少且最相关的 Skill。Skill 不能改变用户目标、扩大范围、替代真实验证，或自动创建任务、记忆、提交和发布。

## 任务与规划

- 对非平凡执行工作，使用 `spec://tasks.json` 记录当前任务；保持一个明确的 `doing` 主任务。
- 任务应包含目标、范围和可验证完成条件。
- `spec://index.md` 可记录当前有效的事实和简短设计说明。
- Kiro requirements/design/tasks 仅在用户明确指定为当前工作时作为执行规格。
- `.narrafork/plan-*.md`、历史 Kiro Spec、Engram 与 `.narrafork/memory/` 用于查阅背景，不自动构成待办事项。
- `spec://behavior_fence` 仅在用户明确要求记录持久行为约束时修改。

## Runtime 接入原则

- Runtime 负责 narrator、消息、工具调用、权限、WebSocket 恢复和运行时状态。
- NovelFork 继续管理书籍、章节、Lore、Narrative Memory 与写作业务数据。
- 复用 Runtime 的 Agent Loop、Permission、Prompt、Compact、WebSocket 和 Tool Executor；不要平行实现第二套通用 Agent 引擎。
- 书籍与 Runtime 的关联必须经由服务端可信绑定解析，并在读取、执行和写入时遵守访问控制。
- Runtime 接入不自动触发前端替换、数据迁移、旧功能删除或发布；这些工作需要独立任务。

### Runtime、Studio 与小说产品的实际组合

```text
NovelFork Studio（产品壳）
  ├─ 写作工作台、书籍/章节/Lore 界面：Novel Plugin
  ├─ 原生叙述者面板：运行时复用 Runtime 的 EmbeddedNarratorDockHost
  └─ API / WebSocket：连接 NarraFork Runtime

NarraFork Runtime（本地 ignore 的物化树；源头在公开 fork NarraFork/novelfork-runtime 的 fork 分支）
  ├─ Agent Loop、Provider、权限（统一 ACL 内核）、会话、消息、工具循环、WebSocket 与运行时状态
  ├─ 维护 NarratorPanel 的核心行为、状态与通用前端依赖
  └─ 经由 Product Host SPI 调用 NovelFork 产品能力

NovelFork Product Runtime
  ├─ 解析服务端可信的书籍与 narrator 绑定
  ├─ 提供产品路由、领域工具、访问控制与产品上下文
  └─ 调用 Novel Plugin / Core 管理书籍、章节、Lore 与 Narrative Memory
```

- **Runtime 的职责**：拥有 Agent 真实执行、Provider、权限、会话、消息、通用工具执行器和实时连接。禁止在 Studio、Novel Plugin 或 Product Runtime 中平行实现第二套通用 Agent Loop、权限系统或消息同步层。
- **NovelFork 的职责**：`novel-plugin`、`core`、`novelfork-product-runtime` 拥有书籍、章节、Lore、Narrative Memory、写作业务、领域工具和产品权限。Runtime 不得直接承载这些产品数据、迁移或业务路由。
- **Studio 的职责**：产品壳与写作界面；开发环境通过 Vite 代理把 `/api` 与 WebSocket 转给 Runtime（默认端口 `7778`）；生产由 Runtime 服务 Studio 产物。产品验收必须使用已认证的 Studio 浏览器上下文。
- **原生面板复用**：`RuntimeNarratorPanelMount` 必须运行时复用 Runtime 的 `EmbeddedNarratorDockHost`，而不是复制/mock `NarratorPanel`。NovelFork 只通过正式扩展点注入 capability 守卫、可信书籍上下文和领域工具结果渲染。
- **受控 Bridge**：`packages/narrafork-runtime-bridge/` 是稳定窄契约层。Vite/Vitest 运行时 alias 可解析到本地 Runtime 真实实现；TypeScript 类型契约只依赖 Bridge，禁止在 Studio `tsconfig` 用 `@frontend/*` / `@shared/*` 宽映射扫进整个 Runtime 前端树。
- **可信绑定**：前端、模型或工具调用不得自行拼装书籍路径、项目路径或 narrator 标识。

## Runtime 上游同步与 Fork 升级（严格）

Runtime 自 2026-10-08 起采用**公开线 git fork 模式**：

```text
NarraFork/NarraFork              上游公开 main（MPL-2.0，无 tag；版本锚点 = main 上 release: vX.Y.Z 提交）
        │ git merge（常规三方）／历史再被重写时退回树级移植
NarraFork/novelfork-runtime      公开 fork，分支 novelfork/upgrade-<版本>
        │ git archive（pnpm runtime:sync）
本地物化 packages/narrafork-runtime-private/   fork 分支导出物（gitignore，只认 UPSTREAM.lock.json）
        ▲
宿主库 packages/.narrafork-runtime-sync/   公开上游镜像 + 公开 fork 分支，worktree 从这里开
```

硬规则：

- 不直接改物化目录：改动在宿主库 fork 分支提交 → 推送公开 fork → 更新 `UPSTREAM.lock.json` → `pnpm runtime:sync` 导出。
- `runtime-migrations/` 在 fork 仓库与物化目录各有一份，`server/db/run-migrations.ts` 优先读它；新迁移必须两处同步，**不要往上游的 `drizzle/` 加文件**。
- 远端一律 HTTPS（本机 SSH 被代理阻断）。
- MPL 快照：`source/vX` 分支必须等于 vX 实际发货 EXE 里的 Runtime 树，只追加不 force-push，发版前一刻核对。
- 判断合并是否引入问题，要与**纯上游同锚点基线** worktree 对照，不看绝对错误数（物化树 tsgo 因 codegen 产物缺失恒红）。

完整升级步骤、已知锚点、已知环境噪声（宿主库假的 2689 个已修改、`memory-snapshot.test.ts` 卡死、`pool-user-browser` 会弹窗等）与变迁历史见 [docs/maintainer/Runtime升级.md](docs/maintainer/Runtime升级.md)。

## 单一权威源（硬纪律）

每类信息只有一个权威源；其他位置只能是**导出物**或**派生视图**，不得双向同步。

| 信息 | 唯一权威源 | 其他位置的角色 |
|---|---|---|
| 卷纲 | 经纬 `outline` 条目（`fields_json.volumes`） | `story/volume_outline.md` 仅导出 |
| 伏笔 | 经纬 `foreshadowing` 条目（状态存 `fields_json`） | `story/pending_hooks.md` 仅导出；记忆 `hook` fact 只作证据 |
| 章摘要 | 经纬 `chapter-summaries` 条目（章后结算自动写入，`layer=dynamic`） | 记忆事件摘要仅在经纬缺失时兜底 |
| 角色/关系/世界「当前设定」 | 经纬对应分类（`layer=dynamic` 可变） | 拆书 JSON 仅调试快照 |
| 章后事实与事件流 | Narrative Memory（`narrative_fact` / `narrative_event`） | 无文件权威源 |
| 角色弧 beats | `jingwei_character_arc` | 无 |
| 文风 | 每书一份 `story/style_preset.json`：通用写法、带证据及审核状态的来源规则/范文、本书声音与原则、统计指纹、作者硬约束（`customConstraints`）。指南由已确认且可迁移的规则派生；本书设定仍归经纬 | 旧 `story/style_profile.json` 仅在没有新预设时只读兼容，首次显式保存后不再生效；导入正文不得覆盖文风。自动蒸馏与按场景范文检索见 T2.2 / T2.4；硬约束不进合成指南，只随人文化润色与划词 AI 的叙述者指令注入 |
| 节奏阈值（章数 / 字数 / 比例） | `packages/novel-plugin/src/engine/pacing-profile/rules.ts` 默认值 + `presets.ts` 命名档位（book.json `pacingPreset`）+ book.json `pacingOverrides` 作者覆写；写作法锚点为中间层 | 业务代码不得另写节奏数字；旧字段 `foreshadowDebtThresholds` 只读映射为伏笔两条规则 |
| 设计令牌 | 根 `DESIGN.md` | `packages/studio/src/styles/novelfork-themes.css` 由 `design:tokens` 生成 |
| 诊断结果（preflight / publish / audit） | 不落盘，一次性返回 | 无 |

配套规则：

- **发现重复表达时删掉弱的一方，不加同步逻辑。**
- **能派生的状态不存储**（如伏笔阶段应由推进记录算出，而非另存一列）。
- 分类的层级由 `CATEGORY_META.defaultLayer` / `allowCanon` 表态决定，不靠内容正则猜测；随剧情推进的分类禁止写 canon。
- **机器抽取的事实直接生效**：写 `layer=dynamic`，不扣成待审；作者在叙事记忆面板核对，可在修订历史回退、回收站撤销。只有抽取置信度不足或本书显式开启「高风险先进待确认」时才进待确认。
- **故事走向由叙述者问作者**：伏笔埋设与回收、人物生死、身份揭晓、阵营反转这类决定，用 `AskUserQuestion` 在对话里问，不新增待审队列或审批面板。作者否决过的建议记入否决记忆，不再重复提。
- 「作者挑选采纳」类流程保留人工确认：文风蒸馏规则、中观机制卡、拆书暂存、角色声线。
- AI 可以就地修改 canon 条目（`jingwei.write update` + `confirmCanonEdit=true`），覆盖正文必须带 `reason` 并记入修订历史；layer 降级与硬删仍拒绝。
- 所有拦截与告警必须带 `explanation`（发生了什么 / 为什么要看 / 建议怎么做）；前端与叙述者不得按 code 自造文案。

## 交付定义（DoD 补充）

- **旧入口必须同步下线**：新功能取代旧功能时删除旧入口，不允许侧栏/面板新旧并存。
- **半成品默认隐藏**：做不完的功能标注实验性并默认不可见，不摆在正式 UI 里误导用户。
- 工具在 `tool-registry` 声明的 `renderer` 必须已在 Studio 侧注册，或显式声明走 generic。

## 代码质量与安全

- 先读取事实再作判断，避免基于假设修改行为。
- 保持用户已有的工作区改动；未经授权不还原、删除或覆盖。
- 使用宿主提供的代码图谱、文件搜索和编辑工具；工具名称和参数以当前宿主实际提供的版本为准。
- 数据库结构变更遵循目标 package 的 schema 与迁移生成流程；不手改生成迁移，不删除数据库文件。
- 产品库迁移（`packages/core/src/storage/migrations/`）新增或改动后运行 `bun scripts/generate-embedded-migrations.ts` 重新生成 `embedded-migrations.ts`（EXE 唯一的迁移来源），不要手改。迁移校验和连注释一起算；嵌入副本与文件走样会让开发环境与 EXE 迁移过的库互相打不开，一致性测试会逐字比对。已应用的迁移文件不要再改。
- 不提交密钥、Token、`.env`、用户数据，以及 Runtime/overlay 私有源码。

## 常见错误行为（不可重犯）

1. **别把调研/了解当成被要求的任务**：用户说"看看 X"时，是要你了解 X 然后按用户真正的目标行动，不是要你写一份审计报告。
2. **别替用户做决定后再问确认**：用户说"你来做"就直接做；只在需要不可逆操作或真的缺信息时问。
3. **别在同一个会话里重复解释同一个阻塞**：blocked 任务如果自己能解就解，只报告一次。
4. **构建和测试路径以根 package.json scripts 为准**：不要自行猜测命令。
5. **全程中文回复**：包括 commit message、注释、文案，除非代码本身是英文变量名。
6. **不要操作用户正在使用的屏幕**：不启动 GUI、不打开浏览器窗口、不移动鼠标，除非明确授权。
7. **不要把视频制作停在"写完代码"**：必须 headless 渲染出 MP4 并报告路径。
8. **不要用用户的真实数据库做验证**：需要注册账号或写数据时用 `bun scripts/start-isolated-verify.ts`；只设 `NOVELFORK_PROJECT_ROOT` 会把测试账号写进 `~/.novelfork/.runtime/narrafork.db`（详见「隔离验证实例」）。

## Git 与发布

- 不执行 `git reset --hard`、`git checkout --`、`git clean`、强制推送、历史重写或其他破坏性操作，除非用户明确授权。
- 只有在用户明确要求时才创建 commit、push、tag 或 Release。
- 主仓库提交不得重新引入 `packages/narrafork-runtime-private/` 的源码；该目录仅 `UPSTREAM.lock.json` 被跟踪，提交它需 `git add -f` 并逐次核对暂存集只含这一个文件。
- Runtime 本体变更：先在宿主库的 fork 分支上提交、推送到公开 fork `NarraFork/novelfork-runtime`，再更新 `UPSTREAM.lock.json` 并 `pnpm runtime:sync` 导出物化目录。私有仓已 archive（2026-10-09），不再作为远端；overlay submodule 已于 2026-09-17 随目录与远端仓库一并移除（`.gitmodules` 现为空文件）。
- 推送主仓库前跑 `pnpm check:boundary`（启用 `.githooks` 后自动检查即将推送的每个提交）。
- **改动 `.github/workflows/` 的推送需要 `workflow` 权限。** 本机 `git` 默认用 Git Credential Manager 的令牌，没有这个权限，GitHub 会拒收并报 `refusing to allow an OAuth App to create or update workflow ... without workflow scope`（新增、修改、删除工作流文件都算）。做法：先一次性执行 `gh auth refresh -h github.com -s workflow`（按提示在浏览器确认），之后这类推送改用 gh 的凭据：`git -c credential.helper= -c "credential.helper=!gh auth git-credential" push origin master`。不涉及工作流文件的推送不受影响。一次推送多个分支或标签时，只有含工作流改动的那个会被拒、其余照常推上去，必须逐行核对推送输出。
- 发布前完成与改动相称的本地构建/测试，并用 Windows EXE 做发版前功能核验。
- 公开仓库可见性变更前，必须确认：当前 tip 无私有 Runtime 源码，且历史策略已明确（清理历史或接受风险——默认不接受历史泄露）。

### 多平台发版

发布 7 个产物（Windows x64 / x64 baseline、Linux x64 / x64 baseline / arm64、macOS arm64 / x64），全部在 Windows 本机交叉编译。硬规则：

- 编译用的 Bun 必须与 Runtime `packageManager` 一致（当前 1.4.5），且要**前置 PATH** 跑整条链，嵌套 spawn 的子进程也会做版本检查。
- 用当次编译出的 `windows-x64.exe` 做无头核验，必须含**真实库副本升级**与**空库冷启动**两条路径；带 `NOVELFORK_NO_BROWSER=1` 与临时 `NOVELFORK_HOME`；停进程只按自己启动的 PID。
- 程序内自动更新依赖：tag 用 `v<semver>`、版本号递增、Release 不标 prerelease、7 个 `<产物>.metadata.json` 必须随产物上传。
- `.build-tmp/` 是构建脚本常驻 scratch 目录，大扫除时不得删除。

命令矩阵、步骤、Worker 入口契约、交叉编译前置条件与 EXE 绑定 IPv6 loopback 等细节见 [docs/maintainer/发版流程.md](docs/maintainer/发版流程.md)。

## 当前方向与近期改动（快照：2026-12-25）

本节是状态快照，便于协作者对齐。「后续方向」须经当前用户确认后才执行，不自动构成待办；与当前指令冲突时以当前指令为准。内容过时后直接改写本节，不追加历史。

### 当前版本

- 最新正式发版 **v0.2.0**（2026-12-25，tag `v0.2.0`，22 个资产含 7 个 `.metadata.json`）：内嵌 Runtime 0.9.15 → 0.9.19（fork `novelfork/upgrade-0.9.19` @ `c942186b`，Bun `1.4.5`）、全站极简高反差书房界面与 `check:ui` 静态门禁、分层世界地图 v2 与 Phaser 4 跨尺度沙盘、工作流 ⇄ 离线 draw.io 无损双向协同、写作闭环收敛/节奏档案/三态披露及统一媒体资产库（27 个小说工具）。详见 `CHANGELOG.md` 的 v0.2.0 节。
- 上一正式发版 **v0.1.1**（2026-11-22，tag `v0.1.1`，22 个资产含 7 个 `.metadata.json`）：内嵌 Runtime 0.9.11 → 0.9.15、NovelFork 自有自动更新、启动状态页、长任务实时进度与可中断、文风蒸馏后台化、工作流原生写入越界拦截。
- 上游 PR NarraFork/NarraFork#576、#577 已于 2026-11-24 合并；下次升级 fork 时去掉对应补丁。

### 仍有效的长期事实

| 主题 | 内容 |
|---|---|
| 主题与设计令牌 | 五套书房主题（绿格稿纸默认 / 书函藏青 / 夜更烛光 / 朱砂印谱 / 天青汝窑），各含浅色深色，嵌入的 Runtime 界面一同切换（`runtime-host-theme.css`）。令牌唯一权威源是根 `DESIGN.md`，`pnpm --dir packages/studio run design:tokens` 生成 `novelfork-themes.css`，测试校验一致 |
| 叙述者工具 | 27 个小说工具（`handlers/tool-registry.ts` 的 `NOVEL_READY_RUNTIME_TOOL_NAMES`，在 v0.1.1 的 25 个之上加了 `media.manage`、`writing.method`）；产品叙述者默认不带 Bash / Terminal / Browser，按套路装载。清单与分组见 [docs/architecture/README.md](docs/architecture/README.md) |
| 写作闭环 | `chapter.preflight` → `chapter.blueprint` → Runtime `Write` → `chapter.commit`（内部跑审计、落盘并自动派发 `memory.settle`）。真实链路与已知断点见 [docs/architecture/写作闭环.md](docs/architecture/写作闭环.md) |
| 节奏档案 | 节奏阈值由 `engine/pacing-profile` 解析（作者旧手调数值 > 本书节奏档位 > 写作法锚点 > 规则默认，字数按本书每章字数换算章数）。作者入口在「本书设置 › 本书节奏」：只选「快节奏爽文 / 标准 / 慢热长线」三档（`presets.ts`，存 book.json `pacingPreset`），界面不显示阈值数字；叙述者经 `writing.method` 的 `pace` 动作按书代选。旧书留有手调阈值时显示「自定义」；选档只停用并保留旧值，切回自定义可原样恢复。残留清单见 [docs/architecture/节奏档案.md](docs/architecture/节奏档案.md) |
| 伏笔 | 债务判定收敛到 `foreshadow-debts`，阈值来自节奏档案：默认 1 万字进入留意、3 万字判逾期（每章 3000 字时约 4 / 10 章）；旧字段 `foreshadowDebtThresholds` 仍映射为这两条覆写 |
| 工作流 | 方案是节点图（起点 / 工序 / 汇合 / 终点，按结果分支、打回上游），分草稿 / 已发布并带版本号；越出当前工序的写类小说工具会被拦下（只约束小说工具） |
| 画布 | 工作流画布与故事树统一用 React Flow；视口按「作品 + 视图」记在浏览器里，节点坐标不存（工作流方案的节点位置除外） |
| 仓库历史 | 2026-09-27 改写过本仓库全部分支与标签的历史，此前的提交号全部失效：旧 clone 不要再推送，查历史以新提交号为准 |

### 后续方向

完整任务与完成标准见 [docs/planning/路线与任务.md](docs/planning/路线与任务.md)，参考依据见 [docs/research/参考项目学习-2026-09.md](docs/research/参考项目学习-2026-09.md)：

- 收口本轮大改造：节奏档案按书接通与作者入口、写作闭环断点（旧工具名文案、结算结果卡、待审残留文案）、分批提交。
- 阶段 10 · v0.2.0 发版抛光：实机验收与 CHANGELOG、浮层与表单控件巡检、多平台发版准备（发版须作者明确指令）。
- 阶段 11 叙事时空可视化 → 阶段 12 本体与双时态记忆 → 阶段 13 生态增值出口（卷末视频、人物档案卡、分镜预演）。
- 定位不变：面向公开用户发布；通用能力归 Runtime，NovelFork 只做小说领域。学参考项目的机制不抄原文：PlotPilot（Commons Clause）、笔枢 / Scriverse / InkOS（AGPL）、MuMuAINovel（GPL）的代码与提示词不进仓库。

## 持久记忆

Engram 仅在宿主提供时使用（Claude Code 已配置；Devin Desktop 当前没有），用于保存对后续工作有长期价值的信息，例如：

- 已验证的 bug 根因和修复；
- 已确认的架构或产品决策；
- 影响安全、数据一致性或实现路径的稳定约束。

临时调查、未验证方案和普通操作不需要持久化。需要修订既有记录时，更新对应事实，避免形成相互矛盾的重复结论。

## 视频制作

视频任务全程 headless，不操作用户屏幕，物料不写入本仓库，交付必须含渲染出的 MP4。工具链、引擎选择与制作规范见 [docs/maintainer/视频制作.md](docs/maintainer/视频制作.md)。

## 常用事实来源

| 问题 | 首选来源 |
|---|---|
| 当前目标与验收 | 当前用户指令、当前 Dynamic Spec 任务 |
| 运行、构建与打包命令 | 根 `package.json` |
| 颜色、字体、圆角等设计令牌 | 根 `DESIGN.md`（生成 `packages/studio/src/styles/novelfork-themes.css`） |
| 产品与包边界 | 本文件与当前源码 |
| 函数位置、调用链、影响范围 | 代码图谱工具或 `docs/codegraph/CODEMAP.md`（当前未生成，先跑 `pnpm codegraph`） |
| 小说写作流程 | `packages/novel-plugin/` 的当前实现与测试；链路说明见 `docs/architecture/写作闭环.md` |
| 节奏阈值 | `packages/novel-plugin/src/engine/pacing-profile/rules.ts`；接通情况见 `docs/architecture/节奏档案.md` |
| 文档目录与治理规则 | `docs/README.md`（`pnpm docs:verify` 校验） |
| Runtime 行为 | 本地 `packages/narrafork-runtime-private/`（勿提交） |
| Runtime 物化来源与升级历史 | `packages/narrafork-runtime-private/UPSTREAM.lock.json` 的 `provenance` 字段 |
| Runtime fork 分支与上游镜像 | 宿主库 `packages/.narrafork-runtime-sync/`（`upstream-public` = 公开上游镜像，fork 分支与私有血统完整历史同库） |
| 上游 Runtime 源码对照 | 上游公开无 tag：从宿主库 `git worktree add` 检出 main 上的 `release: vX.Y.Z` 锚点或 fork 分支，不要另行 clone |
| Runtime 升级、发版、视频的操作流程 | `docs/maintainer/` |
| 历史背景 | `docs/archive/`、Kiro、Engram 与历史计划，且须与当前指令核对 |

**版本**: v0.1.1
**创建日期**: 2026-10-08
**更新日期**: 2026-12-01
**状态**: current
**文档类型**: current

# Runtime 上游同步与 Fork 升级

从根 [CLAUDE.md](../../CLAUDE.md) 下沉（2026-12-01）。硬边界（单一权威源、不得跟踪物化树）仍以 CLAUDE.md 为准，本文是操作流程与历史。

Runtime 自 2026-10-08 起采用**公开线 git fork 模式**（此前的私有线流程及更早的 archive+overlay 重放均已停用，留档在本节末「变迁历史」）：

```text
NarraFork/NarraFork              上游公开 main（MPL-2.0，无 tag；版本锚点 = main 上 release: vX.Y.Z 提交）
        │ git merge（常规三方）／历史再被重写时退回树级移植
NarraFork/novelfork-runtime      公开 fork，分支 novelfork/upgrade-<版本>
        │ git archive（pnpm runtime:sync）
本地物化 packages/narrafork-runtime-private/   fork 分支导出物（gitignore，只认 UPSTREAM.lock.json）
        ▲
宿主库 packages/.narrafork-runtime-sync/   公开上游镜像 + 公开 fork 分支，worktree 从这里开
```

- fork 层 = product-host SPI + runtime-migrations + 宿主组件 + 嵌入宿主接线；逐文件明细与移植记录见 `UPSTREAM.lock.json` 的 `provenance`。
- 本地物化目录是 fork 分支的**导出物**：不直接改物化目录；改动在宿主库 fork 分支提交 → 推送公开 fork → 更新 `UPSTREAM.lock.json` → `pnpm runtime:sync` 导出。物化目录不进公开仓库（例外 `UPSTREAM.lock.json`）。
- `runtime-migrations/` 在 fork 仓库与物化目录各有一份：`server/db/run-migrations.ts` **优先读 runtime-migrations/**（fork 层资产），新迁移必须两处同步。
- **远端都用 HTTPS**：本机 SSH 被代理阻断（`Connection closed by 198.18.0.18`），`git@github.com:` 形式的 remote 会直接失败。

## 升级流程（当前有效，2026-10-08 起为公开线流程）

上游 Runtime 已开源（`NarraFork/NarraFork`，MPL-2.0，main 无 tag，版本锚点 = main 上 `release: vX.Y.Z` 提交）。fork 已切换到公开线（0.8.3 由树级移植完成，见 [Runtime-0.8.3-升级评估](../archive/runtime-upgrades/Runtime-0.8.3-升级评估.md) 与 [上游开源跟进策略](../archive/runtime-upgrades/上游开源跟进策略.md)）。

1. `GIT_DIR=packages/.narrafork-runtime-sync git fetch upstream-public main`，例行先查锚点：`git log --grep='^release: v' upstream-public/main`；再查历史连续性：`git merge-base --is-ancestor <上次基点> upstream-public/main`——若上次基点不在公开历史（上游又重写了），退回树级移植而非 merge。
2. 从公开锚点开分支 `novelfork/upgrade-<版本>`（worktree 放 `packages/.narrafork-runtime-upgrade-<版本>`，纯基线对照 worktree 另开 `--detach`）。
3. `git merge upstream-public/main`——常规三方合并（公开线fork 层冲突面以当次评估为准）；首次从私有线换轨按 0.8.3 的树级移植（49 独有 checkout / 单边重放 / 手工冲突 / 删除跟随）。
4. 补齐上游缺失项：上游自 0.9.12 前后已跟踪 SQLite `drizzle/`，合并时原样跟上游，**不要往 `drizzle/` 加文件**；只对 fork 层的 `runtime-migrations/` 以其末版快照为基线 `bunx drizzle-kit generate` 生成增量（输出指向临时副本再拷回，不手改），生成的快照应与上游 `drizzle/meta` 末版除 id/prevId 外一致；语义期 typecheck 本机可能 OOM，可按 server/frontend 拆分 include 分段跑）。
5. 验证：与**纯上游同锚点基线** worktree 对照 tsgo（合并独有错误应为 0，已知 codegen 恒红家族豁免）；权限/agent 工具/迁移缺口相关套件由红转绿；双路径迁移（新库从零 + 旧库升级哨兵）；隔离实例冷启动 + 工序闸门拦/放 + 权限过滤各一例；EXE 冒烟（Bun 版本按 Runtime `packageManager`，0.9.11 起 1.4.3；`bun run compile`，旧库副本升级 + health + 零 error）。
6. 推送 fork 分支到公开仓 `NarraFork/novelfork-runtime` → 备份旧物化目录到 `.runtime-backup-v<旧版本>-<日期>/` → 更新 `UPSTREAM.lock.json`（repository/remote 指公开仓，provenance 记 publicBase/virtualBase/移植方式）→ `pnpm runtime:sync` 导 → `bun install` → 主仓定向契约（`RUNTIME_WORKER_ENTRIES` 随上游 Worker 增减对齐，契约测试先行报缺）→ 全仓 typecheck + 测试 → master 提交推送 → MPL 快照：**`source/vX` 分支必须等于 vX 实际发货 EXE 里的 Runtime 树**（与 `UPSTREAM.lock.json` 的 commit 核对一致后再打；只追加不 force-push）。2026-10-09 教训：升级窗口顺移后快照分支名与实际发货树错位过一次，发版前一刻必须核对这个等式。
7. 已知锚点：公开 v0.7.12 = `f275816a4`；公开 v0.8.3 = `be6240400`；公开 v0.9.11 = `5c6cbebb5`；公开 v0.9.15 = `d2fcd4c8a`（当前 fork 分支 `novelfork/upgrade-0.9.15` 的合并基点，2026-11-22 合并 816 个上游提交、22 个冲突）。
   - 0.9.11 → 0.9.15 升级记录见 `CHANGELOG.md` 的 v0.1.1 节与 `UPSTREAM.lock.json` 的 provenance。上游 main 在 0.9.15 之后加了 Teams（`server/services/teams/`、`Team` 工具、删项目的 `projectHasTeams` 守卫与单事务）；下次升级时 fork 的 `deleteProjectById` 导出要并入该守卫。
   - 产品编译定义的编译期常量（`packages/studio/product-build-identity.ts`）让 Runtime 更新器只认 NovelFork 自己的 Release；fork 的 `shared/build-product.ts` 未注入时保持上游行为。
   - 0.8.3 → 0.9.11 升级记录见 `CHANGELOG.md` 的 v0.1.0 节（上游删除 chapters 层、叙述者改挂项目，产品层改按 `context_project_id` 认书）。
   - 注意公开 0.8.3 锚点树自带 3 处历史重写的文本损坏（settings/index.ts 声明丢失、narrator-event-handler 截断、malformed-request-dump 残片），已在 fork 分支用 main 头文本修复；纯基线对照跑测试会复现这些损坏，属上游重写残损非 fork 问题。
   - 0.7.x 起 Agent 循环主体在 `server/services/agent-runtime/orchestrator.ts`，fork 的产品叙述者判断收在 `server/services/product-narrator-tools.ts`；上游不跟踪 SQLite `drizzle/`。

## 已知环境噪声（不要当成缺陷追查）

- **宿主库 `git status` 会报约 2689 个"已修改"文件，是假的。** 内容哈希与索引、HEAD 三方一致，`git diff HEAD` 只有个位数真实改动；`update-index --really-refresh` 与 `git reset` 都清不掉，属文件系统层 stat 问题。以真实 `git diff` 为准。
- **物化树的 tsgo typecheck 恒红**，源于 `frontend/routeTree.gen.ts`、`server/generated/embedded-licenses.ts` 等构建期 codegen 产物不在跟踪文件里（0.6.5 时代同样如此）。判断合并是否引入问题，要与**纯上游同版本基线**对照，不是看绝对错误数。
- 上游 0.6.6 的 `bash-analyze.test.ts` 有一条假设 POSIX 路径解析的测试，在 Windows 上必然失败，非本地引入。
- Runtime 全量测试在本机：`memory-snapshot.test.ts` 会卡死（纯上游 0.9.15 基线同样），全量跑需排除它；`pool-user-browser.test.ts` 会从本机 Puppeteer 缓存找到 Chrome 并**真的弹出有头窗口**约 1 秒，用户在用屏幕时不要跑；`db-worker pool` 部分用例在 Windows 上漂移；`shutdown-activity` / `sqlite-template` / `remote-access/supervisor` 各有因 fork 结构导致的固定失败。
- 主仓 `bun test scripts/<名>` 会按文件名顺带扫到 `tmp/` 等目录下的旧副本而报失败，用显式 `./scripts/<名>` 路径；`scripts/start-isolated-verify.postgres-contract.test.ts` 有 4 条测试写法导致的固定失败。
- **停止验证用的 EXE 只能按自己启动的 PID**（`taskkill /PID <pid> /T`），不要按进程名 `/IM` 结束，用户可能开着自己的 NovelFork。
- **`packages/.narrafork-runtime-sync` 的 `origin` 已于 2026-10-16 改指公开 fork `NarraFork/novelfork-runtime`**（原先指向已 archive 的私有仓 `NarraFork/novelfork-runtime-private`，那个仓仍在、archived+private，但不再是 Runtime 远端）。改指后 `bun scripts/sync-runtime.ts --check` 实测仍对齐（退出 0）。`upstream-public` 仍指向上游 `NarraFork/NarraFork`，未动。

## 变迁历史（均已停用，仅历史排查参考）

**私有线 fork 模式（2026-08-20 → 2026-10-08，已停用）**。当时的 Runtime 源头是私有 fork `NarraFork/novelfork-runtime-private`（分支 `novelfork/integration-v0.6.6` 起），宿主库为 `packages/.narrafork-runtime-fork-staging/`，升级 = 私有 fork 上 git merge 上游。上游 2026-02 开源（公开历史全量重写、与私有线不相交）后，0.8.3 起改走公开线（见上文流程）。**私有仓已于 2026-10 删除**，仅作历史记录；fork 层原始出处 `42641a32`（2026-08-20 `feat(runtime): materialize`）。

**archive+overlay 重放（更早期）**。当时以 `UPSTREAM.lock.json` 的 commit/tree 为哈希绑定基线、以 overlay manifest 的 SHA-256 精确补丁重放；fork 化后这些约束由 git 天然满足。`bun scripts/import-narrafork-runtime.ts --source <checkout> --report-only` 的影响报告仍可用于冲突预估，但它引用的 `packages/.narrafork-runtime-import/`（含 zstd 工具链）已在 2026-10-09 目录大扫除时删除，要用须重新准备工具链。该时代的残留缓存与 `packages/narrafork-runtime-overlay/` 已于 2026-09-17 清理，overlay 私有仓库同日删除。

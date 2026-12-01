# @vivy1024/novelfork-core

NovelFork 的通用基础设施：书籍与章节模型、SQLite 存储与迁移、插件契约、LLM 抽象和一组通用工具函数。小说领域逻辑（叙述者工具、写作管线、经纬、叙事记忆、节奏档案）在 `packages/novel-plugin/`；Agent 循环、权限、会话由 NarraFork Runtime 承担，本包不再包含 Agent 类或写作管线。

## 目录

```text
src/
├── models/             书籍、章节、项目、题材、长度治理等 zod schema 与类型（book.ts 含 pacingOverrides）
├── storage/            SQLite 适配、迁移执行器、仓储；migrations/ 为 SQL 迁移源
│   └── embedded-migrations.ts   EXE 唯一迁移来源（由脚本生成，不手改）
├── state/              运行时状态与台账
├── plugins/            插件生命周期、管理器、Runtime 插件宿主契约
├── registry/           命令注册与执行
├── runtime-contracts/  与 Runtime 的契约类型
├── llm/                LLMClient 抽象（chat / tools / embeddings / 流监控）
├── mcp/  notify/  relay/  i18n/  hooks/
└── utils/              章节切分、长度统计、路径守卫、日志、配置加载、上下文过滤等
genres/                 题材规则 Markdown（生成 bundled-genre-profiles）
```

导出入口见 `package.json` 的 `exports`：`.`、`./novel`、`./storage`、`./plugins`、`./runtime-contracts`、`./i18n`、`./models/*`、`./registry/*`、`./runtime/process-adapter`。

## 命令

```bash
pnpm --dir packages/core run typecheck
pnpm --dir packages/core exec vitest run
pnpm --dir packages/core run build     # tsc + 复制存储迁移
```

改了 `src/storage/migrations/` 后运行 `bun scripts/generate-embedded-migrations.ts` 重新生成 `embedded-migrations.ts`；已应用的迁移文件不要再改（见根 [CLAUDE.md](../../CLAUDE.md)）。

## 已知遗留

`src/utils/` 中 hook-policy、hook-health、hook-agenda、long-span-fatigue、toxic-detector 等仍被导出，但产品代码已无调用方，其中写死的伏笔与节奏阈值不受节奏档案管辖（见 [docs/architecture/节奏档案.md](../../docs/architecture/节奏档案.md)）。

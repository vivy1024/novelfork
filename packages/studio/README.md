# @vivy1024/novelfork-studio

NovelFork 的产品前端壳（React 19 + Vite + Tailwind + shadcn/ui）。后端能力不在本包：开发时 Vite 把 `/api` 与 WebSocket 代理给 NarraFork Runtime，生产由 Runtime 服务本包构建产物。写作工作台页面本身在 `packages/novel-plugin/src/pages/writing-workbench/`。

## 目录

```text
src/
├── app-next/
│   ├── shell/            一级导航、路由壳、全局状态
│   ├── runtime/          嵌入 Runtime：写作工作台路由、叙述者面板挂载、章节流式稿纸（use-chapter-live-stream）
│   ├── runtime-admin/    嵌入 Runtime 的管理页
│   ├── tool-results/     叙述者工具结果卡与 renderer 注册表（registry.tsx）
│   ├── backend-contract/ typed client、资源树 / 写作动作适配、session WebSocket helper
│   ├── settings/  sessions/  routines/  market/  books/  chapter-graph/  plugin-ui/  conversation/
│   └── entry.ts          路由入口
├── components/           共享组件（ui/ 为 shadcn 组件）
├── hooks/  stores/  shared/  types/  lib/  storage/
└── styles/               novelfork-themes.css 由根 DESIGN.md 生成
```

## 命令

```bash
pnpm dev:frontend                                 # 仅 Studio Vite（根目录执行），端口 4567
pnpm --dir packages/studio run typecheck
pnpm --dir packages/studio exec vitest run <路径>
pnpm --dir packages/studio run design:tokens      # 从根 DESIGN.md 生成主题令牌
pnpm build                                        # 产品前端构建（根目录执行）
```

连隔离实例调试：`NOVELFORK_RUNTIME_PORT=<端口> pnpm run --cwd packages/studio dev`，实例用 `bun scripts/start-isolated-verify.ts` 启动。

## 约定

- 叙述者面板运行时复用 Runtime 的 `EmbeddedNarratorDockHost`，不复制或 mock `NarratorPanel`；类型契约只依赖 `@vivy1024/narrafork-runtime-bridge`。
- 工具在 `novel-plugin` 的 `tool-registry.ts` 声明的 `renderer` 必须在 `tool-results/registry.tsx` 注册，或显式走 generic。
- 访问后端优先走 `backend-contract/`；后端返回 unsupported、gate 或空指标时界面如实展示，不做假成功。
- 颜色、字体、圆角只读设计令牌，权威源是根 `DESIGN.md`。

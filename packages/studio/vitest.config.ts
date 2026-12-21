import { resolve } from "node:path";

import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "react": resolve(__dirname, "node_modules/react"),
      "react-dom": resolve(__dirname, "node_modules/react-dom"),
      // Runtime 树没有自己的 node_modules；它的 frontend 源码引用此包时
      // 无法从自身目录向上解析到 Studio 的私有依赖，需显式指向。
      "@simplewebauthn/browser": resolve(__dirname, "node_modules/@simplewebauthn/browser"),
      "@vivy1024/narrafork-runtime-bridge/frontend/narrator-panel": resolve(__dirname, "../narrafork-runtime-private/frontend/components/narrator/EmbeddedNarratorDockHost.tsx"),
      "@vivy1024/narrafork-runtime-bridge/frontend/composer-append": resolve(__dirname, "../narrafork-runtime-private/frontend/lib/composer-append-queue.ts"),
      "@vivy1024/narrafork-runtime-bridge/frontend/query-client": resolve(__dirname, "../narrafork-runtime-private/frontend/lib/query-client.ts"),
      "@vivy1024/narrafork-runtime-bridge/frontend/narrator-ws": resolve(__dirname, "../narrafork-runtime-private/frontend/lib/narrator-ws-manager.ts"),
      "@vivy1024/narrafork-runtime-bridge/frontend/provider-settings": resolve(__dirname, "../narrafork-runtime-private/frontend/components/providers/EmbeddedProviderSettingsHost.tsx"),
      "@vivy1024/narrafork-runtime-bridge/frontend/project-settings": resolve(__dirname, "../narrafork-runtime-private/frontend/components/host/EmbeddedProjectSettingsHost.tsx"),
      "@vivy1024/narrafork-runtime-bridge/frontend/runtime-page": resolve(__dirname, "../narrafork-runtime-private/frontend/components/host/EmbeddedRuntimePageHost.tsx"),
      "@vivy1024/narrafork-runtime-bridge/frontend/notification-sound": resolve(__dirname, "../narrafork-runtime-private/frontend/lib/notification-sound.ts"),
      "@frontend": resolve(__dirname, "../narrafork-runtime-private/frontend"),
      "@shared": resolve(__dirname, "../narrafork-runtime-private/shared"),
      "@vivy1024/novelfork-core/registry/command-registry": resolve(__dirname, "../core/src/registry/command-registry.ts"),
      "@vivy1024/novelfork-core/registry/command-executor": resolve(__dirname, "../core/src/registry/command-executor.ts"),
      "@vivy1024/novelfork-core/models/genre-profiles": resolve(__dirname, "../core/src/models/genre-profiles.ts"),
      "@vivy1024/novelfork-core/storage": resolve(__dirname, "../core/src/storage/index.ts"),
      "@vivy1024/novelfork-core/i18n": resolve(__dirname, "../core/src/i18n/index.ts"),
      "@vivy1024/novelfork-core/utils/length-metrics": resolve(__dirname, "../core/src/utils/length-metrics.ts"),
      "@vivy1024/novelfork-novel-plugin/pages/writing-workbench/writing-progress-event": resolve(__dirname, "../novel-plugin/src/pages/writing-workbench/writing-progress-event.ts"),
      "@vivy1024/novelfork-novel-plugin/pages/writing-workbench/sidebar-tabs-model": resolve(__dirname, "../novel-plugin/src/pages/writing-workbench/ide/sidebar-tabs-model.ts"),
      "@vivy1024/novelfork-novel-plugin/pages/writing-workbench/ide": resolve(__dirname, "../novel-plugin/src/pages/writing-workbench/ide/index.ts"),
      "@vivy1024/novelfork-novel-plugin/pages/writing-workbench": resolve(__dirname, "../novel-plugin/src/pages/writing-workbench/index.ts"),
      "@vivy1024/novelfork-novel-plugin/pages/workflows": resolve(__dirname, "../novel-plugin/src/pages/workflows/index.ts"),
      // 可选浏览器依赖在测试中用空 stub 替身（运行时仍走真实动态 import + try/catch 降级）
      "playwright-core": resolve(__dirname, "test/stubs/playwright-stub.ts"),
      "playwright": resolve(__dirname, "test/stubs/playwright-stub.ts"),
      "@": resolve(__dirname, "src"),
    },
  },
  test: {
    environment: "jsdom",
    fileParallelism: false,
    minWorkers: 1,
    maxWorkers: 1,
    poolOptions: {
      forks: {
        execArgv: ["--max-old-space-size=8192"],
      },
    },
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    exclude: [
      "src/app-next/StudioApp.test.tsx",
    ],
  },
});

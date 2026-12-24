import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
// import tailwindcss from "@tailwindcss/vite"; // Disabled due to build errors
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Plugin, PluginOption } from "vite";
import { productBuildDefines } from "./product-build-identity";

const defaultRuntimeRoot = resolve(__dirname, "../narrafork-runtime-private");

export function resolveRuntimeBuildPaths(
  runtimeRootOverride = process.env.NOVELFORK_PRODUCT_RUNTIME_ROOT,
) {
  const runtimeRoot = runtimeRootOverride ? resolve(runtimeRootOverride) : defaultRuntimeRoot;
  return {
    runtimeRoot,
    frontendRoot: resolve(runtimeRoot, "frontend"),
    sharedRoot: resolve(runtimeRoot, "shared"),
    frontendOutDir: resolve(runtimeRoot, "dist", "frontend"),
  };
}

const runtimePaths = resolveRuntimeBuildPaths();

/**
 * 嵌入的 Runtime 原页（设置、套路、知识库……）跑在 Runtime 自己的路由树上。routeTree.gen.ts 是
 * TanStack Router 插件的生成物，产品构建只构建 Studio、不构建 Runtime 前端，所以由这里生成并按路由拆包；
 * 插件取 Runtime 依赖里的版本，生成物与 Runtime 的路由库对得上。配置与 Runtime 自己的 vite.config 一致。
 */
function runtimeRouteTreePlugin(): PluginOption {
  const requireFromRuntime = createRequire(resolve(runtimePaths.runtimeRoot, "package.json"));
  const { TanStackRouterVite } = requireFromRuntime("@tanstack/router-plugin/vite") as {
    TanStackRouterVite: (options: Record<string, unknown>) => PluginOption;
  };
  return TanStackRouterVite({
    target: "react",
    autoCodeSplitting: true,
    routesDirectory: resolve(runtimePaths.frontendRoot, "routes"),
    generatedRouteTree: resolve(runtimePaths.frontendRoot, "routeTree.gen.ts"),
    // 开发期的路由热替换按 id 去 window.__TSR_ROUTER__ 找旧路由；那是 Studio 自己的路由器，两边都有
    // __root__，Runtime 的根路由会被替换进 Studio 的路由器，整个外壳变成 Runtime 的错误页。
    // 关掉它：改 Runtime 路由文件时整页刷新即可。生产构建本来就不带这段代码。
    codeSplittingOptions: { addHmr: false },
  });
}

/**
 * 嵌入的 Runtime 界面按需加载代码高亮的语言与主题：`/shiki/langs/*.mjs`、`/shiki/themes/*.mjs`。
 * Runtime 自己的 vite.config 里有同样职责的插件，但产品只构建 Studio，这些文件得由这里提供：
 * 开发期经中间件返回，构建期输出进产物（EXE 随之内嵌）。文件取 Runtime 依赖里的 @shikijs 包。
 */
function runtimeShikiAssets(): Plugin {
  const roots = {
    langs: resolve(runtimePaths.runtimeRoot, "node_modules/@shikijs/langs/dist"),
    themes: resolve(runtimePaths.runtimeRoot, "node_modules/@shikijs/themes/dist"),
  } as const;
  const assetName = /^[a-z0-9_-]+\.mjs$/i;
  const assetPath = (kind: keyof typeof roots, fileName: string) => {
    if (!assetName.test(fileName)) return null;
    const filePath = join(roots[kind], fileName);
    return existsSync(filePath) ? filePath : null;
  };
  return {
    name: "novelfork-runtime-shiki-assets",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const match = new URL(req.url ?? "/", "http://localhost").pathname.match(/^\/shiki\/(langs|themes)\/([^/]+)$/);
        if (!match) return next();
        const filePath = assetPath(match[1] as keyof typeof roots, match[2]!);
        if (!filePath) {
          res.statusCode = 404;
          res.end("Not found");
          return;
        }
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/javascript; charset=utf-8");
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        res.end(readFileSync(filePath));
      });
    },
    generateBundle() {
      for (const kind of ["langs", "themes"] as const) {
        for (const fileName of readdirSync(roots[kind])) {
          const filePath = assetPath(kind, fileName);
          if (filePath) this.emitFile({ type: "asset", fileName: `shiki/${kind}/${fileName}`, source: readFileSync(filePath) });
        }
      }
    },
  };
}

/**
 * 开发态转发 `/drawio/*` 到 Runtime 解压出来的内置 draw.io 编辑器静态资源（`frontend/public/drawio`）。
 * 生产构建由 `scripts/build-product-frontend.ts` 完整拷入 `dist/frontend/drawio/`，再由 Runtime 服务与内嵌。
 */
function runtimeDrawioAssets(): Plugin {
  const drawioRoot = resolve(runtimePaths.frontendRoot, "public", "drawio");
  const mimeTypes: Readonly<Record<string, string>> = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".xml": "application/xml; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".woff": "font/woff",
    ".ttf": "font/ttf",
    ".wasm": "application/wasm",
  };
  return {
    name: "novelfork-runtime-drawio-assets",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
        if (pathname !== "/drawio" && !pathname.startsWith("/drawio/")) return next();
        let rel = pathname === "/drawio" || pathname === "/drawio/" ? "index.html" : pathname.slice("/drawio/".length);
        try {
          rel = decodeURIComponent(rel);
        } catch {
          res.statusCode = 400;
          res.end("Bad Request");
          return;
        }
        if (rel.includes("\0") || rel.includes("\\") || isAbsolute(rel) || /^[a-zA-Z]:/.test(rel) || rel.split("/").includes("..")) {
          res.statusCode = 400;
          res.end("Bad Request");
          return;
        }
        const target = resolve(drawioRoot, rel);
        const relFromRoot = relative(drawioRoot, target);
        if (!relFromRoot || isAbsolute(relFromRoot) || relFromRoot.startsWith("..") || relFromRoot.startsWith(sep) || !existsSync(target) || !statSync(target).isFile()) {
          res.statusCode = 404;
          res.end("Not found");
          return;
        }
        const ext = extname(target).toLowerCase();
        res.statusCode = 200;
        res.setHeader("Content-Type", mimeTypes[ext] ?? "application/octet-stream");
        res.setHeader("Cache-Control", "no-cache");
        res.end(readFileSync(target));
      });
    },
  };
}

/**
 * Runtime 的 @tiptap/react@3 被下面的 optimizeDeps.exclude 排除（两套 Tiptap 大版本并存），按原生 ESM
 * 加载；它具名导入的 `use-sync-external-store/shim/*.js` 却是 CommonJS，不经预构建浏览器拿不到具名导出，
 * 写作台一打开就报错。Studio 自身解析不到这个包，所以先用精确 alias 指到 Runtime 依赖里的那份，再列进
 * optimizeDeps.include 让 Vite 预构建；Tiptap 的导入按同一 id 命中预构建产物。只读引用，不改 Runtime 文件。
 */
const runtimeSyncExternalStoreShims = (() => {
  const shimRoot = resolve(runtimePaths.runtimeRoot, "node_modules/use-sync-external-store/shim");
  const entries = [
    { id: "use-sync-external-store/shim/index.js", find: /^use-sync-external-store\/shim(?:\/index(?:\.js)?)?$/, file: "index.js" },
    { id: "use-sync-external-store/shim/with-selector.js", find: /^use-sync-external-store\/shim\/with-selector(?:\.js)?$/, file: "with-selector.js" },
  ];
  return entries
    .map((entry) => ({ ...entry, replacement: join(shimRoot, entry.file) }))
    .filter((entry) => existsSync(entry.replacement));
})();

const runtimePort = Number(process.env.NOVELFORK_RUNTIME_PORT ?? process.env.PORT ?? "7778");

export default defineConfig({
  // 嵌入的 Runtime 前端（设置页更新区块等）与后端共用同一份产品发版身份。
  define: productBuildDefines(),
  plugins: [
    runtimeRouteTreePlugin(),
    runtimeShikiAssets(),
    runtimeDrawioAssets(),
    react(),
    // tailwindcss(), // Disabled - using PostCSS instead
    // PWA disabled — local exe does not need offline caching, and Service Worker
    // causes stale-cache issues when users upgrade the exe binary.
  ],
  resolve: {
    dedupe: [
      "react",
      "react-dom",
      "@tanstack/react-query",
      "@tanstack/react-router",
    ],
    alias: [
      ...runtimeSyncExternalStoreShims.map(({ find, replacement }) => ({ find, replacement })),
      ...Object.entries({
      // node 内置浏览器桩：core 的 server 侧模块会经根入口进入前端模块图，
      // 其具名 fs/crypto/module/os/events/zlib 导入若在摇树后幸存，撞上 vite 的
      // __vite-browser-external 空壳会让整个构建硬崩（且是否幸存取决于
      // 摇树运气）。alias 到显式抛错的桩模块，构建稳定、误调用可诊断。
      "node:fs/promises": resolve(__dirname, "src/lib/browser-node-stubs.ts"),
      "node:fs": resolve(__dirname, "src/lib/browser-node-stubs.ts"),
      "node:crypto": resolve(__dirname, "src/lib/browser-node-stubs.ts"),
      "node:module": resolve(__dirname, "src/lib/browser-node-stubs.ts"),
      "node:os": resolve(__dirname, "src/lib/browser-node-stubs.ts"),
      "node:events": resolve(__dirname, "src/lib/browser-node-stubs.ts"),
      "node:zlib": resolve(__dirname, "src/lib/browser-node-stubs.ts"),
      "@vivy1024/narrafork-runtime-bridge/frontend/narrator-panel": resolve(runtimePaths.frontendRoot, "components/narrator/EmbeddedNarratorDockHost.tsx"),
      "@vivy1024/narrafork-runtime-bridge/frontend/composer-append": resolve(runtimePaths.frontendRoot, "lib/composer-append-queue.ts"),
      "@vivy1024/narrafork-runtime-bridge/frontend/query-client": resolve(runtimePaths.frontendRoot, "lib/query-client.ts"),
      "@vivy1024/narrafork-runtime-bridge/frontend/narrator-ws": resolve(runtimePaths.frontendRoot, "lib/narrator-ws-manager.ts"),
      "@vivy1024/narrafork-runtime-bridge/frontend/provider-settings": resolve(runtimePaths.frontendRoot, "components/providers/EmbeddedProviderSettingsHost.tsx"),
      "@vivy1024/narrafork-runtime-bridge/frontend/project-settings": resolve(runtimePaths.frontendRoot, "components/host/EmbeddedProjectSettingsHost.tsx"),
      "@vivy1024/narrafork-runtime-bridge/frontend/runtime-page": resolve(runtimePaths.frontendRoot, "components/host/EmbeddedRuntimePageHost.tsx"),
      "@vivy1024/narrafork-runtime-bridge/frontend/notification-sound": resolve(runtimePaths.frontendRoot, "lib/notification-sound.ts"),
      "@frontend": runtimePaths.frontendRoot,
      "@shared": runtimePaths.sharedRoot,
      "@vivy1024/novelfork-novel-plugin/pages/writing-workbench/ide": resolve(__dirname, "../novel-plugin/src/pages/writing-workbench/ide/index.ts"),
      "@vivy1024/novelfork-novel-plugin/pages/writing-workbench/writing-progress-event": resolve(__dirname, "../novel-plugin/src/pages/writing-workbench/writing-progress-event.ts"),
      "@vivy1024/novelfork-novel-plugin/pages/writing-workbench/sidebar-tabs-model": resolve(__dirname, "../novel-plugin/src/pages/writing-workbench/ide/sidebar-tabs-model.ts"),
      "@vivy1024/novelfork-novel-plugin/pages/writing-workbench": resolve(__dirname, "../novel-plugin/src/pages/writing-workbench/index.ts"),
      "@vivy1024/novelfork-novel-plugin/pages/workflows": resolve(__dirname, "../novel-plugin/src/pages/workflows/index.ts"),
      "@vivy1024/novelfork-novel-plugin/pages": resolve(__dirname, "../novel-plugin/src/pages/index.ts"),
      "@vivy1024/novelfork-core/storage": resolve(__dirname, "../core/src/storage/index.ts"),
      "@vivy1024/novelfork-core/utils/length-metrics": resolve(__dirname, "../core/src/utils/length-metrics.ts"),
      "@vivy1024/novelfork-core/registry/command-registry": resolve(__dirname, "../core/src/registry/command-registry.ts"),
      "@vivy1024/novelfork-core/registry/command-executor": resolve(__dirname, "../core/src/registry/command-executor.ts"),
      "@vivy1024/novelfork-core/i18n": resolve(__dirname, "../core/src/i18n/index.ts"),
      "@": resolve(__dirname, "src"),
      }).map(([find, replacement]) => ({ find, replacement })),
    ],
  },
  // Studio embeds the Runtime frontend and the Novel plugin, which currently use
  // different Tiptap major versions. Let Vite resolve each package from its
  // importing workspace instead of collapsing both versions into one optimized dep.
  optimizeDeps: {
    include: ["tiptap-markdown", "tiptap-markdown > markdown-it-task-lists", ...runtimeSyncExternalStoreShims.map(({ id }) => id)],
    exclude: [
      "@tiptap/core",
      "@tiptap/extension-code-block",
      "@tiptap/extension-link",
      "@tiptap/extension-placeholder",
      "@tiptap/markdown",
      "@tiptap/pm",
      "@tiptap/react",
      "@tiptap/starter-kit",
      // 两套 Tiptap 各带一份 ProseMirror。预构建会把裸 id 收成一份，Studio 的 Tiptap v2 与 Runtime 的
      // Tiptap v3 于是共用一个 prosemirror-state，各自的 gapcursor 重复注册（Duplicate use of selection
      // JSON ID gapcursor）。都按导入方所在依赖树解析，保持两份互不相干。
      "prosemirror-changeset",
      "prosemirror-commands",
      "prosemirror-dropcursor",
      "prosemirror-gapcursor",
      "prosemirror-history",
      "prosemirror-inputrules",
      "prosemirror-keymap",
      "prosemirror-model",
      "prosemirror-schema-list",
      "prosemirror-state",
      "prosemirror-tables",
      "prosemirror-transform",
      "prosemirror-view",
    ],
  },
  // Runtime 0.8.x 前端引入模块 Worker（text-document-worker-client 等）；Vite 默认的
  // worker iife 产物不支持 code-splitting，与 Runtime 自己的 frontend/vite.config.ts
  // 保持一致改为 ES 模块格式。
  worker: {
    format: "es",
  },
  build: {
    // Official artifacts are served by the private Runtime's only HTTP/WS process.
    // Keep this outside Studio's dist/ so the legacy Studio API server cannot be
    // mistaken for the production host.
    outDir: runtimePaths.frontendOutDir,
    emptyOutDir: true,
    // Package 6 / 7.1: route-level code splitting lives in src/App.tsx (React.lazy);
    // this config only carves out the heavy third-party vendors so they do not
    // bloat the main entry chunk.
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      external: [
        "node:child_process",
        "node:util",
        "node:path",
      ],
      output: {
        manualChunks(id: string) {
          if (!id.includes("node_modules")) return undefined;
          const normalizedId = id.replaceAll("\\", "/");

          // Syntax highlighter packages share registries and runtime helpers. Splitting
          // their core and language modules into separate manual chunks creates an ESM
          // initialization cycle (the browser fails before React mounts). Keep the full
          // syntax-highlighting family together; route-level lazy chunks still split the
          // application code that uses it.
          if (
            normalizedId.includes("/highlight.js/") ||
            normalizedId.includes("/lowlight/") ||
            normalizedId.includes("/refractor/") ||
            normalizedId.includes("/prismjs/") ||
            normalizedId.includes("/react-syntax-highlighter/")
          ) {
            return "vendor-syntax";
          }
          if (normalizedId.includes("@tiptap") || normalizedId.includes("prosemirror-") || normalizedId.includes("/novel/")) {
            return "vendor-editor";
          }
          if (normalizedId.includes("react-grid-layout") || normalizedId.includes("react-draggable") || normalizedId.includes("react-resizable")) {
            return "vendor-grid";
          }
          if (normalizedId.includes("react-markdown") || normalizedId.includes("remark-") || normalizedId.includes("rehype-") || normalizedId.includes("unified") || normalizedId.includes("mdast-") || normalizedId.includes("micromark") || normalizedId.includes("hast-")) {
            return "vendor-markdown";
          }
          if (normalizedId.includes("lucide-react")) {
            return "vendor-icons";
          }
          if (normalizedId.includes("@dnd-kit")) {
            return "vendor-dnd";
          }
          if (normalizedId.includes("@modelcontextprotocol") || normalizedId.includes("eventsource")) {
            return "vendor-mcp";
          }
          // F3 首屏瘦身：图表与流程图库体量大且只被懒加载路由消费，
          // 独立成桶避免灌大主入口（recharts 曾把 index 顶到 1.1MB）。
          if (normalizedId.includes("recharts") || normalizedId.includes("d3-") || normalizedId.includes("/d3/") || normalizedId.includes("victory-vendor")) {
            return "vendor-charts";
          }
          if (
            normalizedId.includes("/three/") ||
            normalizedId.includes("/@react-three/") ||
            normalizedId.includes("/camera-controls/")
          ) {
            return "vendor-3d";
          }
          if (normalizedId.includes("@xyflow")) {
            return "vendor-flow";
          }
          // Match pnpm-hoisted bare react / react-dom / scheduler packages only.
          // Avoid matching scoped packages like @tiptap/react which would cause
          // circular chunks between vendor-react and vendor-editor.
          if (/[\\/]react@\d/.test(normalizedId) || /[\\/]react-dom@\d/.test(normalizedId) || /[\\/]scheduler@\d/.test(normalizedId)) {
            return "vendor-react";
          }
          return undefined;
        },
      },
    },
  },
  server: {
    port: 4567,
    proxy: {
      "/api": {
        // HMR stays on Vite, while every API/WS request goes to the same private
        // Runtime process used by production. Studio's legacy API server is not
        // started by this workflow.
        target: `http://localhost:${runtimePort}`,
        changeOrigin: true,
        ws: true,
      },
      "/ws": {
        target: `http://localhost:${runtimePort}`,
        changeOrigin: true,
        ws: true,
      },
    },
  },
});

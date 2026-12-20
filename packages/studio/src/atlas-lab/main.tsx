/**
 * 独立开发验收页入口（`/atlas-lab.html`）—— B1 世界地图两版交互原型（沪上 2077 隔离样书演示）。
 *
 * 边界保证：
 * - 不注册任何正式路由或正式侧栏导航入口；
 * - 仅在当前页面生命周期内拦截 `bookId = "demo-shanghai-2077"` 的世界地图演示请求，
 *   离线地球 `.pmtiles` 本地静态包与其余请求原样走浏览器真实 `fetch`，不向任何 Runtime 数据库写入测试脏记录。
 */

import "@fontsource-variable/geist";
import "@fontsource-variable/noto-serif-sc";
import "@fontsource/zcool-xiaowei";
import "@fontsource-variable/jetbrains-mono";
import "../index.css";
import "../styles/novelfork-themes.css";
import "../styles/novelfork-motifs.css";
import "../styles/canvas-theme.css";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { TooltipProvider } from "@/components/ui/tooltip";
import { initLocalPreferences } from "../hooks/use-local-preferences";
import { initStyleTheme } from "../hooks/use-style-theme";
import { initTheme } from "../hooks/use-theme";
import { Shanghai2077AtlasLab } from "../../../novel-plugin/src/pages/writing-workbench/world-studio/Shanghai2077AtlasLab";
import { createShanghai2077DemoSandbox } from "../../../novel-plugin/src/pages/writing-workbench/world-studio/shanghai-2077-demo-data";

initTheme();
initStyleTheme();
initLocalPreferences();

const nativeFetch = window.fetch.bind(window);
const demoSandbox = createShanghai2077DemoSandbox(nativeFetch);
window.fetch = demoSandbox.handleFetch;

const rootEl = document.getElementById("atlas-lab-root");
if (!rootEl) {
  throw new Error("Missing #atlas-lab-root mount container in atlas-lab.html");
}

createRoot(rootEl).render(
  <StrictMode>
    <TooltipProvider delayDuration={180}>
      <Shanghai2077AtlasLab onResetDemoSandbox={demoSandbox.resetDemoData} />
    </TooltipProvider>
  </StrictMode>,
);

// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let sandboxFetch: typeof fetch;

vi.mock("@/hooks/use-api", () => ({
  fetchJson: async (url: string, init?: RequestInit) => {
    const res = await sandboxFetch(url, init);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },
  useAuthorizedMediaUrl: (src: string | null | undefined) => src ?? null,
  ApiRequestError: class ApiRequestError extends Error {
    status?: number;
    code?: string;
    constructor(message: string, options?: { status?: number; code?: string }) {
      super(message);
      this.status = options?.status;
      this.code = options?.code;
    }
  },
}));

vi.mock("@/hooks/use-color-scheme", () => ({
  useColorScheme: () => "light",
}));

vi.mock("@xyflow/react", () => ({
  ReactFlowProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  ViewportPortal: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  useReactFlow: () => ({
    screenToFlowPosition: (pt: { x: number; y: number }) => pt,
    fitView: vi.fn(),
    zoomIn: vi.fn(),
    zoomOut: vi.fn(),
    getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
    setViewport: vi.fn(),
  }),
  ReactFlow: ({
    nodes = [],
    edges = [],
    onNodeClick,
    children,
  }: {
    nodes?: Array<{ id: string; type: string; data: Record<string, unknown> }>;
    edges?: Array<{ id: string; source: string; target: string; data?: Record<string, unknown> }>;
    onNodeClick?: (event: unknown, node: { id: string; type: string }) => void;
    children?: ReactNode;
  }) => (
    <div data-testid="mock-reactflow" data-node-count={nodes.length} data-edge-count={edges.length}>
      {nodes.map((node) => (
        <button
          key={node.id}
          type="button"
          data-testid={`rf-node-${node.id}`}
          onClick={() => onNodeClick?.({}, node)}
        >
          {String(node.data.name ?? node.id)}
        </button>
      ))}
      {edges.map((edge) => (
        <div
          key={edge.id}
          data-testid={`rf-edge-${edge.id}`}
          data-terrain={String(edge.data?.terrain ?? "")}
        />
      ))}
      {children}
    </div>
  ),
  applyNodeChanges: (_changes: unknown, nodes: unknown) => nodes,
  Handle: () => null,
  Position: { Top: "top", Bottom: "bottom", Left: "left", Right: "right" },
  BaseEdge: () => null,
  EdgeLabelRenderer: ({ children }: { children: ReactNode }) => <>{children}</>,
  getBezierPath: () => ["M0,0 L10,10", 5, 5],
  getStraightPath: () => ["M0,0 L10,10", 5, 5],
}));

import { WorldMapDocumentSchema } from "../../../engine/world-map/types";
import { Shanghai2077AtlasLab } from "./Shanghai2077AtlasLab";
import {
  buildShanghai2077DemoAtlas,
  computeShanghai2077Projection,
  createShanghai2077DemoSandbox,
  DEMO_SHANGHAI_BADGE_TEXT,
} from "./shanghai-2077-demo-data";

beforeEach(() => {
  const fallback = vi.fn(async () => new Response("not-intercepted", { status: 404 })) as unknown as typeof fetch;
  const sandbox = createShanghai2077DemoSandbox(fallback);
  sandboxFetch = sandbox.handleFetch;

  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(el: HTMLElement) {
        const testId = el.getAttribute("data-testid");
        if (testId === "atlas-lab-workspace") {
          Object.defineProperty(el, "getBoundingClientRect", {
            configurable: true,
            value: () => ({ width: 1440, height: 840 }) as DOMRect,
          });
        } else if (testId === "atlas-lab-canvas-host") {
          Object.defineProperty(el, "getBoundingClientRect", {
            configurable: true,
            value: () => ({ width: 1128, height: 790 }) as DOMRect,
          });
        }
      }
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Shanghai2077AtlasLab (B1 沪上 2077 两版世界地图交互原型)", () => {
  it("第4章陆沉误信跨海旧桥畅通 vs 客观/读者视角第3章起已坍塌封闭，第5章陆沉亲眼纠正，且不拦截非样书请求", async () => {
    const doc = buildShanghai2077DemoAtlas();
    expect(() => WorldMapDocumentSchema.parse(doc)).not.toThrow();
    const authorCh4 = computeShanghai2077Projection(doc, { asOfChapter: 4, perspectiveMode: "author" });
    const readerCh4 = computeShanghai2077Projection(doc, { asOfChapter: 4, perspectiveMode: "reader" });
    const luchenCh4 = computeShanghai2077Projection(doc, { asOfChapter: 4, perspectiveMode: "pov", povCharacter: "陆沉" });
    const luchenCh5 = computeShanghai2077Projection(doc, { asOfChapter: 5, perspectiveMode: "pov", povCharacter: "陆沉" });

    expect(authorCh4.map.edges.find((e) => e.id === "edge-bridge-yangshan")?.terrain).toBe("blocked");
    expect(readerCh4.map.edges.find((e) => e.id === "edge-bridge-yangshan")?.terrain).toBe("blocked");
    // 第4章陆沉受延时加密信误导，主观认知地图中跨海旧桥仍为可通行 road
    expect(luchenCh4.map.edges.find((e) => e.id === "edge-bridge-yangshan")?.terrain).toBe("road");
    // 第4章崇明隔离港对陆沉尚未披露，进入隐藏迷雾
    expect(luchenCh4.disclosure.pov?.byLocation["loc-chongming-ark"]?.state).toBe("hidden");
    // 第5章陆沉抵桥头目睹断桥，纠正为 blocked
    expect(luchenCh5.map.edges.find((e) => e.id === "edge-bridge-yangshan")?.terrain).toBe("blocked");

    // 验证非演示样书请求原样放行给 fallbackFetch
    const nonDemoRes = await sandboxFetch("/api/books/real-user-book/world-map");
    expect(nonDemoRes.status).toBe(404);
  });

  it("窄屏乙版不挤占画布，证据和时间轴按需展开", async () => {
    vi.stubGlobal("innerWidth", 390);
    try {
      render(<Shanghai2077AtlasLab initialLayout="docked" initialHudOpen />);
      expect(await screen.findByTestId("rf-node-loc-hongqiao")).toBeTruthy();
      expect(screen.queryByTestId("docked-evidence-resize-handle")).toBeNull();
      expect(screen.queryByTestId("atlas-lab-evidence-panel")).toBeNull();
      fireEvent.click(screen.getByTestId("atlas-lab-coverage-badge"));
      expect(screen.getByTestId("chapter-scrubber").closest("details")?.open).toBe(false);
      fireEvent.click(screen.getByTestId("docked-evidence-reopen-btn"));
      expect(screen.getByTestId("atlas-lab-evidence-panel")).toBeTruthy();
      fireEvent.click(screen.getByTestId("evidence-close-btn"));
      expect(screen.queryByTestId("atlas-lab-evidence-panel")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("切回乙版恢复并排证据，不继承甲版浮卡或上次收起状态", async () => {
    render(<Shanghai2077AtlasLab initialLayout="docked" />);
    await screen.findByTestId("rf-node-loc-hongqiao");
    const click = (id: string) => fireEvent.click(screen.getByTestId(id));
    click("evidence-close-btn");
    click("layout-switch-floating");
    expect(screen.queryByTestId("atlas-lab-evidence-panel")).toBeNull();
    click("floating-evidence-toggle");
    expect(screen.getByTestId("atlas-lab-evidence-panel").dataset.floating).toBe("true");
    click("layout-switch-docked");
    expect(screen.getByTestId("atlas-lab-evidence-panel").dataset.pinned).toBe("true");
    expect(screen.getByTestId("docked-evidence-resize-handle")).toBeTruthy();
    click("layout-switch-floating");
    expect(screen.queryByTestId("atlas-lab-evidence-panel")).toBeNull();
  });
  it("明确展示隔离演示数据标识，支持切换两版布局、四状态、可量化画布面板及样书稿纸原句往返", async () => {
    render(<Shanghai2077AtlasLab initialHudOpen />);

    expect(screen.getByTestId("demo-disclosure-badge").textContent).toContain(DEMO_SHANGHAI_BADGE_TEXT);
    expect(await screen.findByTestId("rf-node-loc-hongqiao")).toBeTruthy();

    // 默认浏览态隐藏顶中绘图编辑杂项，有效地图面积占比达标 ≥ 60%
    expect(screen.queryByTestId("map-tool-select")).toBeNull();
    expect(screen.getByTestId("atlas-lab-metrics-panel")).toBeTruthy();
    const pctText = screen.getByTestId("metric-workspace-coverage").textContent ?? "0%";
    expect(Number.parseFloat(pctText)).toBeGreaterThanOrEqual(60);

    // 切到版式乙：地图＋可固定证据栏，支持证据栏拖拽手柄、三视角对照与跳原句
    fireEvent.click(screen.getByTestId("layout-switch-docked"));
    expect(screen.getByTestId("shanghai-2077-atlas-lab").getAttribute("data-layout-variant")).toBe("docked");
    expect(screen.getByTestId("atlas-lab-evidence-panel")).toBeTruthy();
    expect(screen.getByTestId("docked-evidence-resize-handle")).toBeTruthy();

    // 点击「回看第4章原句」进入隔离演示稿纸并高亮原句，再一键返回地图零丢失
    fireEvent.click(screen.getByTestId("jump-quote-cmp-lc-misbelief"));
    const manuscript = screen.getByTestId("atlas-lab-manuscript-view");
    expect(manuscript.textContent).toContain("三天前的加密信");
    expect(manuscript.querySelector('[data-highlighted="true"]')).toBeTruthy();
    fireEvent.click(screen.getByTestId("back-to-atlas-from-manuscript"));
    expect(screen.queryByTestId("atlas-lab-manuscript-view")).toBeNull();
    expect(screen.getByTestId("rf-node-loc-hongqiao")).toBeTruthy();

    // 切到「编辑」状态：解锁绘图工具栏与待放置托盘
    fireEvent.click(screen.getByTestId("lab-stage-edit"));
    expect(await screen.findByTestId("map-tool-select")).toBeTruthy();
    expect(screen.getByTestId("world-atlas-inspector")).toBeTruthy();

    // 切到「按章回放」状态：挂载 Phaser 回放视图
    fireEvent.click(screen.getByTestId("lab-stage-playback"));
    expect(await screen.findByLabelText("地图回放", {}, { timeout: 4000 })).toBeTruthy();

    // 切到「角色试演」状态：挂载试演舞台，验证双分支一/分支二独立隔离
    fireEvent.click(screen.getByTestId("lab-stage-rehearsal"));
    expect(await screen.findByLabelText("角色试演", {}, { timeout: 4000 })).toBeTruthy();
    await waitFor(() => expect(screen.getByText(/沿沪金南翼线抢渡/)).toBeTruthy());

    // 在分支一中行动一步前往金山跨海旧桥
    fireEvent.click(screen.getByText(/沿沪金南翼线抢渡/));
    await waitFor(() => expect(screen.getByText(/第 1 步/)).toBeTruthy());

    // 切换到分支二：分支二仍保持在试演起点（第 0 步），与分支一互不污染
    fireEvent.click(screen.getByText("分支二"));
    await waitFor(() => expect(screen.getByText(/试演起点/)).toBeTruthy());

    // 切回分支一：分支一的第 1 步状态完好保留
    fireEvent.click(screen.getByText("分支一"));
    await waitFor(() => expect(screen.getByText(/第 1 步/)).toBeTruthy());
  });
});

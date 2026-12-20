// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockFetchJson = vi.fn();

vi.mock("@/hooks/use-api", () => ({
  fetchJson: (...args: unknown[]) => mockFetchJson(...args),
  useAuthorizedMediaUrl: (src: string | null | undefined) => src ?? null,
  ApiRequestError: class ApiRequestError extends Error {
    status?: number;
    constructor(message: string, options?: { status?: number }) {
      super(message);
      this.status = options?.status;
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
  ReactFlow: ({ children }: { children?: ReactNode }) => <div data-testid="mock-reactflow">{children}</div>,
  applyNodeChanges: (_changes: unknown, nodes: unknown) => nodes,
  Handle: () => null,
  Position: { Top: "top", Bottom: "bottom", Left: "left", Right: "right" },
  BaseEdge: () => null,
  EdgeLabelRenderer: ({ children }: { children: ReactNode }) => <>{children}</>,
  getBezierPath: () => ["M0,0 L10,10", 5, 5],
  getStraightPath: () => ["M0,0 L10,10", 5, 5],
}));

import {
  ATLAS_INSPECTOR_WIDTH,
  ATLAS_TREE_WIDTH,
  resolveAtlasLayoutStorageKey,
  saveAtlasLayoutMode,
} from "./atlas-layout";
import { WorldMapStudio } from "./WorldMapStudio";
import { createClientEmptyWorldMap } from "./world-map-client-types";

let currentShellWidth = 1280;
let resizeNotify: ((entries: Array<{ contentRect: { width: number } }>) => void) | undefined;
let storedItems: Map<string, string>;

function pointer(target: Element, type: string, clientX: number) {
  const event = new MouseEvent(type, { bubbles: true, button: 0, clientX });
  Object.defineProperty(event, "pointerId", { value: 1 });
  fireEvent(target, event);
}

beforeEach(() => {
  currentShellWidth = 1280;
  resizeNotify = undefined;
  storedItems = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (name: string) => storedItems.get(name) ?? null,
    setItem: (name: string, value: string) => {
      storedItems.set(name, value);
    },
    removeItem: (name: string) => {
      storedItems.delete(name);
    },
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: (entries: Array<{ contentRect: { width: number } }>) => void) {
        resizeNotify = cb;
      }
      observe(el: HTMLElement) {
        Object.defineProperty(el, "getBoundingClientRect", {
          configurable: true,
          value: () => ({ width: currentShellWidth, height: 760 }) as DOMRect,
        });
        resizeNotify?.([{ contentRect: { width: currentShellWidth } }]);
      }
      disconnect() {}
    },
  );

  mockFetchJson.mockReset();
  mockFetchJson.mockImplementation(async (url: string) => {
    if (String(url).includes("/projection")) {
      return { ok: true, empty: true };
    }
    return {
      ok: true,
      map: createClientEmptyWorldMap(),
      revision: "rev-1",
      latestWrittenChapter: 0,
      syncCandidates: { locations: [], factions: [] },
    };
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("WorldAtlasShell 地图目录与属性栏自由拖动及按书持久化 (A1)", () => {
  it("支持左右分隔条指针拖动、键盘微调、双击复位、折叠还原与按书独立恢复，缩窗限宽不覆盖偏好", async () => {
    // 直接恢复证据对照模式，避免手动切换模式时主动展开并写入属性栏偏好。
    saveAtlasLayoutMode("book-alpha", "evidence");
    saveAtlasLayoutMode("book-beta", "evidence");
    const { rerender, unmount } = render(<WorldMapStudio bookId="book-alpha" />);

    const tree = await screen.findByTestId("world-map-tree");
    const inspector = screen.getByTestId("world-atlas-inspector");
    const treeGrip = screen.getByTestId("atlas-tree-resize-handle");
    const inspectorGrip = screen.getByTestId("atlas-inspector-resize-handle");

    expect(tree.style.width).toBe(`${ATLAS_TREE_WIDTH}px`);
    expect(inspector.style.width).toBe(`${ATLAS_INSPECTOR_WIDTH}px`);

    // 1. 拖动左栏分隔条：向右拖 +64px → 260px；拖动中不写 localStorage，松手后持久化
    pointer(treeGrip, "pointerdown", 200);
    pointer(treeGrip, "pointermove", 264);
    expect(tree.style.width).toBe("260px");
    expect(storedItems.get(resolveAtlasLayoutStorageKey("book-alpha", "workbench"))).toBeUndefined();
    pointer(treeGrip, "pointerup", 264);
    expect(JSON.parse(storedItems.get(resolveAtlasLayoutStorageKey("book-alpha", "workbench"))!).treeWidth).toBe(260);

    // 2. 拖动右栏分隔条：向左拖 -56px → 264 + 56 = 320px
    pointer(inspectorGrip, "pointerdown", 900);
    pointer(inspectorGrip, "pointermove", 844);
    expect(inspector.style.width).toBe("320px");
    pointer(inspectorGrip, "pointerup", 844);
    expect(JSON.parse(storedItems.get(resolveAtlasLayoutStorageKey("book-alpha", "workbench"))!).inspectorWidth).toBe(320);

    // 3. 键盘方向键与 Shift 微调左栏，再双击复位默认 196px，再键盘调到 244px
    fireEvent.keyDown(treeGrip, { key: "ArrowRight" });
    expect(tree.style.width).toBe("276px");
    fireEvent.keyDown(treeGrip, { key: "ArrowLeft", shiftKey: true });
    expect(tree.style.width).toBe("244px");
    fireEvent.doubleClick(treeGrip);
    expect(tree.style.width).toBe(`${ATLAS_TREE_WIDTH}px`);
    fireEvent.keyDown(treeGrip, { key: "ArrowRight", shiftKey: true });
    expect(tree.style.width).toBe("228px");

    // 4. 缩窄窗口到 780px：自动临时收起属性栏，但不改写持久化偏好；放大回 1280px 立即恢复 228px / 320px
    currentShellWidth = 780;
    act(() => {
      resizeNotify?.([{ contentRect: { width: 780 } }]);
    });
    expect(screen.queryByTestId("world-atlas-inspector")).toBeNull();
    expect(screen.getByTestId("world-map-tree").style.width).toBe("228px");
    const savedDuringShrink = JSON.parse(storedItems.get(resolveAtlasLayoutStorageKey("book-alpha", "workbench"))!);
    expect(savedDuringShrink.inspectorOpen).toBe(true);
    expect(savedDuringShrink.inspectorWidth).toBe(320);

    currentShellWidth = 1280;
    act(() => {
      resizeNotify?.([{ contentRect: { width: 1280 } }]);
    });
    expect(screen.getByTestId("world-atlas-inspector").style.width).toBe("320px");
    expect(screen.getByTestId("world-map-tree").style.width).toBe("228px");

    // 5. 切到另一本书 book-beta：使用独立默认尺寸，互不串扰；切回 book-alpha 恢复原偏好
    rerender(<WorldMapStudio bookId="book-beta" />);
    await waitFor(() => expect(screen.getByTestId("world-map-tree").style.width).toBe(`${ATLAS_TREE_WIDTH}px`));
    expect(screen.getByTestId("world-atlas-inspector").style.width).toBe(`${ATLAS_INSPECTOR_WIDTH}px`);

    // 在 book-beta 中手动折叠目录树
    fireEvent.click(screen.getByLabelText("收起地图目录"));
    expect(screen.queryByTestId("world-map-tree")).toBeNull();
    expect(screen.getByLabelText("展开地图目录")).toBeTruthy();

    // 模拟刷新（卸载重挂 book-alpha 與 book-beta）
    unmount();
    const remount = render(<WorldMapStudio bookId="book-alpha" />);
    expect((await screen.findByTestId("world-map-tree")).style.width).toBe("228px");
    expect(screen.getByTestId("world-atlas-inspector").style.width).toBe("320px");

    remount.rerender(<WorldMapStudio bookId="book-beta" />);
    await waitFor(() => expect(screen.queryByTestId("world-map-tree")).toBeNull());
    fireEvent.click(screen.getByLabelText("展开地图目录"));
    expect(screen.getByTestId("world-map-tree").style.width).toBe(`${ATLAS_TREE_WIDTH}px`);
  });
});

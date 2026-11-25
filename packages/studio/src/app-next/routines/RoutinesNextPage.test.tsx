import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hostMocks = vi.hoisted(() => ({
  hostProps: [] as Array<{
    path: string;
    isEmbeddedPath: (pathname: string) => boolean;
    onPathChange?: (path: string) => void;
    onNavigateOutside?: (path: string) => void;
  }>,
}));

vi.mock("@vivy1024/narrafork-runtime-bridge/frontend/runtime-page", () => ({
  EmbeddedRuntimePageHost: (props: (typeof hostMocks.hostProps)[number]) => {
    hostMocks.hostProps.push(props);
    return <div data-testid="runtime-page-host-mock" data-path={props.path} />;
  },
}));

vi.mock("@vivy1024/novelfork-novel-plugin/pages/workflows", () => ({
  WorkflowsPage: (props: { selectedBookId: string | null }) => <div data-testid="workflows-page-mock" data-book={props.selectedBookId ?? ""} />,
}));

import { CUSTOM_SUBAGENT_ALLOWED_TOOLS } from "../../../../novel-plugin/src/engine/agents/custom-subagents-shared";
import { NOVEL_READY_RUNTIME_TOOL_NAMES } from "@vivy1024/novelfork-novel-plugin/handlers";
import { NOVELFORK_SUBAGENT_TOOLS } from "./novelfork-routines-extension";
import { RoutinesNextPage, type RoutinesNextPageProps } from "./RoutinesNextPage";

beforeEach(() => {
  vi.clearAllMocks();
  hostMocks.hostProps.length = 0;
});

afterEach(() => {
  cleanup();
});

function renderPage(overrides: Partial<RoutinesNextPageProps> = {}) {
  const props: RoutinesNextPageProps = {
    route: { kind: "routines" },
    onNavigate: vi.fn(),
    onNavigateRuntimePath: vi.fn(),
    ...overrides,
  };
  const view = render(<RoutinesNextPage {...props} />);
  return { ...view, props, rerenderWith: (next: Partial<RoutinesNextPageProps>) => view.rerender(<RoutinesNextPage {...props} {...next} />) };
}

describe("套路页：只剩 Runtime 原页一层", () => {
  it("默认打开 Runtime 原生套路页", async () => {
    renderPage();

    expect((await screen.findByTestId("runtime-page-host-mock")).getAttribute("data-path")).toBe("/routines");
    const { isEmbeddedPath } = hostMocks.hostProps.at(-1)!;
    expect(isEmbeddedPath("/routines/tool-permissions")).toBe(true);
    expect(isEmbeddedPath("/settings")).toBe(false);
  });

  it("不再有「本书设置」页签：按书设置只有写作台一个入口", async () => {
    renderPage();
    await screen.findByTestId("runtime-page-host-mock");

    expect(screen.queryByRole("tablist", { name: "套路页签" })).toBeNull();
    expect(screen.queryByText("本书设置")).toBeNull();
    // 页面不再挂自我介绍横幅，只保留读屏用的标题。
    expect(screen.queryByText(/写作台 › 本书设置/)).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "套路" })).not.toBeNull();
  });

  it("Runtime 原页内跳转同步进 Studio 地址，跳出范围的链接交给外壳", async () => {
    const onNavigate = vi.fn();
    const onNavigateRuntimePath = vi.fn();
    renderPage({ onNavigate, onNavigateRuntimePath });
    await screen.findByTestId("runtime-page-host-mock");

    const { onPathChange, onNavigateOutside } = hostMocks.hostProps.at(-1)!;
    onPathChange?.("/routines/tool-permissions");
    expect(onNavigate).toHaveBeenCalledWith({ kind: "routines", path: "/routines/tool-permissions" });

    onNavigateOutside?.("/settings");
    expect(onNavigateRuntimePath).toHaveBeenCalledWith("/settings");
  });

  it("带 Runtime 子路径进入时把它交给原页", async () => {
    renderPage({ route: { kind: "routines", path: "/routines/hooks" } as RoutinesNextPageProps["route"] });

    expect((await screen.findByTestId("runtime-page-host-mock")).getAttribute("data-path")).toBe("/routines/hooks");
  });

  it("没有页签栏也能渲染（原页始终挂载）", async () => {
    const { container } = renderPage();
    await screen.findByTestId("runtime-page-host-mock");

    expect(container.querySelector('[data-testid="routines-runtime-page"]')).not.toBeNull();
    // 旧的「本书设置」页签已删，不该有残留的 tab。
    expect(screen.queryByRole("tab")).toBeNull();
    fireEvent.click(container);
  });
});

describe("套路页：工作流分区", () => {
  it("顶部可切到「工作流」，路由带 panel", async () => {
    const onNavigate = vi.fn();
    renderPage({ onNavigate });
    await screen.findByTestId("runtime-page-host-mock");
    fireEvent.click(screen.getByRole("button", { name: "工作流" }));
    expect(onNavigate).toHaveBeenCalledWith({ kind: "routines", panel: "workflows" });
  });

  it("panel=workflows 时不挂 Runtime 原页，改挂工作流页；可切回通用套路", async () => {
    const onNavigate = vi.fn();
    renderPage({ route: { kind: "routines", panel: "workflows" }, onNavigate, books: [{ id: "b1", title: "书一" }], selectedBookId: "b1" });
    expect(await screen.findByTestId("workflows-page-mock")).toBeTruthy();
    expect(screen.queryByTestId("runtime-page-host-mock")).toBeNull();
    expect(screen.getByRole("button", { name: "工作流" }).getAttribute("aria-current")).toBe("page");
    fireEvent.click(screen.getByRole("button", { name: "通用套路" }));
    expect(onNavigate).toHaveBeenCalledWith({ kind: "routines", path: "/routines" });
  });
});

describe("套路页扩展：NOVELFORK_SUBAGENT_TOOLS 与现行 25 工具对齐", () => {
  it("每一项都是现行 ready 小说工具的线上注册名，不含已下线工具或写权威源/破坏性工具", () => {
    const readyWireNames = new Set(NOVEL_READY_RUNTIME_TOOL_NAMES.map((name) => name.replace(/\./g, "_")));
    for (const tool of NOVELFORK_SUBAGENT_TOOLS) {
      expect(readyWireNames.has(tool), `${tool} 不是现行小说工具的线上注册名`).toBe(true);
    }
    // Read / Skill / Write / Edit 属于 Runtime 通用内置工具，不由小说插件侧重复贡献
    const RUNTIME_BUILTIN_TOOLS = new Set(["Read", "Skill", "Write", "Edit"]);
    const allowedWireNames = new Set(
      CUSTOM_SUBAGENT_ALLOWED_TOOLS
        .filter((tool) => !RUNTIME_BUILTIN_TOOLS.has(tool))
        .map((tool) => tool.replace(/\./g, "_")),
    );
    expect([...NOVELFORK_SUBAGENT_TOOLS].sort()).toEqual([...allowedWireNames].sort());
  });
});

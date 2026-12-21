import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hostMocks = vi.hoisted(() => ({
  hostProps: [] as Array<{
    path: string;
    isEmbeddedPath: (pathname: string) => boolean;
    onPathChange?: (path: string) => void;
    onNavigateOutside?: (path: string) => void;
    hostExtension?: unknown;
  }>,
}));

vi.mock("@vivy1024/narrafork-runtime-bridge/frontend/runtime-page", () => ({
  EmbeddedRuntimePageHost: (props: (typeof hostMocks.hostProps)[number]) => {
    hostMocks.hostProps.push(props);
    return <div data-testid="runtime-page-host-mock" data-path={props.path} />;
  },
}));



import { SettingsNextPage, type SettingsNextPageProps } from "./SettingsNextPage";
import { NOVELFORK_SETTINGS_EXTENSION } from "./novelfork-settings-extension";

beforeEach(() => {
  vi.clearAllMocks();
  hostMocks.hostProps.length = 0;
});

afterEach(() => {
  cleanup();
});

function renderPage(overrides: Partial<SettingsNextPageProps> = {}) {
  const props: SettingsNextPageProps = {
    route: { kind: "settings" },
    onNavigate: vi.fn(),
    onNavigateRuntimePath: vi.fn(),
    ...overrides,
  };
  const view = render(<SettingsNextPage {...props} />);
  return { ...view, props, rerenderWith: (next: Partial<SettingsNextPageProps>) => view.rerender(<SettingsNextPage {...props} {...next} />) };
}

describe("设置页：只有一层导航，Runtime 原页是唯一的设置界面", () => {
  it.each(["/settings/appearance", "/settings/host/embedding", "/settings/host/media-providers"])(
    "未配置模型时不让向导接管 %s", async (path) => {
      renderPage({ route: { kind: "settings", path } });
      expect((await screen.findByTestId("runtime-page-host-mock")).getAttribute("data-path")).toBe(path);
      expect(NOVELFORK_SETTINGS_EXTENSION.manualSetupWizard).toBe(true);
    },
  );

  it("向导推荐服务端提供的书库，说明书的存放位置", async () => {
    const recommendation = NOVELFORK_SETTINGS_EXTENSION.projectDirRecommendation!;
    const request = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ path: "D:/我的书库" }));
    try {
      expect(recommendation.label).toContain("书库");
      expect(recommendation.description).toContain("你的书会存在这里");
      expect(await recommendation.load()).toBe("D:/我的书库");
      expect(request.mock.calls[0]?.[0]).toBe("/api/novelfork/prepare-library");
      expect(request.mock.calls[0]?.[1]?.method).toBe("POST");
    } finally {
      request.mockRestore();
    }
  });

  it("自动选模后告诉作者去哪修改；失败时不声称成功", () => {
    const notice = NOVELFORK_SETTINGS_EXTENSION.initialModelNotice!;
    expect(notice("example:chat")).toMatch(/example:chat.*默认模型和摘要模型.*设置 → 模型/);
    expect(notice(null)).toContain("手动选择");
  });

  it("默认打开 Runtime 原生设置页，Studio 不再叠加页签栏", async () => {
    renderPage();

    expect((await screen.findByTestId("runtime-page-host-mock")).getAttribute("data-path")).toBe("/settings");
    expect(screen.queryByRole("tablist", { name: "设置页签" })).toBeNull();
    const { isEmbeddedPath } = hostMocks.hostProps.at(-1)!;
    expect(isEmbeddedPath("/settings/providers")).toBe(true);
    expect(isEmbeddedPath("/settings/host/embedding")).toBe(true);
    expect(isEmbeddedPath("/routines")).toBe(false);
  });

  it("全局「小说」分组只保留向量模型和多模态生图/视频，不再选书", async () => {
    renderPage();
    await screen.findByTestId("runtime-page-host-mock");

    expect(hostMocks.hostProps.at(-1)!.hostExtension).toBe(NOVELFORK_SETTINGS_EXTENSION);
    const groups = NOVELFORK_SETTINGS_EXTENSION.groups ?? [];
    expect(groups.map((group) => group.label)).toEqual(["小说"]);
    expect(groups[0]!.pages.map((page) => page.label)).toEqual(["向量模型", "多模态生图/视频"]);
    expect(groups.flatMap((group) => group.pages.map((page) => page.id))).not.toContain("book-runtime");
  });

  it("原页内跳转同步进 Studio 地址，跳出范围的链接交给外壳", async () => {
    const { props } = renderPage({ route: { kind: "settings", path: "/settings/providers" } });

    expect((await screen.findByTestId("runtime-page-host-mock")).getAttribute("data-path")).toBe("/settings/providers");
    const host = hostMocks.hostProps.at(-1)!;
    host.onPathChange?.("/settings/profile");
    expect(props.onNavigate).toHaveBeenCalledWith({ kind: "settings", path: "/settings/profile" });
    host.onNavigateOutside?.("/routines");
    expect(props.onNavigateRuntimePath).toHaveBeenCalledWith("/routines");
  });
});

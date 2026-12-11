import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../../runtime/RuntimeProjectSettingsMount", () => ({
  RuntimeProjectSettingsMount: ({ projectId }: { projectId: string }) => (
    <div data-testid="runtime-project-settings-mount-mock" data-project-id={projectId} />
  ),
}));

import { BookRuntimeSettingsPanel } from "./BookRuntimeSettingsPanel";

type Bootstrap = Awaited<ReturnType<NonNullable<Parameters<typeof BookRuntimeSettingsPanel>[0]["client"]>["getBootstrap"]>>;

function clientWith(books: ReadonlyArray<{ id: string; title: string; runtimeProjectId: string | null }>) {
  return {
    getBootstrap: vi.fn(async () => ({ books }) as unknown as Bootstrap),
  };
}

beforeAll(() => {
  // Radix Select 打开时会把选中项滚进视口；jsdom 没有 scrollIntoView。
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => cleanup());

describe("设置 › 书籍运行环境", () => {
  it("顶部用大白话说明默认由 AI 管理；选书前不挂载运行环境", async () => {
    const client = clientWith([{ id: "book-1", title: "第一本书", runtimeProjectId: "project-1" }]);
    render(<BookRuntimeSettingsPanel client={client} />);

    expect(screen.getByText("这里是 AI 为每本书准备的工具和技能，默认由 AI 自己管理，一般不需要改动。")).toBeTruthy();
    expect(await screen.findByRole("combobox", { name: "选择作品" })).toBeTruthy();
    expect(screen.queryByTestId("runtime-project-settings-mount-mock")).toBeNull();
    expect(client.getBootstrap).toHaveBeenCalledTimes(1);
  });

  it("选中一本书后，按服务端绑定的项目 id 挂载 Runtime 项目设置；换书时跟着换", async () => {
    const client = clientWith([
      { id: "book-1", title: "第一本书", runtimeProjectId: "project-1" },
      { id: "book-2", title: "第二本书", runtimeProjectId: "project-2" },
    ]);
    render(<BookRuntimeSettingsPanel client={client} />);

    fireEvent.click(await screen.findByRole("combobox", { name: "选择作品" }));
    fireEvent.click(await screen.findByRole("option", { name: "第二本书" }));
    const mount = await screen.findByTestId("runtime-project-settings-mount-mock");
    expect(mount.getAttribute("data-project-id")).toBe("project-2");

    fireEvent.click(screen.getByRole("combobox", { name: "选择作品" }));
    fireEvent.click(await screen.findByRole("option", { name: "第一本书" }));
    await waitFor(() => {
      expect(screen.getByTestId("runtime-project-settings-mount-mock").getAttribute("data-project-id")).toBe("project-1");
    });
  });

  it("还没绑定项目的书不能选，不猜项目 id", async () => {
    const client = clientWith([
      { id: "book-1", title: "第一本书", runtimeProjectId: "project-1" },
      { id: "book-2", title: "新书", runtimeProjectId: null },
    ]);
    render(<BookRuntimeSettingsPanel client={client} />);

    fireEvent.click(await screen.findByRole("combobox", { name: "选择作品" }));
    const pending = await screen.findByRole("option", { name: "新书（还在准备）" });
    expect(pending.getAttribute("aria-disabled")).toBe("true");
  });

  it("书架为空或读取失败时给出说明", async () => {
    const { unmount } = render(<BookRuntimeSettingsPanel client={clientWith([])} />);
    expect(await screen.findByTestId("book-runtime-empty")).toBeTruthy();
    unmount();

    render(<BookRuntimeSettingsPanel client={{ getBootstrap: vi.fn(async () => { throw new Error("网络断了"); }) }} />);
    expect(await screen.findByText("网络断了")).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: "选择作品" })).toBeNull();
  });
});

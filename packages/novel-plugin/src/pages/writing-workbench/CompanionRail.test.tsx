// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompanionRail } from "./CompanionRail";

const key = (bookId: string) => `novelfork:companion-rail-width:v1:${bookId}`;
const rail = () => screen.getByTestId("companion-rail");
const grip = () => screen.getByRole("separator", { name: "调整陪写抽屉宽度" });
let layoutWidth: number;
let directoryWidth: number;
let measure: (() => void) | undefined;

function Host({ bookId = "rail-test-1", fillWidth = false }: { bookId?: string; fillWidth?: boolean }) {
  const [open, setOpen] = useState(true);
  const layoutRef = useElementDimensions(() => layoutWidth);
  const directoryRef = useElementDimensions(() => directoryWidth);
  return (
    <div ref={layoutRef}>
      <div ref={directoryRef} />
      <div>
        <CompanionRail bookId={bookId} open={open} onOpenChange={setOpen} fillWidth={fillWidth}
          layoutRef={layoutRef} directoryRef={directoryRef} minimumDraftWidth={420}>
          <textarea aria-label="对话草稿" />
        </CompanionRail>
      </div>
    </div>
  );
}

function useElementDimensions(width: () => number) {
  const [ref] = useState(() => ({
    get current() { return this.element; },
    set current(element: HTMLDivElement | null) {
      this.element = element;
      if (element) element.getBoundingClientRect = () => ({ width: width() }) as DOMRect;
    },
    element: null as HTMLDivElement | null,
  }));
  return ref;
}

function pointer(target: Element, type: string, clientX: number) {
  const event = new MouseEvent(type, { bubbles: true, button: 0, clientX });
  Object.defineProperty(event, "pointerId", { value: 1 });
  fireEvent(target, event);
}

beforeEach(() => {
  layoutWidth = 1440;
  directoryWidth = 220;
  measure = undefined;
  const storedWidths = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (name: string) => storedWidths.get(name) ?? null,
    setItem: (name: string, value: string) => storedWidths.set(name, value),
  });
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { measure = callback; }
    observe() {}
    disconnect() {}
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("CompanionRail", () => {
  it("目录和稿纸预留空间随实际容器变化，键盘与拖拽共用上下限", () => {
    render(<Host />);
    const handle = grip();
    Object.defineProperty(handle, "setPointerCapture", { value: vi.fn() });
    expect(rail().style.width).toBe("380px");
    expect(handle.getAttribute("aria-valuemax")).toBe("800");

    fireEvent.keyDown(handle, { key: "End" });
    expect(rail().style.width).toBe("800px");
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(rail().style.width).toBe("800px");
    fireEvent.keyDown(handle, { key: "Home" });
    expect(rail().style.width).toBe("320px");

    directoryWidth = 310;
    act(() => measure?.());
    expect(handle.getAttribute("aria-valuemax")).toBe("710");
    pointer(handle, "pointerdown", 1000);
    pointer(handle, "pointermove", 0);
    expect(rail().style.width).toBe("710px");
    expect(window.localStorage.getItem(key("rail-test-1"))).toBe("320");
    pointer(handle, "pointerup", 0);
    expect(window.localStorage.getItem(key("rail-test-1"))).toBe("710");

    pointer(handle, "pointerdown", 300);
    pointer(handle, "pointermove", 1400);
    pointer(handle, "pointerup", 1400);
    expect(rail().style.width).toBe("320px");

    fireEvent.keyDown(handle, { key: "ArrowLeft", shiftKey: true });
    expect(rail().style.width).toBe("368px");

    // 双击与回车均可复位默认宽度 380px 并写回该书偏好
    fireEvent.keyDown(handle, { key: "End" });
    expect(rail().style.width).toBe("710px");
    fireEvent.doubleClick(handle);
    expect(rail().style.width).toBe("380px");
    expect(window.localStorage.getItem(key("rail-test-1"))).toBe("380");

    fireEvent.keyDown(handle, { key: "Home" });
    expect(rail().style.width).toBe("320px");
    fireEvent.keyDown(handle, { key: "Enter" });
    expect(rail().style.width).toBe("380px");
    expect(window.localStorage.getItem(key("rail-test-1"))).toBe("380");
  });

  it("容器限宽不覆盖书籍记忆，切书也不混用宽度，且保护 320px Agent 输入框下限", () => {
    window.localStorage.setItem(key("rail-test-1"), "730");
    window.localStorage.setItem(key("rail-test-2"), "440");
    const { rerender } = render(<Host />);
    expect(rail().style.width).toBe("730px");

    layoutWidth = 1000;
    act(() => measure?.());
    expect(rail().style.width).toBe("360px");
    expect(window.localStorage.getItem(key("rail-test-1"))).toBe("730");

    // 紧凑屏（900px）同时开目录（260px）与陪写时，保护陪写栏不低于 320px，且不改写 730 记忆
    layoutWidth = 900;
    directoryWidth = 260;
    act(() => measure?.());
    expect(rail().style.width).toBe("320px");
    expect(window.localStorage.getItem(key("rail-test-1"))).toBe("730");

    layoutWidth = 1000;
    directoryWidth = 0;
    act(() => measure?.());
    expect(rail().style.width).toBe("580px");

    rerender(<Host bookId="rail-test-2" />);
    expect(rail().style.width).toBe("440px");
    layoutWidth = 1440;
    act(() => measure?.());
    rerender(<Host />);
    expect(rail().style.width).toBe("730px");
  });

  it("窄屏覆盖不拖宽，折叠与展开保留同一份对话草稿", () => {
    render(<Host fillWidth />);
    expect(rail().style.width).toBe("100%");
    expect(screen.queryByRole("separator")).toBeNull();
    const draft = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "对话草稿" });
    fireEvent.change(draft, { target: { value: "请保留草稿" } });
    fireEvent.click(screen.getByRole("button", { name: "收起 AI 陪写" }));
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "展开 AI 叙述者对话" }));
    expect(screen.getByRole("textbox")).toBe(draft);
    expect(draft.value).toBe("请保留草稿");
  });
});

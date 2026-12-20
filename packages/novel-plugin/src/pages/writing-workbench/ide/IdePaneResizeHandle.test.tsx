// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IdePaneResizeHandle } from "./IdePaneResizeHandle";

function pointer(target: Element, type: string, clientX: number) {
  const event = new MouseEvent(type, { bubbles: true, button: 0, clientX });
  Object.defineProperty(event, "pointerId", { value: 1 });
  fireEvent(target, event);
}

function Harness({ side = "left" }: { side?: "left" | "right" }) {
  const [committed, setCommitted] = useState(260);
  const [preview, setPreview] = useState<number | null>(null);
  const [resets, setResets] = useState(0);
  const current = preview ?? committed;
  return (
    <div>
      <output data-testid="current-width">{current}</output>
      <output data-testid="committed-width">{committed}</output>
      <output data-testid="reset-count">{resets}</output>
      <IdePaneResizeHandle
        side={side}
        label="调整章节目录宽度"
        width={current}
        minWidth={150}
        maxWidth={560}
        defaultWidth={260}
        positionLeft={current}
        onPreviewWidth={setPreview}
        onCommitWidth={setCommitted}
        onResetWidth={() => {
          setResets((n) => n + 1);
          setCommitted(260);
        }}
      />
    </div>
  );
}

afterEach(() => {
  cleanup();
});

describe("IdePaneResizeHandle", () => {
  it("支持拖拽实时预览与松手提交、方向键/Home/End 微调及双击/回车复位", () => {
    render(<Harness side="left" />);
    const handle = screen.getByRole("separator", { name: "调整章节目录宽度" });
    Object.defineProperty(handle, "setPointerCapture", { value: vi.fn() });

    pointer(handle, "pointerdown", 260);
    pointer(handle, "pointermove", 340);
    expect(screen.getByTestId("current-width").textContent).toBe("340");
    expect(screen.getByTestId("committed-width").textContent).toBe("260");
    pointer(handle, "pointerup", 340);
    expect(screen.getByTestId("committed-width").textContent).toBe("340");

    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(screen.getByTestId("committed-width").textContent).toBe("356");
    fireEvent.keyDown(handle, { key: "ArrowLeft", shiftKey: true });
    expect(screen.getByTestId("committed-width").textContent).toBe("308");
    fireEvent.keyDown(handle, { key: "Home" });
    expect(screen.getByTestId("committed-width").textContent).toBe("150");
    fireEvent.keyDown(handle, { key: "End" });
    expect(screen.getByTestId("committed-width").textContent).toBe("560");

    fireEvent.doubleClick(handle);
    expect(screen.getByTestId("committed-width").textContent).toBe("260");
    expect(screen.getByTestId("reset-count").textContent).toBe("1");

    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(screen.getByTestId("committed-width").textContent).toBe("276");
    fireEvent.keyDown(handle, { key: "Enter" });
    expect(screen.getByTestId("committed-width").textContent).toBe("260");
    expect(screen.getByTestId("reset-count").textContent).toBe("2");
  });
});

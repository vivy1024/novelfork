import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { StoryLabApp } from "../StoryLabApp";

afterEach(() => {
  cleanup();
});

describe("StoryLabApp (B2–B5 isolated design experiments)", () => {
  it("B2: switches chapters & characters, distinguishes planned/occurred/no_evidence, and jumps to verbatim evidence", () => {
    render(<StoryLabApp />);

    expect(screen.getByText(/B2 · 人物与记忆档案/)).toBeTruthy();
    expect(screen.getByText(/无证据留白（严禁自动补造）/)).toBeTruthy();

    // Jump to verbatim evidence in Chapter 1
    fireEvent.click(screen.getByRole("button", { name: /跳转原文 · 第1章 · 钟楼现场/ }));
    expect(screen.getByRole("dialog", { name: "原文证据定位" })).toBeTruthy();
    expect(screen.getByTestId("evidence-highlight").textContent).toBe(
      "林岚把耳朵贴上钟壳时，里面有人敲了三下。",
    );

    // Close drawer via Escape
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "原文证据定位" })).toBeNull();

    // Switch to Chapter 4 (planned)
    fireEvent.click(screen.getByRole("tab", { name: /第4章/ }));
    expect(screen.getAllByText(/雾港灯塔 · 钟楼与窗前（规划）/).length).toBeGreaterThan(0);
  });

  it("B3: supports semantic zoom, scale zoom, status filtering, and foreshadowing evidence jump", () => {
    render(<StoryLabApp />);

    fireEvent.click(screen.getByRole("tab", { name: /B3/ }));
    expect(screen.getByText(/B3 · 可缩放卷章因果与伏笔网/)).toBeTruthy();

    // Scale zoom +
    expect(screen.getByTestId("outline-zoom-percent").textContent).toBe("100%");
    fireEvent.click(screen.getByRole("button", { name: "放大画布" }));
    expect(screen.getByTestId("outline-zoom-percent").textContent).toBe("110%");

    // Semantic zoom to scene level shows planned chapter 4 scenes
    fireEvent.click(screen.getByRole("button", { name: "场景与伏笔" }));
    expect(screen.getByText(/规划场景拆解（未成文）/)).toBeTruthy();

    // Jump to continuity bug evidence (right wrist in chapter 3)
    fireEvent.click(screen.getByRole("button", { name: /第3章 · 右腕误差/ }));
    expect(screen.getByTestId("evidence-highlight").textContent).toBe(
      "铜哨在右腕上晃出一道暗光。",
    );
  });

  it("B4: isolates practice draft from formal text and gives real-time rule feedback", () => {
    render(<StoryLabApp />);

    fireEvent.click(screen.getByRole("tab", { name: /B4/ }));
    expect(screen.getByTestId("isolation-badge").textContent).toContain("不写入正式稿");

    const editor = screen.getByLabelText("隔离练笔输入框") as HTMLTextAreaElement;
    // Trigger right-wrist continuity warning + black-thread warning
    fireEvent.change(editor, {
      target: { value: "林岚摸了摸右腕上的铜哨，顺手剪断黑线，由此可见命运的真相。" },
    });

    expect(screen.getByText(/检测到“右腕”/)).toBeTruthy();
    expect(screen.getByText(/检测到直接剪断\/切断黑线/)).toBeTruthy();
    expect(screen.getByText(/检测到说教式总结词/)).toBeTruthy();

    // Toggle read-only original text comparison
    fireEvent.click(screen.getByRole("button", { name: /开启原文对照模式/ }));
    expect(screen.getByTestId("readonly-source-compare")).toBeTruthy();
  });

  it("单读与连读独立评价，能回查铜哨与重复对白的证据", () => {
    render(<StoryLabApp />);
    fireEvent.click(screen.getByRole("tab", { name: /B5/ }));
    fireEvent.click(screen.getAllByRole("button", { name: "否" })[0]!);
    fireEvent.click(screen.getByRole("button", { name: "带上下文连读" }));
    expect(screen.getByText(/单读记录：否/)).toBeTruthy();
    expect(screen.getByText(/挂左腕。右手留着拿灯。/)).toBeTruthy();
    fireEvent.click(screen.getByText("两次找鞋，删掉一句？"));
    fireEvent.click(screen.getByRole("button", { name: "带上下文连读" }));
    expect(screen.getByText(/苏晚没问鞋/)).toBeTruthy();
    expect(screen.queryByText(/未找到对应证据/)).toBeNull();
  });
});

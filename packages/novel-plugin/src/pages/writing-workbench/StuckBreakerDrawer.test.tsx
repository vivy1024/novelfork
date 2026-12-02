import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { STUCK_BREAKER_MOVES, StuckBreakerDrawer } from "./StuckBreakerDrawer";

afterEach(() => {
  cleanup();
});

describe("StuckBreakerDrawer 卡文破局抽屉", () => {
  it("完整渲染 7 招网文破局卡片并支持按卡文原因筛选", () => {
    render(
      <StuckBreakerDrawer
        open
        onClose={() => {}}
        chapterNumber={5}
        onApplyToDirective={() => {}}
        onSendToNarrator={() => {}}
      />,
    );

    const drawer = screen.getByTestId("stuck-breaker-drawer");
    expect(STUCK_BREAKER_MOVES).toHaveLength(7);
    for (const move of STUCK_BREAKER_MOVES) {
      expect(screen.getByTestId(`stuck-move-card-${move.id}`)).toBeTruthy();
      expect(drawer.textContent).toContain(move.title);
      expect(drawer.textContent).toContain(move.usage);
    }

    // 筛选「节奏太松」只保留限时倒计时与当场掀底牌
    fireEvent.click(screen.getByTestId("stuck-filter-pace"));
    expect(screen.getByTestId("stuck-move-card-countdown-deadline")).toBeTruthy();
    expect(screen.getByTestId("stuck-move-card-reveal-trump-card")).toBeTruthy();
    expect(screen.queryByTestId("stuck-move-card-clumsy-ally")).toBeNull();

    // 切回全部 7 招
    fireEvent.click(screen.getByTestId("stuck-filter-all"));
    expect(screen.getByTestId("stuck-move-card-clumsy-ally")).toBeTruthy();
  });

  it("填写当前卡点后，点击回填与发给叙述者分别触发对应回调并携带卡点说明", () => {
    const onApplyToDirective = vi.fn();
    const onSendToNarrator = vi.fn();

    render(
      <StuckBreakerDrawer
        open
        onClose={() => {}}
        chapterNumber={8}
        chapterGoal="主角要混进内门账房"
        onApplyToDirective={onApplyToDirective}
        onSendToNarrator={onSendToNarrator}
      />,
    );

    fireEvent.change(screen.getByTestId("stuck-note-input-countdown-deadline"), {
      target: { value: "主角潜入后没有紧迫感，像在逛街" },
    });

    fireEvent.click(screen.getByTestId("stuck-apply-countdown-deadline"));
    expect(onApplyToDirective).toHaveBeenCalledTimes(1);
    const [snippet, moveApplied] = onApplyToDirective.mock.calls[0]!;
    expect(snippet).toContain("限时倒计时");
    expect(snippet).toContain("主角潜入后没有紧迫感，像在逛街");
    expect(moveApplied.id).toBe("countdown-deadline");

    fireEvent.click(screen.getByTestId("stuck-send-countdown-deadline"));
    expect(onSendToNarrator).toHaveBeenCalledTimes(1);
    const [prompt, moveSent] = onSendToNarrator.mock.calls[0]!;
    expect(prompt).toContain("第 8 章");
    expect(prompt).toContain("主角要混进内门账房");
    expect(prompt).toContain("限时倒计时");
    expect(prompt).toContain("主角潜入后没有紧迫感，像在逛街");
    expect(prompt).toContain("3 个");
    expect(moveSent.id).toBe("countdown-deadline");
  });

  it("支持按 Esc 键与点击顶部关闭按钮退出抽屉", () => {
    const onClose = vi.fn();

    render(
      <StuckBreakerDrawer
        open
        onClose={onClose}
        onApplyToDirective={() => {}}
      />,
    );

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("stuck-breaker-close"));
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 伏笔中心统计口径测试：「已逾期」与「临近回收（留意期）」必须分开计数，
 * 不能全算成超期红字（与 engine/narrative-taxonomy/foreshadow-debts.ts 的 urgency 三分一致）。
 */

const fetchJson = vi.fn();

vi.mock("@/hooks/use-api", () => ({
  fetchJson: (...args: unknown[]) => fetchJson(...args),
}));

import { ForeshadowCenterPanel } from "./ForeshadowCenterPanel";

interface DebtLike {
  readonly id: string;
  readonly title: string;
  readonly entryId: string;
  readonly plantedChapter?: number;
  readonly status: string;
  readonly chaptersPending?: number;
  readonly urgency: "ok" | "watch" | "overdue";
  readonly reason: string;
}

function debt(entryId: string, urgency: DebtLike["urgency"], plantedChapter = 1): DebtLike {
  return {
    id: `debt:${entryId}`,
    title: `伏笔-${entryId}`,
    entryId,
    plantedChapter,
    status: urgency === "ok" && plantedChapter === 99 ? "paid_off" : "planted",
    chaptersPending: 8,
    urgency,
    reason: "测试理由",
  };
}

function structurePayload(foreshadows: readonly DebtLike[]) {
  return {
    ok: true,
    bookId: "book-1",
    currentChapter: 20,
    volumes: [],
    chapters: [],
    scenes: [],
    storylines: [],
    mounts: [],
    foreshadows,
    foreshadowThresholds: { watchChapters: 4, overdueChapters: 10, dueWindowChapters: 2 },
    entities: [],
  };
}

async function renderPanel(foreshadows: readonly DebtLike[]) {
  const payload = structurePayload(foreshadows);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.includes("/narrative-structure")) {
        return {
          ok: true,
          status: 200,
          json: async () => payload,
        } as unknown as Response;
      }
      throw new Error(`unexpected fetch: ${url}`);
    }),
  );
  render(<ForeshadowCenterPanel bookId="book-1" currentChapter={20} />);
  await waitFor(() => expect(screen.getByTestId("foreshadow-center")).toBeTruthy(), { timeout: 3000 });
}

beforeEach(() => {
  fetchJson.mockReset().mockResolvedValue({});
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ForeshadowCenterPanel 统计口径", () => {
  it("「已逾期」只数 urgency=overdue，临近回收（watch）单独计数不混入超期", async () => {
    await renderPanel([
      debt("overdue-1", "overdue"),
      debt("watch-1", "watch"),
      debt("watch-2", "watch"),
      debt("ok-1", "ok"),
    ]);

    expect(screen.getByRole("tab", { name: /^已逾期 1$/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /^临近回收 2$/ })).toBeTruthy();
    // 待回收 = 非已回收全部（overdue + watch + ok = 4）
    expect(screen.getByRole("tab", { name: /^待回收 4$/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /^全部 4$/ })).toBeTruthy();
  });

  it("已回收伏笔不计入逾期与临近", async () => {
    const paid: DebtLike = {
      id: "debt:paid-1",
      title: "已回收伏笔",
      entryId: "paid-1",
      plantedChapter: 1,
      status: "paid_off",
      urgency: "ok",
      reason: "已在第 5 章回收",
    };
    await renderPanel([paid, debt("overdue-1", "overdue")]);

    expect(screen.getByRole("tab", { name: /^已逾期 1$/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /^临近回收 0$/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /^已回收 1$/ })).toBeTruthy();
  });

  it("急迫度徽章「已逾期」与「临近回收」分行展示，措辞区分", async () => {
    await renderPanel([debt("overdue-1", "overdue"), debt("watch-1", "watch")]);

    // 列表行徽章：overdue 显示「已逾期」红字，watch 显示「临近回收」琥珀
    const overdueRow = screen.getByTestId("foreshadow-row-overdue-1");
    expect(overdueRow.textContent).toContain("已逾期");
    expect(overdueRow.textContent).not.toContain("临近回收");
    const watchRow = screen.getByTestId("foreshadow-row-watch-1");
    expect(watchRow.textContent).toContain("临近回收");
  });

  it("「已逾期」筛选只列 overdue 伏笔，不含留意期的 watch", async () => {
    await renderPanel([debt("overdue-1", "overdue"), debt("watch-1", "watch"), debt("ok-1", "ok")]);

    const overdueTab = screen.getByRole("tab", { name: /^已逾期 1$/ });
    overdueTab.click();

    await waitFor(() => {
      expect(screen.queryByTestId("foreshadow-row-overdue-1")).toBeTruthy();
      expect(screen.queryByTestId("foreshadow-row-watch-1")).toBeNull();
      expect(screen.queryByTestId("foreshadow-row-ok-1")).toBeNull();
    });
  });

  it("「临近回收」筛选只列 watch 伏笔", async () => {
    await renderPanel([debt("overdue-1", "overdue"), debt("watch-1", "watch"), debt("ok-1", "ok")]);

    screen.getByRole("tab", { name: /^临近回收 1$/ }).click();

    await waitFor(() => {
      expect(screen.queryByTestId("foreshadow-row-watch-1")).toBeTruthy();
      expect(screen.queryByTestId("foreshadow-row-overdue-1")).toBeNull();
    });
  });
});

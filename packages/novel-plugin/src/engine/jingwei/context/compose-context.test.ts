// @vitest-environment node

import { describe, expect, it } from "vitest";

import { composeJingweiContext } from "./compose-context.js";
import type { ComposableJingweiContextItem } from "./compose-context.js";

function makeItem(id: string, tokens: number, priority = 10): ComposableJingweiContextItem {
  return {
    id,
    type: "setting",
    category: "test",
    name: `Item ${id}`,
    content: "x".repeat(tokens * 4), // roughly tokens * 4 chars
    priority,
    source: "tracked",
    estimatedTokens: tokens,
  };
}

describe("composeJingweiContext budget", () => {
  it("严格不超支：丢弃索引块体积计入总预算", () => {
    const items = [
      makeItem("1", 500),
      makeItem("2", 500),
      makeItem("3", 500),
      makeItem("4", 500),
    ];
    const result = composeJingweiContext(items, { tokenBudget: 1200, mode: "legacy" });

    // 预算 1200。每个 item 500 token。最多放 2 个（1000）。
    // 剩下 2 个被丢弃，生成 droppedIndexBlock。
    // droppedIndexBlock 假设占 100 token。
    // 最终 totalTokens = 1000 + 100 = 1100 <= 1200。
    // 如果索引块占 300，则 finalBudget = 900，只能放 1 个（500），total = 800。

    expect(result.totalTokens).toBeLessThanOrEqual(1200);
    expect(result.droppedIds.length).toBeGreaterThan(0);
    expect(result.droppedIndexBlock).toBeDefined();

    const hasIndexItem = result.items.some(i => i.category === "dropped-index");
    expect(hasIndexItem).toBe(true);
  });

  it("无丢弃时不浪费预算：直接利用满额预算", () => {
    const items = [
      makeItem("1", 500),
      makeItem("2", 500),
    ];
    // 预算刚好 1000。如果第一次预留 1000 导致 finalBudget 变小，这里会丢弃。
    const result = composeJingweiContext(items, { tokenBudget: 1000, mode: "legacy" });
    expect(result.totalTokens).toBe(1000);
    expect(result.droppedIds).toHaveLength(0);
    expect(result.droppedIndexBlock).toBeUndefined();
  });

  it("索引指针与最终丢弃集合一致；预算小于索引本身时如实计费不假装没超", () => {
    const items = [makeItem("1", 500), makeItem("2", 500), makeItem("3", 500)];

    const fit = composeJingweiContext(items, { tokenBudget: 1100, mode: "legacy" });
    const indexItem = fit.items.find((item) => item.category === "dropped-index");
    expect(fit.totalTokens).toBeLessThanOrEqual(1100);
    // 每个被丢弃的条目都在索引里，索引里也只有被丢弃的条目。
    for (const id of fit.droppedIds) expect(indexItem?.content).toContain(`(id: ${id})`);
    for (const kept of fit.items.filter((item) => item.category !== "dropped-index")) {
      expect(indexItem?.content).not.toContain(`(id: ${kept.id})`);
    }

    const tiny = composeJingweiContext(items, { tokenBudget: 5, mode: "legacy" });
    const tinyIndex = tiny.items.find((item) => item.category === "dropped-index");
    expect(tinyIndex).toBeDefined();
    const itemTokens = tiny.items
      .filter((item) => item.category !== "dropped-index")
      .reduce((sum, item) => sum + item.estimatedTokens, 0);
    expect(tiny.totalTokens).toBe(itemTokens + (tinyIndex?.estimatedTokens ?? 0));
  });
});

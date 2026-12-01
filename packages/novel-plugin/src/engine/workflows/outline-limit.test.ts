import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { loadOutlineMaxChapters } from "./outline-limit.js";

describe("loadOutlineMaxChapters（服务端驱动的大纲章数上限）", () => {
  it("按本书节奏档案 outlineBatchMaxChapters；读不到书目录时返回 undefined", async () => {
    const root = await mkdtemp(join(tmpdir(), "novelfork-outline-limit-"));
    try {
      // 没有 book.json：规则默认 30
      expect(await loadOutlineMaxChapters({ bookId: "book-1", resolveBookRoot: () => root })).toBe(30);
      await writeFile(join(root, "book.json"), JSON.stringify({ id: "book-1", pacingOverrides: { outlineBatchMaxChapters: 12 } }), "utf8");
      expect(await loadOutlineMaxChapters({ bookId: "book-1", resolveBookRoot: () => root })).toBe(12);
      expect(await loadOutlineMaxChapters({
        bookId: "book-1",
        resolveBookRoot: () => {
          throw new Error("未绑定书目录");
        },
      })).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

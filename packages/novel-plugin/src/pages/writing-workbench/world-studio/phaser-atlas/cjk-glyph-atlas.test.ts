import { describe, expect, it } from "vitest";

import { CjkGlyphAtlas } from "./cjk-glyph-atlas";

describe("CjkGlyphAtlas", () => {
  it("按需添加新汉字，重复请求不重复分配槽位", () => {
    const atlas = new CjkGlyphAtlas({ maxGlyphs: 16, cellSize: 32, atlasCols: 4 });
    const r1 = atlas.ensureChars("天京城");
    expect(r1.dirty).toBe(true);
    expect(r1.added.map((g) => g.char)).toEqual(["天", "京", "城"]);
    expect(r1.evicted).toEqual([]);
    expect(r1.overflow).toEqual([]);
    expect(atlas.size).toBe(3);

    const r2 = atlas.ensureChars("天京");
    expect(r2.dirty).toBe(false);
    expect(r2.added).toEqual([]);
    expect(r2.overflow).toEqual([]);
    expect(atlas.size).toBe(3);
  });

  it("超出上限时按 LRU 回收最久未使用的槽位", () => {
    const atlas = new CjkGlyphAtlas({ maxGlyphs: 3, cellSize: 32, atlasCols: 2 });
    atlas.ensureChars("甲乙丙");
    // 访问“甲”，使“乙”成为最久未使用
    expect(atlas.getGlyph("甲")?.slot).toBe(0);

    const r = atlas.ensureChars("丁");
    expect(r.dirty).toBe(true);
    expect(r.evicted).toEqual(["乙"]);
    expect(r.added[0]?.char).toBe("丁");
    expect(r.added[0]?.slot).toBe(1);
    expect(r.overflow).toEqual([]);
    expect(atlas.hasChar("乙")).toBe(false);
    expect(atlas.hasChar("甲")).toBe(true);
    expect(atlas.getStats().totalEvictions).toBe(1);
  });

  it("单次 ensureChars 涉及的字不会被本次回收，超出容量时返回 overflow", () => {
    const atlas = new CjkGlyphAtlas({ maxGlyphs: 3, cellSize: 32, atlasCols: 2 });
    const r = atlas.ensureChars("甲乙丙丁戊");
    expect(r.added.map((g) => g.char)).toEqual(["甲", "乙", "丙"]);
    expect(r.evicted).toEqual([]);
    expect(r.overflow).toEqual(["丁", "戊"]);
    expect(atlas.size).toBe(3);
    expect(atlas.hasChar("甲")).toBe(true);
    expect(atlas.hasChar("丙")).toBe(true);
  });

  it("clear 重置槽位池与当前字符数", () => {
    const atlas = new CjkGlyphAtlas({ maxGlyphs: 4, cellSize: 16, atlasCols: 2 });
    atlas.ensureChars("天地玄黄");
    atlas.clear();
    expect(atlas.size).toBe(0);
    expect(atlas.hasChar("天")).toBe(false);
  });
});

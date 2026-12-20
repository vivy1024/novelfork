import { describe, expect, it } from "vitest";

import {
  CANVAS_MAX_OPERATIONS,
  CANVAS_SELECTION_TTL_MS,
  capChangeSet,
  checkBaseRevision,
  checkDocumentSize,
  checkOperationBatch,
  checkSelectionIds,
  checkUserBaseRevision,
  countChangeSet,
  createAliasRegistry,
  createCanvasSelectionStore,
  diffById,
  freshSelection,
  mergeChangeSets,
  missingBaseRevisionFailure,
  resolveBaseRevision,
  utf8ByteLength,
} from "./index.js";

const hint = { canvasLabel: "世界地图", readHint: "jingwei.read(scope=\"spatial\")" };

describe("canvas-collab revision", () => {
  it("base_revision 一致时放行", () => {
    expect(checkBaseRevision({ revision: 3, updatedBy: "agent" }, 3, hint)).toBeUndefined();
  });

  it("落后且最近一次是 AI 写入时报 stale，附当前 revision 与三段式说明", () => {
    const failure = checkBaseRevision({ revision: 5, updatedBy: "agent" }, 3, hint);
    expect(failure).toMatchObject({ ok: false, reason: "stale", revision: 5, updatedBy: "agent" });
    expect(failure?.explanation.whatHappened).toContain("修订 5");
    expect(failure?.explanation.suggestedAction).toContain("base_revision=5");
  });

  it("最近一次是作者手改时报 user_edited", () => {
    const failure = checkBaseRevision({ revision: 4, updatedBy: "user" }, 3, hint);
    expect(failure).toMatchObject({ reason: "user_edited", revision: 4, updatedBy: "user" });
    expect(failure?.explanation.whyItMatters).toContain("作者");
  });

  it("面板回传一律报 stale", () => {
    expect(checkUserBaseRevision({ revision: 4, updatedBy: "user" }, 3, hint)?.reason).toBe("stale");
  });

  it("解析 base_revision，兼容旧字段名一个版本", () => {
    expect(resolveBaseRevision({ base_revision: 2 })).toEqual({ kind: "base", value: 2 });
    expect(resolveBaseRevision({ baseRevision: "7" })).toEqual({ kind: "base", value: 7 });
    expect(resolveBaseRevision({ base_revision: -1 })).toMatchObject({ kind: "invalid" });
    expect(resolveBaseRevision({ expectedRevision: "abc" }, ["expectedRevision"])).toEqual({ kind: "legacy", name: "expectedRevision", value: "abc" });
    expect(resolveBaseRevision({ base_revision: 1, expectedRevision: "abc" }, ["expectedRevision"])).toEqual({ kind: "base", value: 1 });
    expect(resolveBaseRevision({}, ["expectedRevision"])).toEqual({ kind: "missing" });
  });

  it("缺 base_revision 的失败要求先读后写", () => {
    const failure = missingBaseRevisionFailure({ revision: 9, updatedBy: "user" }, hint);
    expect(failure).toMatchObject({ reason: "invalid", revision: 9 });
    expect(failure.explanation.suggestedAction).toContain("base_revision");
  });
});

describe("canvas-collab change set", () => {
  it("按 id 计算增删改", () => {
    const before = [{ id: "a", v: 1 }, { id: "b", v: 1 }, { id: "c", v: 1 }];
    const after = [{ id: "a", v: 1 }, { id: "b", v: 2 }, { id: "d", v: 1 }];
    const diff = diffById(before, after, (item) => item.id);
    expect(diff).toEqual({ created: ["d"], changed: ["b"], removed: ["c"] });
    expect(countChangeSet(diff)).toEqual({ added: 1, updated: 1, removed: 1 });
  });

  it("键序不同不算修改", () => {
    expect(diffById([{ id: "a", x: 1, y: 2 }], [{ y: 2, id: "a", x: 1 }], (item) => item.id).changed).toEqual([]);
  });

  it("合并多组改动：先建后删抵消，先删后建算修改", () => {
    const merged = mergeChangeSets(
      { created: ["n1", "n2"], changed: [], removed: ["old"] },
      { created: ["old"], changed: ["n1"], removed: ["n2"] },
    );
    expect(merged).toEqual({ created: ["n1"], changed: ["old"], removed: [] });
  });

  it("回传 id 超过上限时标记省略，但不改原集合", () => {
    const ids = Array.from({ length: 120 }, (_, i) => `x${i}`);
    const capped = capChangeSet({ created: ids, changed: [], removed: [] }, 100);
    expect(capped.truncated).toBe(true);
    expect(capped.changes.created).toHaveLength(100);
  });
});

describe("canvas-collab limits", () => {
  it("ops 超限整批拒绝，不截断", () => {
    const ops = Array.from({ length: CANVAS_MAX_OPERATIONS + 1 }, () => ({ op: "noop" }));
    const failure = checkOperationBatch(ops);
    expect(failure?.reason).toBe("invalid");
    expect(failure?.explanation.whatHappened).toContain("整批未执行");
    expect(checkOperationBatch([])?.reason).toBe("invalid");
    expect(checkOperationBatch("x")?.reason).toBe("invalid");
    expect(checkOperationBatch([{ op: "a" }])).toBeUndefined();
  });

  it("文档体积按 UTF-8 计算，超限报错", () => {
    expect(utf8ByteLength("a中😀")).toBe(1 + 3 + 4);
    expect(checkDocumentSize("中".repeat(10), "世界地图", undefined, 20)?.reason).toBe("invalid");
    expect(checkDocumentSize("abc", "世界地图", undefined, 20)).toBeUndefined();
  });

  it("选区 id 校验", () => {
    expect(checkSelectionIds(["a", "b"])).toBeUndefined();
    expect(checkSelectionIds([1])?.reason).toBe("invalid");
    expect(checkSelectionIds(Array.from({ length: 201 }, (_, i) => `s${i}`))?.reason).toBe("invalid");
  });
});

describe("canvas-collab selection", () => {
  it("超过 5 分钟视为不可得", () => {
    const sel = { ids: ["a"], at: 1000 };
    expect(freshSelection(sel, 1000 + CANVAS_SELECTION_TTL_MS)).toEqual(sel);
    expect(freshSelection(sel, 1001 + CANVAS_SELECTION_TTL_MS)).toBeUndefined();
  });

  it("选区表：删除元素同步摘掉，清空后不再返回", () => {
    const store = createCanvasSelectionStore();
    store.set("book:map", ["a", "b", "a"], 100);
    expect(store.get("book:map", 200)?.ids).toEqual(["a", "b"]);
    store.removeIds("book:map", ["a"]);
    expect(store.get("book:map", 200)?.ids).toEqual(["b"]);
    store.removeIds("book:map", ["b"]);
    expect(store.get("book:map", 200)).toBeUndefined();
    store.set("book:map", ["c"], 100);
    store.set("book:map", [], 150);
    expect(store.get("book:map", 200)).toBeUndefined();
  });
});

describe("canvas-collab aliases", () => {
  it("批内别名解析与错误", () => {
    const aliases = createAliasRegistry();
    aliases.define("city", "loc_1");
    expect(aliases.resolve("$city")).toBe("loc_1");
    expect(aliases.resolve("青云城")).toBe("青云城");
    expect(() => aliases.resolve("$nope")).toThrow(/未定义的别名/u);
    expect(() => aliases.define("city", "loc_2")).toThrow(/重复定义/u);
    expect(() => aliases.define("1bad", "x")).toThrow(/不合法/u);
  });
});

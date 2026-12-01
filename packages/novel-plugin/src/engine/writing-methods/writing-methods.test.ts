import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { foreshadowPhase } from "../narrative-memory/foreshadow-phase.js";
import { DEFAULT_PACING_PROFILE, resolvePacingProfile } from "../pacing-profile/profile.js";
import { loadPacingProfile } from "../pacing-profile/resolve.js";
import { PACING_RULES } from "../pacing-profile/rules.js";
import type { PacingProfile, PacingVolumeRange } from "../pacing-profile/types.js";
import {
  BUILTIN_WRITING_METHODS,
  DEFAULT_WRITING_METHOD_ID,
  MAX_LAYER_QUESTIONS,
  MCKEE_THREE_ACT_METHOD,
  SNOWFLAKE_METHOD,
  STORY_ENGINEERING_METHOD,
  WEBNOVEL_QIDIAN_METHOD,
  alignVolumeAnchorRatio,
  anchorToChapter,
  describeWritingMethodPacingChanges,
  getBookWritingMethod,
  getWritingMethod,
  getWritingMethodPacingOverride,
  listWritingMethods,
  nextWritingMethodAnchor,
  resolveWritingMethodAnchors,
  resolveWritingMethodStage,
  validateWritingMethod,
  volumeStageIndex,
  volumeStageLayout,
  writingMethodPacingChanges,
  type WritingMethod,
} from "./index.js";

/** 测试用档案：按 book.json 字段 + 写作法覆写解析（与 loadPacingProfile 同一条解析路径）。 */
function profileFor(
  method: WritingMethod | undefined,
  bookConfig: Record<string, unknown> = {},
  currentVolume?: PacingVolumeRange,
): PacingProfile {
  const values = method?.pacingOverrides;
  return resolvePacingProfile({
    bookId: "book-1",
    bookConfig: method ? { writingMethodId: method.id, ...bookConfig } : bookConfig,
    ...(currentVolume ? { currentVolume } : {}),
    ...(method && values ? { method: { methodId: method.id, values } } : {}),
  });
}

let root: string;
let storage: StorageDatabase | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "writing-methods-"));
});

afterEach(async () => {
  storage?.close();
  storage = undefined;
  await rm(root, { recursive: true, force: true });
});

async function writeJson(relative: string, value: unknown) {
  const path = join(root, relative);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, typeof value === "string" ? value : JSON.stringify(value), "utf8");
}

function jingweiStorage(): StorageDatabase {
  storage = createStorageDatabase({ databasePath: join(root, "novelfork.db") });
  storage.sqlite.exec(`
    CREATE TABLE IF NOT EXISTS story_jingwei_entry (
      id TEXT PRIMARY KEY NOT NULL, book_id TEXT NOT NULL, section_id TEXT NOT NULL DEFAULT 's',
      category TEXT DEFAULT 'setting', title TEXT NOT NULL, content_md TEXT DEFAULT '',
      fields_json TEXT DEFAULT '{}', layer TEXT DEFAULT 'dynamic', status TEXT DEFAULT 'confirmed',
      sort_order INTEGER DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0,
      deleted_at INTEGER
    );
  `);
  return storage;
}

function insertEntry(db: StorageDatabase, id: string, category: string, title: string, fields: Record<string, unknown> = {}) {
  db.sqlite.prepare(`INSERT INTO story_jingwei_entry (id, book_id, category, title, fields_json) VALUES (?, 'book-1', ?, ?, ?)`)
    .run(id, category, title, JSON.stringify(fields));
}

describe("内置写作法数据", () => {
  it("七份数据 schema 合法，id 唯一，默认方法存在", () => {
    expect(BUILTIN_WRITING_METHODS).toHaveLength(7);
    expect(new Set(BUILTIN_WRITING_METHODS.map((method) => method.id)).size).toBe(7);
    expect(BUILTIN_WRITING_METHODS.map((method) => method.id)).toEqual(expect.arrayContaining([
      "webnovel-qidian", "snowflake", "mckee-three-act", "story-engineering", "truby-22", "heros-journey", "kishotenketsu-ju",
    ]));
    expect(BUILTIN_WRITING_METHODS.find((method) => method.id === DEFAULT_WRITING_METHOD_ID)).toBeDefined();
    for (const method of BUILTIN_WRITING_METHODS) {
      const checked = validateWritingMethod(method);
      expect(checked.ok ? "" : `${method.id}: ${checked.message}`).toBe("");
    }
  });

  it("每层 1–3 个问题且有产出目标；每个锚点带出处、比例在 0–1、比例与字数二选一", () => {
    for (const method of BUILTIN_WRITING_METHODS) {
      expect(method.sources.length).toBeGreaterThan(0);
      expect(method.chapterQuestions.length).toBeGreaterThan(0);
      for (const layer of method.layers) {
        expect(layer.questions.length).toBeGreaterThanOrEqual(1);
        expect(layer.questions.length).toBeLessThanOrEqual(MAX_LAYER_QUESTIONS);
        expect(layer.output.target).toBeTruthy();
      }
      for (const anchor of method.pacingAnchors) {
        expect(anchor.source.book.length).toBeGreaterThan(0);
        expect((anchor.ratio === undefined) !== (anchor.words === undefined)).toBe(true);
        if (anchor.ratio !== undefined) {
          expect(anchor.ratio).toBeGreaterThanOrEqual(0);
          expect(anchor.ratio).toBeLessThanOrEqual(1);
        }
      }
    }
  });

  it("英雄之旅标注为网上口径，其余为本地核对", () => {
    for (const method of BUILTIN_WRITING_METHODS) {
      expect(method.confidence).toBe(method.id === "heros-journey" ? "web" : "local");
    }
  });
});

describe("注册表", () => {
  it("没有书目录时只列内置方法", async () => {
    const list = await listWritingMethods();
    expect(list.methods).toHaveLength(7);
    expect(list.errors).toEqual([]);
  });

  it("加载作者自定义方法：同 id 覆盖内置，新 id 追加；坏文件收进 errors 不抛", async () => {
    await writeJson("story/writing-methods/my.json", { ...SNOWFLAKE_METHOD, id: "my-method", name: "我的写法", origin: undefined });
    await writeJson("story/writing-methods/override.json", { ...WEBNOVEL_QIDIAN_METHOD, name: "我改过的起点法" });
    await writeJson("story/writing-methods/broken.json", "{ not json");
    await writeJson("story/writing-methods/bad-layer.json", {
      ...SNOWFLAKE_METHOD,
      id: "bad-layer",
      layers: [{ ...SNOWFLAKE_METHOD.layers[0], questions: ["一", "二", "三", "四"] }],
    });
    await writeJson("story/writing-methods/bad-anchor.json", {
      ...SNOWFLAKE_METHOD,
      id: "bad-anchor",
      pacingAnchors: [{ id: "x", label: "x", ratio: 1.5, scope: "volume", expectation: "x", source: { book: "x" } }],
    });
    const list = await listWritingMethods(root);
    expect(list.methods.map((method) => method.id)).toContain("my-method");
    expect(list.methods.find((method) => method.id === "my-method")?.origin).toBe("author");
    const qidian = list.methods.find((method) => method.id === "webnovel-qidian");
    expect(qidian).toMatchObject({ name: "我改过的起点法", origin: "author" });
    expect(list.methods.filter((method) => method.id === "webnovel-qidian")).toHaveLength(1);
    expect(list.errors.map((error) => error.file).sort()).toEqual([
      "story/writing-methods/bad-anchor.json",
      "story/writing-methods/bad-layer.json",
      "story/writing-methods/broken.json",
    ]);
    expect(await getWritingMethod("my-method", root)).toBeDefined();
    expect(await getWritingMethod("my-method")).toBeUndefined();
  });

  it("book.json 缺省或指向不存在的方法时回落起点默认方法", async () => {
    expect((await getBookWritingMethod(root)).method.id).toBe(DEFAULT_WRITING_METHOD_ID);
    await writeJson("book.json", { id: "book-1", writingMethodId: "nope" });
    expect(await getBookWritingMethod(root)).toMatchObject({ requestedId: "nope", fallback: true, method: { id: DEFAULT_WRITING_METHOD_ID } });
    await writeJson("book.json", { id: "book-1", writingMethodId: "snowflake" });
    expect(await getBookWritingMethod(root)).toMatchObject({ fallback: false, method: { id: "snowflake" } });
  });

  it("写作法节奏覆写交给节奏档案：麦基覆写收敛期起点，origin=method；起点默认方法不覆写", async () => {
    expect(await getWritingMethodPacingOverride(root)).toBeUndefined();
    expect(await getWritingMethodPacingOverride(root, "snowflake")).toBeUndefined();
    const override = await getWritingMethodPacingOverride(root, "mckee-three-act");
    expect(override?.methodId).toBe("mckee-three-act");
    expect(override?.values.convergenceRatio?.value).toBe(0.83);
    expect(override?.values.convergenceRatio?.source.book).toContain("麦基");
    await writeJson("book.json", { id: "book-1", chapterWordCount: 2500, writingMethodId: "mckee-three-act" });
    const profile = await loadPacingProfile({ bookId: "book-1", bookRoot: root });
    expect(profile.values.convergenceRatio).toMatchObject({ value: 0.83, origin: "method", methodId: "mckee-three-act" });
    expect(profile.values.stageCheckpointRatio.origin).toBe("default");
    expect(profile.values.readerMemoryWords.origin).toBe("default");
  });

  it("作者覆写仍优先于写作法", async () => {
    await writeJson("book.json", { id: "book-1", writingMethodId: "mckee-three-act", pacingOverrides: { convergenceRatio: 0.8 } });
    const profile = await loadPacingProfile({ bookId: "book-1", bookRoot: root });
    expect(profile.values.convergenceRatio).toMatchObject({ value: 0.8, origin: "author" });
    const [change] = writingMethodPacingChanges(MCKEE_THREE_ACT_METHOD, profile);
    expect(change).toMatchObject({ ruleId: "convergenceRatio", methodValue: 0.83, effectiveValue: 0.8, effectiveOrigin: "author" });
    expect(describeWritingMethodPacingChanges(MCKEE_THREE_ACT_METHOD, [change!])).toContain("以作者为准");
    expect(volumeStageLayout(profile).convergence).toBe(0.8);
  });
});

describe("写作法节奏覆写的口径", () => {
  it("内置写作法不写与规则默认相同的覆写（默认值本身已带出处）", () => {
    for (const method of BUILTIN_WRITING_METHODS) {
      for (const [id, entry] of Object.entries(method.pacingOverrides ?? {})) {
        const rule = PACING_RULES[id as keyof typeof PACING_RULES];
        expect(rule, `${method.id}.${id}`).toBeDefined();
        expect(entry!.value, `${method.id}.${id} 与默认相同`).not.toBe(rule.defaultValue);
        expect(entry!.source.book.length).toBeGreaterThan(0);
      }
    }
  });

  it("卷比例锚点与阶段切分 / 收敛期起点一致：首个卷锚点 = 阶段切分，最后一个卷锚点 = 收敛期起点", () => {
    for (const method of BUILTIN_WRITING_METHODS) {
      const ratios = method.pacingAnchors
        .filter((anchor) => anchor.scope === "volume" && typeof anchor.ratio === "number")
        .map((anchor) => anchor.ratio!)
        .sort((a, b) => a - b);
      if (ratios.length < 2) continue;
      const profile = profileFor(method);
      expect(ratios[0], `${method.id} 首个卷锚点`).toBe(profile.values.stageCheckpointRatio.value);
      expect(ratios[ratios.length - 1], `${method.id} 最后一个卷锚点`).toBe(profile.values.convergenceRatio.value);
    }
  });

  it("只有麦基改变节奏规则；故事工程、雪花、英雄之旅的四段比例就是规则默认", () => {
    const changed = BUILTIN_WRITING_METHODS.filter((method) => writingMethodPacingChanges(method).length > 0).map((method) => method.id);
    expect(changed).toEqual(["mckee-three-act"]);
    expect(describeWritingMethodPacingChanges(STORY_ENGINEERING_METHOD, [])).toContain("不改节奏规则");
    const story = profileFor(STORY_ENGINEERING_METHOD);
    expect(story.values.stageCheckpointRatio).toMatchObject({ value: PACING_RULES.stageCheckpointRatio.defaultValue, origin: "default" });
    expect(story.values.convergenceRatio).toMatchObject({ value: PACING_RULES.convergenceRatio.defaultValue, origin: "default" });
    expect(describeWritingMethodPacingChanges(MCKEE_THREE_ACT_METHOD, writingMethodPacingChanges(MCKEE_THREE_ACT_METHOD)))
      .toMatch(/收敛期起点 75% → 83%（罗伯特·麦基《故事》 第九章 幕设计/u);
  });

  it("选麦基后收敛点与卷内四段与默认不同：同一章默认已进入收敛期，麦基仍在展开", () => {
    const volume = { from: 1, to: 60 };
    const byDefault = profileFor(undefined, {}, volume);
    const byMckee = profileFor(MCKEE_THREE_ACT_METHOD, {}, volume);
    expect(foreshadowPhase(46, 200, byDefault)).toBe("convergence");
    expect(foreshadowPhase(46, 200, byMckee)).toBe("development");
    expect(foreshadowPhase(50, 200, byMckee)).toBe("convergence");

    const defaultLayout = volumeStageLayout(byDefault);
    const mckeeLayout = volumeStageLayout(byMckee);
    expect(defaultLayout).toMatchObject({ setupEnd: 0.25, midpoint: 0.5, convergence: 0.75 });
    expect(mckeeLayout.convergence).toBe(0.83);
    expect(mckeeLayout.midpoint).toBeCloseTo(0.54, 5);
    expect(mckeeLayout.basis).toContain("写作法锚点：罗伯特·麦基《故事》");
    expect(volumeStageIndex(0.8, defaultLayout)).toBe(4);
    expect(volumeStageIndex(0.8, mckeeLayout)).toBe(3);
  });

  it("四段分界不靠写死比例：阶段切分不小于收敛期起点时按收敛期三等分兜底", () => {
    const odd = resolvePacingProfile({ bookId: "b", bookConfig: { pacingOverrides: { stageCheckpointRatio: 0.9, convergenceRatio: 0.6 } } });
    const layout = volumeStageLayout(odd);
    expect(layout.setupEnd).toBeCloseTo(0.2, 5);
    expect(layout.convergence).toBe(0.6);
    expect(layout.basis).toContain("作者设定");
    expect(volumeStageLayout()).toMatchObject({ setupEnd: DEFAULT_PACING_PROFILE.values.stageCheckpointRatio.value });
  });
});

describe("锚点换算", () => {
  const context = { targetChapters: 200, chapterWordCount: 3000, currentVolume: { from: 101, to: 160 } };

  it("卷锚点按当前卷区间，全书锚点按全书", () => {
    expect(anchorToChapter({ ratio: 0.75, scope: "volume" }, context)).toBe(145);
    expect(anchorToChapter({ ratio: 0.25, scope: "book" }, context)).toBe(50);
    expect(anchorToChapter({ words: 30_000, scope: "book" }, context)).toBe(10);
    expect(anchorToChapter({ words: 10_000, scope: "volume" }, context)).toBe(104);
  });

  it("没有卷纲时卷锚点按全书", () => {
    expect(anchorToChapter({ ratio: 0.5, scope: "volume" }, { targetChapters: 200, chapterWordCount: 3000 })).toBe(100);
  });

  it("直接吃节奏档案：卷区间取 profile.currentVolume，字数按 profile 每章字数", () => {
    const profile = profileFor(undefined, { targetChapters: 200, chapterWordCount: 2000 }, { from: 101, to: 160 });
    expect(anchorToChapter({ ratio: 0.75, scope: "volume" }, profile)).toBe(145);
    expect(anchorToChapter({ words: 10_000, scope: "volume" }, profile)).toBe(105);
    expect(anchorToChapter({ words: 30_000, scope: "book" }, profile)).toBe(15);
  });
});

describe("阶段判定", () => {
  it("没有任何产出时停在第一层；锚点按章号升序", async () => {
    const stage = await resolveWritingMethodStage({
      method: STORY_ENGINEERING_METHOD,
      bookRoot: root,
      bookId: "book-1",
      currentChapter: 1,
      profile: profileFor(STORY_ENGINEERING_METHOD, { targetChapters: 80 }, { from: 1, to: 40 }),
    });
    expect(stage.currentLayerId).toBe("concept");
    expect(stage.completedLayerIds).toEqual([]);
    expect(stage.anchors.map((anchor) => anchor.chapter)).toEqual([10, 15, 20, 25, 30]);
    expect(nextWritingMethodAnchor(stage, 12)).toMatchObject({ anchorId: "pinch-1", chaptersAway: 3 });
  });

  it("stage 用档案的每章字数，不另读 book.json", async () => {
    await writeJson("book.json", { id: "book-1", chapterWordCount: 3000 });
    const stage = await resolveWritingMethodStage({
      method: WEBNOVEL_QIDIAN_METHOD,
      bookRoot: root,
      bookId: "book-1",
      currentChapter: 1,
      profile: profileFor(WEBNOVEL_QIDIAN_METHOD, { targetChapters: 200, chapterWordCount: 2000 }),
    });
    // 6000 字 ÷ 每章 2000 字 = 第 3 章（book.json 的 3000 字会得出第 2 章）
    expect(stage.anchors[0]).toMatchObject({ anchorId: "protagonist-on-stage", chapter: 3 });
    expect(stage.anchors.find((anchor) => anchor.anchorId === "reader-decides")?.chapter).toBe(15);
  });

  it("作者改了阶段切分 / 收敛期起点后，卷锚点跟着挪，首尾锚点仍与四段分界同章", async () => {
    const volume = { from: 1, to: 40 };
    const overrides = { pacingOverrides: { stageCheckpointRatio: 0.2, convergenceRatio: 0.8 } };
    const profile = profileFor(STORY_ENGINEERING_METHOD, { targetChapters: 80, ...overrides }, volume);
    expect(profile.values.convergenceRatio).toMatchObject({ value: 0.8, origin: "author" });
    const stage = await resolveWritingMethodStage({ method: STORY_ENGINEERING_METHOD, bookRoot: root, bookId: "book-1", currentChapter: 1, profile });
    const byId = new Map(stage.anchors.map((anchor) => [anchor.anchorId, anchor.chapter]));
    // 默认 0.25 / 0.5 / 0.75 → 第 10 / 20 / 30 章；改成 0.2 / 0.8 后：第一情节点第 8 章、中点第 20 章、第二情节点第 32 章。
    expect(byId.get("plot-point-1")).toBe(8);
    expect(byId.get("midpoint")).toBe(20);
    expect(byId.get("plot-point-2")).toBe(32);
    const layout = volumeStageLayout(profile);
    expect(byId.get("plot-point-1")).toBe(Math.round(layout.setupEnd * 40));
    expect(byId.get("plot-point-2")).toBe(Math.round(layout.convergence * 40));
    // 关键点在盒内按比例挪：3/8 落在 [0.2, 0.8] 的 0.25 处 → 0.35 → 第 14 章。
    expect(byId.get("pinch-1")).toBe(14);
  });

  it("没有作者覆写时卷锚点不挪：麦基的最后一幕仍按写作法自己的 83%", () => {
    const volume = { from: 1, to: 60 };
    const anchors = resolveWritingMethodAnchors(MCKEE_THREE_ACT_METHOD, profileFor(MCKEE_THREE_ACT_METHOD, { targetChapters: 200 }, volume));
    expect(anchors.find((anchor) => anchor.anchorId === "last-act")?.chapter).toBe(50);
    expect(alignVolumeAnchorRatio(0.83, MCKEE_THREE_ACT_METHOD)).toBe(0.83);
  });

  it("作者只改收敛期起点时，麦基的最后一幕跟到作者值；全书锚点不动", () => {
    const volume = { from: 1, to: 60 };
    const profile = profileFor(MCKEE_THREE_ACT_METHOD, { targetChapters: 200, pacingOverrides: { convergenceRatio: 0.9 } }, volume);
    const anchors = resolveWritingMethodAnchors(MCKEE_THREE_ACT_METHOD, profile);
    expect(anchors.find((anchor) => anchor.anchorId === "last-act")?.chapter).toBe(54);
    expect(anchors.find((anchor) => anchor.anchorId === "act-one-end")?.chapter).toBe(15);
    expect(anchors.find((anchor) => anchor.anchorId === "book-act-one-end")?.chapter).toBe(50);
  });

  it("麦基的最后一幕锚点按当前卷套用，与收敛期起点同章", async () => {
    const volume = { from: 41, to: 100 };
    const profile = profileFor(MCKEE_THREE_ACT_METHOD, { targetChapters: 200 }, volume);
    const stage = await resolveWritingMethodStage({ method: MCKEE_THREE_ACT_METHOD, bookRoot: root, bookId: "book-1", currentChapter: 60, profile });
    const lastAct = stage.anchors.find((anchor) => anchor.anchorId === "last-act");
    expect(lastAct?.chapter).toBe(90);
    expect(foreshadowPhase(lastAct!.chapter, 200, profile)).toBe("convergence");
    expect(foreshadowPhase(lastAct!.chapter - 1, 200, profile)).toBe("development");
    expect(stage.anchors.find((anchor) => anchor.anchorId === "book-act-one-end")?.chapter).toBe(50);
  });

  it("按经纬产出判定各层：premise / 人物 / 卷纲 / 当前章章纲", async () => {
    const db = jingweiStorage();
    insertEntry(db, "p1", "premise", "一句话核心");
    insertEntry(db, "c1", "characters", "林舟");
    insertEntry(db, "o1", "outline", "卷纲", { volumes: [{ title: "第一卷", chapterRange: { from: 1, to: 30 }, goal: "入门" }] });
    insertEntry(db, "o2", "outline", "第3章 试炼");
    const base = { method: SNOWFLAKE_METHOD, bookRoot: root, bookId: "book-1", storage: db, profile: profileFor(SNOWFLAKE_METHOD, { targetChapters: 90 }) } as const;
    const atThree = await resolveWritingMethodStage({ ...base, currentChapter: 3 });
    expect(atThree.completedLayerIds).toEqual(["one-sentence", "characters", "one-page", "scene-list"]);
    expect(atThree.currentLayerId).toBe("five-sentences");
    const atFour = await resolveWritingMethodStage({ ...base, currentChapter: 4 });
    expect(atFour.completedLayerIds).not.toContain("scene-list");
    insertEntry(db, "o3", "outline", "总纲");
    const withOutline = await resolveWritingMethodStage({ ...base, currentChapter: 3 });
    expect(withOutline.currentLayerId).toBeUndefined();
  });

  it("仓储读失败时当作未完成，不抛错", async () => {
    const stage = await resolveWritingMethodStage({
      method: WEBNOVEL_QIDIAN_METHOD,
      bookRoot: root,
      bookId: "book-1",
      storage: {} as never,
      currentChapter: 1,
      profile: profileFor(WEBNOVEL_QIDIAN_METHOD, { targetChapters: 200 }),
    });
    expect(stage.completedLayerIds).toEqual([]);
    expect(stage.anchors[0]).toMatchObject({ anchorId: "protagonist-on-stage", chapter: 2 });
  });
});

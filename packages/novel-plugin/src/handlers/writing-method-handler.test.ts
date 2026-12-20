import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleWritingMethod, parseDirections } from "./writing-method-handler.js";

let root: string;
let storage: StorageDatabase | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "writing-method-tool-"));
  await mkdir(join(root, "chapters"), { recursive: true });
  await writeFile(join(root, "book.json"), JSON.stringify({ id: "book-1", title: "测试", targetChapters: 80, chapterWordCount: 3000, tone: "冷峻" }), "utf8");
  await writeFile(join(root, "chapters", "index.json"), JSON.stringify([
    { number: 1, title: "第一章", fileName: "0001.md", wordCount: 3000, status: "accepted" },
    { number: 2, title: "第二章", fileName: "0002.md", wordCount: 3000, status: "accepted" },
  ]), "utf8");
});

afterEach(async () => {
  storage?.close();
  storage = undefined;
  await rm(root, { recursive: true, force: true });
});

function db(): StorageDatabase {
  storage = createStorageDatabase({ databasePath: join(root, "novelfork.db") });
  storage.sqlite.exec(`
    CREATE TABLE IF NOT EXISTS story_jingwei_entry (
      id TEXT PRIMARY KEY NOT NULL, book_id TEXT NOT NULL, section_id TEXT NOT NULL DEFAULT 's',
      category TEXT DEFAULT 'setting', title TEXT NOT NULL, content_md TEXT DEFAULT '', summary_md TEXT, summary_l0 TEXT,
      visibility_rule_json TEXT DEFAULT '{"type":"tracked"}',
      fields_json TEXT DEFAULT '{}', layer TEXT DEFAULT 'dynamic', status TEXT DEFAULT 'confirmed',
      lifecycle TEXT DEFAULT 'active', participates_in_ai INTEGER DEFAULT 1, importance INTEGER DEFAULT 40,
      sort_order INTEGER DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0,
      deleted_at INTEGER
    );
  `);
  return storage;
}

const deps = () => ({ bookId: "book-1", bookRoot: root });

describe("writing.method 工具", () => {
  it("list：列出内置写作法并标出当前方法", async () => {
    const result = await handleWritingMethod({ action: "list" }, deps());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.renderer).toBe("generic");
    expect(result.data.currentMethodId).toBe("webnovel-qidian");
    const methods = result.data.methods as Array<{ id: string; current: boolean }>;
    expect(methods).toHaveLength(7);
    expect(methods.filter((method) => method.current).map((method) => method.id)).toEqual(["webnovel-qidian"]);
  });

  it("get：下一章、层状态、本章三问与锚点章号", async () => {
    const result = await handleWritingMethod({ action: "get" }, deps());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.currentChapter).toBe(3);
    expect(result.data.currentLayerId).toBe("selling-point");
    expect((result.data.chapterQuestions as string[]).length).toBe(3);
    expect(result.data.nextAnchor).toMatchObject({ anchorId: "short-term-goal", chapter: 4, chaptersAway: 1 });
    expect(result.summary).toContain("第 3 章三问");
  });

  it("pace：切档后旧手调数值停用但可恢复，其他字段保留；未知档位拒绝", async () => {
    // 旧 foreshadowDebtThresholds 已由启动 / 绑定迁移折进 pacingOverrides，书里只剩新字段。
    const original = {
      pacingOverrides: { localStallWords: 20000, foreshadowWatchWords: 15000, foreshadowOverdueWords: 36000 },
    };
    await writeFile(join(root, "book.json"), JSON.stringify({
      id: "book-1", title: "测试", targetChapters: 80, chapterWordCount: 3000, tone: "冷峻", ...original,
    }), "utf8");
    const before = await handleWritingMethod({ action: "get" }, deps());
    expect(before.ok && before.data.pacingPreset).toBe("custom");
    expect(before.summary).toContain("本书节奏档位：自定义（保持原样）");

    const bad = await handleWritingMethod({ action: "pace", pace: "turbo" }, deps());
    expect(bad).toMatchObject({ ok: false, error: "invalid-pacing-preset" });
    expect(bad.summary).toContain("slow-burn（慢热长线）");

    const result = await handleWritingMethod({ action: "pace", pace: "brisk" }, deps());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.summary).toContain("「快节奏爽文」");
    expect(result.summary).toContain("仅在作者确认后调用");
    expect(result.summary).not.toMatch(/\d/);
    expect(result.summary).toContain("已保留，当前不生效");
    expect(result.data).toMatchObject({ action: "pace", pacingPreset: "brisk", previousPacingPreset: "custom", hasInactiveCustomPacing: true });
    const saved = JSON.parse(await readFile(join(root, "book.json"), "utf8")) as Record<string, unknown>;
    expect(saved).toMatchObject({ pacingPreset: "brisk", tone: "冷峻", targetChapters: 80 });
    expect(saved.pacingOverrides).toBeUndefined();
    expect(saved.foreshadowDebtThresholds).toBeUndefined();
    expect(saved.inactivePacingCustom).toEqual(original);

    const after = await handleWritingMethod({ action: "get" }, deps());
    expect(after.ok && after.data.pacingPreset).toBe("brisk");
    const options = (after.ok ? after.data.pacingPresetOptions : []) as Array<{ id: string; current: boolean }>;
    expect(options.filter((option) => option.current).map((option) => option.id)).toEqual(["brisk"]);
    expect(options).toContainEqual(expect.objectContaining({ id: "custom", current: false }));
    // 节奏间隔按档位换算：小高潮间隔从默认约 4 章收紧到 2 章
    const intervals = (after.ok ? after.data.pacingIntervals : []) as Array<{ id: string; chapters: number; origin: string }>;
    expect(intervals.find((item) => item.id === "climaxSmallWords")).toMatchObject({ chapters: 2, origin: "preset" });

    const restore = await handleWritingMethod({ action: "pace", pace: "custom" }, deps());
    expect(restore).toMatchObject({ ok: true, data: { pacingPreset: "custom", previousPacingPreset: "brisk", hasInactiveCustomPacing: false } });
    const restored = JSON.parse(await readFile(join(root, "book.json"), "utf8")) as Record<string, unknown>;
    expect(restored).toMatchObject(original);
    expect(restored.inactivePacingCustom).toBeUndefined();
  });

  it("set：只改 book.json 的 writingMethodId，提醒作者确认；未知 id 拒绝", async () => {
    const bad = await handleWritingMethod({ action: "set", methodId: "nope" }, deps());
    expect(bad).toMatchObject({ ok: false, error: "unknown-writing-method" });
    const result = await handleWritingMethod({ action: "set", methodId: "story-engineering" }, deps());
    expect(result.ok).toBe(true);
    expect(result.summary).toContain("仅在作者确认后调用");
    const saved = JSON.parse(await readFile(join(root, "book.json"), "utf8")) as Record<string, unknown>;
    expect(saved).toMatchObject({ writingMethodId: "story-engineering", tone: "冷峻", targetChapters: 80 });
    const after = await handleWritingMethod({ action: "get" }, deps());
    expect(after.ok && (after.data.method as { id: string }).id).toBe("story-engineering");
  });

  it("set：结果带回 previousMethodId 供结果卡一键撤销（T2.3）", async () => {
    const first = await handleWritingMethod({ action: "set", methodId: "story-engineering" }, deps());
    expect(first.ok).toBe(true);
    const firstData = first.data as Record<string, unknown>;
    // 首次设置时书里原本没有写作法 → previousMethodId 为 null/缺省都接受，关键是字段存在语义
    const second = await handleWritingMethod({ action: "set", methodId: "mckee-three-act" }, deps());
    expect(second.ok).toBe(true);
    const secondData = second.data as Record<string, unknown>;
    expect(secondData.previousMethodId).toBe("story-engineering");
    expect((secondData.method as { id: string }).id).toBe("mckee-three-act");
  });

  it("suggest 没有模型时返回规则化引导问题，不写入", async () => {
    const before = await readFile(join(root, "book.json"), "utf8");
    const result = await handleWritingMethod({ action: "suggest", layerId: "golden-three", note: "主角是被逐出师门的药童" }, deps());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toMatchObject({ mode: "rules", writes: "none" });
    expect((result.data.guideQuestions as string[])[0]).toContain("出场");
    expect(result.summary).toContain("没有写入");
    expect(await readFile(join(root, "book.json"), "utf8")).toBe(before);
  });

  it("suggest 有模型时返回 3 个方向；模型输出坏了退回规则化", async () => {
    const generateText = vi.fn().mockResolvedValue({
      text: '好的：[{"title":"废柴逆袭","direction":"开场被羞辱","question":"他忍还是不忍？"},{"title":"身怀秘密","direction":"药童识破毒","question":"揭穿吗？"},{"title":"师门内斗","direction":"被当替罪羊","question":"谁陷害？"}]',
    });
    const result = await handleWritingMethod({ action: "suggest" }, { ...deps(), generateText });
    expect(result.ok && result.data.mode).toBe("model");
    expect(result.ok && (result.data.directions as unknown[]).length).toBe(3);
    expect(generateText.mock.calls[0]![0].messages[0].content).toContain("不代写");

    const broken = vi.fn().mockResolvedValue({ text: "随便写写" });
    const fallback = await handleWritingMethod({ action: "suggest" }, { ...deps(), generateText: broken });
    expect(fallback.ok && fallback.data.mode).toBe("rules");
    expect(await handleWritingMethod({ action: "suggest", layerId: "nope" }, deps())).toMatchObject({ ok: false, error: "unknown-layer" });
  });

  it("inspire：结合节奏锚点与到期伏笔给灵感，只建议不写入", async () => {
    const storageDb = db();
    storageDb.sqlite.prepare(`INSERT INTO story_jingwei_entry (id, book_id, category, title, fields_json) VALUES (?, 'book-1', 'foreshadowing', ?, ?)`)
      .run("h1", "神秘玉佩", JSON.stringify({ status: "planted", plantedChapter: 1, targetRange: { from: 3, to: 4 } }));
    const result = await handleWritingMethod({ action: "inspire" }, { ...deps(), storage: storageDb });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toMatchObject({ mode: "rules", writes: "none" });
    const kinds = (result.data.signals as Array<{ kind: string }>).map((signal) => signal.kind);
    expect(kinds).toContain("anchor");
    expect(kinds).toContain("due-foreshadow");
    expect(result.summary).toContain("神秘玉佩");
  });

  it("get / suggest 展示写作法实际改变的节奏规则：起点不改，麦基改收敛期起点；作者覆写仍优先", async () => {
    const qidian = await handleWritingMethod({ action: "get" }, deps());
    expect(qidian.ok && qidian.data.pacingChanges).toEqual([]);
    expect(qidian.summary).toContain("不改节奏规则");
    expect(qidian.summary).toContain("小高潮间隔约 4 章");
    expect(qidian.ok && qidian.data.volumeStageLayout).toMatchObject({ setupEnd: 0.25, convergence: 0.75 });

    await writeFile(join(root, "book.json"), JSON.stringify({ id: "book-1", targetChapters: 80, chapterWordCount: 2000, writingMethodId: "mckee-three-act" }), "utf8");
    const mckee = await handleWritingMethod({ action: "get" }, deps());
    expect(mckee.ok).toBe(true);
    if (!mckee.ok) return;
    expect(mckee.data.pacingChanges).toEqual([expect.objectContaining({ ruleId: "convergenceRatio", defaultValue: 0.75, methodValue: 0.83, effectiveOrigin: "method" })]);
    expect(mckee.summary).toContain("收敛期起点 75% → 83%");
    expect(mckee.summary).toContain("每章 2000 字");
    expect(mckee.summary).toContain("小高潮间隔约 5 章");
    expect(mckee.data.volumeStageLayout).toMatchObject({ convergence: 0.83 });
    const suggest = await handleWritingMethod({ action: "suggest" }, deps());
    expect(suggest.ok && suggest.data.pacingChanges).toEqual([expect.objectContaining({ ruleId: "convergenceRatio" })]);
    expect(suggest.summary).toContain("收敛期起点 75% → 83%");

    await writeFile(join(root, "book.json"), JSON.stringify({ id: "book-1", targetChapters: 80, writingMethodId: "mckee-three-act", pacingOverrides: { convergenceRatio: 0.8 } }), "utf8");
    const authored = await handleWritingMethod({ action: "get" }, deps());
    expect(authored.ok && authored.data.pacingChanges).toEqual([expect.objectContaining({ effectiveValue: 0.8, effectiveOrigin: "author" })]);
    expect(authored.summary).toContain("以作者为准");
    expect(authored.ok && authored.data.volumeStageLayout).toMatchObject({ convergence: 0.8 });
  });

  it("inspire 的到期伏笔按本书档案换算提前量：每章字数越少，提前的章数越多", async () => {
    const storageDb = db();
    storageDb.sqlite.prepare(`INSERT INTO story_jingwei_entry (id, book_id, category, title, fields_json) VALUES (?, 'book-1', 'foreshadowing', ?, ?)`)
      .run("h2", "旧账本", JSON.stringify({ status: "planted", plantedChapter: 1, targetRange: { from: 6, to: 7 } }));
    // 提前量 6000 字：每章 3000 字 = 2 章（第 3 章看不到第 6 章起的窗口）；每章 1500 字 = 4 章（能看到）
    const wide = await handleWritingMethod({ action: "inspire" }, { ...deps(), storage: storageDb });
    expect(wide.ok && (wide.data.signals as Array<{ kind: string }>).some((signal) => signal.kind === "due-foreshadow")).toBe(false);
    await writeFile(join(root, "book.json"), JSON.stringify({ id: "book-1", targetChapters: 80, chapterWordCount: 1500 }), "utf8");
    const narrow = await handleWritingMethod({ action: "inspire" }, { ...deps(), storage: storageDb });
    expect(narrow.ok && (narrow.data.signals as Array<{ kind: string; title: string }>).filter((signal) => signal.kind === "due-foreshadow").map((signal) => signal.title))
      .toEqual(["伏笔「旧账本」到回收窗口"]);
  });

  it("未知 action 报错", async () => {
    expect(await handleWritingMethod({ action: "write" }, deps())).toMatchObject({ ok: false, error: "invalid-action" });
  });
});

describe("parseDirections", () => {
  it("只收带 title 与 direction 的项，截断上限", () => {
    expect(parseDirections('[{"title":"a","direction":"b"},{"title":"c"}]')).toEqual([{ title: "a", direction: "b", question: "" }]);
    expect(parseDirections("没有数组")).toBeUndefined();
  });
});

/**
 * 章后结算工具化的**行为**契约（任务 B）。
 *
 * pipeline-write-service.test.ts 里的源码断言只能证明代码这么写；这里证明运行时真的这么跑：
 * 1. 正文落盘成功后，管线确实发起一次 memory.settle 工具调用（面板可见的那一次）；
 * 2. 该工具调用发生在正文落盘**之后** —— 用调用时刻能否读到已落盘正文来证明，
 *    比源码里的字符串位置断言强：它排除了「代码顺序对、运行时顺序错」的情况；
 * 3. 结算失败时正文仍然保留，pipeline.write 仍然 ok，只在 settlementError 里如实报告。
 * 4. 对外工具名已收口为 chapter.commit：原来直调 executeRuntimeDomainTool("pipeline.write")
 *    的两条用例改走 chapter.commit（需要显式 sceneSpec，正文直传）。
 */
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  closeStorageDatabase,
  initializeStorageDatabase,
  runStorageMigrations,
} from "@vivy1024/novelfork-core";
import type { ToolExecutionContext } from "@vivy1024/novelfork-core/plugins";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureNarrativeMemorySchema } from "../engine/narrative-memory/storage.js";
import { executeRuntimeDomainTool } from "./runtime-domain-tools.js";
import { executePipelineWrite, type PipelineToolCallDispatcher } from "./pipeline-write-service.js";
import { handleChapterRead } from "./chapter-read.js";
import { SETTLE_CHAPTER_TOOL_NAME } from "./memory-settle-chapter.js";
import { recordWriteRecall, resetWriteRecallsForTest } from "./recall-token.js";

/**
 * 本文件只验证结算派发：每条用例前在服务端预先记下第 4、5 章的写前召回
 * （preflight 记录路径见 pipeline-write-guards.test.ts）。这里的调用不带会话 id，记录与核对落在同一个匿名会话键上。
 */
function recallDone(...chapterNumbers: number[]): void {
  for (const chapterNumber of chapterNumbers) {
    recordWriteRecall({ bookId: "trusted", chapterNumber, packageFingerprint: "test" });
  }
}

const roots: string[] = [];

beforeEach(() => {
  resetWriteRecallsForTest();
  recallDone(4, 5);
});

afterEach(async () => {
  closeStorageDatabase();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/**
 * 带 【地点】 标记行：mock LLM 抽取器靠这类标记识别事件草案（与 memory-settle-range
 * 的测试同一约定）。没有标记时结算仍会 completed，但抽取数为 0，就看不出「结算真的
 * 写了记忆」还是「空跑」。
 */
const CHAPTER_TEXT = `【地点】林舟抵达山门石阶。\n${"林舟沿石阶向上，青铜铃在风里发出清响。".repeat(150)}`;

/** mock LLM 抽取器：把【地点】标记翻译成事件草案（结算只接受 LLM 抽取）。 */
function markerExtractor(content: string) {
  return async () => {
    const drafts: Array<Record<string, unknown>> = [];
    for (const line of content.split("\n")) {
      const match = line.trim().match(/^【地点】(.+?)(?:抵达|来到|进入|到达)(.+)$/u);
      if (match) {
        drafts.push({
          eventType: "location_changed",
          subject: match[1]!.trim(),
          predicate: "抵达",
          object: match[2]!.trim().replace(/[。，].*$/u, ""),
          evidenceText: line.trim(),
          confidence: 0.9,
          source: "settle",
        });
      }
    }
    return drafts;
  };
}

const sceneSpec = {
  chapter: 4,
  title: "铃声之后",
  wordTarget: 3000,
  scenes: [{
    characters: ["林舟"],
    location: "山门石阶",
    conflict: "守门人阻止林舟入山",
    mood: "紧张",
    outcome: "林舟取得试炼资格",
    hooks_used: [],
    hooks_planted: [],
  }],
  constraints: [],
};

async function createBook(): Promise<{ projectRoot: string; bookRoot: string }> {
  const projectRoot = await mkdtemp(join(tmpdir(), "novelfork-settle-dispatch-"));
  roots.push(projectRoot);
  const bookRoot = join(projectRoot, "books", "trusted");
  const volume = join(bookRoot, "chapters", "卷01");
  await mkdir(volume, { recursive: true });
  await writeFile(join(bookRoot, "book.json"), JSON.stringify({
    id: "trusted",
    title: "Book trusted",
    platform: "other",
    genre: "fantasy",
    status: "active",
    targetChapters: 100,
    chapterWordCount: 3000,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }), "utf8");
  await writeFile(join(volume, "0001-test.md"), "旧正文。".repeat(800), "utf8");
  await writeFile(join(bookRoot, "chapters", "index.json"), JSON.stringify([{
    number: 1,
    title: "第一章",
    fileName: "卷01/0001-test.md",
    wordCount: 3200,
    status: "accepted",
  }]), "utf8");
  return { projectRoot, bookRoot };
}

/** 近章记忆种子：否则 write.preflight 会以 empty-recent-progress 挡在落盘之前。 */
function seedRecentProgress(storage: ReturnType<typeof initializeStorageDatabase>): void {
  storage.sqlite.prepare(`
    INSERT INTO narrative_event (
      id, book_id, chapter_number, event_type, subject, predicate, object,
      evidence_text, confidence, source, status, risk_level, created_at, applied_at
    ) VALUES (
      'dispatch-seed', 'trusted', 1, 'timeline_advanced', '林舟', '抵达', '山门',
      '林舟抵达山门。', 0.9, 'settle', 'applied', 'low',
      '2026-08-07T00:00:00.000Z', '2026-08-07T00:00:00.000Z'
    )
  `).run();
}

describe("写章管线把章后结算发起为显式工具调用", () => {
  it("落盘成功后发起 memory.settle，且发起时正文已可读（顺序保证）", async () => {
    const { projectRoot, bookRoot } = await createBook();
    const storage = initializeStorageDatabase({ databasePath: join(projectRoot, "novelfork.db") });
    runStorageMigrations(storage);
    ensureNarrativeMemorySchema(storage);
    seedRecentProgress(storage);

    const calls: { toolName: string; input: Record<string, unknown>; chapterWasPersisted: boolean }[] = [];
    const dispatchToolCall: PipelineToolCallDispatcher = async ({ toolName, input }) => {
      // 结算被发起的**那一刻**去读正文：读得到即证明落盘已经完成。
      const read = await handleChapterRead({ bookId: "trusted", chapterNumber: 4 }, undefined, { bookRoot, storage });
      calls.push({
        toolName,
        input: input as Record<string, unknown>,
        chapterWasPersisted: read.ok && Boolean(read.data?.content?.includes("青铜铃")),
      });
      return { ok: true, summary: "章后结算完成。", data: { settlement: { status: "completed", chapterNumber: 4 } } };
    };

    const result = await executePipelineWrite(
      { bookId: "trusted", sceneSpec, content: CHAPTER_TEXT },
      { root: projectRoot, bookRoot, dispatchToolCall },
    );

    expect(result.ok).toBe(true);
    // 恰好一次结算调用，工具名正确。
    expect(calls).toHaveLength(1);
    expect(calls[0]?.toolName).toBe(SETTLE_CHAPTER_TOOL_NAME);
    // 顺序保证：结算发起时正文已经落盘。
    expect(calls[0]?.chapterWasPersisted).toBe(true);
    // 结算入参只带领域字段，书籍身份由可信绑定注入，不经模型/管线转手。
    expect(calls[0]?.input).toMatchObject({ chapterNumber: 4 });
    expect(calls[0]?.input.bookId).toBeUndefined();
    expect(calls[0]?.input.bookRoot).toBeUndefined();
    expect(calls[0]?.input.content).toBeUndefined();

    if (result.ok) {
      expect(result.settlementDispatch).toMatchObject({
        toolName: SETTLE_CHAPTER_TOOL_NAME,
        ok: true,
        dispatched: "tool-call",
      });
      expect(result.settlementError).toBeUndefined();
    }
  });

  it("数值 / 空间 / 时间检测在结算成功后补跑：读到结算刚写入的状态流水并并入审计", async () => {
    const { projectRoot, bookRoot } = await createBook();
    const storage = initializeStorageDatabase({ databasePath: join(projectRoot, "novelfork.db") });
    runStorageMigrations(storage);
    ensureNarrativeMemorySchema(storage);
    seedRecentProgress(storage);

    // 模拟章后结算：把本章「灵石余额跌破零」写进状态流水。结算前这条数据不存在。
    const dispatchToolCall: PipelineToolCallDispatcher = async () => {
      storage.sqlite.exec("PRAGMA foreign_keys = OFF");
      storage.sqlite.prepare(`
        INSERT INTO narrative_entity (id, book_id, canonical_name, entity_type, created_at, updated_at)
        VALUES ('ent-linzhou', 'trusted', '林舟', 'character', 0, 0)
      `).run();
      storage.sqlite.prepare(`
        INSERT INTO narrative_state_change (id, book_id, entity_id, fluent, new_value, chapter_number, evidence_text, recorded_at)
        VALUES ('sc-1', 'trusted', 'ent-linzhou', '灵石', '-50灵石', 4, '倒欠五十灵石', 0)
      `).run();
      return { ok: true, summary: "章后结算完成。", data: { settlement: { status: "completed", chapterNumber: 4 } } };
    };

    const result = await executePipelineWrite(
      { bookId: "trusted", sceneSpec, content: CHAPTER_TEXT },
      { root: projectRoot, bookRoot, dispatchToolCall },
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.auditResult.issues.some((issue) => issue.category === "S22" && issue.description.includes("林舟"))).toBe(true);
      expect(result.pipelineStages.find((stage) => stage.stage === "结算后连续性体检")).toMatchObject({ status: "warning" });
    }
  });

  it("结算失败时不补跑结算依赖的检测，阶段如实标为跳过", async () => {
    const { projectRoot, bookRoot } = await createBook();
    const storage = initializeStorageDatabase({ databasePath: join(projectRoot, "novelfork.db") });
    runStorageMigrations(storage);
    ensureNarrativeMemorySchema(storage);
    seedRecentProgress(storage);

    const result = await executePipelineWrite(
      { bookId: "trusted", sceneSpec, content: CHAPTER_TEXT },
      { root: projectRoot, bookRoot, dispatchToolCall: async () => ({ ok: false, summary: "结算失败" }) },
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.pipelineStages.find((stage) => stage.stage === "结算后连续性体检")).toMatchObject({ status: "skipped" });
    }
  });

  it("作者手建的同章场景与蓝图场景是同一场：落盘只更新作者版，不追加 workflow 场景，留白保留作者版", async () => {
    const { projectRoot, bookRoot } = await createBook();
    const storage = initializeStorageDatabase({ databasePath: join(projectRoot, "novelfork.db") });
    runStorageMigrations(storage);
    ensureNarrativeMemorySchema(storage);
    seedRecentProgress(storage);
    const { createScene, listScenesByChapter } = await import("../engine/narrative-memory/scene-store.js");
    // 迁移库里场景表外键指向 book；建书行后才能手建场景（产品里由建书流程写入）。
    const { createBookRepository } = await import("../engine/jingwei/repositories/book-repo.js");
    const now = new Date("2026-01-01T00:00:00.000Z");
    await createBookRepository(storage).create({ id: "trusted", name: "Book trusted", jingweiMode: "dynamic", currentChapter: 1, createdAt: now, updatedAt: now });
    const authored = createScene(storage, {
      bookId: "trusted", chapterNumber: 4, title: "夜访师兄", layer: "canon", status: "confirmed", source: "manual",
      characters: ["林舟"], gaps: [{ kind: "motivation", gap: "为何深夜登门", answer: "白天有人盯梢" }],
    }).data!;

    const result = await executePipelineWrite(
      { bookId: "trusted", sceneSpec: { ...sceneSpec, scenes: [{ ...sceneSpec.scenes[0]!, gaps: [{ kind: "detail", gap: "蓝图留白", answer: "蓝图答案" }] }] }, content: CHAPTER_TEXT },
      { root: projectRoot, bookRoot, dispatchToolCall: async () => ({ ok: true, summary: "ok" }) },
    );
    expect(result.ok).toBe(true);
    const scenes = listScenesByChapter(storage, "trusted", 4);
    expect(scenes.map((scene) => [scene.id, scene.source, scene.title])).toEqual([[authored.id, "manual", "夜访师兄"]]);
    expect(scenes[0]!.gaps).toEqual([{ kind: "motivation", gap: "为何深夜登门", answer: "白天有人盯梢" }]);
    expect(scenes[0]!.summary.startsWith("[地点: 山门石阶]")).toBe(true);
  });

  it("结算工具调用失败时保留正文，整次写入仍然成功并如实报告可重试", async () => {
    const { projectRoot, bookRoot } = await createBook();
    const storage = initializeStorageDatabase({ databasePath: join(projectRoot, "novelfork.db") });
    runStorageMigrations(storage);
    ensureNarrativeMemorySchema(storage);
    seedRecentProgress(storage);

    const dispatchToolCall: PipelineToolCallDispatcher = async () => ({
      ok: false,
      error: "settle-chapter-failed",
      summary: "抽取器不可用。",
    });

    const result = await executePipelineWrite(
      { bookId: "trusted", sceneSpec, content: CHAPTER_TEXT },
      { root: projectRoot, bookRoot, dispatchToolCall },
    );

    // 结算失败绝不能丢正文，也不能把整次写章判失败。
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.settlementDispatch).toMatchObject({ ok: false, toolName: SETTLE_CHAPTER_TOOL_NAME });
      expect(result.settlementError).toContain("正文已经保存");
      expect(result.settlementError).toContain("不会丢稿");
      expect(result.settlementError).toContain("叙事记忆");
    }

    // 正文确实还在，且能读回来。
    const read = await handleChapterRead({ bookId: "trusted", chapterNumber: 4 }, undefined, { bookRoot, storage });
    expect(read.ok).toBe(true);
    expect(read.data?.content).toContain("青铜铃");
  });

  it("结算 dispatcher 抛异常也不影响已保存的正文", async () => {
    const { projectRoot, bookRoot } = await createBook();
    const storage = initializeStorageDatabase({ databasePath: join(projectRoot, "novelfork.db") });
    runStorageMigrations(storage);
    ensureNarrativeMemorySchema(storage);
    seedRecentProgress(storage);

    const dispatchToolCall: PipelineToolCallDispatcher = async () => {
      throw new Error("runtime tool bus down");
    };

    const result = await executePipelineWrite(
      { bookId: "trusted", sceneSpec, content: CHAPTER_TEXT },
      { root: projectRoot, bookRoot, dispatchToolCall },
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.settlementDispatch?.ok).toBe(false);
      expect(result.settlementError).toContain("正文已经保存");
      expect(result.settlementError).toContain("叙事记忆");
      expect(result.settlementError).not.toContain("runtime tool bus down");
    }
    const read = await handleChapterRead({ bookId: "trusted", chapterNumber: 4 }, undefined, { bookRoot, storage });
    expect(read.ok).toBe(true);
  });

  it("没有宿主 dispatcher 时退化为进程内结算，写章闭环不断且结算仍然发生", async () => {
    const { projectRoot, bookRoot } = await createBook();
    const storage = initializeStorageDatabase({ databasePath: join(projectRoot, "novelfork.db") });
    runStorageMigrations(storage);
    ensureNarrativeMemorySchema(storage);
    seedRecentProgress(storage);

    const result = await executePipelineWrite(
      { bookId: "trusted", sceneSpec, content: CHAPTER_TEXT },
      { root: projectRoot, bookRoot, llmExtractor: markerExtractor(CHAPTER_TEXT) },
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.settlementDispatch).toMatchObject({
        toolName: SETTLE_CHAPTER_TOOL_NAME,
        ok: true,
        dispatched: "inline-fallback",
      });
      expect(result.narrativeSettlement?.status).toBe("completed");
    }

    // 回退路径同样真实写入叙事记忆，不是空跑。
    const settled = storage.sqlite
      .prepare("SELECT COUNT(*) AS c FROM narrative_event WHERE book_id = ? AND chapter_number = ?")
      .get("trusted", 4) as { c: number };
    expect(settled.c).toBeGreaterThan(0);

    // 正文落盘是结算的前置条件，二者都成立。
    const index = JSON.parse(await readFile(join(bookRoot, "chapters", "index.json"), "utf8")) as { number: number }[];
    expect(index.map((entry) => entry.number)).toContain(4);
  });

  it("同书并发写章时第二个请求被书级锁拒绝，结算完成后锁会释放", async () => {
    const { projectRoot, bookRoot } = await createBook();
    const storage = initializeStorageDatabase({ databasePath: join(projectRoot, "novelfork.db") });
    runStorageMigrations(storage);
    ensureNarrativeMemorySchema(storage);
    seedRecentProgress(storage);

    let releaseDispatch!: () => void;
    const dispatchHold = new Promise<void>((resolve) => { releaseDispatch = resolve; });
    let markDispatchStarted!: () => void;
    const dispatchStarted = new Promise<void>((resolve) => { markDispatchStarted = resolve; });
    const dispatchToolCall: PipelineToolCallDispatcher = async () => {
      markDispatchStarted();
      await dispatchHold;
      return { ok: true, summary: "章后结算完成。", data: { settlement: { status: "completed", chapterNumber: 4 } } };
    };

    const first = executePipelineWrite(
      { bookId: "trusted", sceneSpec, content: CHAPTER_TEXT },
      { root: projectRoot, bookRoot, dispatchToolCall },
    );
    await dispatchStarted;

    const second = await executePipelineWrite(
      { bookId: "trusted", sceneSpec: { ...sceneSpec, chapter: 5 }, content: CHAPTER_TEXT },
      { root: projectRoot, bookRoot, dispatchToolCall: async () => ({ ok: true }) },
    );
    expect(second).toMatchObject({ ok: false, code: "book-locked" });

    releaseDispatch();
    const firstResult = await first;
    expect(firstResult.ok).toBe(true);

    // finally 释放锁后，新的写入可以继续获得同一本书的锁。
    const afterRelease = await executePipelineWrite(
      { bookId: "trusted", sceneSpec: { ...sceneSpec, chapter: 5 }, content: CHAPTER_TEXT },
      { root: projectRoot, bookRoot, dispatchToolCall: async () => ({ ok: true, summary: "章后结算完成。" }) },
    );
    expect(afterRelease.ok).toBe(true);
  });

  it("已有章节提供 expected hash/version 时拒绝覆盖过期版本", async () => {
    const { projectRoot, bookRoot } = await createBook();
    const storage = initializeStorageDatabase({ databasePath: join(projectRoot, "novelfork.db") });
    runStorageMigrations(storage);
    ensureNarrativeMemorySchema(storage);
    seedRecentProgress(storage);
    const originalContent = "旧正文。".repeat(800);
    const expectedHash = createHash("sha256").update(originalContent, "utf8").digest("hex");

    const hashConflict = await executePipelineWrite(
      {
        bookId: "trusted",
        sceneSpec: { ...sceneSpec, chapter: 1 },
        content: CHAPTER_TEXT,
        expectedChapterHash: `${expectedHash.slice(0, -1)}0`,
      },
      { root: projectRoot, bookRoot },
    );
    expect(hashConflict).toMatchObject({ ok: false, code: "chapter-conflict" });
    expect(hashConflict.ok === false && hashConflict.error).toContain("没有保存");
    expect(hashConflict.ok === false && hashConflict.explanation).toContain("重新读取这一章");

    const versionConflict = await executePipelineWrite(
      {
        bookId: "trusted",
        sceneSpec: { ...sceneSpec, chapter: 1 },
        content: CHAPTER_TEXT,
        expectedChapterVersion: 2,
      },
      { root: projectRoot, bookRoot },
    );
    expect(versionConflict).toMatchObject({ ok: false, code: "chapter-conflict" });

    const read = await handleChapterRead({ bookId: "trusted", chapterNumber: 1 }, undefined, { bookRoot, storage });
    expect(read.ok).toBe(true);
    expect(read.data?.content).toBe(originalContent);
  });

  it("chapter.commit 在结算失败时返回部分失败并保留 saved/chapter metadata", async () => {
    const { projectRoot, bookRoot } = await createBook();
    const storage = initializeStorageDatabase({ databasePath: join(projectRoot, "novelfork.db") });
    runStorageMigrations(storage);
    ensureNarrativeMemorySchema(storage);
    seedRecentProgress(storage);

    const context: ToolExecutionContext = {
      runtimeProjectId: "pipeline-test",
      projectRoot,
      projectType: "novel",
      enabledPluginIds: ["novel-plugin"],
      resourceBindings: {},
      generateText: async () => { throw new Error("extractor unavailable"); },
    };
    const result = await executeRuntimeDomainTool(
      "chapter.commit",
      { sceneSpec, content: CHAPTER_TEXT },
      { bookId: "trusted", root: bookRoot },
      context,
    );

    expect(result).not.toBeNull();
    expect(result?.ok).toBe(false);
    expect(result?.error).toBe("settlement-pending");
    expect(result?.data).toMatchObject({
      saved: true,
      chapterNumber: 4,
      chapterId: "chapter:4",
      code: "settlement-pending",
      needsSettlementRetry: true,
      settlementDispatch: { ok: false, toolName: SETTLE_CHAPTER_TOOL_NAME },
    });
    expect((result?.data as { settlementError?: string }).settlementError).toContain("正文已经保存");
    expect((result?.data as { settlementError?: string }).settlementError).toContain("叙事记忆");

    const read = await handleChapterRead({ bookId: "trusted", chapterNumber: 4 }, undefined, { bookRoot, storage });
    expect(read.ok).toBe(true);
    expect(read.data?.content).toContain("青铜铃");
  });

  it("工具结果不回显整章正文：只带路径、sha256、字节与首尾摘录", async () => {
    const { projectRoot, bookRoot } = await createBook();
    const storage = initializeStorageDatabase({ databasePath: join(projectRoot, "novelfork.db") });
    runStorageMigrations(storage);
    ensureNarrativeMemorySchema(storage);
    seedRecentProgress(storage);

    // 探针句只出现在正文中段：首尾摘录各 60 字，碰不到它。
    const probe = "PROBE-正文中段探针-7f3a";
    const half = "林舟沿石阶向上，青铜铃在风里发出清响。".repeat(75);
    const content = `【地点】林舟抵达山门石阶。\n${half}${probe}${half}`;
    const context: ToolExecutionContext = {
      runtimeProjectId: "pipeline-test",
      projectRoot,
      projectType: "novel",
      enabledPluginIds: ["novel-plugin"],
      resourceBindings: {},
    };
    const result = await executeRuntimeDomainTool(
      "chapter.commit",
      { sceneSpec, content },
      { bookId: "trusted", root: bookRoot },
      context,
    );

    expect(result).not.toBeNull();
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(probe);
    expect(serialized).not.toContain(half);
    const data = result?.data as Record<string, unknown>;
    expect(data).toMatchObject({
      saved: true,
      chapterNumber: 4,
      sha256: createHash("sha256").update(content.trim(), "utf8").digest("hex"),
      bytes: Buffer.byteLength(content.trim(), "utf8"),
      path: expect.stringMatching(/^chapters\/.*\.md$/u),
    });
    const excerpt = data.excerpt as { head: string; tail: string };
    expect(Array.from(excerpt.head).length + Array.from(excerpt.tail).length).toBeLessThanOrEqual(120);
    expect(content.startsWith(excerpt.head)).toBe(true);

    // 需要全文时按章号读回，sha256 与写入结果一致。
    const read = await handleChapterRead({ bookId: "trusted", chapterNumber: 4 }, undefined, { bookRoot, storage });
    expect(read.data?.content).toContain(probe);
    expect(read.data?.sha256).toBe(data.sha256);
  });
});

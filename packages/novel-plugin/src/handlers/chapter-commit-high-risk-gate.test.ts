/**
 * pipeline.write 的高风险待确认事件门禁（T-13；2026-10-15 起没有本书开关，存在就停写）。
 *
 * 用真实的隔离存储跑管线：只把 listHighRiskPendingNarrativeEvents 换成可控的包装（默认走真实实现），
 * 这样「查询抛错 → 阻断」「正常无高风险事件 → 放行」都真正走到门禁分支，而不是在取存储时就先抛错。
 * 放行只走 NarraFork 的通道：作者经 AskUserQuestion 选择后由 memory.events 的 approve / reject 处理，
 * 这里直接用真实的 memory.events 处理器模拟这一步。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { closeStorageDatabase, initializeStorageDatabase, runStorageMigrations } from "@vivy1024/novelfork-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const gate = vi.hoisted(() => ({ failQuery: false, failCount: false, calls: 0, countCalls: 0 }));

vi.mock("../engine/narrative-memory/storage.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../engine/narrative-memory/storage.js")>();
  return {
    ...actual,
    listHighRiskPendingNarrativeEvents: (...args: Parameters<typeof actual.listHighRiskPendingNarrativeEvents>) => {
      gate.calls += 1;
      if (gate.failQuery) throw new Error("simulated high-risk query failure");
      return actual.listHighRiskPendingNarrativeEvents(...args);
    },
    countHighRiskPendingNarrativeEvents: (...args: Parameters<typeof actual.countHighRiskPendingNarrativeEvents>) => {
      gate.countCalls += 1;
      if (gate.failCount) throw new Error("simulated high-risk count failure");
      return actual.countHighRiskPendingNarrativeEvents(...args);
    },
  };
});

import { ensureNarrativeMemorySchema } from "../engine/narrative-memory/storage.js";
import { handleMemoryEvents } from "./lore-memory-boundary-handlers.js";
import { commitChapter, type ChapterToolCallDispatcher } from "./chapter-commit-service.js";
import {
  allowAnonymousWritingSessionForTest,
  resetWritingSessionRecordsForTest,
  seedWritingSessionRecordForTest,
} from "./writing-session-record.js";

/**
 * 本文件只验证高风险门禁：在服务端预先记一笔本章写前召回（preflight 记录路径见 pipeline-write-guards.test.ts）。
 * 这里的调用不带会话 id，记录与核对都落在测试匿名会话上。
 */
function recallDone(chapterNumber = 2): void {
  seedWritingSessionRecordForTest({ bookId: "book-1", chapterNumber });
}

const silentLogger = { info() {}, warn() {}, error() {}, debug() {} };

/** 残留高风险事件的说明：不停写，拿不准再问作者；不许回到「逐条审批」「待确认面板」「本书设置」的旧口径。 */
function expectReleaseFlow(text: string | undefined): void {
  const value = text ?? "";
  expect(value).toContain("发生了什么");
  expect(value).toContain("为什么要看");
  expect(value).toContain("建议怎么做");
  expect(value).toContain("不影响继续写章");
  expect(value).toContain("AskUserQuestion");
  expect(value).toContain("memory.events");
  expect(value).toContain("「章后事实」");
  expect(value).not.toContain("「待确认」面板");
  expect(value).not.toContain("逐条");
  expect(value).not.toContain("本书设置");
}

let root: string;
let bookRoot: string;

const CHAPTER_TEXT = "林舟沿石阶向上，青铜铃在风里发出清响。".repeat(160);

const sceneSpec = {
  chapter: 2,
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

const settled: ChapterToolCallDispatcher = async () => ({
  ok: true,
  summary: "章后结算完成。",
  data: { settlement: { status: "completed", chapterNumber: 2 } },
});

async function writeBookJson(narrativeMemory?: Record<string, unknown>): Promise<void> {
  await writeFile(join(bookRoot, "book.json"), JSON.stringify({
    id: "book-1",
    title: "测试书",
    platform: "other",
    genre: "fantasy",
    status: "active",
    targetChapters: 100,
    chapterWordCount: 3000,
    language: "zh",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...(narrativeMemory ? { narrativeMemory } : {}),
  }), "utf-8");
}

/** 初始化隔离存储：第 1 章已有正式稿与近章记忆，写前预检不会以 empty-recent-progress 挡住。 */
function initStorage() {
  const storage = initializeStorageDatabase({ databasePath: join(root, "novelfork.db") });
  runStorageMigrations(storage);
  ensureNarrativeMemorySchema(storage);
  storage.sqlite.prepare(`
    INSERT INTO narrative_event (
      id, book_id, chapter_number, event_type, subject, predicate, object,
      evidence_text, confidence, source, status, risk_level, created_at, applied_at
    ) VALUES (
      'seed-progress', 'book-1', 1, 'timeline_advanced', '林舟', '抵达', '山门',
      '林舟抵达山门。', 0.9, 'settle', 'applied', 'low',
      '2026-08-07T00:00:00.000Z', '2026-08-07T00:00:00.000Z'
    )
  `).run();
  return storage;
}

function seedHighRiskPending(storage: ReturnType<typeof initializeStorageDatabase>): void {
  storage.sqlite.prepare(`
    INSERT INTO narrative_event (
      id, book_id, chapter_number, event_type, subject, predicate, object,
      evidence_text, confidence, source, status, risk_level, created_at
    ) VALUES (
      'pending-high', 'book-1', 1, 'world_fact_introduced', '山门', '规则', '外人入山者死',
      '守门人说外人入山者死。', 0.6, 'settle', 'pending', 'high', '2026-08-07T00:00:00.000Z'
    )
  `).run();
}

/** 插入任意条数的 pending + high 事件，用于验证超过列表上限时的真实计数。 */
function seedManyHighRiskPending(storage: ReturnType<typeof initializeStorageDatabase>, count: number): void {
  const insert = storage.sqlite.prepare(`
    INSERT INTO narrative_event (
      id, book_id, chapter_number, event_type, subject, predicate, object,
      evidence_text, confidence, source, status, risk_level, created_at
    ) VALUES (?, 'book-1', 1, 'world_fact_introduced', '山门', '规则', ?, ?, 0.6, 'settle', 'pending', 'high', ?)
  `);
  for (let index = 0; index < count; index += 1) {
    insert.run(
      `pending-high-${index}`,
      `规则-${index}`,
      `第${index}条依据。`,
      `2026-08-07T00:00:00.${String(index).padStart(3, "0")}Z`,
    );
  }
}

beforeEach(async () => {
  gate.failQuery = false;
  gate.failCount = false;
  gate.calls = 0;
  gate.countCalls = 0;
  resetWritingSessionRecordsForTest();
  allowAnonymousWritingSessionForTest(true);
  recallDone();
  root = await mkdtemp(join(tmpdir(), "novelfork-t13-gate-"));
  bookRoot = join(root, "books", "book-1");
  await mkdir(join(bookRoot, "chapters", "卷01"), { recursive: true });
  await writeBookJson();
  await writeFile(join(bookRoot, "chapters", "卷01", "0001-test.md"), "旧正文。".repeat(800), "utf-8");
  await writeFile(join(bookRoot, "chapters", "index.json"), JSON.stringify([{
    number: 1, title: "第一章", fileName: "卷01/0001-test.md", wordCount: 3200, status: "accepted",
  }]), "utf-8");
});

afterEach(async () => {
  closeStorageDatabase();
  await rm(root, { recursive: true, force: true });
});

describe("pipeline.write 高风险待确认降级为软提醒（阶段 1 模块 B）", () => {
  it("高风险待确认查询抛错时 fail-closed 阻断写章，返回明确错误", async () => {
    initStorage();
    gate.failQuery = true;

    const result = await commitChapter(
      { bookId: "book-1", skipContextGate: true, sceneSpec, content: CHAPTER_TEXT },
      { root, bookRoot, logger: silentLogger, dispatchToolCall: settled },
    );

    expect(gate.calls).toBeGreaterThan(0);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("high-risk-pending");
    expect(result.error).toContain("simulated high-risk query failure");
  });

  it("高风险计数抛错时同样 fail-closed 阻断写章", async () => {
    initStorage();
    gate.failCount = true;

    const result = await commitChapter(
      { bookId: "book-1", skipContextGate: true, sceneSpec, content: CHAPTER_TEXT },
      { root, bookRoot, logger: silentLogger, dispatchToolCall: settled },
    );

    expect(gate.countCalls).toBeGreaterThan(0);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("high-risk-pending");
    expect(result.error).toContain("simulated high-risk count failure");
  });

  it("待确认事件超过 50 条时，软提醒报真实总数且章节照常落盘", async () => {
    seedManyHighRiskPending(initStorage(), 55);

    const result = await commitChapter(
      { bookId: "book-1", skipContextGate: true, sceneSpec, content: CHAPTER_TEXT },
      { root, bookRoot, logger: silentLogger, dispatchToolCall: settled },
    );

    expect(gate.calls).toBeGreaterThan(0);
    expect(gate.countCalls).toBeGreaterThan(0);
    if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.error}`);
    expect(result.ok).toBe(true);
    expect(result.publishHint?.warnings.join("\n") ?? "").toContain("55 条");
  });

  it("正常情况下没有高风险待确认事件时放行，章节照常保存", async () => {
    initStorage();

    const result = await commitChapter(
      { bookId: "book-1", sceneSpec, content: CHAPTER_TEXT },
      { root, bookRoot, logger: silentLogger, dispatchToolCall: settled },
    );

    expect(gate.calls).toBeGreaterThan(0);
    if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.error}`);
    expect(result.ok).toBe(true);
  });

  it("存在高风险待确认事件时顺流写章并带出软提醒", async () => {
    seedHighRiskPending(initStorage());

    const result = await commitChapter(
      { bookId: "book-1", sceneSpec, content: CHAPTER_TEXT },
      { root, bookRoot, logger: silentLogger, dispatchToolCall: settled },
    );

    if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.error}`);
    expect(result.ok).toBe(true);
    expect(result.publishHint?.warnings.join("\n") ?? "").toContain("高风险事件还未生效");
  });

  it("旧书 book.json 残留 blockWriteOnHighRiskPending=false 时正常读取并顺流写章", async () => {
    await writeBookJson({ settlement: { blockWriteOnHighRiskPending: false } });
    seedHighRiskPending(initStorage());

    const result = await commitChapter(
      { bookId: "book-1", sceneSpec, content: CHAPTER_TEXT },
      { root, bookRoot, logger: silentLogger, dispatchToolCall: settled },
    );

    if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.error}`);
    expect(result.ok).toBe(true);
  });

  it("agent 抽取的世界事实默认立即生效（applied），可随时经 undo_fact 撤销", async () => {
    const storage = initStorage();

    const created = await handleMemoryEvents({
      bookId: "book-1",
      action: "create",
      source: "agent",
      chapterNumber: 1,
      eventType: "world_fact_introduced",
      subject: "山门",
      predicate: "规则",
      object: "外人入山者死",
      evidenceText: "守门人说外人入山者死。",
      confidence: 0.9,
    }, storage);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const draft = created.data.event as { id: string; status: string };
    expect(draft.status).toBe("applied");

    const result = await commitChapter(
      { bookId: "book-1", sceneSpec, content: CHAPTER_TEXT },
      { root, bookRoot, logger: silentLogger, dispatchToolCall: settled },
    );
    if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.error}`);
    expect(result.ok).toBe(true);
  });

  it("book.json 损坏时返回 book-config-unreadable，不说成书不存在", async () => {
    await writeFile(join(bookRoot, "book.json"), "{ this is not valid json", "utf-8");

    const result = await commitChapter(
      { bookId: "book-1", skipContextGate: true, sceneSpec, content: CHAPTER_TEXT },
      { root, bookRoot, logger: silentLogger },
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("book-config-unreadable");
    expect(result.error).toContain("无法解析");
    expect(result.error).not.toContain("not found");
    expect(result.explanation ?? "").toContain("发生了什么");
    expect(result.explanation ?? "").toContain("建议怎么做");
  });

  it("book.json 缺失时仍是 book-not-found（对照）", async () => {
    await rm(join(bookRoot, "book.json"), { force: true });

    const result = await commitChapter(
      { bookId: "book-1", skipContextGate: true, sceneSpec, content: CHAPTER_TEXT },
      { root, bookRoot, logger: silentLogger },
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("book-not-found");
  });

  it("book.json 能解析但不是对象时阻断写章，正文一个字节都不动", async () => {
    // 与上一条的区别：`[]` 能被 JSON.parse 解析成功，所以 state.loadBookConfig 不抛错，
    // 「loadBookConfig 抛错 → isBookJsonUnreadable」那条早退路径根本走不到。
    // 只有写前预检的 book-config-unreadable 能发现它——若这个阻断只当软门放过，
    // 管线会拿一份不是配置的东西（没有字数目标、没有平台、没有门禁开关）继续写章。
    await writeFile(join(bookRoot, "book.json"), "[]", "utf-8");
    initStorage();
    const chapterPath = join(bookRoot, "chapters", "卷01", "0001-test.md");
    const before = await readFile(chapterPath, "utf-8");

    const result = await commitChapter(
      { bookId: "book-1", sceneSpec, content: CHAPTER_TEXT },
      { root, bookRoot, logger: silentLogger, dispatchToolCall: settled },
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("book-config-unreadable");
    expect(result.error).not.toContain("not found");
    expect(result.explanation ?? "").toContain("发生了什么");
    expect(result.explanation ?? "").toContain("建议怎么做");
    expect(await readFile(chapterPath, "utf-8")).toBe(before);
  });
});

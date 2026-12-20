/**
 * chapter.commit mode=revision（改稿提交）的行为契约。
 *
 * 改稿与新章走同一个入库服务（chapter-commit-service）：书锁、指纹比对、commit-gates 的高风险门、
 * 技能合规、专名泄漏、审计、AI 原稿、结算派发都共用。区别只在改稿不要蓝图、不落场景。
 * 这里用真实隔离存储 + 真实事件行，只把高风险查询包一层以便注入「读取抛错」。
 */

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { closeStorageDatabase, initializeStorageDatabase, runStorageMigrations } from "@vivy1024/novelfork-core";
import type { StorageDatabase } from "@vivy1024/novelfork-core";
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
import { commitChapter, type ChapterCommitInput, type ChapterToolCallDispatcher } from "./chapter-commit-service.js";

let root: string;
let bookRoot: string;
let storage: StorageDatabase;
let settleCalls: Array<{ toolName: string; input: Readonly<Record<string, unknown>> }>;

const CHAPTER_ONE_OLD = "这是第一章旧正文。".repeat(120);
const CHAPTER_ONE_NEW = "这是第一章新正文。".repeat(120);
const CHAPTER_FILE = () => join(bookRoot, "chapters", "卷01", "0001_第一章.md");

const settle: ChapterToolCallDispatcher = async (call) => {
  settleCalls.push(call);
  return { ok: true, summary: "章后结算完成。" };
};

async function writeBookJson(): Promise<void> {
  await writeFile(join(bookRoot, "book.json"), JSON.stringify({
    id: "book-1",
    title: "测试书",
    platform: "other",
    genre: "fantasy",
    status: "active",
    targetChapters: 100,
    chapterWordCount: 1000,
    language: "zh",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }), "utf8");
}

async function writeChapterOne(content: string): Promise<void> {
  const fileName = "卷01/0001_第一章.md";
  await writeFile(join(bookRoot, "chapters", fileName), content, "utf8");
  await writeFile(
    join(bookRoot, "chapters", "index.json"),
    JSON.stringify([{ number: 1, title: "第一章", fileName, wordCount: content.length, updatedAt: new Date().toISOString() }], null, 2),
    "utf8",
  );
}

function seedHighRiskPending(count = 1, status = "pending"): void {
  const insert = storage.sqlite.prepare(
    `INSERT INTO narrative_event (
      id, book_id, chapter_number, event_type, subject, predicate, object,
      evidence_text, confidence, source, status, risk_level, created_at
    ) VALUES (?, 'book-1', 1, 'world_fact_introduced', '山门', '规则', ?, ?, 0.6, 'settle', ?, 'high', ?)`,
  );
  for (let index = 0; index < count; index += 1) {
    insert.run(`high-${index}`, `规则-${index}`, `第${index}条依据。`, status, `2026-08-07T00:00:00.${String(index).padStart(3, "0")}Z`);
  }
}

function revise(input: Partial<ChapterCommitInput> = {}) {
  return commitChapter(
    { mode: "revision", bookId: "book-1", chapterNumber: 1, content: CHAPTER_ONE_NEW, ...input },
    { root, bookRoot, storage, dispatchToolCall: settle, autoGitCommit: false },
  );
}

beforeEach(async () => {
  gate.failQuery = false;
  gate.failCount = false;
  gate.calls = 0;
  gate.countCalls = 0;
  settleCalls = [];
  root = await mkdtemp(join(tmpdir(), "novelfork-chapter-revision-"));
  bookRoot = join(root, "books", "book-1");
  await mkdir(join(bookRoot, "chapters", "卷01"), { recursive: true });
  await writeBookJson();
  await writeChapterOne(CHAPTER_ONE_OLD);
  storage = initializeStorageDatabase({ databasePath: join(root, "novelfork.db") });
  runStorageMigrations(storage);
  ensureNarrativeMemorySchema(storage);
});

afterEach(async () => {
  closeStorageDatabase();
  await rm(root, { recursive: true, force: true });
});

describe("chapter.commit mode=revision：与新章共用入库流水线", () => {
  it("不要蓝图即可改稿：保留文件名与卷布局，更新索引字数，派发结算，结果不回显整章正文", async () => {
    const result = await revise();
    if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.error}`);

    expect(result.mode).toBe("revision");
    expect(result.title).toBe("第一章");
    expect(await readFile(CHAPTER_FILE(), "utf8")).toBe(CHAPTER_ONE_NEW);
    const index = JSON.parse(await readFile(join(bookRoot, "chapters", "index.json"), "utf8"));
    expect(index[0].fileName).toBe("卷01/0001_第一章.md");
    expect(index[0].wordCount).toBe(result.wordCount);
    expect(result.length).toMatchObject({ actual: result.wordCount, target: 1000 });

    const sha256 = createHash("sha256").update(CHAPTER_ONE_NEW, "utf8").digest("hex");
    expect(result.prose.sha256).toBe(sha256);
    expect(JSON.stringify(result)).not.toContain(CHAPTER_ONE_NEW);

    // 结算是一次显式 memory.settle 调用，只带领域参数。
    expect(settleCalls).toHaveLength(1);
    expect(settleCalls[0]).toMatchObject({ toolName: "memory.settle", input: { chapterNumber: 1 } });
    expect(result.settlementDispatch.ok).toBe(true);
    // 改稿没有写章记录，阶段如实标为跳过；门禁跑 book.json 与高风险两项，结算基线复核标为跳过。
    expect(result.pipelineStages[0]).toMatchObject({ stage: "写章记录", status: "skipped" });
    expect(result.commitGates.map((item) => `${item.id}:${item.status}`)).toEqual([
      "book-config:ok",
      "high-risk:ok",
      "settlement-freshness:skipped",
    ]);

    // AI 原稿按内容寻址保存（改稿来源标 chapter.write）。
    const pointer = JSON.parse(await readFile(join(bookRoot, "story", "style-vault", "chapter-0001.json"), "utf8"));
    expect(pointer).toMatchObject({ chapterNumber: 1, sha256, source: "chapter.write" });
  });

  it("没有正式稿的章不能按改稿提交", async () => {
    const result = await revise({ chapterNumber: 2 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("chapter-not-found");
    expect(settleCalls).toHaveLength(0);
  });

  it("expectedHash 匹配时放行，过期时以 chapter-conflict 拒写且磁盘不动", async () => {
    const stale = await revise({ expectedHash: "0".repeat(64) });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.code).toBe("chapter-conflict");
    expect(await readFile(CHAPTER_FILE(), "utf8")).toBe(CHAPTER_ONE_OLD);

    const fresh = await revise({ expectedHash: createHash("sha256").update(CHAPTER_ONE_OLD, "utf8").digest("hex") });
    expect(fresh.ok).toBe(true);
    expect(await readFile(CHAPTER_FILE(), "utf8")).toBe(CHAPTER_ONE_NEW);
  });

  it("显式给新标题时改标题，否则保留原标题", async () => {
    const result = await revise({ title: "第一章 新名" });
    if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.error}`);
    expect(result.title).toBe("第一章 新名");
    const index = JSON.parse(await readFile(join(bookRoot, "chapters", "index.json"), "utf8"));
    expect(index[0].title).toBe("第一章 新名");
  });
});

describe("chapter.commit mode=revision：高风险待确认门（commit-gates 唯一调用点）", () => {
  it("存在高风险待确认事件时不阻断，正文落盘并在发布提示里附软提醒", async () => {
    seedHighRiskPending();
    const result = await revise();
    expect(gate.calls).toBeGreaterThan(0);
    if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.error}`);
    expect(result.publishHint.warnings.join("\n")).toContain("提示（不阻断）");
    expect(result.commitGates.find((item) => item.id === "high-risk")?.status).toBe("warning");
    expect(await readFile(CHAPTER_FILE(), "utf8")).toBe(CHAPTER_ONE_NEW);
  });

  it("待确认事件超过列表上限时，软提醒报真实总数", async () => {
    seedHighRiskPending(55);
    const result = await revise();
    expect(gate.countCalls).toBeGreaterThan(0);
    if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.error}`);
    const warnings = result.publishHint.warnings.join("\n");
    expect(warnings).toContain("55 条");
    expect(warnings).not.toContain("50 条");
  });

  it("高风险计数抛错时 fail-closed 阻断，正文一个字节不动", async () => {
    seedHighRiskPending();
    gate.failCount = true;
    const result = await revise();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("high-risk-pending");
    expect(`${result.error}\n${result.summary ?? ""}\n${result.explanation ?? ""}`).toContain("simulated high-risk count failure");
    expect(await readFile(CHAPTER_FILE(), "utf8")).toBe(CHAPTER_ONE_OLD);
    expect(settleCalls).toHaveLength(0);
  });

  it("高风险查询抛错时 fail-closed 阻断", async () => {
    gate.failQuery = true;
    const result = await revise();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("high-risk-pending");
    expect(await readFile(CHAPTER_FILE(), "utf8")).toBe(CHAPTER_ONE_OLD);
  });

  it("没有或只有已确认的高风险事件时照常写入（闸门不得过度阻断）", async () => {
    seedHighRiskPending(1, "confirmed");
    const result = await revise();
    if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.error}`);
    expect(result.commitGates.find((item) => item.id === "high-risk")?.status).toBe("ok");
  });
});

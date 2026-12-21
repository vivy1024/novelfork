/**
 * 本书禁用词（customSensitiveWords）在 chapter.commit 入库链路上的行为：
 * 严格验收开 → 命中拦下不入库；关 → 照常入库并带修改建议；审计给出命中位置与上下文。
 * fixture 与 chapter-commit-strict-acceptance.test.ts 同口径。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  closeStorageDatabase,
  initializeStorageDatabase,
  runStorageMigrations,
} from "@vivy1024/novelfork-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureNarrativeMemorySchema } from "../engine/narrative-memory/storage.js";
import { handleChapterAuditV2 } from "./chapter-audit-v2.js";
import { commitChapter, type ChapterToolCallDispatcher } from "./chapter-commit-service.js";
import { SETTLE_CHAPTER_TOOL_NAME } from "./memory-settle-chapter.js";
import {
  allowAnonymousWritingSessionForTest,
  resetWritingSessionRecordsForTest,
  seedWritingSessionRecordForTest,
} from "./writing-session-record.js";
import type { SceneSpec } from "./scene-spec-handler.js";

const roots: string[] = [];

beforeEach(() => {
  resetWritingSessionRecordsForTest();
  allowAnonymousWritingSessionForTest(true);
  seedWritingSessionRecordForTest({ bookId: "trusted", chapterNumber: 4 });
});

afterEach(async () => {
  closeStorageDatabase();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const sceneSpec: SceneSpec = {
  chapter: 4,
  title: "铃声之后",
  wordTarget: 3000,
  protagonistGoal: "林舟要拿到入山试炼资格",
  scenes: [{
    characters: ["林舟"],
    location: "山门石阶",
    conflict: "守门人阻止林舟入山",
    mood: "紧张",
    outcome: "林舟取得试炼资格",
    hooks_used: [],
    hooks_planted: [],
    microBeats: ["守门人拦路", "铃声自鸣"],
    infoPayloads: ["「青铜铃」只为有缘人鸣响"],
    valueTurn: { from: "被拒", to: "获准" },
  }],
  constraints: [],
};

const CLEAN_TEXT = `林舟抵达山门石阶。\n${"林舟沿石阶向上，青铜铃在风里发出清响。".repeat(150)}`;
const HIT_TEXT = `${CLEAN_TEXT}\n守门人低声道：你就是那魔尊转世？`;

async function createBook(bookExtra: Record<string, unknown> = {}): Promise<{ projectRoot: string; bookRoot: string }> {
  const projectRoot = await mkdtemp(join(tmpdir(), "novelfork-sensitive-commit-"));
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
    ...bookExtra,
  }), "utf8");
  await writeFile(join(volume, "0001-test.md"), "旧正文。".repeat(800), "utf8");
  await writeFile(join(bookRoot, "chapters", "index.json"), JSON.stringify([{
    number: 1,
    title: "第一章",
    fileName: "卷01/0001-test.md",
    wordCount: 3200,
    status: "accepted",
  }]), "utf8");
  const storage = initializeStorageDatabase({ databasePath: join(projectRoot, "novelfork.db") });
  runStorageMigrations(storage);
  ensureNarrativeMemorySchema(storage);
  return { projectRoot, bookRoot };
}

function recordingDispatcher(calls: string[]): ChapterToolCallDispatcher {
  return async ({ toolName, input }) => {
    calls.push(`${toolName}:${String((input as { chapterNumber?: unknown }).chapterNumber)}`);
    return { ok: true, summary: "章后结算完成。", data: { settlement: { status: "completed", chapterNumber: Number((input as { chapterNumber?: unknown }).chapterNumber) } } };
  };
}

async function chapterIndex(bookRoot: string): Promise<Array<{ number: number }>> {
  return JSON.parse(await readFile(join(bookRoot, "chapters", "index.json"), "utf8")) as Array<{ number: number }>;
}

describe("audit-v2 本书禁用词检测（H10）", () => {
  it("命中记为 hard 违反，带命中词与上下文片段", () => {
    const result = handleChapterAuditV2({
      bookId: "b",
      chapterNumber: 4,
      content: HIT_TEXT,
      customSensitiveWords: ["魔尊"],
    });
    expect(result.passed).toBe(false);
    const hit = result.hardViolations.find((v) => v.ruleId === "H10");
    expect(hit).toBeDefined();
    expect(hit!.description).toContain("魔尊");
    expect(hit!.description).toContain("【魔尊】");
    expect(hit!.suggestion).toContain("魔尊");
    expect(hit!.location).toBeTruthy();
  });

  it("清单为空或正文干净时无 H10 违反", () => {
    const clean = handleChapterAuditV2({ bookId: "b", chapterNumber: 4, content: CLEAN_TEXT, customSensitiveWords: ["魔尊"] });
    expect(clean.hardViolations.filter((v) => v.ruleId === "H10")).toHaveLength(0);
    const noList = handleChapterAuditV2({ bookId: "b", chapterNumber: 4, content: HIT_TEXT });
    expect(noList.hardViolations.filter((v) => v.ruleId === "H10")).toHaveLength(0);
  });

  it("英文禁用词不区分大小写", () => {
    const result = handleChapterAuditV2({
      bookId: "b",
      chapterNumber: 4,
      content: `some english line with FUCK inside.\n${CLEAN_TEXT}`,
      customSensitiveWords: ["fuck"],
    });
    expect(result.hardViolations.some((v) => v.ruleId === "H10")).toBe(true);
  });
});

describe("chapter.commit 严格验收关闭（默认）", () => {
  it("命中本书禁用词照常入库，审计结果带 critical 问题与修改建议", async () => {
    const { projectRoot, bookRoot } = await createBook({ customSensitiveWords: "魔尊转世" });
    const calls: string[] = [];
    const result = await commitChapter(
      { bookId: "trusted", sceneSpec, content: HIT_TEXT },
      { root: projectRoot, bookRoot, dispatchToolCall: recordingDispatcher(calls) },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect((await chapterIndex(bookRoot)).some((entry) => entry.number === 4)).toBe(true);
    expect(calls).toEqual([`${SETTLE_CHAPTER_TOOL_NAME}:4`]);
    const hit = result.auditResult.issues.find((issue) => issue.category === "H10");
    expect(hit).toBeDefined();
    expect(hit!.severity).toBe("critical");
    expect(hit!.description).toContain("魔尊转世");
    expect(hit!.description).toContain("【魔尊转世】");
    expect(hit!.suggestion).toContain("魔尊转世");
    expect(result.needsHumanReview).toBe(true);
  });

  it("空清单无影响：命中词在正文也不报 H10", async () => {
    const { projectRoot, bookRoot } = await createBook({ customSensitiveWords: " \n\n" });
    const result = await commitChapter(
      { bookId: "trusted", sceneSpec, content: HIT_TEXT },
      { root: projectRoot, bookRoot, dispatchToolCall: recordingDispatcher([]) },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.auditResult.issues.some((issue) => issue.category === "H10")).toBe(false);
  });
});

describe("chapter.commit 严格验收开启", () => {
  it("命中本书禁用词拒绝入库，正文与索引不动，不派发结算", async () => {
    const { projectRoot, bookRoot } = await createBook({ strictAcceptance: true, customSensitiveWords: "魔尊转世" });
    const calls: string[] = [];
    const result = await commitChapter(
      { bookId: "trusted", sceneSpec, content: HIT_TEXT },
      { root: projectRoot, bookRoot, dispatchToolCall: recordingDispatcher(calls) },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("fact-check-failed");
    expect(result.error).toContain("critical");
    expect((await chapterIndex(bookRoot)).some((entry) => entry.number === 4)).toBe(false);
    expect(calls).toEqual([]);
  });

  it("正文不含禁用词时照常入库", async () => {
    const { projectRoot, bookRoot } = await createBook({ strictAcceptance: true, customSensitiveWords: "魔尊转世" });
    const result = await commitChapter(
      { bookId: "trusted", sceneSpec, content: CLEAN_TEXT },
      { root: projectRoot, bookRoot, dispatchToolCall: recordingDispatcher([]) },
    );
    expect(result.ok).toBe(true);
  });
});

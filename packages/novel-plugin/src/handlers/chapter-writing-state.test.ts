import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { chapterContentFingerprint, ensureSettlementLedgerSchema, startChapterSettlementAttempt } from "../engine/narrative-memory/settlement-idempotency.js";
import { chapterRelativePath, writeChapterIndex } from "../engine/writing-resource/chapter-layout.js";
import { resetWritingSessionRecordsForTest, seedWritingSessionRecordForTest } from "./writing-session-record.js";
import {
  renderNarratorDispatchMessage,
  resolveBookWritingStateSummary,
  resolveChapterWritingState,
  validateCommitModeAgainstWritingState,
} from "./chapter-writing-state.js";

let storage: StorageDatabase;
let bookRoot: string;
let tempDir: string;

async function writeDiskChapter(number: number, title: string, content: string): Promise<string> {
  const relative = chapterRelativePath("卷01", number, title);
  await mkdir(join(bookRoot, "chapters", "卷01"), { recursive: true });
  await writeFile(join(bookRoot, "chapters", relative), content, "utf8");
  return relative;
}

function recordSettlement(chapterNumber: number, content: string): void {
  ensureSettlementLedgerSchema(storage);
  storage.sqlite.prepare(`
    INSERT OR REPLACE INTO narrative_chapter_settlement
      (book_id, chapter_number, content_fingerprint, settled_at, settlement_count, event_ids_json)
    VALUES ('book-1', ?, ?, '2026-09-28T00:00:00.000Z', 1, '[]')
  `).run(chapterNumber, chapterContentFingerprint(content));
}

beforeEach(async () => {
  tempDir = join(tmpdir(), `novelfork-writing-state-${crypto.randomUUID()}`);
  bookRoot = join(tempDir, "book-1");
  await mkdir(bookRoot, { recursive: true });
  await writeFile(
    join(bookRoot, "book.json"),
    JSON.stringify({ id: "book-1", title: "状态机测试", chapterWordCount: 3000 }),
    "utf8",
  );
  storage = createStorageDatabase({ databasePath: join(tempDir, "novelfork.db") });
  runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
  resetWritingSessionRecordsForTest();
});

afterEach(async () => {
  resetWritingSessionRecordsForTest();
  storage.close();
  await rm(tempDir, { recursive: true, force: true });
});

describe("chapter-writing-state（服务端唯一写章状态机）", () => {
  it("空章推导为 intent=new、commitMode=new、stage=prep，黄金三章默认需要作者确认", async () => {
    const state = await resolveChapterWritingState({
      bookId: "book-1",
      bookRoot,
      chapterNumber: 1,
      storage,
      directive: "雪夜进城查探密信",
    });

    expect(state.intent).toBe("new");
    expect(state.commitMode).toBe("new");
    expect(state.stage).toBe("prep");
    expect(state.existingWordCount).toBe(0);
    expect(state.requiresConfirmation).toBe(true);
    expect(state.readyPrompt).toContain("mode=new");

    // 某会话写章记录里有蓝图后进入 blueprint-pending（无会话视图只作显示）
    seedWritingSessionRecordForTest({
      sessionId: "narrator-a",
      bookId: "book-1",
      chapterNumber: 1,
      sceneSpec: {
        chapter: 1,
        scenes: [{ characters: ["沈砚"], location: "北门", conflict: "盘查", mood: "冷峻", goal: "入城", outcome: "潜入" }],
      } as never,
    });
    const afterBlueprint = await resolveChapterWritingState({
      bookId: "book-1",
      bookRoot,
      chapterNumber: 1,
      storage,
    });
    expect(afterBlueprint.stage).toBe("blueprint-pending");
    expect(afterBlueprint.blueprintSource).toBe("some-session");
    // 带会话时只看本会话：别的会话的蓝图不算。
    const otherSession = await resolveChapterWritingState({
      bookId: "book-1",
      bookRoot,
      chapterNumber: 1,
      storage,
      sessionId: "narrator-b",
    });
    expect(otherSession.stage).toBe("prep");
    expect(otherSession.blueprintSource).toBeUndefined();
    const sameSession = await resolveChapterWritingState({
      bookId: "book-1",
      bookRoot,
      chapterNumber: 1,
      storage,
      sessionId: "narrator-a",
    });
    expect(sameSession).toMatchObject({ stage: "blueprint-pending", blueprintSource: "this-session" });
  });

  it("磁盘已有 600 字残稿（未达目标字数 45%）推导为 intent=continue，提示词禁止从头覆盖", async () => {
    const partialProse = "风雪拍打着残破的驿站木门，沈砚按住腰间窄刀。".repeat(30); // ~660 字
    await writeDiskChapter(2, "雪驿", partialProse);

    const state = await resolveChapterWritingState({
      bookId: "book-1",
      bookRoot,
      chapterNumber: 2,
      storage,
      directive: "接着写驿卒端来热汤试探",
    });

    expect(state.intent).toBe("continue");
    expect(state.existingWordCount).toBeGreaterThanOrEqual(600);
    expect(state.existingWordCount).toBeLessThan(1350);
    expect(state.stage).toBe("draft-saved");
    expect(state.chapterPath).toBe("chapters/卷01/0002_雪驿.md");
    expect(state.readyPrompt).toContain("续写");
    expect(state.readyPrompt).not.toContain("直接手写空白章");
  });

  it("磁盘已有 3805 字成稿（哪怕未进 index.json）推导为 intent=revise、commitMode=revision", async () => {
    const fullProse = "沈砚沿着石阶缓步登上钟楼，俯瞰满城灯火与暗巷巡卒。".repeat(153); // ~3825 字
    const rel = await writeDiskChapter(1, "钟楼灯火", fullProse);

    const state = await resolveChapterWritingState({
      bookId: "book-1",
      bookRoot,
      chapterNumber: 1,
      storage,
      directive: "收紧钟楼对峙的台词节奏",
    });

    expect(state.intent).toBe("revise");
    expect(state.commitMode).toBe("revision");
    expect(state.existingWordCount).toBeGreaterThan(3800);
    expect(state.chapterPath).toBe(`chapters/${rel}`);

    const dispatchMsg = renderNarratorDispatchMessage(state, {
      mode: "chapter",
      directive: "收紧钟楼对峙的台词节奏",
    });
    expect(dispatchMsg).toContain("修订");
    expect(dispatchMsg).toContain("mode=revision");
    expect(dispatchMsg).not.toContain("mode=new");

    // 整书摘要同样从磁盘识别已写章数，即使 index.json 为空也不会报「已写 0 章」
    const bookSummary = await resolveBookWritingStateSummary({
      bookId: "book-1",
      bookRoot,
      storage,
    });
    expect(bookSummary.writtenChapterCount).toBe(1);
    expect(bookSummary.nextChapterNumber).toBe(2);
    expect(bookSummary.chapters[0]?.wordCount).toBeGreaterThan(3800);
  });

  it("结算与审计新鲜度：已结算为 settled，改稿后变为 settlementStatus=stale 且 auditStale=true", async () => {
    const originalProse = "夜航船靠岸时，江面起了浓雾，灯笼映红了渡口石阶。".repeat(140);
    const rel = await writeDiskChapter(4, "夜渡", originalProse);
    await writeChapterIndex(bookRoot, [
      { number: 4, title: "夜渡", fileName: rel, wordCount: originalProse.length, updatedAt: "2026-09-28T00:00:00.000Z" },
    ]);
    recordSettlement(4, originalProse);

    storage.sqlite.prepare(`
      INSERT OR IGNORE INTO book (id, name, created_at, updated_at)
      VALUES ('book-1', '状态机测试', 1759017600000, 1759017600000)
    `).run();
    storage.sqlite.prepare(`
      INSERT INTO chapter_audit_log (book_id, chapter_number, audited_at, content_fingerprint, stale)
      VALUES ('book-1', 4, '2026-09-28T01:00:00.000Z', ?, 0)
    `).run(chapterContentFingerprint(originalProse));

    const settledState = await resolveChapterWritingState({
      bookId: "book-1",
      bookRoot,
      chapterNumber: 4,
      storage,
    });
    expect(settledState.stage).toBe("settled");
    expect(settledState.settlementStatus).toBe("settled");
    expect(settledState.auditStale).toBe(false);
    expect(settledState.requiresConfirmation).toBe(false); // 第 4 章且无高风险阻断

    // 作者改写正文并推进 updatedAt → 结算变 stale，审计变 auditStale
    const editedProse = `${originalProse}\n渡口尽头忽然传来三声梆响。`;
    await writeDiskChapter(4, "夜渡", editedProse);
    await writeChapterIndex(bookRoot, [
      { number: 4, title: "夜渡", fileName: rel, wordCount: editedProse.length, updatedAt: "2026-09-29T02:00:00.000Z" },
    ]);

    const staleState = await resolveChapterWritingState({
      bookId: "book-1",
      bookRoot,
      chapterNumber: 4,
      storage,
    });
    expect(staleState.stage).toBe("committed");
    expect(staleState.settlementStatus).toBe("stale");
    expect(staleState.auditStale).toBe(true);
  });

  it("结算运行中与失败态：如实返回 settling / settle-failed 及失败步骤说明", async () => {
    const prose = "炉火映着铁砧，老铁匠把断剑重新淬入寒泉。".repeat(130);
    const rel = await writeDiskChapter(5, "淬剑", prose);
    await writeChapterIndex(bookRoot, [
      { number: 5, title: "淬剑", fileName: rel, wordCount: prose.length, updatedAt: "2026-09-29T00:00:00.000Z" },
    ]);

    const attempt = startChapterSettlementAttempt(storage, "book-1", 5);
    const settling = await resolveChapterWritingState({
      bookId: "book-1",
      bookRoot,
      chapterNumber: 5,
      storage,
    });
    expect(settling.stage).toBe("settling");
    expect(settling.settlementStatus).toBe("settling");

    attempt.fail({
      step: "事件抽取",
      code: "MODEL_NOT_CONFIGURED",
      message: "未配置可用文本模型，无法抽取章后事件。",
    });
    const failed = await resolveChapterWritingState({
      bookId: "book-1",
      bookRoot,
      chapterNumber: 5,
      storage,
    });
    expect(failed.stage).toBe("settle-failed");
    expect(failed.settlementStatus).toBe("settle-failed");
    expect(failed.settlementError?.step).toBe("事件抽取");
    expect(failed.settlementError?.code).toBe("MODEL_NOT_CONFIGURED");
  });

  it("旧尝试清理不影响新尝试；台账另行更新后，迟到的失败不再生效", async () => {
    const content = "雨水打湿了来信。";
    await writeDiskChapter(1, "来信", content);
    const state = () => resolveChapterWritingState({ bookId: "book-1", bookRoot, storage, chapterNumber: 1 });
    const older = startChapterSettlementAttempt(storage, "book-1", 1);
    const newer = startChapterSettlementAttempt(storage, "book-1", 1);
    older.clear();
    expect((await state()).settlementStatus).toBe("settling");
    recordSettlement(1, content);
    newer.fail({ step: "事件抽取", code: "late", message: "迟到的错误。" });
    expect(await state()).toMatchObject({ settlementStatus: "settled", settlementError: null });
    const failedBeforeReading = startChapterSettlementAttempt(storage, "book-1", 1);
    failedBeforeReading.fail({ step: "检查模型", code: "unavailable", message: "模型不可用。" });
    expect((await state()).settlementStatus).toBe("settle-failed");
    await writeDiskChapter(1, "来信", `${content}封口也湿透了。`);
    expect(await state()).toMatchObject({ settlementStatus: "stale", settlementError: null });
  });

  it("chapter.commit 模式门禁：已有成稿传 mode=new 或空章传 mode=revision 均拒绝并返回三段式解释", async () => {
    const emptyState = await resolveChapterWritingState({
      bookId: "book-1",
      bookRoot,
      chapterNumber: 6,
      storage,
    });
    const emptyCheck = validateCommitModeAgainstWritingState("revision", emptyState);
    expect(emptyCheck.ok).toBe(false);
    if (!emptyCheck.ok) {
      expect(emptyCheck.error).toBe("chapter-not-found");
      expect(emptyCheck.explanation.whatHappened).toContain("第 6 章");
      expect(emptyCheck.explanation.suggestedAction).toContain("mode=\"new\"");
    }

    const fullProse = "城头鼓声三通，北境骑兵的旌旗从地平线压来。".repeat(145);
    const rel = await writeDiskChapter(6, "鼓声", fullProse);
    await writeChapterIndex(bookRoot, [
      { number: 6, title: "鼓声", fileName: rel, wordCount: fullProse.length, updatedAt: "2026-09-29T00:00:00.000Z" },
    ]);
    const writtenState = await resolveChapterWritingState({
      bookId: "book-1",
      bookRoot,
      chapterNumber: 6,
      storage,
    });
    const writtenCheck = validateCommitModeAgainstWritingState("new", writtenState);
    expect(writtenCheck.ok).toBe(false);
    if (!writtenCheck.ok) {
      expect(writtenCheck.error).toBe("commit-mode-mismatch");
      expect(writtenCheck.explanation.whatHappened).toContain("已有");
      expect(writtenCheck.explanation.suggestedAction).toContain("mode=\"revision\"");
    }
  });
});

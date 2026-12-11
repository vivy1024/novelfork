/**
 * 章后结算因果链（causedBy）错绑防护（P1 数据污染修复）。
 *
 * 场景：LLM 按「0 起始序号」引用它自己输出的原始 events 数组，但结算主体在写库前
 * 会丢弃一部分草案——证据不在正文里的无效条目被抽取器丢掉、transient 只留证据、
 * 超上限截断、风控拒绝。一旦前面有丢弃项，旧实现仍按错位后的下标解释序号，
 * 后面所有因果边整体绑到错误邻居上。
 *
 * 修复后：
 * - 序号永远映射回 LLM 原始输出数组的下标，再经「原始下标 → 持久化 eventId」精确解析；
 * - 指向未持久化草案（典型：transient）的边安全置空，绝不 reinterpret 成邻居；
 * - 跨章历史回查只取 status='applied' 的已生效事件，rejected / pending / 回收站事件不参与。
 */
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureNarrativeMemorySchema, insertNarrativeEvent, trashPendingNarrativeEvents } from "../engine/narrative-memory/storage.js";
import { settleConfirmedChapter } from "./chapter-settlement-service.js";

const BOOK = "book-1";
let storage: StorageDatabase;
let tempDir: string;

beforeEach(async () => {
  tempDir = join(tmpdir(), `novelfork-causal-fix-${crypto.randomUUID()}`);
  await mkdir(tempDir, { recursive: true });
  storage = createStorageDatabase({ databasePath: join(tempDir, "novelfork.db") });
  ensureNarrativeMemorySchema(storage);
});

afterEach(async () => {
  storage.close();
  await rm(tempDir, { recursive: true, force: true });
});

function eventIdFor(chapterNumber: number, eventType: string, subject: string, predicate: string, object: string): string {
  const idPart = (value: string) => value.trim().replace(/\s+/gu, "-").replace(/[^\p{L}\p{N}_:-]+/gu, "").slice(0, 48) || "value";
  return ["chapter-settle", BOOK, String(chapterNumber), eventType, idPart(subject), idPart(predicate), idPart(object)].join(":");
}

function draft(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    eventType: "character_state_changed",
    subject: "韩立",
    predicate: "境界",
    object: "炼气",
    evidenceText: "证据",
    confidence: 0.9,
    source: "settle",
    ...overrides,
  };
}

describe("causedBy 原始下标精确映射", () => {
  it("transient 夹杂时序号精确命中：\"2\" 仍指向原始第 2 条，不错位到 transient 邻居", async () => {
    const raw = [
      draft({ predicate: "境界", object: "炼气一层", subject: "韩立" }),
      draft({ tier: "transient", predicate: "情绪", object: "震惊", subject: "韩立" }),
      draft({ eventType: "location_changed", predicate: "所在", object: "天星城", causedBy: ["2"] }),
    ];
    const result = await settleConfirmedChapter({ bookId: BOOK, chapterNumber: 5, content: "第5章\n证据" }, {
      storage,
      llmExtractor: async () => raw,
    });
    expect(result.status).toBe("completed");
    expect(result.extracted).toBe(3);

    const persistedIds = new Set(result.events.map((event) => event.id));
    const alpha = eventIdFor(5, "character_state_changed", "韩立", "境界", "炼气一层");
    const gamma = eventIdFor(5, "location_changed", "韩立", "所在", "天星城");
    expect(persistedIds.has(alpha)).toBe(true);
    expect(persistedIds.has(gamma)).toBe(true);
    // transient（原始第 1 条）不持久化。
    expect(result.events.some((event) => event.predicate === "情绪")).toBe(false);

    const gammaEvent = result.events.find((event) => event.id === gamma);
    // \"2\" 在原始数组里指向它自己（自引用，忽略）；关键是绝不能错位绑到原始第 0 条
    // ——错位解释会把存活列表下标 2 当成目标，或把 \"2\" 错误解析到 transient 邻居上。
    expect(gammaEvent?.causedBy ?? []).toEqual([]);
    expect(gammaEvent?.causedBy ?? []).not.toContain(alpha);
  });

  it("序号 \"0\" 穿过被过滤的 transient 精确绑到原始第 0 条", async () => {
    const raw = [
      draft({ predicate: "境界", object: "炼气一层" }),
      draft({ tier: "transient", predicate: "情绪", object: "震惊" }),
      draft({ eventType: "location_changed", predicate: "所在", object: "天星城", causedBy: ["0"] }),
    ];
    const result = await settleConfirmedChapter({ bookId: BOOK, chapterNumber: 5, content: "第5章\n证据" }, {
      storage,
      llmExtractor: async () => raw,
    });
    expect(result.status).toBe("completed");
    const alpha = eventIdFor(5, "character_state_changed", "韩立", "境界", "炼气一层");
    const gamma = result.events.find((event) => event.eventType === "location_changed");
    expect(gamma?.causedBy).toEqual([alpha]);
  });

  it("序号指向 transient 原始条目时因果边安全置空，不错位绑到其他事件", async () => {
    const raw = [
      draft({ tier: "transient", predicate: "情绪", object: "震惊" }),
      draft({ eventType: "location_changed", predicate: "所在", object: "天星城", causedBy: ["0"] }),
      draft({ predicate: "境界", object: "炼气一层" }),
    ];
    const result = await settleConfirmedChapter({ bookId: BOOK, chapterNumber: 5, content: "第5章\n证据" }, {
      storage,
      llmExtractor: async () => raw,
    });
    expect(result.status).toBe("completed");
    const gamma = result.events.find((event) => event.eventType === "location_changed");
    expect(gamma).toBeDefined();
    // \"0\" 指向的原始第 0 条是 transient，未持久化：边必须置空，
    // 绝不能错位绑到原始第 2 条（持久化数组里下标 1 的邻居）。
    expect(gamma?.causedBy ?? []).toEqual([]);
    expect(result.warnings.join("\n")).not.toContain("causedBy");
  });

  it("LLM 数组里前面有被校验丢弃的无效条目时，后续序号仍按原始数组下标解释", async () => {
    // 第 0 条证据不在正文里（evidenceText 不是正文原文），会被抽取器丢掉；
    // \"2\" 在 LLM 原始数组里指第 2 条，而不是存活列表的第 2 条。
    const raw = [
      draft({ predicate: "境界", object: "幻影", evidenceText: "正文里根本不存在的句子" }),
      draft({ tier: "transient", predicate: "情绪", object: "震惊" }),
      draft({ eventType: "location_changed", predicate: "所在", object: "天星城", causedBy: ["2"] }),
      draft({ predicate: "境界", object: "炼气一层" }),
    ];
    const result = await settleConfirmedChapter({ bookId: BOOK, chapterNumber: 5, content: "第5章\n证据" }, {
      storage,
      llmExtractor: async () => raw,
    });
    expect(result.status).toBe("completed");
    const gamma = result.events.find((event) => event.eventType === "location_changed");
    expect(gamma).toBeDefined();
    // 原始第 2 条就是它自己（自引用忽略）；关键是不能错位绑到「境界/炼气一层」。
    const realmId = eventIdFor(5, "character_state_changed", "韩立", "境界", "炼气一层");
    expect(gamma?.causedBy ?? []).not.toContain(realmId);

    // 而 \"3\" 必须能穿过「无效条目 + transient」两道丢弃，精确命中原始第 3 条。
    const raw2 = [
      draft({ predicate: "境界", object: "幻影", evidenceText: "正文里根本不存在的句子" }),
      draft({ tier: "transient", predicate: "情绪", object: "震惊" }),
      draft({ eventType: "location_changed", predicate: "所在", object: "天星城", causedBy: ["3"] }),
      draft({ predicate: "境界", object: "炼气一层" }),
    ];
    const result2 = await settleConfirmedChapter({ bookId: BOOK, chapterNumber: 6, content: "第6章\n证据" }, {
      storage,
      llmExtractor: async () => raw2,
    });
    expect(result2.status).toBe("completed");
    const gamma2 = result2.events.find((event) => event.eventType === "location_changed");
    expect(gamma2?.causedBy).toEqual([eventIdFor(6, "character_state_changed", "韩立", "境界", "炼气一层")]);
  });

  it("描述类引用只命中 transient 草案时不向历史下落绑到无关旧事件", async () => {
    // 历史里早章有同 subject|predicate 的 applied 事件；本批 causedBy 的「沈青|情绪」
    // 实际指的是本批那条 transient（被过滤），不是历史事件。
    insertNarrativeEvent(storage, {
      id: "ev-old-emotion",
      bookId: BOOK,
      chapterNumber: 1,
      eventType: "character_state_changed",
      subject: "沈青",
      predicate: "情绪",
      object: "平静",
      evidenceText: "旧证据",
      confidence: 0.9,
      source: "settle",
      status: "applied",
      riskLevel: "low",
      createdAt: "2026-01-01T00:00:01.000Z",
    });
    const raw = [
      draft({ tier: "transient", subject: "沈青", predicate: "情绪", object: "震惊" }),
      draft({ subject: "沈青", predicate: "境界", object: "筑基", causedBy: ["沈青|情绪"] }),
    ];
    const result = await settleConfirmedChapter({ bookId: BOOK, chapterNumber: 5, content: "第5章\n证据" }, {
      storage,
      llmExtractor: async () => raw,
    });
    expect(result.status).toBe("completed");
    const target = result.events.find((event) => event.object === "筑基");
    expect(target).toBeDefined();
    expect(target?.causedBy ?? [], "引用命中的是被过滤的 transient，不能下落绑到第 1 章的旧情绪事件").toEqual([]);
  });

  it("描述类引用命中本批持久化草案时照常绑定（防错位不误伤正常引用）", async () => {
    const raw = [
      draft({ subject: "沈青", predicate: "境界", object: "炼气圆满" }),
      draft({ subject: "沈青", predicate: "伤势", object: "重伤", causedBy: ["沈青|境界"] }),
    ];
    const result = await settleConfirmedChapter({ bookId: BOOK, chapterNumber: 5, content: "第5章\n证据" }, {
      storage,
      llmExtractor: async () => raw,
    });
    expect(result.status).toBe("completed");
    const injury = result.events.find((event) => event.predicate === "伤势");
    expect(injury?.causedBy).toEqual([eventIdFor(5, "character_state_changed", "沈青", "境界", "炼气圆满")]);
  });
});

describe("跨章历史因果回查的状态过滤", () => {
  function insertHistoryEvent(id: string, chapterNumber: number, status: "applied" | "pending" | "rejected", subject = "墨大夫"): void {
    insertNarrativeEvent(storage, {
      id,
      bookId: BOOK,
      chapterNumber,
      eventType: "character_state_changed",
      subject,
      predicate: "境界",
      object: `${status}态`,
      evidenceText: "旧证据",
      confidence: 0.9,
      source: "settle",
      status,
      riskLevel: "low",
      createdAt: `2026-01-01T00:00:0${chapterNumber}.000Z`,
    });
  }

  it("rejected 与 pending 事件不参与跨章因果回查，命中更早的 applied 事件", async () => {
    insertHistoryEvent("ev-applied", 1, "applied");
    insertHistoryEvent("ev-pending", 2, "pending");
    insertHistoryEvent("ev-rejected", 3, "rejected");
    const result = await settleConfirmedChapter({ bookId: BOOK, chapterNumber: 5, content: "第5章\n证据" }, {
      storage,
      llmExtractor: async () => [
        draft({ subject: "墨大夫", predicate: "生死", object: "死亡", causedBy: ["墨大夫"] }),
      ],
    });
    expect(result.status).toBe("completed");
    const target = result.events[0];
    // 若不过滤状态，「墨大夫」的最近前驱会是第 3 章的 rejected 事件。
    expect(target?.causedBy).toEqual(["ev-applied"]);
  });

  it("回收站（已丢弃）事件不参与跨章因果回查", async () => {
    insertHistoryEvent("ev-applied", 1, "applied");
    insertHistoryEvent("ev-trashed", 3, "applied");
    trashPendingNarrativeEvents(storage, { bookId: BOOK, eventIds: ["ev-trashed"], reason: "测试丢弃" });
    // ev-trashed 是 applied 状态，走 ledger-consistency 的任意状态丢弃路径模拟：
    storage.sqlite.prepare(`DELETE FROM narrative_event_trash WHERE id = 'ev-trashed'`).run();
    storage.sqlite.prepare(`
      INSERT INTO narrative_event_trash (
        id, book_id, chapter_number, event_type, subject, predicate, object, evidence_text, confidence,
        source, status, risk_level, created_at, deleted_at, deleted_reason
      ) VALUES (
        'ev-trashed', ?, 3, 'character_state_changed', '墨大夫', '境界', 'applied态', '旧证据', 0.9,
        'settle', 'applied', 'low', '2026-01-01T00:00:03.000Z', '2026-02-01T00:00:00.000Z', '测试丢弃'
      )
    `).run(BOOK);
    storage.sqlite.prepare(`DELETE FROM narrative_event WHERE id = 'ev-trashed'`).run();

    const result = await settleConfirmedChapter({ bookId: BOOK, chapterNumber: 5, content: "第5章\n证据" }, {
      storage,
      llmExtractor: async () => [
        draft({ subject: "墨大夫", predicate: "生死", object: "死亡", causedBy: ["墨大夫"] }),
      ],
    });
    expect(result.status).toBe("completed");
    expect(result.events[0]?.causedBy).toEqual(["ev-applied"]);
  });

  it("跨章因果回查的组合索引已随 schema 幂等创建", () => {
    ensureNarrativeMemorySchema(storage);
    ensureNarrativeMemorySchema(storage);
    const indexes = storage.sqlite.prepare<{ name: string }>(`
      SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'narrative_event'
    `).all().map((row) => row.name);
    expect(indexes).toContain("idx_narrative_event_book_status_chapter");
    expect(indexes).toContain("idx_narrative_event_book_status_type_chapter");
  });
});

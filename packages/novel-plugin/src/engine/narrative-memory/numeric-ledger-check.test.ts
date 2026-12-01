import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, describe, expect, it } from "vitest";

import { detectNumericLedgerFindings, parseLedgerAmount, parseSignedLedgerNumber } from "./numeric-ledger-check.js";

const tempDirs: string[] = [];

async function createStorage(): Promise<StorageDatabase> {
  const dir = join(tmpdir(), `novelfork-numeric-ledger-${crypto.randomUUID()}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  const storage = createStorageDatabase({ databasePath: join(dir, "novelfork.db") });
  storage.sqlite.exec(`
    CREATE TABLE narrative_entity (
      id TEXT PRIMARY KEY NOT NULL,
      book_id TEXT NOT NULL,
      canonical_name TEXT NOT NULL
    );
    CREATE TABLE narrative_state_change (
      id TEXT PRIMARY KEY NOT NULL,
      book_id TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      fluent TEXT NOT NULL,
      new_value TEXT,
      chapter_number INTEGER,
      evidence_text TEXT
    );
  `);
  return storage;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("numeric-ledger-check (Slice 1B-2)", () => {
  it("解析带符号的阿拉伯数字与中文数字", () => {
    expect(parseSignedLedgerNumber("-50灵石")).toBe(-50);
    expect(parseSignedLedgerNumber("3.5万两")).toBe(35_000);
    expect(parseSignedLedgerNumber("三百二十")).toBe(320);
    expect(parseSignedLedgerNumber("欠五十两")).toBe(-50);
    expect(parseSignedLedgerNumber("状态良好")).toBeUndefined();
  });

  it("千分位、万/亿节权、前缀词与欠款负号", () => {
    expect(parseSignedLedgerNumber("12,000灵石")).toBe(12_000);
    expect(parseSignedLedgerNumber("1，200，000两")).toBe(1_200_000);
    expect(parseSignedLedgerNumber("三万灵石")).toBe(30_000);
    expect(parseSignedLedgerNumber("两万")).toBe(20_000);
    expect(parseSignedLedgerNumber("一亿")).toBe(100_000_000);
    expect(parseSignedLedgerNumber("3亿")).toBe(300_000_000);
    expect(parseSignedLedgerNumber("1.2万")).toBe(12_000);
    expect(parseSignedLedgerNumber("3亿5千万")).toBe(350_000_000);
    expect(parseSignedLedgerNumber("三亿五千万灵石")).toBe(350_000_000);
    expect(parseSignedLedgerNumber("一万五")).toBe(15_000);
    expect(parseSignedLedgerNumber("一百零八")).toBe(108);
    expect(parseSignedLedgerNumber("十五")).toBe(15);
    expect(parseSignedLedgerNumber("约三百")).toBe(300);
    expect(parseSignedLedgerNumber("剩余50")).toBe(50);
    expect(parseSignedLedgerNumber("仅剩3块灵石")).toBe(3);
    expect(parseSignedLedgerNumber("合计 2000 两")).toBe(2_000);
    expect(parseSignedLedgerNumber("还有五十两")).toBe(50);
    expect(parseSignedLedgerNumber("欠款3000")).toBe(-3_000);
    expect(parseSignedLedgerNumber("负债3000")).toBe(-3_000);
    expect(parseSignedLedgerNumber("亏空两万两")).toBe(-20_000);
    expect(parseSignedLedgerNumber("三两银子")).toBe(3);
    expect(parseSignedLedgerNumber("万事俱备")).toBeUndefined();
    expect(parseSignedLedgerNumber("负伤")).toBeUndefined();
    expect(parseLedgerAmount("三百两")).toEqual({ value: 300, unit: "两" });
    expect(parseLedgerAmount("100块灵石")).toEqual({ value: 100, unit: "灵石" });
    expect(parseLedgerAmount("3000")).toEqual({ value: 3000, unit: "" });
  });

  it("债务类负数不报 numeric-negative；单位不同的相邻记录不比较跳变", async () => {
    const storage = await createStorage();
    try {
      storage.sqlite.prepare("INSERT INTO narrative_entity (id, book_id, canonical_name) VALUES ('e1', 'book-1', '韩立')").run();
      const insertState = storage.sqlite.prepare(
        "INSERT INTO narrative_state_change (id, book_id, entity_id, fluent, new_value, chapter_number, evidence_text) VALUES (?, 'book-1', 'e1', ?, ?, ?, ?)",
      );
      insertState.run("s1", "欠债", "欠款3000", 1, null);
      insertState.run("s2", "人情债", "-2", 2, null);
      insertState.run("s3", "银钱", "三百两", 1, null);
      insertState.run("s4", "银钱", "三万文", 2, null);
      insertState.run("s5", "灵石", "100块灵石", 1, null);
      insertState.run("s6", "灵石", "12,000灵石", 2, null);
      insertState.run("s7", "灵石", "剩余-50灵石", 3, null);

      const findings = detectNumericLedgerFindings(storage, { bookId: "book-1" });
      expect(findings.map((f) => `${f.kind}:${f.memoryPredicate}:${f.chapterNumber}`)).toEqual([
        "numeric-jump:灵石:2",
        "numeric-negative:灵石:3",
      ]);
      expect(findings[0]?.detail).toContain("12000");
    } finally {
      storage.close();
    }
  });

  it("检出资源类负数（warning）与相邻章 10 倍暴涨（info）且均带三段 explanation", async () => {
    const storage = await createStorage();
    try {
      storage.sqlite.prepare("INSERT INTO narrative_entity (id, book_id, canonical_name) VALUES ('e1', 'book-1', '韩立')").run();
      const insertState = storage.sqlite.prepare(
        "INSERT INTO narrative_state_change (id, book_id, entity_id, fluent, new_value, chapter_number, evidence_text) VALUES (?, 'book-1', 'e1', ?, ?, ?, ?)",
      );
      insertState.run("s1", "灵石余额", "100灵石", 1, "袋中仅余百块灵石");
      insertState.run("s2", "灵石余额", "1500灵石", 2, "忽然变成一千五百灵石");
      insertState.run("s3", "银两", "-80两", 3, "倒欠八十两");

      const findings = detectNumericLedgerFindings(storage, { bookId: "book-1" });
      expect(findings.map((f) => f.kind)).toEqual(["numeric-jump", "numeric-negative"]);
      expect(findings[0]?.severity).toBe("info");
      expect(findings[1]?.severity).toBe("warning");
      for (const f of findings) {
        expect(f.explanation.whatHappened.length).toBeGreaterThan(8);
        expect(f.explanation.whyItMatters.length).toBeGreaterThan(8);
        expect(f.explanation.suggestedAction.length).toBeGreaterThan(8);
      }
    } finally {
      storage.close();
    }
  });
});

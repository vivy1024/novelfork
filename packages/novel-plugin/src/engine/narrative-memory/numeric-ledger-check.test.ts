import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, describe, expect, it } from "vitest";

import { detectNumericLedgerFindings, parseSignedLedgerNumber } from "./numeric-ledger-check.js";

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

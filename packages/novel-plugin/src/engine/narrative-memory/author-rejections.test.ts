/**
 * 作者否决记忆的存储层契约：
 * - recordAuthorRejection 幂等（同书同种同键不重复）；
 * - removeAuthorRejection 按 book_id + id 双列精准删除，绝不跨书误删；
 * - listRejections 按 kind 过滤、按创建时间倒序。
 */
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, describe, expect, it } from "vitest";

import {
  AUTHOR_REJECTION_KINDS,
  isAuthorRejectionKind,
  isRejected,
  listRejections,
  recordAuthorRejection,
  removeAuthorRejection,
  stageShiftCandidateRejectionKey,
} from "./author-rejections.js";

const tempDirs: string[] = [];

async function createStorage(): Promise<StorageDatabase> {
  const dir = join(tmpdir(), `novelfork-author-rejection-${crypto.randomUUID()}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  const storage = createStorageDatabase({ databasePath: join(dir, "novelfork.db") });
  runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
  return storage;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("removeAuthorRejection", () => {
  it("按 book_id + id 精准删除：命中返回 true，再删返回 false", async () => {
    const storage = await createStorage();
    try {
      const recorded = recordAuthorRejection(storage, {
        bookId: "book-1",
        kind: "writing-suggestion",
        text: "给主角加一个系统金手指",
      });

      expect(removeAuthorRejection(storage, "book-1", recorded.id)).toBe(true);
      expect(isRejected(storage, "book-1", "writing-suggestion", "给主角加一个系统金手指")).toBe(false);
      // 幂等语义：删第二次找不到，返回 false 而不是抛错。
      expect(removeAuthorRejection(storage, "book-1", recorded.id)).toBe(false);
    } finally {
      storage.close();
    }
  });

  it("绝不跨书误删：同样的键在另一本书的记录不受影响，错 bookId 返回 false", async () => {
    const storage = await createStorage();
    try {
      const first = recordAuthorRejection(storage, {
        bookId: "book-1",
        kind: "writing-suggestion",
        text: "让女主提前出场",
      });
      // book-2 里人为构造一个 id 以 book-1 前缀开头的记录并不现实——真实风险是调用方传错 bookId，
      // 双列匹配保证：哪怕 id 完全正确，book_id 对不上也一行不删。
      recordAuthorRejection(storage, {
        bookId: "book-2",
        kind: "writing-suggestion",
        text: "让女主提前出场",
      });

      expect(removeAuthorRejection(storage, "book-2", first.id)).toBe(false);
      expect(isRejected(storage, "book-1", "writing-suggestion", "让女主提前出场")).toBe(true);

      // 正确删除后，book-2 自己的同名记录仍在。
      expect(removeAuthorRejection(storage, "book-1", first.id)).toBe(true);
      expect(isRejected(storage, "book-2", "writing-suggestion", "让女主提前出场")).toBe(true);
    } finally {
      storage.close();
    }
  });

  it("空 id / 空 bookId 直接返回 false，不发 SQL", async () => {
    const storage = await createStorage();
    try {
      expect(removeAuthorRejection(storage, "book-1", "")).toBe(false);
      expect(removeAuthorRejection(storage, "book-1", "   ")).toBe(false);
      expect(removeAuthorRejection(storage, "", "rej:writing-suggestion:x")).toBe(false);
    } finally {
      storage.close();
    }
  });
});

describe("listRejections", () => {
  it("按 kind 过滤并按创建时间倒序；章节号缺省时省略", async () => {
    const storage = await createStorage();
    try {
      recordAuthorRejection(storage, {
        bookId: "book-1",
        kind: "writing-suggestion",
        text: "不要用倒叙开场",
        chapterNumber: 4,
        now: () => new Date("2026-01-01T00:00:00.000Z"),
      });
      recordAuthorRejection(storage, {
        bookId: "book-1",
        kind: "writing-suggestion",
        text: "不要加系统面板",
        now: () => new Date("2026-01-02T00:00:00.000Z"),
      });
      recordAuthorRejection(storage, {
        bookId: "book-1",
        kind: "foreshadow-suggestion",
        text: "埋师父身世伏笔",
        now: () => new Date("2026-01-03T00:00:00.000Z"),
      });

      const writingOnly = listRejections(storage, "book-1", "writing-suggestion");
      expect(writingOnly.map((entry) => entry.text)).toEqual(["不要加系统面板", "不要用倒叙开场"]);
      expect(writingOnly[1]?.chapterNumber).toBe(4);
      expect(writingOnly[0]?.chapterNumber).toBeUndefined();

      const all = listRejections(storage, "book-1");
      expect(all).toHaveLength(3);
      expect(all[0]?.kind).toBe("foreshadow-suggestion");

      // 其他书互不可见。
      expect(listRejections(storage, "book-2")).toEqual([]);
    } finally {
      storage.close();
    }
  });
});

describe("stage-shift-candidate（换地图候选否决）", () => {
  it("支持 stage-shift-candidate 种类并保持原有三种 kind 兼容", async () => {
    expect(AUTHOR_REJECTION_KINDS).toEqual([
      "foreshadow-suggestion",
      "story-decision",
      "writing-suggestion",
      "stage-shift-candidate",
    ]);
    expect(isAuthorRejectionKind("stage-shift-candidate")).toBe(true);
    expect(stageShiftCandidateRejectionKey("逆相拆骨 · 太阳系（卷纲）", { source: "outline", chapter: 321 }))
      .toBe("逆相拆骨太阳系|outline|ch321");
    expect(stageShiftCandidateRejectionKey("北方港口")).toBe("北方港口");

    const storage = await createStorage();
    try {
      const key = stageShiftCandidateRejectionKey("北方港口", { source: "outline", chapter: 201 });
      const recorded = recordAuthorRejection(storage, {
        bookId: "book-1",
        kind: "stage-shift-candidate",
        key,
        text: "第 201 章：同参血账 · 北方港口",
        chapterNumber: 201,
      });
      expect(recorded.kind).toBe("stage-shift-candidate");
      expect(recorded.key).toBe(key);
      expect(isRejected(storage, "book-1", "stage-shift-candidate", key)).toBe(true);
      expect(listRejections(storage, "book-1", "stage-shift-candidate")).toHaveLength(1);
    } finally {
      storage.close();
    }
  });
});


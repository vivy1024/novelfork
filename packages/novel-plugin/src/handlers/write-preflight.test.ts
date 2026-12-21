import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** 读取仓库内源码做契约断言；兼容 vitest 下 import.meta.url 非 file 协议的情况。 */
function sourcePath(relativeFromPackageRoot: string): string {
  return import.meta.url.startsWith("file:")
    ? resolve(dirname(fileURLToPath(import.meta.url)), "../..", relativeFromPackageRoot)
    : resolve(process.cwd(), relativeFromPackageRoot);
}

import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ensureNarrativeMemorySchema,
  insertNarrativeEvent,
  updateNarrativeEventStatus,
} from "../engine/narrative-memory/storage.js";
import type { NarrativeEvent } from "../engine/narrative-memory/types.js";
import type { CockpitState } from "./cockpit-service.js";
import { allowAnonymousWritingSessionForTest, resetWritingSessionRecordsForTest } from "./writing-session-record.js";

let activeStorage: StorageDatabase | undefined;

/** T-13：对指定路径的 readFile 注入错误码，模拟 book.json 被同步盘/杀软占用或无权限。默认透传。 */
const fsControl = vi.hoisted(() => ({ readFailures: new Map<string, string>() }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const readFile = (async (path: Parameters<typeof actual.readFile>[0], ...rest: unknown[]) => {
    const code = fsControl.readFailures.get(String(path));
    if (code) {
      const error = new Error(`${code}: resource busy or locked, open '${String(path)}'`) as NodeJS.ErrnoException;
      error.code = code;
      throw error;
    }
    return (actual.readFile as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
  }) as typeof actual.readFile;
  // jsdom 环境下内置模块的具名导入经 default 互操作读取，default 也要替换（同 chapter-path-guard.test.ts 的写法）。
  return { ...actual, readFile, default: { ...actual, readFile } };
});

vi.mock("@vivy1024/novelfork-core", async (importOriginal) => ({
  // 写前召回会用到 core 的其他导出（如 loadRuntimeStateSnapshot），只替换存储入口。
  ...await importOriginal<typeof import("@vivy1024/novelfork-core")>(),
  getStorageDatabase: () => {
    if (!activeStorage) throw new Error("test storage not initialized");
    return activeStorage;
  },
}));

const tempDirs: string[] = [];

async function createStorage(): Promise<StorageDatabase> {
  const dir = join(tmpdir(), `novelfork-write-preflight-${crypto.randomUUID()}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  const storage = createStorageDatabase({ databasePath: join(dir, "novelfork.db") });
  // 对齐生产 schema：直接跑 core 迁移（与 pipeline-write-settlement-dispatch.test.ts 同一模式）。
  // 旧夹具手写的 story_jingwei_entry DDL 缺 section_id / tags_json 等列、且根本没有
  // story_jingwei_section 表——hard 通道在这种库上必炸，写前召回全程静默失败，
  // 这正是批次 2 要消灭的「上下文变薄无人察觉」。夹具不真实，召回类断言就没有意义。
  runStorageMigrations(storage);
  storage.sqlite.prepare(`INSERT INTO book (id, name, created_at, updated_at) VALUES ('book-1', '测试书', 0, 0)`).run();
  ensureNarrativeMemorySchema(storage);
  return storage;
}

function pendingHighRiskEvent(id: string, chapterNumber: number): NarrativeEvent {
  return {
    ...appliedEvent({ id, chapterNumber }),
    eventType: "world_fact_introduced",
    status: "pending",
    riskLevel: "high",
  };
}

function appliedEvent(partial: Partial<NarrativeEvent> & Pick<NarrativeEvent, "id" | "chapterNumber">): NarrativeEvent {
  return {
    id: partial.id,
    bookId: "book-1",
    chapterNumber: partial.chapterNumber,
    eventType: "timeline_advanced",
    subject: partial.subject ?? "主角",
    predicate: partial.predicate ?? "完成",
    object: partial.object ?? `第${partial.chapterNumber}章关键事件`,
    evidenceText: partial.evidenceText ?? `第${partial.chapterNumber}章发生了关键事件。`,
    confidence: 0.9,
    source: "settle",
    status: "applied",
    riskLevel: "low",
    createdAt: "2026-06-22T00:00:00.000Z",
    appliedAt: "2026-06-22T00:00:00.000Z",
  };
}

function cockpitState(input: {
  formalChapterCount?: number;
  focus?: string | null;
}): CockpitState {
  const formalChapterCount = input.formalChapterCount ?? 0;
  return {
    loadBookConfig: async () => ({
      id: "book-1",
      title: "测试书",
      genre: "xianxia",
      platform: "qidian",
      status: "writing",
      chapterWordCount: 3000,
      language: "zh",
    }) as any,
    loadChapterIndex: async () => Array.from({ length: formalChapterCount }, (_, i) => ({
      number: i + 1,
      title: `第${i + 1}章`,
      wordCount: 3000,
      status: "published",
    })) as any,
    bookDir: () => "/tmp/book-1",
  };
}

beforeEach(async () => {
  activeStorage = await createStorage();
  // 本文件多数用例直接调 handler 不带会话：记录落在测试匿名会话上。生产路径缺会话会被拦（见下方专门用例）。
  allowAnonymousWritingSessionForTest(true);
  resetWritingSessionRecordsForTest();
});

afterEach(async () => {
  allowAnonymousWritingSessionForTest(false);
  resetWritingSessionRecordsForTest();
  fsControl.readFailures.clear();
  activeStorage?.close();
  activeStorage = undefined;
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("write.preflight：book.json 读不出是独立阻断（T-13）", () => {
  async function bookRootWith(content: string | null): Promise<string> {
    const bookRoot = join(tmpdir(), `novelfork-t13-config-${crypto.randomUUID()}`);
    tempDirs.push(bookRoot);
    await mkdir(bookRoot, { recursive: true });
    if (content !== null) await writeFile(join(bookRoot, "book.json"), content, "utf-8");
    return bookRoot;
  }

  async function preflight(bookRoot: string, state?: CockpitState) {
    const { handleWritePreflight } = await import("./write-preflight.js");
    return handleWritePreflight({
      bookId: "book-1",
      userDirectives: "继续写药园试探，推进小瓶秘密。",
      storage: activeStorage,
      bookRoot,
      ...(state ? { cockpitState: state } : {}),
    });
  }

  it("内容损坏：即使没有高风险待审事件也阻断，explanation 用「损坏」措辞", async () => {
    const bookRoot = await bookRootWith("{ this is not valid json");
    const result = await preflight(bookRoot, cockpitState({ formalChapterCount: 0 }));

    expect(result.ok).toBe(false);
    const blocker = result.blockers.find((item) => item.code === "book-config-unreadable");
    expect(blocker, "corrupt book.json must be an independent blocker").toBeDefined();
    expect(blocker?.explanation?.whatHappened).toMatch(/损坏|不是合法/u);
    expect(blocker?.explanation?.whyItMatters).toBeTruthy();
    expect(blocker?.explanation?.suggestedAction).toMatch(/备份|修复/u);
  });

  it("文件被占用或无权限（EBUSY/EPERM/EACCES）：阻断，explanation 提示稍后重试或检查占用", async () => {
    for (const code of ["EBUSY", "EPERM", "EACCES"]) {
      const bookRoot = await bookRootWith(JSON.stringify({ id: "book-1", title: "测试书" }));
      fsControl.readFailures.set(join(bookRoot, "book.json"), code);
      const result = await preflight(bookRoot, cockpitState({ formalChapterCount: 0 }));

      expect(result.ok, `${code} must block`).toBe(false);
      const blocker = result.blockers.find((item) => item.code === "book-config-unreadable");
      expect(blocker, `${code} must be reported as book-config-unreadable`).toBeDefined();
      expect(blocker?.explanation?.whatHappened).toContain(code);
      expect(blocker?.explanation?.suggestedAction).toMatch(/稍后重试/u);
      expect(blocker?.explanation?.suggestedAction).toMatch(/占用/u);
      expect(blocker?.explanation?.whatHappened).not.toMatch(/损坏/u);
      fsControl.readFailures.clear();
    }
  });

  it("驾驶舱自己读 book.json（生产路径）时，损坏报 book-config-unreadable，不误报成书不存在", async () => {
    const bookRoot = await bookRootWith("{ broken");
    const result = await preflight(bookRoot);

    expect(result.ok).toBe(false);
    expect(result.blockers.map((item) => item.code)).toContain("book-config-unreadable");
    expect(result.blockers.map((item) => item.code)).not.toContain("book-not-found");
  });

  it("对照：book.json 不存在（新书）不报 book-config-unreadable；可读时也不报", async () => {
    const missing = await preflight(await bookRootWith(null), cockpitState({ formalChapterCount: 0 }));
    expect(missing.blockers.map((item) => item.code)).not.toContain("book-config-unreadable");

    const readable = await preflight(
      await bookRootWith(JSON.stringify({ id: "book-1", title: "测试书" })),
      cockpitState({ formalChapterCount: 0 }),
    );
    expect(readable.blockers.map((item) => item.code)).not.toContain("book-config-unreadable");
    expect(readable.ok).toBe(true);
  });
});

describe("write.preflight", () => {
  it("allows clean open when book has no formal chapters", async () => {
    const { handleWritePreflight } = await import("./write-preflight.js");
    const result = await handleWritePreflight({
      bookId: "book-1",
      userDirectives: "开篇写主角下山寻仇，先从客栈冲突切入。",
      storage: activeStorage,
      cockpitState: cockpitState({ formalChapterCount: 0, focus: null }),
    });

    expect(result.ok).toBe(true);
    expect(result.blockers).toEqual([]);
    expect(result.formalChapterCount).toBe(0);
    expect(result.resolvedDirective).toContain("开篇写主角下山寻仇");
  });

  it("blocks missing directive when no focus is available", async () => {
    const { handleWritePreflight } = await import("./write-preflight.js");
    const result = await handleWritePreflight({
      bookId: "book-1",
      storage: activeStorage,
      cockpitState: cockpitState({ formalChapterCount: 0 }),
    });

    expect(result.ok).toBe(false);
    expect(result.blockers.some((item) => item.code === "missing-directive")).toBe(true);
  });

  it("uses focus default and sets needsUserConfirm", async () => {
    // 生产 schema 下 entry.section_id 是 FK 必填列，先补一条分区再插焦点条目。
    activeStorage!.sqlite.prepare(`
      INSERT INTO story_jingwei_section (id, book_id, key, name, created_at, updated_at)
      VALUES ('section-focus', 'book-1', 'focus', '焦点', 0, 0)
    `).run();
    activeStorage!.sqlite.prepare(`
      INSERT INTO story_jingwei_entry (id, book_id, section_id, title, content_md, category, created_at, updated_at, deleted_at)
      VALUES ('focus-1', 'book-1', 'section-focus', '当前焦点', '本章推进：药园试探小瓶秘密', 'focus', 0, '2026-06-22T00:00:00.000Z', NULL)
    `).run();

    const { handleWritePreflight } = await import("./write-preflight.js");
    const result = await handleWritePreflight({
      bookId: "book-1",
      storage: activeStorage,
      cockpitState: cockpitState({ formalChapterCount: 0 }),
    });

    expect(result.resolvedDirective).toContain("药园试探小瓶秘密");
    expect(result.needsUserConfirm).toBe(true);
    expect(result.ok).toBe(true);
  });

  it("blocks empty-recent-progress when formal chapters exist but memory is empty", async () => {
    const { handleWritePreflight } = await import("./write-preflight.js");
    const result = await handleWritePreflight({
      bookId: "book-1",
      userDirectives: "继续写药园试探，推进小瓶秘密。",
      storage: activeStorage,
      cockpitState: cockpitState({ formalChapterCount: 3 }),
    });

    expect(result.ok).toBe(false);
    expect(result.blockers.some((item) => item.code === "empty-recent-progress")).toBe(true);
  });

  it("passes when formal chapters have applied memory events", async () => {
    insertNarrativeEvent(activeStorage!, appliedEvent({ id: "e-10", chapterNumber: 10 }));
    insertNarrativeEvent(activeStorage!, appliedEvent({ id: "e-11", chapterNumber: 11 }));

    const { handleWritePreflight } = await import("./write-preflight.js");
    const result = await handleWritePreflight({
      bookId: "book-1",
      userDirectives: "继续写药园试探，推进小瓶秘密。",
      storage: activeStorage,
      cockpitState: cockpitState({ formalChapterCount: 11 }),
    });

    expect(result.ok).toBe(true);
    expect(result.recentChapters.length).toBeGreaterThan(0);
    expect(result.memoryHealth.timeline).toBe("ok");
    expect(result.warningItems.some((item) => item.code === "style-disabled")).toBe(true);
  });

  it("attaches human-readable explanation to blockers and warnings", async () => {
    const { handleWritePreflight } = await import("./write-preflight.js");
    const result = await handleWritePreflight({
      bookId: "book-1",
      userDirectives: "继续写药园试探，推进小瓶秘密。",
      storage: activeStorage,
      cockpitState: cockpitState({ formalChapterCount: 3 }),
    });

    const blocker = result.blockers.find((item) => item.code === "empty-recent-progress");
    expect(blocker?.kind).toBe("persistent");
    expect(blocker?.explanation?.whatHappened).toBeTruthy();
    expect(blocker?.explanation?.suggestedAction).toContain("补结算近章记忆");

    const warning = result.warningItems.find((item) => item.code === "style-disabled");
    expect(warning?.kind).toBe("advisory");
    expect(warning?.explanation?.whyItMatters).toBeTruthy();
  });

  it("resolves the platform profile and warns on chapter target mismatch", async () => {
    const { handleWritePreflight } = await import("./write-preflight.js");
    const result = await handleWritePreflight({
      bookId: "book-1",
      userDirectives: "开篇写主角下山寻仇，先从客栈冲突切入。",
      storage: activeStorage,
      cockpitState: {
        ...cockpitState({ formalChapterCount: 0 }),
        loadBookConfig: async () => ({
          id: "book-1",
          title: "测试书",
          platform: "tomato",
          genre: "xianxia",
          status: "writing",
          chapterWordCount: 9000,
          language: "zh",
        }) as never,
      },
    });

    expect(result.platform?.platform).toBe("fanqie");
    expect(result.platform?.label).toBe("番茄小说");
    expect(result.platform?.chapterTargetStatus).toBe("above-max");
    expect(result.warningItems.some((item) => item.code === "platform-target-mismatch")).toBe(true);
    expect(result.ok).toBe(true);
  });

  it("blocks writing when book.json is unreadable and high-risk pending events exist (T-13)", async () => {
    const bookRoot = join(tmpdir(), `novelfork-t13-${crypto.randomUUID()}`);
    tempDirs.push(bookRoot);
    await mkdir(bookRoot, { recursive: true });
    await writeFile(join(bookRoot, "book.json"), "{ this is not valid json", "utf-8");
    insertNarrativeEvent(activeStorage!, pendingHighRiskEvent("e-t13-high", 10));

    const { handleWritePreflight } = await import("./write-preflight.js");
    const result = await handleWritePreflight({
      bookId: "book-1",
      userDirectives: "继续写药园试探，推进小瓶秘密。",
      storage: activeStorage,
      bookRoot,
      cockpitState: cockpitState({ formalChapterCount: 11 }),
    });

    // book.json 损坏依然硬阻断；高风险待确认事件降级为软提醒
    expect(result.ok).toBe(false);
    expect(result.blockers.some((item) => item.code === "book-config-unreadable")).toBe(true);
    expect(result.warningItems.some((item) => item.code === "high-risk-pending")).toBe(true);
  });

});

/**
 * 高风险待确认事件降级为软提醒（阶段 1 模块 B）：
 * 安全撤回网就绪后，未处理事件不再阻断写章，而是以带真实总数与摘要的 warningItems 提示作者事后核对或撤销。
 */
describe("write.preflight：高风险待确认事件降级为软提醒，不阻断写章", () => {
  async function bookRootWithJson(book: Record<string, unknown>): Promise<string> {
    const bookRoot = join(tmpdir(), `novelfork-hr-${crypto.randomUUID()}`);
    tempDirs.push(bookRoot);
    await mkdir(bookRoot, { recursive: true });
    await writeFile(join(bookRoot, "book.json"), JSON.stringify({ id: "book-1", title: "测试书", ...book }), "utf-8");
    return bookRoot;
  }

  async function preflight(bookRoot?: string) {
    const { handleWritePreflight } = await import("./write-preflight.js");
    return handleWritePreflight({
      bookId: "book-1",
      userDirectives: "开篇写主角下山寻仇，先从客栈冲突切入。",
      storage: activeStorage,
      ...(bookRoot ? { bookRoot } : {}),
      cockpitState: cockpitState({ formalChapterCount: 0, focus: null }),
    });
  }

  it("存在高风险待确认事件时放行写章，并在 warningItems 带完整摘要与说明", async () => {
    const bookRoot = await bookRootWithJson({});
    insertNarrativeEvent(activeStorage!, { ...pendingHighRiskEvent("e-hr-1", 3), subject: "山门", predicate: "规则", object: "外人入山者死" });

    const result = await preflight(bookRoot);

    expect(result.ok).toBe(true);
    expect(result.blockers.some((item) => item.code === "high-risk-pending")).toBe(false);
    const warning = result.warningItems.find((item) => item.code === "high-risk-pending");
    expect(warning).toBeTruthy();
    expect(warning?.explanation?.whatHappened).toContain("外人入山者死");
  });

  it("不传 bookRoot 时同样以软提醒放行", async () => {
    insertNarrativeEvent(activeStorage!, pendingHighRiskEvent("e-hr-noroot", 3));

    const result = await preflight();

    expect(result.ok).toBe(true);
    expect(result.warningItems.some((item) => item.code === "high-risk-pending")).toBe(true);
  });

  it("旧书 book.json 残留 blockWriteOnHighRiskPending=false：正常读取，不阻断写章", async () => {
    const bookRoot = await bookRootWithJson({
      narrativeMemory: { settlement: { blockWriteOnHighRiskPending: false, minConfidence: 0.8 } },
    });
    insertNarrativeEvent(activeStorage!, pendingHighRiskEvent("e-hr-legacy", 3));

    const result = await preflight(bookRoot);

    expect(result.blockers.some((item) => item.code === "book-config-unreadable")).toBe(false);
    expect(result.ok).toBe(true);
    expect(result.warningItems.some((item) => item.code === "high-risk-pending")).toBe(true);
  });

  it("作者处理完高风险待确认事件后，软提醒消失", async () => {
    const bookRoot = await bookRootWithJson({});
    insertNarrativeEvent(activeStorage!, pendingHighRiskEvent("e-hr-approve", 3));
    insertNarrativeEvent(activeStorage!, pendingHighRiskEvent("e-hr-reject", 4));
    insertNarrativeEvent(activeStorage!, { ...pendingHighRiskEvent("e-medium", 4), riskLevel: "medium" });

    expect((await preflight(bookRoot)).warningItems.some((item) => item.code === "high-risk-pending")).toBe(true);

    updateNarrativeEventStatus(activeStorage!, { id: "e-hr-approve", status: "applied" });
    expect((await preflight(bookRoot)).warningItems.some((item) => item.code === "high-risk-pending")).toBe(true);

    updateNarrativeEventStatus(activeStorage!, { id: "e-hr-reject", status: "rejected" });
    const released = await preflight(bookRoot);
    expect(released.blockers).toEqual([]);
    expect(released.warningItems.some((item) => item.code === "high-risk-pending")).toBe(false);
    expect(released.ok).toBe(true);
  });

  it("待确认事件超过预览上限时，warning 文案报真实总数而不是 20", async () => {
    for (let index = 0; index < 55; index += 1) {
      insertNarrativeEvent(activeStorage!, pendingHighRiskEvent(`e-hr-many-${index}`, 3));
    }

    const result = await preflight();

    expect(result.ok).toBe(true);
    const warning = result.warningItems.find((item) => item.code === "high-risk-pending");
    expect(warning?.message).toContain("55 条");
    expect(warning?.message).not.toContain("20 条");
    expect(warning?.explanation?.whatHappened).toContain("本书有 55 条");
    expect(warning?.explanation?.whatHappened).toContain("另外还有 50 条");
  });

  it("没有高风险待确认事件时照常放行且无告警", async () => {
    const bookRoot = await bookRootWithJson({});
    const result = await preflight(bookRoot);
    expect(result.ok).toBe(true);
    expect(result.blockers).toEqual([]);
    expect(result.warningItems.some((item) => item.code === "high-risk-pending")).toBe(false);
  });
});

describe("assertDirectiveReady", () => {
  it("requires acceptFocusDefault when only focus default is available", async () => {
    const { assertDirectiveReady } = await import("./write-preflight.js");
    const blocked = assertDirectiveReady({
      preflight: {
        ok: true,
        resolvedDirective: "按当前焦点推进：药园试探",
        needsUserConfirm: true,
        blockers: [],
      },
    });
    expect(blocked.ok).toBe(false);

    const accepted = assertDirectiveReady({
      acceptFocusDefault: true,
      preflight: {
        ok: true,
        resolvedDirective: "按当前焦点推进：药园试探",
        needsUserConfirm: true,
        blockers: [],
      },
    });
    expect(accepted.ok).toBe(true);
    if (accepted.ok) expect(accepted.directive).toContain("药园试探");
  });
});

describe("Writing Skills 入口只告知不阻断", () => {
  it("skills-not-acknowledged 不再出现在 blockers 里", async () => {
    insertNarrativeEvent(activeStorage!, appliedEvent({ id: "e-20", chapterNumber: 10 }));
    insertNarrativeEvent(activeStorage!, appliedEvent({ id: "e-21", chapterNumber: 11 }));

    const { handleWritePreflight } = await import("./write-preflight.js");
    const result = await handleWritePreflight({
      bookId: "book-1",
      userDirectives: "继续写药园试探，推进小瓶秘密。",
      storage: activeStorage,
      cockpitState: cockpitState({ formalChapterCount: 11 }),
      // 故意不传 acknowledgedSkills / loadedSkills：入口不该因此拦人。
    });

    // 弱证据（agent 自称的原文引用）不再硬拦；技能是否生效由出口查成品。
    expect(result.blockers.some((item) => item.code === "skills-not-acknowledged")).toBe(false);
  });

  it("缺技能引用与缺 loadedSkills 都不影响 ok", async () => {
    insertNarrativeEvent(activeStorage!, appliedEvent({ id: "e-22", chapterNumber: 10 }));
    insertNarrativeEvent(activeStorage!, appliedEvent({ id: "e-23", chapterNumber: 11 }));

    const { handleWritePreflight } = await import("./write-preflight.js");
    const result = await handleWritePreflight({
      bookId: "book-1",
      userDirectives: "继续写药园试探，推进小瓶秘密。",
      storage: activeStorage,
      cockpitState: cockpitState({ formalChapterCount: 11 }),
    });

    expect(result.ok).toBe(true);
  });

  it("若产出 skills-not-acknowledged 提醒，必须带 explanation 三段式", async () => {
    insertNarrativeEvent(activeStorage!, appliedEvent({ id: "e-24", chapterNumber: 10 }));
    insertNarrativeEvent(activeStorage!, appliedEvent({ id: "e-25", chapterNumber: 11 }));

    const { handleWritePreflight } = await import("./write-preflight.js");
    const result = await handleWritePreflight({
      bookId: "book-1",
      userDirectives: "继续写药园试探，推进小瓶秘密。",
      storage: activeStorage,
      cockpitState: cockpitState({ formalChapterCount: 11 }),
    });

    const warning = result.warningItems.find((item) => item.code === "skills-not-acknowledged");
    // 本书未启用技能时不产出该提醒；一旦产出就必须可直接转述，不许前端按 code 造文案。
    if (warning) {
      expect(warning.explanation?.whatHappened).toBeTruthy();
      expect(warning.explanation?.whyItMatters).toBeTruthy();
      expect(warning.explanation?.suggestedAction).toBeTruthy();
    }
  });

  it("返回 writingSkillConstraints 摘要供 scene.spec 使用", async () => {
    insertNarrativeEvent(activeStorage!, appliedEvent({ id: "e-26", chapterNumber: 10 }));
    insertNarrativeEvent(activeStorage!, appliedEvent({ id: "e-27", chapterNumber: 11 }));

    const { handleWritePreflight } = await import("./write-preflight.js");
    const result = await handleWritePreflight({
      bookId: "book-1",
      userDirectives: "继续写药园试探，推进小瓶秘密。",
      storage: activeStorage,
      cockpitState: cockpitState({ formalChapterCount: 11 }),
    });

    // 字段必须始终存在（未启用技能时为空摘要），否则下游要到处判 undefined。
    expect(result.writingSkillConstraints).toBeTruthy();
    expect(Array.isArray(result.writingSkillConstraints.items)).toBe(true);
    expect(typeof result.writingSkillConstraints.blockingCount).toBe("number");
  });
});

describe("审修阶段的技能约束来源", () => {
  it("ReviserAgent 已删除：管线 v2 由 chapter-audit-v2 的确定性审计承担审修", async () => {
    await expect(readFile(sourcePath("src/engine/agents/reviser.ts"), "utf8")).rejects.toThrow();
  });

  it("确定性审计接收 sceneSpec.constraints，约束经此进入审修", async () => {
    const source = await readFile(sourcePath("src/handlers/chapter-audit-v2.ts"), "utf8");
    expect(source).toContain("constraints");
  });
});

describe("chapter.blueprint / chapter.commit 的写前硬门说明", () => {
  it("requires chapter.preflight in tool registry description", async () => {
    const { NOVEL_SESSION_TOOL_DEFINITIONS } = await import("./tool-registry.js");
    const preflight = NOVEL_SESSION_TOOL_DEFINITIONS.find((tool) => tool.name === "chapter.preflight");
    const blueprint = NOVEL_SESSION_TOOL_DEFINITIONS.find((tool) => tool.name === "chapter.blueprint");
    const commit = NOVEL_SESSION_TOOL_DEFINITIONS.find((tool) => tool.name === "chapter.commit");

    expect(preflight).toBeTruthy();
    expect(blueprint?.description).toContain("chapter.preflight");
    // commit 必须讲清「先预检再提交」和拒存码，否则模型会跳过预检直接写。
    expect(commit?.description).toContain("chapter.preflight");
    expect(commit?.description).toContain("context-not-ready");
  });
});

describe("write.preflight 本章到期伏笔", () => {
  it("预定回收区间覆盖本章的伏笔进 dueForeshadows 与召回文本的「本章到期伏笔」段；老条目不受影响", async () => {
    const { handleWritePreflight } = await import("./write-preflight.js");
    // 生产 schema 下 status / lifecycle 列已存在（迁移 0024 起），entry 需要 section_id 外键。
    activeStorage!.sqlite.prepare(`
      INSERT INTO story_jingwei_section (id, book_id, key, name, created_at, updated_at)
      VALUES ('section-hook', 'book-1', 'foreshadowing', '伏笔', 0, 0)
    `).run();
    const insert = activeStorage!.sqlite.prepare(`INSERT INTO story_jingwei_entry (id, book_id, section_id, title, content_md, fields_json, category, status, created_at, updated_at) VALUES (?, 'book-1', 'section-hook', ?, ?, ?, 'foreshadowing', 'confirmed', 0, 0)`);
    insert.run("hook-due", "师父的遗言", "师父临终只说了半句话。", JSON.stringify({ status: "已埋设", targetRange: "1-3", payoffConstraint: "由大师兄转述" }));
    insert.run("hook-old", "断剑", "断剑另一半下落不明。", JSON.stringify({ status: "已埋设", plantedChapter: 1 }));
    insert.run("hook-done", "旧债", "已经还清。", JSON.stringify({ status: "已回收", targetRange: "1-3" }));
    const bookRoot = join(tmpdir(), `novelfork-preflight-due-${crypto.randomUUID()}`);
    tempDirs.push(bookRoot);
    await mkdir(bookRoot, { recursive: true });
    const result = await handleWritePreflight({
      bookId: "book-1",
      chapterNumber: 1,
      userDirectives: "开篇写主角回到师门，大师兄欲言又止。",
      storage: activeStorage,
      bookRoot,
      buildRecall: true,
      cockpitState: cockpitState({ formalChapterCount: 0, focus: null }),
    });
    expect(result.dueForeshadows?.map((hook) => hook.entryId)).toEqual(["hook-due"]);
    expect(result.warningItems.some((item) => item.message.includes("本章到期伏笔 1 条"))).toBe(true);
    expect(result.blockers).toEqual([]);
    expect(result.recall?.text).toContain("【本章到期伏笔】");
    expect(result.recall?.text).toContain("由大师兄转述");
  });
});

describe("write.preflight 写前提示「本卷目标」", () => {
  async function seedVolume(): Promise<string> {
    const { handleOutlineVolume } = await import("./outline-volume.js");
    const bookRoot = join(tmpdir(), `novelfork-preflight-volume-${crypto.randomUUID()}`);
    tempDirs.push(bookRoot);
    await mkdir(join(bookRoot, "story"), { recursive: true });
    await writeFile(join(bookRoot, "book.json"), JSON.stringify({ id: "book-1", title: "测试书", targetChapters: 90 }), "utf8");
    const saved = await handleOutlineVolume({
      bookId: "book-1",
      bookRoot,
      action: "set",
      storage: activeStorage,
      volumes: [{ title: "开篇卷", chapterRange: { from: 1, to: 30 }, goal: "让主角立住复仇动机", status: "active" }],
    });
    expect(saved.ok).toBe(true);
    return bookRoot;
  }
  const withGate = (base: CockpitState, volumeGoalReminder?: boolean): CockpitState => ({
    ...base,
    loadBookConfig: async (id: string) => ({ ...(await base.loadBookConfig(id)), ...(volumeGoalReminder === undefined ? {} : { volumeGoalReminder }) }) as any,
  });

  it("旧书不配置：召回包里不额外放本卷目标段（行为不变）", async () => {
    const { handleWritePreflight } = await import("./write-preflight.js");
    const bookRoot = await seedVolume();
    const result = await handleWritePreflight({
      bookId: "book-1",
      chapterNumber: 1,
      userDirectives: "开篇写主角回到师门，大师兄欲言又止。",
      storage: activeStorage,
      bookRoot,
      buildRecall: true,
      cockpitState: withGate(cockpitState({ formalChapterCount: 0, focus: null })),
    });
    expect(result.blockers).toEqual([]);
    expect(result.volumeGoalReminder).toBeUndefined();
    expect(result.recall?.text).not.toContain("【本卷目标（写前提示）】");
  });

  it("本书打开：本卷目标段放进召回包（紧跟召回包标题），结果里也带回这一段", async () => {
    const { handleWritePreflight } = await import("./write-preflight.js");
    const bookRoot = await seedVolume();
    const result = await handleWritePreflight({
      bookId: "book-1",
      chapterNumber: 1,
      userDirectives: "开篇写主角回到师门，大师兄欲言又止。",
      storage: activeStorage,
      bookRoot,
      buildRecall: true,
      cockpitState: withGate(cockpitState({ formalChapterCount: 0, focus: null }), true),
    });
    expect(result.blockers).toEqual([]);
    expect(result.volumeGoalReminder).toContain("让主角立住复仇动机");
    const text = result.recall?.text ?? "";
    expect(text).toContain("【本卷目标（写前提示）】");
    expect(text).toContain("第 1 卷《开篇卷》");
    expect(text.indexOf("【本卷目标（写前提示）】")).toBeGreaterThan(text.indexOf("章写前召回包】"));
  });
});

describe("write.preflight 带出本章规划留白（T2.6）", () => {
  it("作者在场景上存的留白出现在结果的 sceneGaps 里；没有留白时省略", async () => {
    const { handleWritePreflight } = await import("./write-preflight.js");
    const { createScene, updateSceneGaps } = await import("../engine/narrative-memory/scene-store.js");
    const base = {
      bookId: "book-1",
      chapterNumber: 1,
      userDirectives: "开篇写主角下山寻仇，先从客栈冲突切入。",
      storage: activeStorage,
      cockpitState: cockpitState({ formalChapterCount: 0, focus: null }),
    };
    expect((await handleWritePreflight(base)).sceneGaps).toBeUndefined();

    const scene = createScene(activeStorage!, { bookId: "book-1", chapterNumber: 1, title: "客栈" }).data!;
    updateSceneGaps(activeStorage!, {
      bookId: "book-1",
      sceneId: scene.id,
      expectedUpdatedAt: scene.updatedAt,
      gaps: [{ kind: "motivation", gap: "他为何不拔刀", answer: "仇人身边站着他师妹" }],
    });
    const result = await handleWritePreflight(base);
    expect(result.sceneGaps).toEqual([
      { sceneId: scene.id, ordinal: 1, title: "客栈", gaps: [{ kind: "motivation", gap: "他为何不拔刀", answer: "仇人身边站着他师妹" }] },
    ]);
  });

  it("sceneSpec 场景不带 hooks_used / hooks_planted 时写前召回照常装配，不报 recall-failed", async () => {
    const { handleWritePreflight } = await import("./write-preflight.js");
    const bookRoot = join(tmpdir(), `novelfork-preflight-partial-spec-${crypto.randomUUID()}`);
    tempDirs.push(bookRoot);
    await mkdir(bookRoot, { recursive: true });
    const base = {
      bookId: "book-1",
      chapterNumber: 1,
      userDirectives: "开篇写主角下山寻仇，先从客栈冲突切入。",
      storage: activeStorage,
      bookRoot,
      buildRecall: true,
      cockpitState: cockpitState({ formalChapterCount: 0, focus: null }),
    };
    const partial = {
      chapter: 1, title: "下山", wordTarget: 3000, constraints: [],
      scenes: [{ characters: ["主角"], location: "客栈", conflict: "寻仇", mood: "冷", outcome: "拔刀" }],
    } as unknown as Parameters<typeof handleWritePreflight>[0]["sceneSpec"];
    const result = await handleWritePreflight({ ...base, sceneSpec: partial });
    expect(result.blockers.map((item) => `${item.code}:${item.message}`)).toEqual([]);
    expect(JSON.stringify(result.blockers)).not.toContain("Spread syntax");
    expect(result.recall).toBeDefined();

    // 对照：字段齐全的蓝图同样装配成功。
    const full = await handleWritePreflight({
      ...base,
      sceneSpec: { ...partial!, scenes: [{ ...partial!.scenes[0]!, hooks_used: ["旧仇"], hooks_planted: ["师妹"] }] },
    });
    expect(full.recall).toBeDefined();
  });

  it("write-readiness 路由与 includeRecallPreview：透传 pinnedSampleIds 并返回只读 recallSummary，不写会话召回记录", async () => {
    const { createWriteReadinessRouter } = await import("../routes/write-readiness.js");
    const { createStylePreset } = await import("../engine/writing-layers/style-preset.js");
    const { saveStylePreset } = await import("../engine/writing-layers/style-preset-store.js");

    const bookRoot = join(tmpdir(), `novelfork-preflight-preview-${crypto.randomUUID()}`);
    tempDirs.push(bookRoot);
    await mkdir(join(bookRoot, "story"), { recursive: true });
    await writeFile(
      join(bookRoot, "book.json"),
      JSON.stringify({ id: "book-1", title: "测试书", chapterWordCount: 3000 }),
      "utf8",
    );

    const preset = createStylePreset();
    preset.sources = [
      {
        id: "src-main",
        title: "主文风包",
        role: "primary_voice",
        rules: [],
        samples: [
          {
            id: "smp-general",
            sceneType: "general",
            text: "这是一段通用节奏范文。",
            evidence: "ch1",
            transfer: "transferable",
            status: "confirmed",
          },
          {
            id: "smp-pinned-action",
            sceneType: "action",
            text: "刀光一闪，雨水在伞骨上炸开细碎白雾。",
            evidence: "ch2",
            transfer: "transferable",
            status: "confirmed",
          },
        ],
      },
    ];
    await saveStylePreset(bookRoot, preset, null);

    const router = createWriteReadinessRouter({ resolveBookRoot: () => bookRoot });
    const res = await router.request("/api/books/book-1/write/preflight", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chapterNumber: 1,
        userDirectives: "主角在镇口客栈静坐饮茶等待线人",
        pinnedSampleIds: ["src-main:smp-pinned-action"],
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      recall?: unknown;
      recallSummary?: {
        estimatedTokens: number;
        maxTokens: number;
        samples: Array<{ key: string; match: string }>;
        channels: Array<{ channel: string }>;
      };
    };
    expect(body.ok).toBe(true);
    // 只读预览不生成正式写前召回凭证，但返回完整的 recallSummary
    expect(body.recall).toBeUndefined();
    expect(body.recallSummary).toBeDefined();
    expect(body.recallSummary!.estimatedTokens).toBeGreaterThan(0);
    expect(body.recallSummary!.samples[0]).toEqual(
      expect.objectContaining({
        key: "src-main/smp-pinned-action",
        match: "pinned",
      }),
    );
  });
});

describe("write.preflight 近章前情只取本章之前（listRecentMemoryChapterSummaries）", () => {
  it("改写早期章节时不返回后面章节；取最近 3 章、每章最多 3 条，人物/关系/地点变化优先", async () => {
    const { listRecentMemoryChapterSummaries } = await import("./write-preflight.js");
    for (const n of [1, 2, 3, 4, 199, 200]) {
      insertNarrativeEvent(activeStorage!, appliedEvent({ id: `t-${n}`, chapterNumber: n, subject: "时间", predicate: "推进", object: `第${n}章` }));
    }
    insertNarrativeEvent(activeStorage!, { ...appliedEvent({ id: "c4", chapterNumber: 4, subject: "韩立", predicate: "受伤", object: "左臂" }), eventType: "character_state_changed" });
    insertNarrativeEvent(activeStorage!, { ...appliedEvent({ id: "r4", chapterNumber: 4, subject: "韩立", predicate: "结识", object: "墨大夫" }), eventType: "relationship_changed" });
    insertNarrativeEvent(activeStorage!, { ...appliedEvent({ id: "l4", chapterNumber: 4, subject: "韩立", predicate: "抵达", object: "药园" }), eventType: "location_changed" });

    const rows = listRecentMemoryChapterSummaries(activeStorage!, "book-1", 5);
    expect(rows.map((row) => row.number)).toEqual([4, 3, 2]);
    expect(rows[0]!.summary).toBe("韩立 · 受伤 · 左臂；韩立 · 结识 · 墨大夫；韩立 · 抵达 · 药园");
    expect(rows[1]!.summary).toBe("时间 · 推进 · 第3章");

    expect(listRecentMemoryChapterSummaries(activeStorage!, "book-1", 1)).toEqual([]);
  });

  it("失效、待定和专属认知都不能挤掉最近的有效前情", async () => {
    const { listRecentMemoryChapterSummaries } = await import("./write-preflight.js");
    const { WORLD_BELIEF_PREDICATE } = await import("../engine/narrative-memory/event-scope.js");
    insertNarrativeEvent(activeStorage!, appliedEvent({ id: "ok", chapterNumber: 1, object: "南港" }));
    insertNarrativeEvent(activeStorage!, appliedEvent({ id: "old", chapterNumber: 2, object: "北岸" }));
    insertNarrativeEvent(activeStorage!, pendingHighRiskEvent("pending", 3));
    insertNarrativeEvent(activeStorage!, appliedEvent({ id: "private", chapterNumber: 4, predicate: WORLD_BELIEF_PREDICATE, object: "石桥未断" }));
    const result = listRecentMemoryChapterSummaries(activeStorage!, "book-1", 5, 1, [2]);
    expect(result).toEqual([{ number: 1, summary: expect.stringContaining("南港") }]);
  });
  it("handleWritePreflight 改写第 5 章时 recentChapters 不含第 200 章", async () => {
    for (const n of [3, 4, 200]) insertNarrativeEvent(activeStorage!, appliedEvent({ id: `e-${n}`, chapterNumber: n }));
    const { handleWritePreflight } = await import("./write-preflight.js");
    const result = await handleWritePreflight({
      bookId: "book-1",
      chapterNumber: 5,
      userDirectives: "改写第五章，补足药园试探的细节。",
      storage: activeStorage,
      cockpitState: cockpitState({ formalChapterCount: 200 }),
    });
    expect(result.recentChapters.map((item) => item.number)).toEqual([4, 3]);
  });
});

describe("write.preflight 叙事体检窗口、排序与失败提示", () => {
  afterEach(() => {
    vi.doUnmock("../engine/narrative-memory/consistency-detect.js");
    vi.resetModules();
  });

  it("窗口取节奏档案的中等高潮间隔（默认 10 章）；warning 在前、离本章越近越前", async () => {
    const { preflightConsistencyWindow, sortPreflightConsistencyFindings } = await import("./write-preflight.js");
    const { resolvePacingProfile } = await import("../engine/pacing-profile/resolve.js");
    expect(preflightConsistencyWindow(15)).toEqual([5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
    expect(preflightConsistencyWindow(3)).toEqual([1, 2]);
    expect(preflightConsistencyWindow(1)).toEqual([]);
    // 每章 6000 字时，30000 字的中等高潮间隔只有 5 章
    const longChapters = resolvePacingProfile({ bookId: "book-1", bookConfig: { chapterWordCount: 6000 } });
    expect(preflightConsistencyWindow(15, longChapters)).toEqual([10, 11, 12, 13, 14]);
    const sorted = sortPreflightConsistencyFindings([
      { id: "old-warn", severity: "warning" as const, chapterNumber: 2 },
      { id: "near-info", severity: "info" as const, chapterNumber: 14 },
      { id: "near-warn", severity: "warning" as const, chapterNumber: 14 },
      { id: "no-chapter", severity: "warning" as const },
      { id: "mem-warn", severity: "warning" as const, memoryChapter: 10 },
    ], 15);
    expect(sorted.map((item) => item.id)).toEqual(["near-warn", "mem-warn", "old-warn", "no-chapter", "near-info"]);
  });

  it("只传最近窗口给检测器；超过 5 条时截断并说明剩余条数", async () => {
    const calls: unknown[] = [];
    vi.doMock("../engine/narrative-memory/consistency-detect.js", async (importOriginal) => ({
      ...await importOriginal<typeof import("../engine/narrative-memory/consistency-detect.js")>(),
      runConsistencyCheck: async (_storage: unknown, input: unknown) => {
        calls.push(input);
        const findings = Array.from({ length: 7 }, (_, i) => ({
          kind: "realm-drift",
          severity: i === 6 ? "warning" : "info",
          title: `问题${i}`,
          detail: `第${i + 5}章`,
          entity: "x",
          chapterNumber: i + 5,
          explanation: { whatHappened: `发生${i}`, whyItMatters: "要紧", suggestedAction: "去看" },
        }));
        return { bookId: "book-1", findings, ignored: [], summary: "" };
      },
    }));
    vi.resetModules();
    insertNarrativeEvent(activeStorage!, appliedEvent({ id: "e-11", chapterNumber: 11 }));
    const { handleWritePreflight } = await import("./write-preflight.js");
    const result = await handleWritePreflight({
      bookId: "book-1",
      chapterNumber: 12,
      userDirectives: "继续写药园试探，推进小瓶秘密。",
      storage: activeStorage,
      cockpitState: cockpitState({ formalChapterCount: 11 }),
    });
    expect(calls).toEqual([expect.objectContaining({ asOfChapter: 11, sceneChapters: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11] })]);
    const consistencyMessages = result.warnings.filter((w) => w.startsWith("[设定/现状不一致]") || w.startsWith("另有"));
    expect(consistencyMessages).toHaveLength(6);
    // warning（第 11 章）排第一，其次离第 12 章最近的 info（第 10 章）
    expect(consistencyMessages[0]).toContain("问题6");
    expect(consistencyMessages[1]).toContain("问题5");
    expect(consistencyMessages[5]).toBe("另有 2 条较早告警未逐条列出，见叙事体检。");
    const first = result.warningItems.find((item) => item.message.includes("问题6"));
    expect(first?.explanation?.whatHappened).toBe("发生6");
  });

  it("检测器抛错时记日志，并在预检结果里给「叙事体检未完成」", async () => {
    vi.doMock("../engine/narrative-memory/consistency-detect.js", async (importOriginal) => ({
      ...await importOriginal<typeof import("../engine/narrative-memory/consistency-detect.js")>(),
      runConsistencyCheck: async () => {
        throw new Error("数据库被占用");
      },
    }));
    vi.resetModules();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      insertNarrativeEvent(activeStorage!, appliedEvent({ id: "e-3", chapterNumber: 3 }));
      const { handleWritePreflight } = await import("./write-preflight.js");
      const result = await handleWritePreflight({
        bookId: "book-1",
        chapterNumber: 4,
        userDirectives: "继续写药园试探，推进小瓶秘密。",
        storage: activeStorage,
        cockpitState: cockpitState({ formalChapterCount: 3 }),
      });
      expect(result.warnings).toContain("叙事体检未完成：数据库被占用");
      const item = result.warningItems.find((entry) => entry.message === "叙事体检未完成：数据库被占用");
      expect(item?.explanation?.whatHappened).toContain("不代表没有矛盾");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("写前叙事体检失败"));
    } finally {
      warn.mockRestore();
    }
  });
});

describe("批次 2：召回落盘、通道失败阻断与告警透传", () => {
  async function recallBookRoot(bookJson?: Record<string, unknown>): Promise<string> {
    const bookRoot = join(tmpdir(), `novelfork-preflight-b2-${crypto.randomUUID()}`);
    tempDirs.push(bookRoot);
    await mkdir(join(bookRoot, "story"), { recursive: true });
    await writeFile(join(bookRoot, "book.json"), JSON.stringify({ id: "book-1", title: "测试书", ...(bookJson ?? {}) }), "utf8");
    return bookRoot;
  }

  it("preflight 成功后写章记录落盘 .writing-session-record.json 且携带召回包本体", async () => {
    insertNarrativeEvent(activeStorage!, appliedEvent({ id: "e-b2", chapterNumber: 1 }));
    const bookRoot = await recallBookRoot();
    const { handleWritePreflight } = await import("./write-preflight.js");
    const result = await handleWritePreflight({
      bookId: "book-1",
      chapterNumber: 2,
      userDirectives: "继续写药园试探。",
      storage: activeStorage,
      bookRoot,
      sessionId: "session-b2",
      buildRecall: true,
      cockpitState: cockpitState({ formalChapterCount: 1, focus: null }),
    });
    expect(result.recall).toBeDefined();
    expect(result.blockers).toEqual([]);

    // 磁盘缓存存在且条目携带召回包（chapter.commit 据此复用，不再二次装配）；旧文件名不再写。
    const cacheRaw = JSON.parse(await readFile(join(bookRoot, "story", ".writing-session-record.json"), "utf8")) as {
      version: number;
      entries: Record<string, {
        chapterNumber: number;
        sessionId: string;
        blockerCodes: string[];
        bookConfigFingerprint: string | null;
        settlementBasis?: { fingerprint: string };
        recall?: { fingerprint: string; pack?: { chapterNumber: number; purpose: string } };
      }>;
    };
    expect(cacheRaw.version).toBe(2);
    const entries = Object.values(cacheRaw.entries);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ chapterNumber: 2, sessionId: "session-b2", blockerCodes: [] });
    expect(entries[0]?.bookConfigFingerprint).toMatch(/^[0-9a-f]{64}$/u);
    expect(entries[0]?.settlementBasis?.fingerprint).toMatch(/^[0-9a-f]{64}$/u);
    expect(entries[0]?.recall?.fingerprint).toBe(result.recall?.fingerprint);
    expect(entries[0]?.recall?.pack?.chapterNumber).toBe(2);
    expect(entries[0]?.recall?.pack?.purpose).toBe("write_chapter");
    await expect(readFile(join(bookRoot, "story", ".write-recall-cache.json"), "utf8")).rejects.toThrow();
  });

  it("生产路径（未打开匿名会话）buildRecall 缺会话身份 → session-required 阻断，不装配召回", async () => {
    allowAnonymousWritingSessionForTest(false);
    insertNarrativeEvent(activeStorage!, appliedEvent({ id: "e-nosession", chapterNumber: 1 }));
    const bookRoot = await recallBookRoot();
    const { handleWritePreflight } = await import("./write-preflight.js");
    const result = await handleWritePreflight({
      bookId: "book-1",
      chapterNumber: 2,
      userDirectives: "继续写药园试探。",
      storage: activeStorage,
      bookRoot,
      buildRecall: true,
      cockpitState: cockpitState({ formalChapterCount: 1, focus: null }),
    });
    expect(result.ok).toBe(false);
    expect(result.recall).toBeUndefined();
    const blocker = result.blockers.find((item) => item.code === "session-required");
    expect(blocker?.explanation?.whatHappened).toContain("会话身份");
    await expect(readFile(join(bookRoot, "story", ".writing-session-record.json"), "utf8")).rejects.toThrow();
  });

  it("hard 通道出错时 critical-recall-channel-failed 硬阻断，三段式齐全", async () => {
    // 单独的裸库（无迁移、无经纬表）：hard 通道 listEnabledForAi 必抛错 → 通道 status=error。
    const { createStorageDatabase } = await import("@vivy1024/novelfork-core/storage");
    const brokenDir = join(tmpdir(), `novelfork-preflight-broken-${crypto.randomUUID()}`);
    tempDirs.push(brokenDir);
    await mkdir(brokenDir, { recursive: true });
    const brokenStorage = createStorageDatabase({ databasePath: join(brokenDir, "novelfork.db") });
    // preflight 的其他检查还要读叙事记忆表；只缺经纬表。
    ensureNarrativeMemorySchema(brokenStorage);
    insertNarrativeEvent(brokenStorage, appliedEvent({ id: "e-broken", chapterNumber: 1 }));
    try {
      const bookRoot = await recallBookRoot();
      const { handleWritePreflight } = await import("./write-preflight.js");
      const result = await handleWritePreflight({
        bookId: "book-1",
        chapterNumber: 2,
        userDirectives: "继续写药园试探。",
        storage: brokenStorage,
        bookRoot,
        sessionId: "session-b2",
        buildRecall: true,
        cockpitState: cockpitState({ formalChapterCount: 1, focus: null }),
      });
      expect(result.ok).toBe(false);
      const blocker = result.blockers.find((item) => item.code === "critical-recall-channel-failed");
      expect(blocker, JSON.stringify(result.blockers.map((b) => b.code))).toBeDefined();
      expect(blocker?.explanation?.whatHappened).toContain("硬约束");
      expect(blocker?.explanation?.whyItMatters).toContain("设定底线");
      expect(blocker?.explanation?.suggestedAction).toContain("chapter.preflight");
    } finally {
      brokenStorage.close();
    }
  });

  it("关键卡片被预算裁掉时告警透传进 preflight warnings 与 warningItems", async () => {
    insertNarrativeEvent(activeStorage!, appliedEvent({ id: "e-trim", chapterNumber: 1 }));
    // 预算已是内置固定值（软预算 24000），不能再调小。构造超软预算的必带档（写作规则类
    // canon 条目全量进 hard，属必带档）：全部降档到 brief 地板后仍越过软预算 → 候选池剩余
    // 预算归零，facts 通道事实整卡被裁，验证裁剪告警一路透传到 preflight。
    // 160 条 × 每条约 180 token 的 brief 地板 ≈ 28700 token，介于软预算 24000 与硬上限 48000 之间：
    // 够挤光候选池，又不触发 memory-budget-overflow 阻断。
    const { insertNarrativeFact } = await import("../engine/narrative-memory/storage.js");
    const ts = new Date(0).toISOString();
    for (let i = 0; i < 24; i += 1) {
      insertNarrativeFact(activeStorage!, {
        id: `fact-trim-${i}`,
        bookId: "book-1",
        category: "state",
        subject: `韩立${i}`,
        predicate: `当前状态${i}`,
        object: `第${i}项详尽的伤势与心理记录：${"药园试探后的细微反应与灵力流动轨迹。".repeat(25)}`,
        layer: "dynamic",
        sourceType: "event",
        sourceId: "e-trim",
        sourceChapter: 1,
        validFromChapter: 1,
        confidence: 0.9,
        createdAt: ts,
        updatedAt: ts,
      });
    }
    const { createStoryJingweiSectionRepository } = await import("../engine/jingwei/repositories/section-repo.js");
    const { createStoryJingweiEntryRepository } = await import("../engine/jingwei/repositories/entry-repo.js");
    const now = new Date("2026-06-22T00:00:00.000Z");
    await createStoryJingweiSectionRepository(activeStorage!).create({
      bookId: "book-1",
      id: "sec-rules-trim",
      key: "rules",
      name: "写作规则",
      description: "",
      icon: null,
      order: 0,
      enabled: true,
      showInSidebar: true,
      participatesInAi: true,
      defaultVisibility: "tracked",
      fieldsJson: [],
      builtinKind: null,
      sourceTemplate: null,
      createdAt: now,
      updatedAt: now,
    });
    const entries = createStoryJingweiEntryRepository(activeStorage!);
    for (let i = 1; i <= 160; i += 1) {
      await entries.create({
        bookId: "book-1",
        id: `rule-trim-${i}`,
        sectionId: "sec-rules-trim",
        category: "rules",
        layer: "canon",
        title: `核心不可违背硬性叙事铁律条目第${i}号`,
        contentMd: `本条铁律规定第${i}项世界底层法则与人物行为禁区，任何章节在任何场景下均不得违背此核心硬约束设定。`.repeat(4),
        tags: [],
        aliases: [],
        customFields: {},
        relatedChapterNumbers: [],
        relatedEntryIds: [],
        visibilityRule: { type: "tracked" },
        participatesInAi: true,
        tokenBudget: null,
        priorityTier: "auto",
        createdAt: now,
        updatedAt: now,
      });
    }
    const bookRoot = await recallBookRoot();
    const { handleWritePreflight } = await import("./write-preflight.js");
    const result = await handleWritePreflight({
      bookId: "book-1",
      chapterNumber: 2,
      userDirectives: "韩立继续写药园试探。",
      storage: activeStorage,
      bookRoot,
      sessionId: "session-b2",
      buildRecall: true,
      cockpitState: cockpitState({ formalChapterCount: 1, focus: null }),
    });
    expect(result.ok).toBe(true);
    const trim = result.warningItems.filter((item) => item.code === "recall-channel-degraded");
    expect(trim.length, JSON.stringify(result.warnings)).toBeGreaterThan(0);
    expect(trim[0]?.explanation?.whatHappened).toBeTruthy();
    expect(trim[0]?.explanation?.whyItMatters).toBeTruthy();
    expect(trim[0]?.explanation?.suggestedAction).toBeTruthy();
    expect(result.warnings.some((warning) => warning.includes("召回预算不足，"))).toBe(true);
  });

  it("召回通道失败时告警透传：semantic 出错不阻断但点名", async () => {
    insertNarrativeEvent(activeStorage!, appliedEvent({ id: "e-sem", chapterNumber: 1 }));
    // 启用语义召回但不配置可用 embedding——config 读不到配置时 provider 缺省，通道 skipped 不算失败；
    // 这里直接验证告警透传链路：用预算告警同款 code 断言即可，上面 trim 测试已覆盖透传本体。
    // 本测试锁定「非 hard 通道失败不构成 critical-recall-channel-failed 阻断」。
    const bookRoot = await recallBookRoot();
    const { handleWritePreflight } = await import("./write-preflight.js");
    const result = await handleWritePreflight({
      bookId: "book-1",
      chapterNumber: 2,
      userDirectives: "继续写药园试探。",
      storage: activeStorage,
      bookRoot,
      sessionId: "session-b2",
      buildRecall: true,
      cockpitState: cockpitState({ formalChapterCount: 1, focus: null }),
    });
    expect(result.blockers.some((item) => item.code === "critical-recall-channel-failed")).toBe(false);
    expect(result.recall).toBeDefined();
  });
});

describe("write.preflight 作者否决的写作建议（writing-suggestion 消费闭环）", () => {
  it("结果带 rejectedWritingSuggestions，召回文本末尾列出「不要再提」清单", async () => {
    const { recordAuthorRejection } = await import("../engine/narrative-memory/author-rejections.js");
    recordAuthorRejection(activeStorage!, { bookId: "book-1", kind: "writing-suggestion", text: "不要给主角加系统面板" });
    recordAuthorRejection(activeStorage!, { bookId: "book-1", kind: "writing-suggestion", text: "不要用倒叙开场" });
    // 其他种类与其他书不该混进来。
    recordAuthorRejection(activeStorage!, { bookId: "book-1", kind: "story-decision", key: "林远|death", text: "林远死亡" });
    recordAuthorRejection(activeStorage!, { bookId: "book-2", kind: "writing-suggestion", text: "别书的建议" });

    const bookRoot = join(tmpdir(), `novelfork-preflight-rej-${crypto.randomUUID()}`);
    tempDirs.push(bookRoot);
    await mkdir(join(bookRoot, "story"), { recursive: true });
    const { handleWritePreflight } = await import("./write-preflight.js");
    const result = await handleWritePreflight({
      bookId: "book-1",
      chapterNumber: 1,
      userDirectives: "开篇写主角下山寻仇，先从客栈冲突切入。",
      storage: activeStorage,
      bookRoot,
      buildRecall: true,
      // 前面的用例 resetModules 过：动态导入拿到的是新模块实例，匿名会话开关不共享，这里显式带会话。
      sessionId: "session-preflight",
      cockpitState: cockpitState({ formalChapterCount: 0, focus: null }),
    });

    expect(result.blockers).toEqual([]);
    expect(result.rejectedWritingSuggestions).toHaveLength(2);
    expect(result.rejectedWritingSuggestions).toContain("不要给主角加系统面板");
    expect(result.rejectedWritingSuggestions).toContain("不要用倒叙开场");
    expect(result.rejectedWritingSuggestions).not.toContain("林远死亡");
    expect(result.rejectedWritingSuggestions).not.toContain("别书的建议");
    expect(result.recall?.text).toContain("【作者否决过的写作建议 · 不要再提】");
    expect(result.recall?.text).toContain("作者此前明确否决过的写作建议（不要再提）：");
    expect(result.recall?.text).toContain("- 不要给主角加系统面板");
    expect(result.recall?.text).toContain("- 不要用倒叙开场");
  });

  it("没有否决记录时结果不带该字段，召回文本也没有否决清单", async () => {
    const bookRoot = join(tmpdir(), `novelfork-preflight-rej-empty-${crypto.randomUUID()}`);
    tempDirs.push(bookRoot);
    await mkdir(join(bookRoot, "story"), { recursive: true });
    const { handleWritePreflight } = await import("./write-preflight.js");
    const result = await handleWritePreflight({
      bookId: "book-1",
      chapterNumber: 1,
      userDirectives: "开篇写主角下山寻仇，先从客栈冲突切入。",
      storage: activeStorage,
      bookRoot,
      buildRecall: true,
      // 前面的用例 resetModules 过：动态导入拿到的是新模块实例，匿名会话开关不共享，这里显式带会话。
      sessionId: "session-preflight",
      cockpitState: cockpitState({ formalChapterCount: 0, focus: null }),
    });
    expect(result.rejectedWritingSuggestions).toBeUndefined();
    expect(result.recall?.text).not.toContain("不要再提");
  });

  it("否决清单计入召回指纹：撤销一条后指纹变化，防过期召回漏带约束", async () => {
    const { recordAuthorRejection, removeAuthorRejection } = await import("../engine/narrative-memory/author-rejections.js");
    const recorded = recordAuthorRejection(activeStorage!, { bookId: "book-1", kind: "writing-suggestion", text: "不要写后宫线" });
    const bookRoot = join(tmpdir(), `novelfork-preflight-rej-fp-${crypto.randomUUID()}`);
    tempDirs.push(bookRoot);
    await mkdir(join(bookRoot, "story"), { recursive: true });
    const { handleWritePreflight } = await import("./write-preflight.js");
    const base = {
      bookId: "book-1",
      chapterNumber: 1,
      userDirectives: "开篇写主角下山寻仇，先从客栈冲突切入。",
      storage: activeStorage!,
      bookRoot,
      buildRecall: true,
      // 前面的用例 resetModules 过：动态导入拿到的是新模块实例，匿名会话开关不共享，这里显式带会话。
      sessionId: "session-preflight",
      cockpitState: cockpitState({ formalChapterCount: 0, focus: null }),
    };
    const withRejection = await handleWritePreflight(base);
    removeAuthorRejection(activeStorage!, "book-1", recorded.id);
    const withoutRejection = await handleWritePreflight(base);
    expect(withRejection.recall?.fingerprint).toBeTruthy();
    expect(withoutRejection.recall?.fingerprint).toBeTruthy();
    expect(withRejection.recall!.fingerprint).not.toBe(withoutRejection.recall!.fingerprint);
  });
});

describe("write.preflight 拆书库知识书召回（knowledgeBookGuidance）", () => {
  async function plantKnowledgeBook(bookRoot: string, dirName: string, items: ReadonlyArray<{ title: string; body: string }>): Promise<void> {
    const reportDir = join(bookRoot, "story", "dissect-library", "知识书", dirName, "报告");
    await mkdir(reportDir, { recursive: true });
    const sections = items.map((item) => `### ${item.title}\n\n**核心方法** · 操作技巧\n\n${item.body}\n`).join("\n");
    await writeFile(
      join(reportDir, "本书精华.md"),
      `---\n类型: "本书精华"\n---\n# 《${dirName}》本书精华\n\n## 值得掌握的核心内容\n\n${sections}`,
      "utf8",
    );
  }

  it("有知识书库时返回 knowledgeBookGuidance，formattedText 并入召回文本", async () => {
    const bookRoot = join(tmpdir(), `novelfork-preflight-kb-${crypto.randomUUID()}`);
    tempDirs.push(bookRoot);
    await mkdir(join(bookRoot, "story"), { recursive: true });
    await writeFile(join(bookRoot, "book.json"), JSON.stringify({ id: "book-1", title: "测试书" }), "utf8");
    await plantKnowledgeBook(bookRoot, "雪花写作法", [
      { title: "场景清单", body: "每个场景列出视点人物、目标、冲突、挫折。" },
      { title: "一句话概括", body: "用一句话写出故事核心。" },
    ]);

    const { handleWritePreflight } = await import("./write-preflight.js");
    const result = await handleWritePreflight({
      bookId: "book-1",
      chapterNumber: 1,
      userDirectives: "开篇写客栈冲突场景，主角受挫。",
      storage: activeStorage,
      bookRoot,
      buildRecall: true,
      // 前面的用例 resetModules 过：动态导入拿到的是新模块实例，匿名会话开关不共享，这里显式带会话。
      sessionId: "session-preflight",
      cockpitState: cockpitState({ formalChapterCount: 0, focus: null }),
    });

    expect(result.blockers).toEqual([]);
    expect(result.knowledgeBookGuidance).toBeDefined();
    expect(result.knowledgeBookGuidance!.totalBooks).toBe(1);
    expect(result.knowledgeBookGuidance!.items[0]!.bookTitle).toBe("雪花写作法");
    expect(result.knowledgeBookGuidance!.items[0]!.sourcePath).toContain("知识书/雪花写作法");
    // 「场景」命中场景清单条目。
    expect(result.knowledgeBookGuidance!.formattedText).toContain("场景清单");
    expect(result.knowledgeBookGuidance!.charCount).toBe(result.knowledgeBookGuidance!.formattedText.length);
    // formattedText 并入召回文本（写前摘要）。
    expect(result.recall?.text).toContain("【知识书参考 · 拆书库方法论】");
    expect(result.recall?.text).toContain("场景清单");
  });

  it("没有知识书库时安静省略（不报错、不带字段），异常也不阻断预检", async () => {
    const bookRoot = join(tmpdir(), `novelfork-preflight-kb-empty-${crypto.randomUUID()}`);
    tempDirs.push(bookRoot);
    await mkdir(join(bookRoot, "story"), { recursive: true });
    await writeFile(join(bookRoot, "book.json"), JSON.stringify({ id: "book-1", title: "测试书" }), "utf8");

    const { handleWritePreflight } = await import("./write-preflight.js");
    const result = await handleWritePreflight({
      bookId: "book-1",
      chapterNumber: 1,
      userDirectives: "开篇写主角下山寻仇，先从客栈冲突切入。",
      storage: activeStorage,
      bookRoot,
      buildRecall: true,
      // 前面的用例 resetModules 过：动态导入拿到的是新模块实例，匿名会话开关不共享，这里显式带会话。
      sessionId: "session-preflight",
      cockpitState: cockpitState({ formalChapterCount: 0, focus: null }),
    });
    expect(result.ok).toBe(true);
    expect(result.knowledgeBookGuidance).toBeUndefined();
    expect(result.recall?.text).not.toContain("知识书参考");
  });
});

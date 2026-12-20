/**
 * 写章记录的端到端回归（2.1 / 2.6）：真实走 chapter.preflight → chapter.blueprint → chapter.commit。
 * - 两个会话写同一章：各自的蓝图写进各自的记录，提交时互不借用（旧蓝图缓存按「书 + 章」存，后写的会覆盖先写的）；
 * - 进程重启（清空内存）后，写章记录里的召回包与蓝图从每书磁盘缓存一起恢复，提交照常放行；
 * - 没有会话身份的生产调用直接拒绝。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ToolExecutionContext } from "@vivy1024/novelfork-core/plugins";
import { closeStorageDatabase, initializeStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { listScenesByChapter } from "../engine/narrative-memory/scene-store.js";
import { executeRuntimeDomainTool } from "./runtime-domain-tools.js";
import type { SceneSpec } from "./scene-spec-handler.js";
import { handleWritePreflight } from "./write-preflight.js";
import { resetWritingSessionRecordsForTest } from "./writing-session-record.js";

const bookId = "book-session-isolation";
const directive = "沈砚夜里去渡口找接应送信的人";
const prose = "沈砚将湿透的暗号按在桥栏上。桥下有人撑着小船，灯罩里露出信封的一角。\n\n船夫没有靠岸，反而抛来一卷麻绳。沈砚接住绳结，认出了父亲教他打的结。";

function blueprint(title: string, location: string): SceneSpec {
  return {
    chapter: 1,
    title,
    wordTarget: 3000,
    protagonistGoal: "找出在桥下接应送信的人",
    scenes: [{
      characters: ["沈砚", "船夫"],
      location,
      conflict: "船夫不肯靠岸，沈砚只能用绳结验明身份",
      mood: "戒备",
      outcome: "沈砚认出绳结，确认船夫与父亲有关",
      hooks_used: [],
      hooks_planted: [],
    }],
    constraints: [],
  };
}

let bookRoot: string;
let storage: StorageDatabase;

beforeEach(async () => {
  resetWritingSessionRecordsForTest();
  bookRoot = await mkdtemp(join(tmpdir(), "novelfork-session-isolation-"));
  await mkdir(join(bookRoot, "chapters", "卷01"), { recursive: true });
  storage = initializeStorageDatabase({ databasePath: join(bookRoot, "novelfork.db") });
  runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "..", "core", "src", "storage", "migrations") });
  storage.sqlite.prepare(`INSERT INTO book (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)`)
    .run(bookId, "会话隔离测试书", Date.now(), Date.now());
  await writeFile(join(bookRoot, "book.json"), JSON.stringify({ id: bookId, title: "会话隔离测试书", chapterWordCount: 3000, language: "zh" }), "utf8");
});

afterEach(async () => {
  resetWritingSessionRecordsForTest();
  closeStorageDatabase();
  await rm(bookRoot, { recursive: true, force: true });
});

function tool(sessionId: string | undefined, toolName: string, input: Record<string, unknown>) {
  const context: ToolExecutionContext = {
    projectRoot: bookRoot,
    ...(sessionId ? { sessionId } : {}),
    enabledPluginIds: [],
    resourceBindings: {},
  };
  return executeRuntimeDomainTool(toolName, input, { bookId, root: bookRoot }, context);
}

async function plan(sessionId: string, spec: SceneSpec) {
  const preflight = await handleWritePreflight({ bookId, bookRoot, sessionId, chapterNumber: 1, userDirectives: directive, buildRecall: true });
  expect(preflight.ok, JSON.stringify(preflight.blockers)).toBe(true);
  const planned = await tool(sessionId, "chapter.blueprint", { chapterNumber: 1, userDirectives: directive, sceneSpec: spec });
  expect(planned?.ok, planned?.summary).toBe(true);
  return planned;
}

/** 落盘场景的摘要带「[地点: …]」前缀（sceneFromSpec），据此判断按哪份蓝图落盘。 */
function savedSceneLocation(): string | undefined {
  const [scene] = listScenesByChapter(storage, bookId, 1);
  return scene?.summary.match(/\[地点: ([^\]]+)\]/u)?.[1];
}

describe("写章记录：会话隔离与重启恢复", () => {
  it("两个会话写同一章互不借用蓝图：A 提交用的是 A 自己的蓝图，B 后写的蓝图不覆盖 A", async () => {
    const planA = await plan("narrator-A", blueprint("渡口夜访", "渡口石桥"));
    const planB = await plan("narrator-B", blueprint("另一版构思", "城隍庙后巷"));
    expect((planA?.data as { blueprintVersion?: number }).blueprintVersion).toBe(1);
    expect((planB?.data as { blueprintVersion?: number }).blueprintVersion).toBe(1);

    const committed = await tool("narrator-A", "chapter.commit", { chapterNumber: 1, content: prose });
    expect(committed?.data, committed?.summary).toMatchObject({ saved: true, chapterNumber: 1, title: "渡口夜访" });
    // 场景按 A 的蓝图落盘，而不是后写的 B。
    expect(savedSceneLocation()).toBe("渡口石桥");
  });

  it("只预检、没提交蓝图的会话不能借用别的会话的蓝图", async () => {
    await plan("narrator-A", blueprint("渡口夜访", "渡口石桥"));
    const preflightC = await handleWritePreflight({ bookId, bookRoot, sessionId: "narrator-C", chapterNumber: 1, userDirectives: directive, buildRecall: true });
    expect(preflightC.ok).toBe(true);
    const result = await tool("narrator-C", "chapter.commit", { chapterNumber: 1, content: prose });
    expect(result).toMatchObject({ ok: false, error: "scene-spec-required" });
    expect(savedSceneLocation()).toBeUndefined();
  });

  it("进程重启后写章记录（召回包 + 蓝图）一起从磁盘恢复，提交照常放行", async () => {
    await plan("narrator-A", blueprint("渡口夜访", "渡口石桥"));
    const disk = JSON.parse(await readFile(join(bookRoot, "story", ".writing-session-record.json"), "utf8")) as {
      entries: Record<string, { sceneSpec?: { title: string }; recall?: { pack?: unknown }; blueprintVersion: number }>;
    };
    const [entry] = Object.values(disk.entries);
    expect(entry).toMatchObject({ blueprintVersion: 1, sceneSpec: { title: "渡口夜访" } });
    expect(entry?.recall?.pack).toBeDefined();

    resetWritingSessionRecordsForTest(); // 模拟 Runtime 重启：内存层清空，磁盘缓存还在。
    const committed = await tool("narrator-A", "chapter.commit", { chapterNumber: 1, content: prose });
    expect(committed?.data, committed?.summary).toMatchObject({ saved: true, chapterNumber: 1, title: "渡口夜访" });
  });

  it("没有会话身份的生产调用：蓝图与新章提交都直接拒绝", async () => {
    const planned = await tool(undefined, "chapter.blueprint", { chapterNumber: 1, userDirectives: directive, sceneSpec: blueprint("x", "y") });
    expect(planned).toMatchObject({ ok: false, error: "session-required" });
    const committed = await tool(undefined, "chapter.commit", { chapterNumber: 1, content: prose });
    expect(committed).toMatchObject({ ok: false, error: "session-required" });
  });
});

/**
 * 写章记录（writing-session-record）：键「会话 + 书 + 章」，预检结果、召回包与蓝图在同一条记录里。
 * - 两个会话写同一章互不借用蓝图（旧 validatedSceneSpecCache 只按「书 + 章」缓存，会互相覆盖）；
 * - 进程重启（清空内存）后从每书磁盘缓存恢复预检、召回包与蓝图；
 * - 损坏 / 版本不符 / 旧版 .write-recall-cache.json 一律按无记录处理；
 * - 生产调用没有会话身份直接拒绝，匿名会话只在测试显式打开后可用。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  LEGACY_WRITE_RECALL_CACHE_FILE,
  WRITING_SESSION_RECORD_FILE,
  WRITING_SESSION_RECORD_TTL_MS,
  allowAnonymousWritingSessionForTest,
  attachWritingBlueprint,
  clearWritingSessionRecord,
  hasBlueprintInAnySession,
  readWritingSessionRecord,
  recordWritingPreflight,
  requireCommitReadyRecord,
  requirePassedPreflight,
  resetWritingSessionRecordsForTest,
  resolveWritingSessionId,
  writingSessionRecordPath,
} from "./writing-session-record.js";
import type { SceneSpec } from "./scene-spec-handler.js";
import { NarrativeContextPackageSchema, type NarrativeContextPackage } from "../engine/narrative-memory/types.js";

const roots: string[] = [];

async function makeBookRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "novelfork-writing-record-"));
  roots.push(root);
  await mkdir(join(root, "story"), { recursive: true });
  return root;
}

function makePack(chapterNumber: number): NarrativeContextPackage {
  return NarrativeContextPackageSchema.parse({
    bookId: "book-1",
    chapterNumber,
    purpose: "write_chapter",
    cards: [],
    sections: {
      hard: `<hard_constraints>第${chapterNumber}章的硬约束</hard_constraints>`,
      state: "", timeline: "", hooks: "", facts: "", style: "", semantic: "",
      "character-kernel": "", "recent-summary": "", knowledge: "", "prose-evidence": "",
    },
    diagnostics: {
      totalMs: 1, totalEstimatedTokens: 10, channelStats: [], injectedTokensByChannel: {},
      droppedCardIds: [], degradedCards: [], warnings: [],
    },
  }) as NarrativeContextPackage;
}

function spec(chapter: number, title: string): SceneSpec {
  return {
    chapter,
    title,
    wordTarget: 3000,
    protagonistGoal: "主角要拿到钥匙",
    scenes: [{
      characters: ["林舟"], location: "旧宅", conflict: "门锁住了", mood: "紧张", outcome: "拿到钥匙",
      hooks_used: [], hooks_planted: [],
    }],
    constraints: [],
  } as SceneSpec;
}

function preflight(sessionId: string | undefined, chapterNumber: number, extra: Partial<Parameters<typeof recordWritingPreflight>[0]> = {}) {
  return recordWritingPreflight({
    sessionId,
    bookId: "book-1",
    chapterNumber,
    blockerCodes: [],
    resolvedDirective: "主角夜探旧宅拿到钥匙",
    needsUserConfirm: false,
    recall: { fingerprint: `fp-${chapterNumber}`, pack: makePack(chapterNumber) },
    bookConfigFingerprint: "book-fp",
    ...extra,
  });
}

beforeEach(() => {
  resetWritingSessionRecordsForTest();
  allowAnonymousWritingSessionForTest(false);
});

afterEach(async () => {
  resetWritingSessionRecordsForTest();
  allowAnonymousWritingSessionForTest(false);
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("会话身份", () => {
  it("生产调用没有会话身份直接拒绝：不记录、读写都返回 session-required", () => {
    expect(resolveWritingSessionId(undefined)).toBeNull();
    expect(resolveWritingSessionId("   ")).toBeNull();
    expect(preflight(undefined, 1)).toBeNull();
    const read = readWritingSessionRecord({ sessionId: undefined, bookId: "book-1", chapterNumber: 1 });
    expect(read).toMatchObject({ ok: false, code: "session-required" });
    const attach = attachWritingBlueprint({ sessionId: "", bookId: "book-1", chapterNumber: 1, sceneSpec: spec(1, "a") });
    expect(attach).toMatchObject({ ok: false, code: "session-required" });
  });

  it("匿名会话只在测试显式打开后可用", () => {
    allowAnonymousWritingSessionForTest(true);
    expect(preflight(undefined, 1)).not.toBeNull();
    expect(readWritingSessionRecord({ sessionId: undefined, bookId: "book-1", chapterNumber: 1 }).ok).toBe(true);
  });
});

describe("预检与蓝图同一条记录", () => {
  it("蓝图必须先有本会话本章通过的预检；被拦的预检不能挂蓝图", () => {
    expect(attachWritingBlueprint({ sessionId: "s1", bookId: "book-1", chapterNumber: 2, sceneSpec: spec(2, "a") }))
      .toMatchObject({ ok: false, code: "preflight-required" });
    preflight("s1", 2, { blockerCodes: ["empty-recent-progress"], recall: undefined });
    expect(attachWritingBlueprint({ sessionId: "s1", bookId: "book-1", chapterNumber: 2, sceneSpec: spec(2, "a") }))
      .toMatchObject({ ok: false, code: "context-not-ready" });
  });

  it("蓝图版本号在同一记录内递增，写入蓝图时续期", () => {
    preflight("s1", 3, { now: 1_000 });
    const first = attachWritingBlueprint({ sessionId: "s1", bookId: "book-1", chapterNumber: 3, sceneSpec: spec(3, "初稿"), now: 2_000 });
    const second = attachWritingBlueprint({ sessionId: "s1", bookId: "book-1", chapterNumber: 3, sceneSpec: spec(3, "修订"), now: 3_000 });
    expect(first.ok && first.record.blueprintVersion).toBe(1);
    expect(second.ok && second.record.blueprintVersion).toBe(2);
    expect(second.ok && second.record.expiresAt).toBe(3_000 + WRITING_SESSION_RECORD_TTL_MS);
    expect(second.ok && second.record.sceneSpec?.title).toBe("修订");
  });

  it("重新预检刷新召回但保留已审过的蓝图与版本号", () => {
    preflight("s1", 4);
    attachWritingBlueprint({ sessionId: "s1", bookId: "book-1", chapterNumber: 4, sceneSpec: spec(4, "保留") });
    const refreshed = preflight("s1", 4, { recall: { fingerprint: "fp-new", pack: makePack(4) } });
    expect(refreshed?.recall?.fingerprint).toBe("fp-new");
    expect(refreshed?.sceneSpec?.title).toBe("保留");
    expect(refreshed?.blueprintVersion).toBe(1);
  });

  it("两个会话写同一章互不借用蓝图", () => {
    preflight("s1", 5);
    preflight("s2", 5);
    attachWritingBlueprint({ sessionId: "s1", bookId: "book-1", chapterNumber: 5, sceneSpec: spec(5, "会话一的蓝图") });
    // s2 还没提交蓝图：不能借到 s1 的。
    expect(requireCommitReadyRecord({ sessionId: "s2", bookId: "book-1", chapterNumber: 5 }))
      .toMatchObject({ ok: false, code: "scene-spec-required" });
    attachWritingBlueprint({ sessionId: "s2", bookId: "book-1", chapterNumber: 5, sceneSpec: spec(5, "会话二的蓝图") });
    const one = requireCommitReadyRecord({ sessionId: "s1", bookId: "book-1", chapterNumber: 5 });
    const two = requireCommitReadyRecord({ sessionId: "s2", bookId: "book-1", chapterNumber: 5 });
    expect(one.ok && one.record.sceneSpec?.title).toBe("会话一的蓝图");
    expect(two.ok && two.record.sceneSpec?.title).toBe("会话二的蓝图");
  });

  it("过期即失效；提交成功后清除记录", () => {
    preflight("s1", 6, { now: 1_000, ttlMs: 10 });
    expect(readWritingSessionRecord({ sessionId: "s1", bookId: "book-1", chapterNumber: 6, now: 1_005 }).ok).toBe(true);
    expect(readWritingSessionRecord({ sessionId: "s1", bookId: "book-1", chapterNumber: 6, now: 1_011 }))
      .toMatchObject({ ok: false, code: "preflight-expired" });
    preflight("s1", 7);
    clearWritingSessionRecord({ sessionId: "s1", bookId: "book-1", chapterNumber: 7 });
    expect(readWritingSessionRecord({ sessionId: "s1", bookId: "book-1", chapterNumber: 7 }))
      .toMatchObject({ ok: false, code: "preflight-required" });
  });

  it("无会话视图只能看到「某会话已有待提交蓝图」", () => {
    preflight("s1", 8);
    expect(hasBlueprintInAnySession({ bookId: "book-1", chapterNumber: 8 })).toBe(false);
    attachWritingBlueprint({ sessionId: "s1", bookId: "book-1", chapterNumber: 8, sceneSpec: spec(8, "x") });
    expect(hasBlueprintInAnySession({ bookId: "book-1", chapterNumber: 8 })).toBe(true);
    expect(requirePassedPreflight({ sessionId: "s2", bookId: "book-1", chapterNumber: 8 })).toMatchObject({ ok: false });
  });
});

describe("磁盘缓存", () => {
  it("进程重启后从磁盘恢复预检、召回包与蓝图", async () => {
    const root = await makeBookRoot();
    preflight("s1", 9, { bookRoot: root });
    attachWritingBlueprint({ sessionId: "s1", bookId: "book-1", chapterNumber: 9, sceneSpec: spec(9, "落盘蓝图"), bookRoot: root });
    expect(writingSessionRecordPath(root)).toBe(join(root, "story", WRITING_SESSION_RECORD_FILE));
    const disk = JSON.parse(await readFile(writingSessionRecordPath(root), "utf8")) as { version: number };
    expect(disk.version).toBe(2);

    resetWritingSessionRecordsForTest();
    const restored = requireCommitReadyRecord({ sessionId: "s1", bookId: "book-1", chapterNumber: 9, bookRoot: root });
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;
    expect(restored.record.sceneSpec?.title).toBe("落盘蓝图");
    expect(restored.record.blueprintVersion).toBe(1);
    expect(restored.record.recall?.pack?.sections.hard).toContain("第9章的硬约束");
    // 别的会话同样恢复不到这份蓝图。
    resetWritingSessionRecordsForTest();
    expect(requireCommitReadyRecord({ sessionId: "s2", bookId: "book-1", chapterNumber: 9, bookRoot: root }).ok).toBe(false);
  });

  it("损坏、版本不符一律按无记录处理，不抛异常", async () => {
    const root = await makeBookRoot();
    await writeFile(writingSessionRecordPath(root), "{ not json", "utf8");
    expect(readWritingSessionRecord({ sessionId: "s1", bookId: "book-1", chapterNumber: 1, bookRoot: root }))
      .toMatchObject({ ok: false, code: "preflight-required" });
    await writeFile(writingSessionRecordPath(root), JSON.stringify({ version: 1, entries: {} }), "utf8");
    expect(readWritingSessionRecord({ sessionId: "s1", bookId: "book-1", chapterNumber: 1, bookRoot: root }).ok).toBe(false);
  });

  it("旧版 .write-recall-cache.json 不再读取，按无记录处理", async () => {
    const root = await makeBookRoot();
    const key = `s1\u0000book-1\u00001`;
    await writeFile(join(root, "story", LEGACY_WRITE_RECALL_CACHE_FILE), JSON.stringify({
      version: 1,
      entries: {
        [key]: {
          sessionId: "s1", bookId: "book-1", chapterNumber: 1, packageFingerprint: "fp",
          recordedAt: Date.now(), expiresAt: Date.now() + 60_000,
        },
      },
    }), "utf8");
    expect(readWritingSessionRecord({ sessionId: "s1", bookId: "book-1", chapterNumber: 1, bookRoot: root }))
      .toMatchObject({ ok: false, code: "preflight-required" });
  });

  it("磁盘蓝图损坏时版本归零，不能放行提交", async () => {
    const root = await makeBookRoot();
    preflight("s1", 10, { bookRoot: root });
    attachWritingBlueprint({ sessionId: "s1", bookId: "book-1", chapterNumber: 10, sceneSpec: spec(10, "x"), bookRoot: root });
    const raw = JSON.parse(await readFile(writingSessionRecordPath(root), "utf8")) as { entries: Record<string, { sceneSpec: unknown }> };
    for (const entry of Object.values(raw.entries)) entry.sceneSpec = { chapter: 99, scenes: [] };
    await writeFile(writingSessionRecordPath(root), JSON.stringify(raw), "utf8");
    resetWritingSessionRecordsForTest();
    expect(requireCommitReadyRecord({ sessionId: "s1", bookId: "book-1", chapterNumber: 10, bookRoot: root }))
      .toMatchObject({ ok: false, code: "scene-spec-required" });
  });
});

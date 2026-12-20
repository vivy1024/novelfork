import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  closeStorageDatabase,
  initializeStorageDatabase,
  runStorageMigrations,
  type StorageDatabase,
} from "@vivy1024/novelfork-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createJingweiRouter } from "../routes/jingwei.js";
import { findLedgerEntryById } from "./jingwei-ledger-store.js";
import { handleJingweiWrite } from "./jingwei-write-handler.js";
import { executeRuntimeDomainTool, type TrustedRuntimeBookBinding } from "./runtime-domain-tools.js";

const tempDirs: string[] = [];
let activeStorage: StorageDatabase | undefined;
let testDir: string;
let binding: TrustedRuntimeBookBinding;

beforeEach(async () => {
  testDir = join(tmpdir(), `novelfork-undo-cred-${crypto.randomUUID()}`);
  await mkdir(join(testDir, "chapters"), { recursive: true });
  await mkdir(join(testDir, "story"), { recursive: true });
  tempDirs.push(testDir);
  activeStorage = initializeStorageDatabase({ databasePath: join(testDir, "novelfork.db") });
  runStorageMigrations(activeStorage);
  const now = Date.now();
  activeStorage.sqlite.prepare(
    `INSERT INTO book (id, name, jingwei_mode, current_chapter, created_at, updated_at)
     VALUES (?, '测试书', 'dynamic', 1, ?, ?)`,
  ).run("book-cred-1", now, now);
  await writeFile(join(testDir, "book.json"), JSON.stringify({ id: "book-cred-1", title: "测试书" }), "utf8");

  binding = { bookId: "book-cred-1", root: testDir };
});

afterEach(async () => {
  if (activeStorage) {
    closeStorageDatabase();
    activeStorage = undefined;
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("精确撤销写前修订与版本凭据链路（jingwei.write / hooks.manage / writing.method / revert）", () => {
  it("单条 jingwei.write 更新返回 writeBeforeRevisionId 与 version；作者再改后旧卡凭据被 409 拦住且 manualExpectedVersion 可安全恢复", async () => {
    const app = createJingweiRouter({ storage: activeStorage! });

    // 1. 初建条目（v1）
    const created = await handleJingweiWrite({
      bookId: binding.bookId,
      action: "create",
      category: "characters",
      title: "苏晚",
      contentMd: "第一版：雾港守塔学徒。",
      source: "第1章",
    });
    expect(created.ok).toBe(true);
    const entryId = String(created.data?.entryId);
    expect(created.data?.version).toBe(1);
    expect(created.data?.writeBeforeRevisionId).toBeUndefined();

    // 2. AI 更新条目（v1 -> v2），返回写前快照与 version=2
    const aiUpdated = await handleJingweiWrite({
      bookId: binding.bookId,
      action: "update",
      entryId,
      category: "characters",
      title: "苏晚",
      contentMd: "第二版：AI 改写后的人物设定。",
      reason: "补充第2章人物细节",
      source: "第2章",
    });
    expect(aiUpdated.ok).toBe(true);
    expect(aiUpdated.data?.version).toBe(2);
    expect(typeof aiUpdated.data?.writeBeforeRevisionId).toBe("string");
    const aiBeforeRevId = String(aiUpdated.data?.writeBeforeRevisionId);

    // 3. 作者在设定面板手动再改（v2 -> v3）
    const putRes = await app.request(`/api/books/${binding.bookId}/jingwei/entries/${entryId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contentMd: "第三版：作者亲手精修的终稿。",
        expectedVersion: 2,
      }),
    });
    expect(putRes.status).toBe(200);
    expect(findLedgerEntryById(activeStorage!, binding.bookId, entryId)?.version).toBe(3);

    // 4. 点击旧 AI 结果卡自动撤销：携带 expectedVersion=2，被 409 拒绝，作者 v3 完好保留
    const autoRevertRes = await app.request(`/api/books/${binding.bookId}/jingwei/entries/${entryId}/revert`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        revisionId: aiBeforeRevId,
        expectedVersion: aiUpdated.data?.version,
      }),
    });
    expect(autoRevertRes.status).toBe(409);
    const afterBlocked = findLedgerEntryById(activeStorage!, binding.bookId, entryId);
    expect(afterBlocked?.version).toBe(3);
    expect(afterBlocked?.contentMd).toBe("第三版：作者亲手精修的终稿。");

    // 5. 同时传 expectedVersion 与 manualExpectedVersion 必须被 400 拒绝
    const mixedRes = await app.request(`/api/books/${binding.bookId}/jingwei/entries/${entryId}/revert`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        revisionId: aiBeforeRevId,
        expectedVersion: 3,
        manualExpectedVersion: 3,
      }),
    });
    expect(mixedRes.status).toBe(400);

    // 6. 作者打开历史对比预览当前 v3 后，显式提交 manualExpectedVersion=3 恢复到 v1 快照
    const manualRevertRes = await app.request(`/api/books/${binding.bookId}/jingwei/entries/${entryId}/revert`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        revisionId: aiBeforeRevId,
        manualExpectedVersion: 3,
      }),
    });
    expect(manualRevertRes.status).toBe(200);
    const afterManual = findLedgerEntryById(activeStorage!, binding.bookId, entryId);
    expect(afterManual?.version).toBe(4);
    expect(afterManual?.contentMd).toBe("第一版：雾港守塔学徒。");
  });

  it("批量 handleJingweiWrite entries[] 为每条更新独立返回 writeBeforeRevisionId 与 version，新建项不带写前修订", async () => {
    const first = await handleJingweiWrite({
      bookId: binding.bookId,
      action: "create",
      category: "geography",
      title: "断潮礁",
      contentMd: "初始礁石描写。",
      reason: "建书设定",
      source: "第1章",
    });
    expect(first.ok).toBe(true);
    const existingId = String(first.data?.entryId);

    const batch = await handleJingweiWrite({
      bookId: binding.bookId,
      entries: [
        {
          action: "create",
          category: "items",
          title: "铜星盘",
          contentMd: "新铸星盘。",
          reason: "新增关键道具",
          source: "第1章",
        },
        {
          action: "update",
          entryId: existingId,
          category: "geography",
          title: "断潮礁",
          contentMd: "涨潮时暗流改道。",
          reason: "补充水文细节",
          source: "第2章",
        },
      ],
    });
    expect(batch.ok).toBe(true);
    expect(batch.data?.results).toHaveLength(2);
    expect(batch.data?.results?.[0]).toMatchObject({ action: "created", title: "铜星盘", version: 1 });
    expect(batch.data?.results?.[0]?.writeBeforeRevisionId).toBeUndefined();
    expect(batch.data?.results?.[1]).toMatchObject({ action: "updated", entryId: existingId, version: 2 });
    expect(typeof batch.data?.results?.[1]?.writeBeforeRevisionId).toBe("string");
  });

  it("hooks.manage payoff、jingwei.write relate 与 writing.method set 均透传真实精确撤销凭据", async () => {
    const app = createJingweiRouter({ storage: activeStorage! });

    const planted = await executeRuntimeDomainTool(
      "hooks.manage",
      { action: "plant", description: "黑塔钟声第三响", chapterNumber: 1 },
      binding,
      {} as never,
    );
    const plantedData = planted?.data as Record<string, unknown>;
    const hookId = String(plantedData.hookId);
    expect(plantedData.bookId).toBe(binding.bookId);
    expect(plantedData.version).toBe(1);

    const paidOff = await executeRuntimeDomainTool(
      "hooks.manage",
      { action: "payoff", hookId, chapterNumber: 3 },
      binding,
      {} as never,
    );
    expect(paidOff?.ok).toBe(true);
    const payoffData = paidOff?.data as Record<string, unknown>;
    expect(payoffData).toMatchObject({
      action: "payoff",
      bookId: binding.bookId,
      hookId,
      version: 2,
    });
    expect(typeof payoffData.writeBeforeRevisionId).toBe("string");

    // 精确撤销伏笔兑现 → 状态回到 planted
    const revertRes = await app.request(`/api/books/${binding.bookId}/jingwei/entries/${hookId}/revert`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        revisionId: payoffData.writeBeforeRevisionId,
        expectedVersion: payoffData.version,
      }),
    });
    expect(revertRes.status).toBe(200);
    expect(findLedgerEntryById(activeStorage!, binding.bookId, hookId)?.fields.status).toBe("planted");

    // jingwei.write relate 第二次更新关系也产出写前快照与版本号
    await executeRuntimeDomainTool(
      "jingwei.write",
      { action: "relate", sourceName: "苏晚", targetName: "顾言", relationType: "试探", evidence: "初次交锋" },
      binding,
      {} as never,
    );
    const secondRelate = await executeRuntimeDomainTool(
      "jingwei.write",
      { action: "relate", sourceName: "苏晚", targetName: "顾言", relationType: "同盟", evidence: "联手守塔" },
      binding,
      {} as never,
    );
    const relateData = secondRelate?.data as Record<string, unknown>;
    expect(relateData).toMatchObject({
      bookId: binding.bookId,
      action: "updated",
      version: 2,
    });
    expect(typeof relateData.writeBeforeRevisionId).toBe("string");

    // writing.method 连续切换两次后返回 bookId、previousMethodId 与切换后 method.id（供前端 expectedMethodId 使用）
    await executeRuntimeDomainTool(
      "writing.method",
      { action: "set", methodId: "webnovel-qidian" },
      binding,
      {} as never,
    );
    const switchedMethod = await executeRuntimeDomainTool(
      "writing.method",
      { action: "set", methodId: "mckee-three-act" },
      binding,
      {} as never,
    );
    expect(switchedMethod?.ok).toBe(true);
    expect(switchedMethod?.data).toMatchObject({
      bookId: binding.bookId,
      action: "set",
      previousMethodId: "webnovel-qidian",
      method: { id: "mckee-three-act" },
    });
  });
});

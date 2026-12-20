import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { createBookRepository } from "../engine/jingwei/repositories/book-repo.js";
import { createStoryJingweiEntryRepository } from "../engine/jingwei/repositories/entry-repo.js";
import { insertDissectionStaging } from "../engine/jingwei/dissection-staging.js";
import { createJingweiRouter } from "./jingwei.js";
import { confirmBookCreationStep, readBookCreationState } from "../engine/book-creation/state.js";

let storage: StorageDatabase;
let tempDir: string;

beforeEach(async () => {
  tempDir = join(tmpdir(), `novelfork-jingwei-route-${crypto.randomUUID()}`);
  await mkdir(tempDir, { recursive: true });
  storage = createStorageDatabase({ databasePath: join(tempDir, "novelfork.db") });
  runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
  const now = new Date("2026-08-01T00:00:00.000Z");
  await createBookRepository(storage).create({
    id: "book-1",
    name: "路由测试",
    jingweiMode: "dynamic",
    currentChapter: 1,
    createdAt: now,
    updatedAt: now,
  });
});

afterEach(async () => {
  storage.close();
  await rm(tempDir, { recursive: true, force: true });
});

function app() {
  return createJingweiRouter({ storage, resolveBookRoot: () => tempDir });
}

async function request(path: string, init?: RequestInit): Promise<Response> {
  return app().request(`http://localhost/api/books/book-1/jingwei${path}`, init);
}

async function postEntry() {
  const response = await request("/entries", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      title: "韩立",
      contentMd: "旧正文",
      category: "characters",
      fields: { phase: "canonical" },
      customFields: { phase: "legacy" },
      priorityTier: "relevant",
    }),
  });
  expect(response.status).toBe(201);
  return (await response.json() as { entry: { id: string; fields: Record<string, unknown>; category: string } }).entry;
}

describe("作者保存经纬后记录立书五步实质改动", () => {
  const json = (path: string, method: string, body: unknown) => request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const put = (entryId: string, body: unknown) => json(`/entries/${entryId}`, "PUT", body);
  async function create(category: string, id: string, properties: Record<string, unknown> = {}) {
    const result = await json("/entries", "POST", { category, id, title: id, ...properties });
    expect(result.status).toBe(201);
    return result.json();
  }

  it("故事核保存后只标记已写下游，不把书根、状态或同内容重交当成实质修改", async () => {
    await confirmBookCreationStep(tempDir, "chapter-scenes", 42);
    await create("premise", "premise-1", { contentMd: "原故事核", fields: { genre: "悬疑", theme: "寻亲" } });
    await create("outline", "chapter-notes", { title: "第一章手稿", contentMd: "作者下游手稿" });
    const before = await readBookCreationState(tempDir);
    const unchanged = await put("premise-1", { fields: { theme: "寻亲", genre: "悬疑" }, status: "draft", priorityTier: "core", sortOrder: 42 });
    expect(unchanged.status).toBe(200);
    expect(await unchanged.json()).not.toHaveProperty("bookCreationEdit");
    expect(await readBookCreationState(tempDir)).toEqual(before);

    const forgedRoot = join(tempDir, "forged-root");
    await mkdir(forgedRoot);
    const saved = await put("premise-1", { bookRoot: forgedRoot, contentMd: "改成回乡寻亲" });
    expect(await saved.json()).toMatchObject({ bookCreationEdit: { ok: true } });
    const changed = await readBookCreationState(tempDir);
    expect(changed.steps["chapter-scenes"]).toMatchObject({ status: "confirmed", updatedAt: 42, stale: { upstreamSteps: ["story-core"] } });
    expect(changed.steps.protagonist.stale).toBeUndefined();
    expect((await (await request("/entries/chapter-notes")).json()).entry.contentMd).toBe("作者下游手稿");
    expect((await readBookCreationState(forgedRoot)).steps["story-core"].status).toBe("empty");

    const repeat = await put("premise-1", { contentMd: "改成回乡寻亲" });
    expect(await repeat.json()).not.toHaveProperty("bookCreationEdit");
    const rejected = await put("premise-1", { expectedVersion: 1, contentMd: "不能覆盖" });
    expect(rejected.status).toBe(409);
    expect(await readBookCreationState(tempDir)).toEqual(changed);
  });

  it("只认明确主角；角色定位和主角实质内容改动只影响主角下游", async () => {
    await confirmBookCreationStep(tempDir, "story-core", 10);
    await confirmBookCreationStep(tempDir, "relationship-web", 20);
    expect(await create("characters", "char-1", { fields: { roleType: "主角的同事" }, contentMd: "原目标" })).not.toHaveProperty("bookCreationEdit");
    expect(await (await put("char-1", { contentMd: "新目标" })).json()).not.toHaveProperty("bookCreationEdit");
    expect(await (await put("char-1", { fieldsPatch: { roleType: "主角" } })).json()).toMatchObject({ bookCreationEdit: { ok: true } });
    expect(await (await put("char-1", { fieldsPatch: { goal: "隐藏真实身份" } })).json()).toMatchObject({ bookCreationEdit: { ok: true } });
    const { steps } = await readBookCreationState(tempDir);
    expect(steps["story-core"]).toEqual({ status: "confirmed", updatedAt: 10 });
    expect(steps["relationship-web"].stale?.upstreamSteps).toEqual(["protagonist"]);
  });

  it("人物关系新增/最后一个相同关系删除才标脏；重复提交和其他条目关系不标脏", async () => {
    await confirmBookCreationStep(tempDir, "chapter-scenes", 42);
    await create("characters", "a");
    await create("characters", "b");
    await create("locations", "place");
    const createRel = (targetEntryId: string) => json("/relations", "POST", { sourceEntryId: "a", targetEntryId, relationType: "师徒" });
    const added = await (await createRel("b")).json();
    expect(added.bookCreationEdit).toEqual({ ok: true });
    const before = await readBookCreationState(tempDir);
    expect(before.steps["chapter-scenes"].stale?.upstreamSteps).toEqual(["relationship-web"]);
    const again = await (await createRel("b")).json();
    expect(again.relation.id).toBe(added.relation.id);
    expect(again).not.toHaveProperty("bookCreationEdit");
    expect(await (await createRel("place")).json()).not.toHaveProperty("bookCreationEdit");
    expect(await readBookCreationState(tempDir)).toEqual(before);
    const path = `/relations/${added.relation.id}`;
    expect(await (await request(path, { method: "DELETE" })).json()).toMatchObject({ ok: true, bookCreationEdit: { ok: true } });
    expect((await request(path, { method: "DELETE" })).status).toBe(404);
  });

  it("普通经纬编辑也只按实际生效的权威卷纲结构及节拍标脏", async () => {
    await confirmBookCreationStep(tempDir, "chapter-scenes", 42);
    const volumes = [{ title: "第一卷", chapterRange: { from: 1, to: 30 }, goal: "查清身世" }];
    expect(await create("outline", "canonical", { title: "卷纲", fields: { volumes } })).toMatchObject({ bookCreationEdit: { ok: true } });
    const before = await readBookCreationState(tempDir);
    expect(await create("outline", "shadow", { title: "卷纲", status: "draft", fields: { volumes } })).not.toHaveProperty("bookCreationEdit");
    expect(await (await put("shadow", { fieldsPatch: { volumes: [{ ...volumes[0], goal: "非权威稿" }] } })).json()).not.toHaveProperty("bookCreationEdit");
    expect(await (await put("canonical", { contentMd: "仅更改导出的说明", fieldsPatch: { volumes: [{ ...volumes[0], status: "active" }] } })).json()).not.toHaveProperty("bookCreationEdit");
    expect(await readBookCreationState(tempDir)).toEqual(before);
    expect(await (await put("canonical", { fieldsPatch: { volumes: [{ ...volumes[0], goal: "救同伴" }] } })).json()).toMatchObject({ bookCreationEdit: { ok: true } });
    expect((await readBookCreationState(tempDir)).steps["chapter-scenes"].stale?.upstreamSteps).toEqual(["volume-beats"]);
  });

  it("五步提醒失败仍报告内容已保存，保留损坏书籍配置并记录警告", async () => {
    const broken = join(tempDir, "book.json");
    await writeFile(broken, "坏配置", "utf8");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const saved = await create("premise", "saved", { contentMd: "内容确实写入" });
      expect(saved).toMatchObject({ entry: { id: "saved" }, bookCreationEdit: { ok: false, explanation: expect.stringContaining("内容已保存") } });
      expect((await (await request("/entries/saved")).json()).entry.contentMd).toBe("内容确实写入");
      expect(await readFile(broken, "utf8")).toBe("坏配置");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("更新五步提醒失败"), expect.objectContaining({ bookId: "book-1", steps: ["story-core"] }));
    } finally {
      warn.mockRestore();
    }
  });
});

describe("Jingwei bulk 请求校验", () => {
  const bulk = (body: unknown, book = "book-1") =>
    app().request(`http://localhost/api/books/${book}/jingwei/bulk`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  it("坏 JSON、entryIds 非字符串数组、超过条数上限都返回 400，不 500", async () => {
    expect((await bulk("{oops")).status).toBe(400);
    expect((await bulk({ action: "delete", entryIds: "e-1" })).status).toBe(400);
    expect((await bulk({ action: "delete", entryIds: [1, 2] })).status).toBe(400);
    expect((await bulk({ action: "delete", entryIds: [] })).status).toBe(400);
    const tooMany = Array.from({ length: 501 }, (_, index) => `e-${index}`);
    expect((await bulk({ action: "delete", entryIds: tooMany })).status).toBe(400);
  });

  it("书不存在时返回 404，与同文件其他路由一致", async () => {
    expect((await bulk({ action: "delete", entryIds: ["e-1"] }, "book-missing")).status).toBe(404);
  });

  it("合法请求照常执行，重复 id 只算一次", async () => {
    const entry = await postEntry();
    const response = await bulk({ action: "set-status", target: "confirmed", entryIds: [entry.id, entry.id] });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { affected: number }).affected).toBe(1);
  });
});

describe("Jingwei canonical entry routes", () => {
  it("accepts category-only creation and gives fields precedence over legacy customFields", async () => {
    const entry = await postEntry();

    expect(entry.category).toBe("characters");
    expect(entry.fields).toEqual({ phase: "canonical" });
    const row = storage.sqlite.prepare<{ fields_json: string; custom_fields_json: string; category: string }>(`
      SELECT fields_json, custom_fields_json, category FROM story_jingwei_entry WHERE id = ?
    `).get(entry.id)!;
    expect(JSON.parse(row.fields_json)).toEqual({ phase: "canonical" });
    expect(JSON.parse(row.custom_fields_json)).toEqual({ phase: "canonical" });
    expect(row.category).toBe("characters");
  });

  it("写入后再改稿，旧卡或拼接凭据均拒绝；并发撤销只成功一次", async () => {
    const { id } = await postEntry();
    const repo = createStoryJingweiEntryRepository(storage);
    const ai = await repo.update("book-1", id, { source: "agent-write", contentMd: "机器稿" });
    const revisions = await repo.listRevisions("book-1", id);
    const revisionId = revisions[0]!.id;
    const author = await repo.update("book-1", id, { contentMd: "作者定稿" });
    const undo = (revisionId: string, expectedVersion: number) => request(`/entries/${id}/revert`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ revisionId, expectedVersion }),
    });
    expect((await undo(revisionId, ai!.version)).status).toBe(409);
    expect(ai!.writeBeforeRevisionId).toBe(revisionId);
    expect((await undo(revisionId, author!.version)).status).toBe(409);
    const manual = (manualExpectedVersion: number) => request(`/entries/${id}/revert`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ revisionId, manualExpectedVersion }),
    });
    expect((await manual(ai!.version)).status).toBe(409);
    expect(await repo.getById("book-1", id)).toMatchObject({ contentMd: "作者定稿", version: author!.version });
    expect(await repo.listRevisions("book-1", id)).toHaveLength(2);
    const next = await repo.update("book-1", id, { source: "agent-write", contentMd: "再改一次" });
    const revert = () => undo(next!.writeBeforeRevisionId!, next!.version);
    const responses = await Promise.all([revert(), revert()]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
    expect((await repo.getById("book-1", id))?.contentMd).toBe("作者定稿");
    expect(await repo.listRevisions("book-1", id)).toHaveLength(4);
  });
  it("returns final persisted data and exposes only jingwei_revision history", async () => {
    const created = await postEntry();
    const response = await request(`/entries/${created.id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        contentMd: "新正文",
        category: "relationships",
        fields: { phase: "changed" },
        customFields: { phase: "ignored" },
        priorityTier: "core",
      }),
    });

    expect(response.status).toBe(200);
    const payload = await response.json() as { entry: { contentMd: string; category: string; fields: Record<string, unknown>; priorityTier: string; version: number } };
    expect(payload.entry).toMatchObject({
      contentMd: "新正文",
      category: "relationships",
      fields: { phase: "changed" },
      priorityTier: "core",
      version: 2,
    });

    const historyResponse = await request(`/entries/${created.id}/revisions`);
    const history = await historyResponse.json() as { revisions: Array<{ id: string; content_md: string; snapshot?: { fields?: Record<string, unknown> } }> };
    expect(history.revisions).toHaveLength(1);
    expect(history.revisions[0]).toMatchObject({ content_md: "旧正文", snapshot: { fields: { phase: "canonical" } } });

    storage.sqlite.prepare(`UPDATE story_jingwei_entry SET revision_history = ? WHERE id = ?`).run(
      JSON.stringify([{ timestamp: "legacy", source: "user", changedFields: ["title"] }]),
      created.id,
    );
    const stillCanonical = await (await request(`/entries/${created.id}/revisions`)).json() as { revisions: unknown[] };
    expect(stillCanonical.revisions).toHaveLength(1);
  });
});

describe("Jingwei dissection staging 清单（T4.2）", () => {
  it("列待审草案：类型过滤、total 全量计数、limit 截断", async () => {
    const now = new Date("2026-08-02T00:00:00.000Z");
    const seeds = [
      { kind: "character" as const, category: "characters", title: "李安平" },
      { kind: "character" as const, category: "characters", title: "陈默" },
      { kind: "location" as const, category: "locations", title: "中都" },
    ];
    for (const [index, seed] of seeds.entries()) {
      insertDissectionStaging(storage, {
        bookId: "book-1",
        kind: seed.kind,
        category: seed.category,
        proposedTitle: seed.title,
        sourceRefs: [{ chapterNumber: index + 1, excerpt: `证据 ${seed.title}` }],
        classificationReason: "拆书抽出",
        contentMd: "",
        now: () => now,
      });
    }

    const allResponse = await request("/staging");
    expect(allResponse.status).toBe(200);
    const allBody = await allResponse.json() as { ok: boolean; count: number; total: number; items: Array<{ kind: string; title: string; reason: string; sourceRefs: Array<{ chapterNumber: number }> }> };
    expect(allBody.ok).toBe(true);
    expect(allBody.count).toBe(3);
    expect(allBody.total).toBe(3);
    expect(allBody.items[0]).toMatchObject({ kind: "character", title: "李安平" });
    expect(allBody.items[0]!.sourceRefs[0]!.chapterNumber).toBe(1);

    const characterResponse = await request("/staging?kind=character");
    const characterBody = await characterResponse.json() as { total: number; items: unknown[] };
    expect(characterBody.total).toBe(2);

    const limitResponse = await request("/staging?limit=2");
    const limitBody = await limitResponse.json() as { count: number; total: number };
    expect(limitBody).toMatchObject({ count: 2, total: 3 });
  });

  it("空暂存区返回空清单（200，不是 404）", async () => {
    const response = await request("/staging");
    expect(response.status).toBe(200);
    const body = await response.json() as { items: unknown[]; total: number };
    expect(body).toMatchObject({ items: [], total: 0 });
  });
});

describe("Jingwei markdown import", () => {
  it("按 category 创建 section 并写入真实 sectionId", async () => {
    const response = await request("/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        entries: [{ title: "角色设定", contentMd: "这是用于导入测试的角色设定正文。", category: "characters" }],
      }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, imported: 1 });
    const row = storage.sqlite.prepare<{ section_id: string; section_key: string }>(`
      SELECT e.section_id, s.key AS section_key
      FROM story_jingwei_entry e
      JOIN story_jingwei_section s ON s.id = e.section_id
      WHERE e.book_id = ? AND e.title = ?
    `).get("book-1", "角色设定");

    expect(row?.section_id).toBeTruthy();
    expect(row?.section_id).not.toBe("");
    expect(row?.section_key).toBe("characters");
  });

  it("已有同 category section 时复用而不是重复创建", async () => {
    const existing = await postEntry();
    const before = storage.sqlite.prepare<{ section_id: string }>(`
      SELECT section_id FROM story_jingwei_entry WHERE id = ?
    `).get(existing.id)!;

    const response = await request("/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        entries: [{ title: "追加角色", contentMd: "追加导入的角色设定正文。", category: "characters" }],
      }),
    });

    expect(response.status).toBe(200);
    const imported = storage.sqlite.prepare<{ section_id: string }>(`
      SELECT section_id FROM story_jingwei_entry WHERE book_id = ? AND title = ?
    `).get("book-1", "追加角色");
    const sectionCount = storage.sqlite.prepare<{ count: number }>(`
      SELECT COUNT(*) AS count FROM story_jingwei_section WHERE book_id = ? AND key = ?
    `).get("book-1", "characters");

    expect(imported?.section_id).toBe(before.section_id);
    expect(sectionCount?.count).toBe(1);
  });
});

describe("Jingwei mutation routes", () => {
  it("records revisions for move and bulk mutations instead of bypassing the repository", async () => {
    const created = await postEntry();
    // T-12 起父条目必须是本书真实存在的条目（此前这里用的是不存在的 "parent-1"）。
    const parentResponse = await request("/entries", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "parent-1", title: "宗门", category: "characters" }),
    });
    expect(parentResponse.status).toBe(201);
    const moveResponse = await request(`/entries/${created.id}/move`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ parentId: "parent-1" }),
    });
    expect(moveResponse.status).toBe(200);
    expect((await moveResponse.json() as { entry: { parentId: string } }).entry.parentId).toBe("parent-1");

    const bulkResponse = await request("/bulk", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "set-status", entryIds: [created.id], target: "needs-review" }),
    });
    expect(await bulkResponse.json()).toMatchObject({ ok: true, affected: 1 });

    const history = await (await request(`/entries/${created.id}/revisions`)).json() as { revisions: unknown[] };
    expect(history.revisions).toHaveLength(2);
  });

  it("对拆书暂存候选执行 promote/reject", async () => {
    const staging = insertDissectionStaging(storage, {
      bookId: "book-1",
      kind: "rules",
      category: "rules",
      proposedTitle: "平台禁止内容",
      sourceRefs: [{ chapterNumber: 1, excerpt: "不得描写邪教仪式" }],
      classificationReason: "平台硬规则候选",
      contentMd: "不得描写邪教仪式细节。",
      fields: { source: "book.dissect" },
    });

    const promoteResponse = await request(`/staging/${staging.id}/decision`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stagingDecision: "promote" }),
    });
    expect(promoteResponse.status).toBe(200);
    expect(await promoteResponse.json()).toMatchObject({
      ok: true,
      data: { action: "created", bookId: "book-1", category: "rules", title: "平台禁止内容" },
    });

    const promotion = storage.sqlite.prepare(`
      SELECT title, category, participates_in_ai FROM story_jingwei_entry
      WHERE book_id = ? AND title = ?
    `).get("book-1", "平台禁止内容") as { title: string; category: string; participates_in_ai: number } | undefined;
    expect(promotion?.category).toBe("rules");
    expect(promotion?.participates_in_ai).toBe(1);

    const alreadyProcessed = storage.sqlite.prepare(`SELECT status FROM dissection_staging WHERE id = ?`).get(staging.id) as { status: string } | undefined;
    expect(alreadyProcessed?.status).toBe("accepted");

    const rejectCandidate = insertDissectionStaging(storage, {
      bookId: "book-1",
      kind: "foreshadowing",
      category: "foreshadowing",
      proposedTitle: "废案伏笔",
      sourceRefs: [{ chapterNumber: 2, excerpt: "旧伤来历" }],
      classificationReason: "废弃候选",
      contentMd: "旧伤来历已作废。",
      fields: { source: "book.dissect" },
    });
    const rejectResponse = await request(`/staging/${rejectCandidate.id}/decision`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stagingDecision: "reject" }),
    });
    expect(rejectResponse.status).toBe(200);
    const rejected = storage.sqlite.prepare(`SELECT status FROM dissection_staging WHERE id = ?`).get(rejectCandidate.id) as { status: string } | undefined;
    expect(rejected?.status).toBe("rejected");

    const repeatResponse = await request(`/staging/${rejectCandidate.id}/decision`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stagingDecision: "promote" }),
    });
    expect(repeatResponse.status).toBe(409);
  });

  it("拒绝包含宿主字段的 staging 决策", async () => {
    const staging = insertDissectionStaging(storage, {
      bookId: "book-1",
      kind: "rules",
      category: "rules",
      proposedTitle: "宿主守卫",
      sourceRefs: [{ chapterNumber: 1, excerpt: "证据" }],
      classificationReason: "守卫",
      contentMd: "守卫",
      fields: {},
    });

    const response = await request(`/staging/${staging.id}/decision`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stagingDecision: "promote", bookId: "other-book" }),
    });
    expect(response.status).toBe(400);
    const body = await response.json() as { error: { code: string } };
    expect(body.error.code).toBe("FORGED_HOST_FIELD");
  });

  it("reverts the complete snapshot and returns the restored entry", async () => {
    const created = await postEntry();
    await request(`/entries/${created.id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ contentMd: "新正文", category: "relationships", fields: { phase: "changed" }, priorityTier: "core" }),
    });
    const history = await (await request(`/entries/${created.id}/revisions`)).json() as { revisions: Array<{ id: string }> };

    const response = await request(`/entries/${created.id}/revert`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revisionId: history.revisions[0]!.id }),
    });

    expect(response.status).toBe(200);
    const payload = await response.json() as { entry: Record<string, unknown> };
    expect(payload.entry).toMatchObject({
      contentMd: "旧正文",
      category: "characters",
      fields: { phase: "canonical" },
      priorityTier: "relevant",
      version: 3,
    });
  });

  it("PUT fieldsPatch 只增量合并 status，保留 name/description/章节字段（伏笔拖拽场景）", async () => {
    const created = await postEntry();
    // 模拟有完整伏笔字段的条目
    await request(`/entries/${created.id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        fields: {
          name: "血仇伏笔",
          description: "墨大夫夺舍之恨",
          plantedChapter: 3,
          targetChapter: 40,
          status: "已埋设",
        },
      }),
    });

    const dragResponse = await request(`/entries/${created.id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fieldsPatch: { status: "已回收" } }),
    });
    expect(dragResponse.status).toBe(200);
    // PUT 响应即最终落库数据（条目没有单独的 GET 详情接口）
    const detail = await dragResponse.json() as {
      entry: { fields: Record<string, unknown>; customFields: Record<string, unknown> };
    };
    expect(detail.entry.fields).toEqual({
      name: "血仇伏笔",
      description: "墨大夫夺舍之恨",
      plantedChapter: 3,
      targetChapter: 40,
      status: "已回收",
    });
    expect(detail.entry.customFields).toEqual(detail.entry.fields);
  });

  it("PUT 仅传 customFields 局部对象时同样合并不替换（旧客户端形状兜底）", async () => {
    const created = await postEntry();

    const response = await request(`/entries/${created.id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ customFields: { status: "已回收" } }),
    });
    expect(response.status).toBe(200);
    const detail = await response.json() as {
      entry: { fields: Record<string, unknown> };
    };
    expect(detail.entry.fields).toEqual({ phase: "canonical", status: "已回收" });
  });

  describe("P0.5 import deduplication and merge suggestions", () => {
    let bookId: string;
    beforeEach(async () => {
      bookId = "book-merge-test";
    });

    it("GET /api/books/:bookId/jingwei/merge-suggestions returns suggestions without writing to DB", async () => {
      const res = await request(`/merge-suggestions`);
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.ok).toBe(true);
      expect(Array.isArray(data.groups)).toBe(true);
    });

    it("import preserves entryKey and sourceRefs", async () => {
      const res = await request(`/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          entries: [{
            title: "Test Entry",
            contentMd: "Content",
            category: "characters",
            entryKey: "custom:test",
            sourceRefs: [{ chapterNumber: 0, excerpt: "content", path: "test.md", fileName: "test.md" }],
          }]
        })
      });
      expect(res.status).toBe(200);
      const data = await res.json() as { ok: boolean; imported: number };
      expect(data).toMatchObject({ ok: true, imported: 1 });
      const row = storage.sqlite.prepare<{ entry_key: string; source_refs_json: string }>(`
        SELECT entry_key, source_refs_json FROM story_jingwei_entry WHERE book_id = ? AND title = ?
      `).get("book-1", "Test Entry");
      expect(row?.entry_key).toBe("custom:test");
      expect(JSON.parse(row?.source_refs_json ?? "[]")).toEqual([
        { chapterNumber: 0, excerpt: "content", path: "test.md", fileName: "test.md" },
      ]);
    });
  });

});

describe("Jingwei cross-book reference ownership (T-12)", () => {
  const NOW = new Date("2026-08-01T00:00:00.000Z");
  let crossBookDir: string;
  let store: StorageDatabase;

  beforeEach(async () => {
    crossBookDir = join(tmpdir(), `novelfork-jingwei-t12-${crypto.randomUUID()}`);
    await mkdir(crossBookDir, { recursive: true });
    store = createStorageDatabase({ databasePath: join(crossBookDir, "novelfork.db") });
    runStorageMigrations(store, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
    await seedTwoBooks(store);
  });

  afterEach(async () => {
    store.close();
    await rm(crossBookDir, { recursive: true, force: true });
  });

  function crossBookApp() {
    return createJingweiRouter({ storage: store, resolveBookRoot: () => crossBookDir });
  }

  function postJson(path: string, body: unknown): Promise<Response> {
    return crossBookApp().request(`http://localhost/api/books/book-a/jingwei${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  async function seedTwoBooks(db: StorageDatabase): Promise<void> {
    for (const id of ["book-a", "book-b"]) {
      await createBookRepository(db).create({ id, name: id, jingweiMode: "dynamic", currentChapter: 1, createdAt: NOW, updatedAt: NOW });
    }
    db.sqlite.prepare(`INSERT INTO story_jingwei_section (id, book_id, key, name, description, "order", enabled, show_in_sidebar, participates_in_ai, default_visibility, fields_json, builtin_kind, source_template, created_at, updated_at)
      VALUES ('sec-a', 'book-a', 'characters', '角色', '', 0, 1, 1, 1, 'tracked', '[]', 'characters', 'manual', ?, ?)`).run(NOW.getTime(), NOW.getTime());
    db.sqlite.prepare(`INSERT INTO story_jingwei_section (id, book_id, key, name, description, "order", enabled, show_in_sidebar, participates_in_ai, default_visibility, fields_json, builtin_kind, source_template, created_at, updated_at)
      VALUES ('sec-b', 'book-b', 'characters', '角色', '', 0, 1, 1, 1, 'tracked', '[]', 'characters', 'manual', ?, ?)`).run(NOW.getTime(), NOW.getTime());
    insertEntry(db, "entry-a", "book-a", "sec-a", "本书角色");
    insertEntry(db, "entry-a2", "book-a", "sec-a", "本书角色乙");
    insertEntry(db, "entry-secret", "book-b", "sec-b", "机密角色甲");
  }

  function insertEntry(db: StorageDatabase, id: string, bookId: string, sectionId: string, title: string): void {
    db.sqlite.prepare(`INSERT INTO story_jingwei_entry (id, book_id, section_id, title, content_md, tags_json, aliases_json, custom_fields_json, related_chapter_numbers_json, related_entry_ids_json, visibility_rule_json, participates_in_ai, created_at, updated_at, category, fields_json, layer, status)
      VALUES (?, ?, ?, ?, '', '[]', '[]', '{}', '[]', '[]', '{"type":"tracked"}', 1, ?, ?, 'characters', '{}', 'dynamic', 'confirmed')`).run(id, bookId, sectionId, title, NOW.getTime(), NOW.getTime());
  }

  function sendJson(method: "POST" | "PUT" | "PATCH", path: string, body: unknown): Promise<Response> {
    return crossBookApp().request(`http://localhost/api/books/book-a/jingwei${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  /** 拦截必须带三段式 explanation，且不得回显另一本书的内容。 */
  async function expectExplainedRejection(response: Response, status: number, code: string): Promise<void> {
    const text = await response.text();
    expect(response.status, text).toBe(status);
    const body = JSON.parse(text) as { error: { code: string; message: string }; explanation?: Record<string, unknown> };
    expect(body.error.code).toBe(code);
    expect(body.explanation).toEqual({
      whatHappened: expect.stringMatching(/\S/),
      whyItMatters: expect.stringMatching(/\S/),
      suggestedAction: expect.stringMatching(/\S/),
    });
    expect(text).not.toContain("机密角色甲");
  }

  function entryRow(id: string): { section_id: string; parent_id: string | null; related_entry_ids_json: string } | undefined {
    return store.sqlite.prepare<{ section_id: string; parent_id: string | null; related_entry_ids_json: string }>(
      `SELECT section_id, parent_id, related_entry_ids_json FROM story_jingwei_entry WHERE id = ?`,
    ).get(id);
  }

  it("does not reveal another book's entry title through the dependency query (T-12)", async () => {
    // 修复前已落库的跨书依赖（建依赖端点现已拒绝），这里直接写入以模拟历史数据。
    store.sqlite.prepare(`INSERT INTO jingwei_dependency (id, source_entry_id, target_entry_id, book_id, relation_type, created_at) VALUES ('dep-x', 'entry-a', 'entry-secret', 'book-a', 'references', ?)`).run(NOW.getTime());

    const response = await crossBookApp().request("http://localhost/api/books/book-a/jingwei/entries/entry-a/dependencies");

    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain("机密角色甲");
  });

  it("does not reveal another book's entry title through the reverse dependency query (T-12)", async () => {
    store.sqlite.prepare(`INSERT INTO jingwei_dependency (id, source_entry_id, target_entry_id, book_id, relation_type, created_at) VALUES ('dep-y', 'entry-secret', 'entry-a', 'book-a', 'references', ?)`).run(NOW.getTime());

    const response = await crossBookApp().request("http://localhost/api/books/book-a/jingwei/entries/entry-a/dependencies");

    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain("机密角色甲");
  });

  it("lists same-book dependencies with their titles in both directions (T-12 control)", async () => {
    store.sqlite.prepare(`INSERT INTO jingwei_dependency (id, source_entry_id, target_entry_id, book_id, relation_type, created_at) VALUES ('dep-ok', 'entry-a', 'entry-a2', 'book-a', 'references', ?)`).run(NOW.getTime());

    const forward = await crossBookApp().request("http://localhost/api/books/book-a/jingwei/entries/entry-a/dependencies");
    const reverse = await crossBookApp().request("http://localhost/api/books/book-a/jingwei/entries/entry-a2/dependencies");

    expect(forward.status).toBe(200);
    expect(reverse.status).toBe(200);
    expect(await forward.json()).toMatchObject({ dependsOn: [{ targetEntryId: "entry-a2", title: "本书角色乙" }] });
    expect(await reverse.json()).toMatchObject({ dependedBy: [{ sourceEntryId: "entry-a", title: "本书角色" }] });
  });

  it("allows a dependency between two entries of the same book (T-12 control)", async () => {
    const response = await postJson("/dependencies", { sourceEntryId: "entry-a", targetEntryId: "entry-a2", relationType: "references" });
    const rows = store.sqlite.prepare<{ count: number }>(`SELECT COUNT(*) AS count FROM jingwei_dependency WHERE source_entry_id = 'entry-a' AND target_entry_id = 'entry-a2'`).get()!;

    expect(response.status).toBe(200);
    expect(rows.count).toBe(1);
  });

  it("rejects a dependency whose target belongs to another book (T-12)", async () => {
    const response = await postJson("/dependencies", { sourceEntryId: "entry-a", targetEntryId: "entry-secret", relationType: "references" });
    const rows = store.sqlite.prepare<{ count: number }>(`SELECT COUNT(*) AS count FROM jingwei_dependency WHERE target_entry_id = 'entry-secret'`).get()!;

    await expectExplainedRejection(response, 404, "JINGWEI_ENTRY_NOT_FOUND");
    expect(rows.count).toBe(0);
  });

  it("rejects a dependency whose source belongs to another book (T-12)", async () => {
    const response = await postJson("/dependencies", { sourceEntryId: "entry-secret", targetEntryId: "entry-a", relationType: "references" });
    const rows = store.sqlite.prepare<{ count: number }>(`SELECT COUNT(*) AS count FROM jingwei_dependency WHERE source_entry_id = 'entry-secret'`).get()!;

    await expectExplainedRejection(response, 404, "JINGWEI_ENTRY_NOT_FOUND");
    expect(rows.count).toBe(0);
  });

  it("allows a relation between two entries of the same book (T-12 control)", async () => {
    const response = await postJson("/relations", { sourceEntryId: "entry-a", targetEntryId: "entry-a2", relationType: "knows" });
    const rows = store.sqlite.prepare<{ count: number }>(`SELECT COUNT(*) AS count FROM jingwei_relations WHERE source_entry_id = 'entry-a' AND target_entry_id = 'entry-a2'`).get()!;

    expect(response.status).toBe(201);
    expect(rows.count).toBe(1);
  });

  it("rejects a relation whose target belongs to another book (T-12)", async () => {
    const response = await postJson("/relations", { sourceEntryId: "entry-a", targetEntryId: "entry-secret", relationType: "knows" });
    const rows = store.sqlite.prepare<{ count: number }>(`SELECT COUNT(*) AS count FROM jingwei_relations WHERE target_entry_id = 'entry-secret'`).get()!;

    await expectExplainedRejection(response, 404, "JINGWEI_ENTRY_NOT_FOUND");
    expect(rows.count).toBe(0);
  });

  it("rejects a progression on another book's entry addressed through this book's path (T-12)", async () => {
    const response = await postJson("/entries/entry-secret/progressions", { fieldKey: "realm", newValue: "筑基" });
    const rows = store.sqlite.prepare<{ count: number }>(`SELECT COUNT(*) AS count FROM jingwei_progressions WHERE entry_id = 'entry-secret'`).get()!;

    await expectExplainedRejection(response, 404, "JINGWEI_ENTRY_NOT_FOUND");
    expect(rows.count).toBe(0);
  });

  it("records a progression on a same-book entry (T-12 control)", async () => {
    const response = await postJson("/entries/entry-a/progressions", { fieldKey: "realm", newValue: "筑基" });

    expect(response.status).toBe(201);
    expect(store.sqlite.prepare<{ count: number }>(`SELECT COUNT(*) AS count FROM jingwei_progressions WHERE entry_id = 'entry-a' AND book_id = 'book-a'`).get()!.count).toBe(1);
  });

  it("rejects creating an entry in another book's section, even with a category fallback (T-12)", async () => {
    const response = await postJson("/entries", { id: "entry-new", title: "新角色", sectionId: "sec-b", category: "characters" });

    await expectExplainedRejection(response, 404, "JINGWEI_SECTION_NOT_IN_BOOK");
    expect(entryRow("entry-new")).toBeUndefined();
  });

  it("rejects creating an entry under another book's parent entry (T-12)", async () => {
    const response = await postJson("/entries", { id: "entry-new", title: "新角色", sectionId: "sec-a", parentId: "entry-secret" });

    await expectExplainedRejection(response, 404, "JINGWEI_PARENT_NOT_IN_BOOK");
    expect(entryRow("entry-new")).toBeUndefined();
  });

  it("creates a same-book entry and drops other books' ids from relatedEntryIds (T-12 control)", async () => {
    const response = await postJson("/entries", {
      id: "entry-new", title: "新角色", sectionId: "sec-a", parentId: "entry-a", relatedEntryIds: ["entry-a2", "entry-secret"],
    });

    expect(response.status).toBe(201);
    expect(entryRow("entry-new")).toMatchObject({ section_id: "sec-a", parent_id: "entry-a" });
    expect(JSON.parse(entryRow("entry-new")!.related_entry_ids_json)).toEqual(["entry-a2"]);
  });

  it("rejects moving an entry into another book's section or under another book's entry via PUT (T-12)", async () => {
    await expectExplainedRejection(await sendJson("PUT", "/entries/entry-a2", { sectionId: "sec-b" }), 404, "JINGWEI_SECTION_NOT_IN_BOOK");
    await expectExplainedRejection(await sendJson("PUT", "/entries/entry-a2", { parentId: "entry-secret" }), 404, "JINGWEI_PARENT_NOT_IN_BOOK");
    expect(entryRow("entry-a2")).toMatchObject({ section_id: "sec-a", parent_id: null });
  });

  it("rejects a PUT that would make an entry its own ancestor (T-12)", async () => {
    expect((await sendJson("PUT", "/entries/entry-a2", { parentId: "entry-a" })).status).toBe(200);
    await expectExplainedRejection(await sendJson("PUT", "/entries/entry-a", { parentId: "entry-a2" }), 400, "JINGWEI_PARENT_CYCLE");
    await expectExplainedRejection(await sendJson("PUT", "/entries/entry-a", { parentId: "entry-a" }), 400, "JINGWEI_PARENT_CYCLE");
    expect(entryRow("entry-a")?.parent_id).toBeNull();
  });

  it("filters other books' ids from relatedEntryIds on PUT (T-12)", async () => {
    const response = await sendJson("PUT", "/entries/entry-a", { relatedEntryIds: ["entry-secret", "entry-a2"] });

    expect(response.status).toBe(200);
    expect(JSON.parse(entryRow("entry-a")!.related_entry_ids_json)).toEqual(["entry-a2"]);
  });

  it("rejects moving an entry under another book's entry or into a cycle via the move endpoint (T-12)", async () => {
    await expectExplainedRejection(await sendJson("PATCH", "/entries/entry-a/move", { parentId: "entry-secret" }), 404, "JINGWEI_PARENT_NOT_IN_BOOK");
    expect((await sendJson("PATCH", "/entries/entry-a2/move", { parentId: "entry-a" })).status).toBe(200);
    await expectExplainedRejection(await sendJson("PATCH", "/entries/entry-a/move", { parentId: "entry-a2" }), 400, "JINGWEI_PARENT_CYCLE");
    expect(entryRow("entry-a")?.parent_id).toBeNull();
    expect(entryRow("entry-a2")?.parent_id).toBe("entry-a");
  });
});

describe("Jingwei entry optimistic concurrency over HTTP (T-24)", () => {
  // 路由没有单条 GET，读取统一走列表接口（serializeEntry 会带上 version）。
  async function readEntryFromList(id: string): Promise<{ version: number; contentMd: string }> {
    const list = await (await request("/entries")).json() as { entries: Array<{ id: string; version: number; contentMd: string }> };
    const found = list.entries.find((entry) => entry.id === id);
    if (!found) throw new Error(`列表里找不到条目 ${id}`);
    return found;
  }

  it("返回 409 ENTRY_VERSION_CONFLICT 而不是 500，且不覆盖后台已写入的内容", async () => {
    const created = await postEntry();
    const v0 = (await readEntryFromList(created.id)).version;

    // 后台结算先写入（不带版本）：版本从 v0 推进到 v0+1。这里直接用本文件注入给路由的同一个 storage。
    storage.sqlite
      .prepare(`UPDATE "story_jingwei_entry" SET "version" = COALESCE("version", 1) + 1, "content_md" = ? WHERE "id" = ?`)
      .run("后台结算写入的正文", created.id);

    // 前端仍拿着 v0 提交编辑：必须被拒绝为 409，而不是 500，也不能覆盖后台写入。
    const response = await request(`/entries/${created.id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ contentMd: "前端基于旧版本的编辑", expectedVersion: v0 }),
    });

    expect(response.status).toBe(409);
    const body = await response.json() as { error: { code: string } };
    expect(body.error.code).toBe("ENTRY_VERSION_CONFLICT");
    expect((await readEntryFromList(created.id)).contentMd).toBe("后台结算写入的正文");
  });
});

describe("POST /jingwei/import-from-files 走可信书根", () => {
  function importApp(resolveBookRoot: (bookId: string) => string) {
    return createJingweiRouter({ storage, resolveBookRoot }).request(
      "http://localhost/api/books/book-1/jingwei/import-from-files",
      { method: "POST" },
    );
  }

  it("外部绑定目录的书从它自己的 story/ 导入，而不是受控目录", async () => {
    const externalRoot = join(tempDir, "外部书目录");
    await mkdir(join(externalRoot, "story"), { recursive: true });
    await writeFile(
      join(externalRoot, "story", "story_bible.md"),
      "# 世界观\n\n灵气复苏后的第三十年，城市被划分为九个结界区。\n",
      "utf-8",
    );

    const response = await importApp((bookId) => (bookId === "book-1" ? externalRoot : join(tempDir, "nope")));
    expect(response.status).toBe(200);
    const body = await response.json() as { ok: boolean; imported: number };
    expect(body).toMatchObject({ ok: true, imported: 1 });
    const row = storage.sqlite.prepare<{ title: string; source_refs_json: string }>(
      `SELECT title, source_refs_json FROM story_jingwei_entry WHERE book_id = 'book-1'`,
    ).get();
    expect(row?.title).toBe("story bible");
    expect(JSON.parse(row!.source_refs_json)[0]).toMatchObject({ path: "story/story_bible.md" });
  });

  it("书目录还没有 story/ 时导入 0 条并说明原因，不报错", async () => {
    const externalRoot = join(tempDir, "新建外部书");
    await mkdir(externalRoot, { recursive: true });

    const response = await importApp(() => externalRoot);
    expect(response.status).toBe(200);
    const body = await response.json() as { ok: boolean; imported: number; message: string };
    expect(body).toMatchObject({ ok: true, imported: 0, updated: 0, skipped: 0 });
    expect(body.message).toContain("story/");
  });

  it("story/ 下有不在映射表里的 .md 时归入「其他设定」，不 500", async () => {
    const externalRoot = join(tempDir, "带杂项文件的书");
    await mkdir(join(externalRoot, "story"), { recursive: true });
    await writeFile(join(externalRoot, "story", "my_notes.md"), "# 杂记\n这里是作者自己记的一些零散设定，不在映射表里。", "utf-8");

    const response = await importApp(() => externalRoot);
    expect(response.status).toBe(200);
    const body = await response.json() as { ok: boolean; imported: number };
    expect(body).toMatchObject({ ok: true, imported: 1 });
  });
});

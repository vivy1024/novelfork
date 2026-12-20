import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { closeStorageDatabase, initializeStorageDatabase, runStorageMigrations, listChapterStateDeltas, type StorageDatabase } from "@vivy1024/novelfork-core";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createBookRepository } from "../engine/jingwei/repositories/book-repo.js";
import { loadConfirmedChapterSummaries } from "../engine/narrative-memory/chapter-summary-source.js";
import { readBookSettlementFreshness } from "../engine/narrative-memory/settlement-freshness.js";
import { chapterContentFingerprint, readChapterSettlementRecord } from "../engine/narrative-memory/settlement-idempotency.js";
import { queryNarrativeFacts } from "../engine/narrative-memory/storage.js";
import { buildChapterTimeline } from "../engine/narrative-taxonomy/chapter-timeline.js";
import { listChapterFiles, readChapterIndex } from "../engine/writing-resource/chapter-layout.js";
import { readChapterManuscriptId } from "../engine/chapter-annotations/store.js";
import { createWritingResourceRepository } from "../engine/writing-resource/repository.js";
import { createWritingResourceService } from "../engine/writing-resource/service.js";
import { withChapterIndexLock } from "../engine/writing-resource/chapter-index-lock.js";
import { settleConfirmedChapter } from "../handlers/chapter-settlement-service.js";
import { createChapterTrashRouter } from "./chapter-trash.js";

let root: string;
let fixture: string;
let storage: StorageDatabase;
const BOOK = "book-1";
const path = `/api/books/${BOOK}/chapter-trash`;
function request(method: string, body?: unknown): RequestInit {
  return { method, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) };
}
beforeEach(async () => {
  fixture = await mkdtemp(join(tmpdir(), "novelfork-trash-route-"));
  root = join(fixture, BOOK);
  await mkdir(root);
  storage = initializeStorageDatabase({ databasePath: join(fixture, "novelfork.db") });
  runStorageMigrations(storage);
  await createBookRepository(storage).create({ id: BOOK, name: "测试书", jingweiMode: "dynamic", currentChapter: 1, createdAt: new Date(), updatedAt: new Date() });
});
afterEach(async () => {
  closeStorageDatabase();
  await rm(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

it("经可信书根列出、回收、冲突恢复与物理清除", async () => {
  const app = createChapterTrashRouter({ resolveBookRoot: (id) => { expect(id).toBe("book-1"); return root; } });
  expect(await (await app.request(path)).json()).toEqual({ entries: [] });
  expect(await readdir(root)).toEqual([]);
  await mkdir(join(root, "chapters"));
  await writeFile(join(root, "chapters", "0001_开始.md"), "# 开始\n原稿");
  const result = await app.request(path, request("POST", { chapterNumber: 1 }));
  expect(result.status).toBe(201);
  const { entry } = await result.json();
  expect(entry).toMatchObject({ chapterNumber: 1, title: "开始" });
  expect(await (await app.request(path)).json()).toEqual({ entries: [entry] });
  await writeFile(join(root, "chapters", "0001_重写.md"), "# 重写\n新稿");
  const conflict = await app.request(`${path}/${entry.trashId}/restore`, request("POST", {}));
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ error: { code: "CHAPTER_TRASH_RESTORE_CONFLICT" } });
  expect((await app.request(`${path}/${entry.trashId}`, request("DELETE"))).status).toBe(200);
  expect(await (await app.request(path)).json()).toEqual({ entries: [] });
});

it("不接受非法入参和越界路径", async () => {
  const app = createChapterTrashRouter({ resolveBookRoot: () => root });
  expect((await app.request(path, request("POST", { chapterNumber: "1" }))).status).toBe(400);
  expect((await app.request(path, request("POST", { relativePath: "chapters/../outside.md" }))).status).toBe(403);
  expect((await app.request(`${path}/not-a-trash-id`, request("DELETE"))).status).toBe(400);
});

const body = "# 过桥\n\n韩立抵达石桥。";
const fileName = "0002_过桥.md";
const original = `chapters/${fileName}`;
const index = "chapters/index.json";

async function writeChapter(number: number, file: string, content: string) {
  const rows = (await readChapterIndex(root)).filter((row) => row.number !== number);
  await mkdir(join(root, "chapters"), { recursive: true });
  await writeFile(join(root, "chapters", file), content);
  await writeFile(join(root, index), JSON.stringify([...rows, {
    number, fileName: file, title: "过桥", wordCount: 7, updatedAt: new Date().toISOString(),
    contentHash: chapterContentFingerprint(content),
  }]));
}

async function settle(chapterNumber: number, content: string, location: string) {
  const result = await settleConfirmedChapter({ bookId: BOOK, chapterNumber, content }, {
    storage,
    llmExtractor: async () => [{
      eventType: "location_changed", subject: "韩立", predicate: "抵达", object: location,
      evidenceText: content, confidence: 0.99, source: "settle",
    }],
    kernelGenerateText: async ({ messages }) => ({
      text: messages[0]?.content.includes("章节摘要器") ? JSON.stringify({ summary: `韩立抵达${location}。` })
        : '{"plot_tension":72,"emotional_tension":70,"pacing_tension":66}',
    }),
  });
  expect(result).toMatchObject({ status: "completed", autoApplied: 1 });
}

function visibleLocations() {
  return queryNarrativeFacts(storage, { bookId: BOOK, currentChapter: 10, limit: 0 })
    .filter((fact) => fact.subject === "韩立" && fact.predicate === "所在").map((fact) => fact.object);
}

function settlement(chapterNumber: number) {
  return readChapterSettlementRecord(storage, { bookId: BOOK, chapterNumber });
}

async function trash(app: ReturnType<typeof createChapterTrashRouter>, spec: { chapterNumber: number; relativePath?: string } = { chapterNumber: 2 }) {
  const response = await app.request(path, request("POST", spec));
  expect(response.status, await response.clone().text()).toBe(201);
  const { entry } = await response.json();
  return { entry, restore: (options = {}) => app.request(`${path}/${entry.trashId}/restore`, request("POST", options)) };
}

function legacy(id: string, chapterNumber = 2, bookId = BOOK) {
  return createWritingResourceRepository(storage).create({
    id, bookId, chapterNumber, content: `数据库原文：${id}`, title: "旧书", type: "chapter", status: "accepted", createdAt: 1, updatedAt: 1,
  });
}

it("回收退役同章全部旧正式行，排队的物化不重建它；保留历史、其他书和正常首次物化", async () => {
  const repo = createWritingResourceRepository(storage);
  const service = createWritingResourceService({ storage, resolveBookDir: () => root });
  const app = createChapterTrashRouter({ resolveBookRoot: () => root });
  await writeChapter(2, fileName, body);
  const first = legacy("chapter:2");
  legacy("old-2");
  repo.update(BOOK, "old-2", { parentId: first.id, version: 2 });
  const archived = repo.update(BOOK, legacy("archived").id, { status: "archived" });
  const other = legacy("other", 2, "other-book");
  const valid = legacy("first-materialization", 3);
  // 先占住章锁，让 list 在回收前发起、在回收后拿到锁。
  const moving = withChapterIndexLock(root, () => trash(app));
  const queued = service.list(BOOK, { status: "accepted" });
  const [{ entry }, rows] = await Promise.all([moving, queued]);
  expect(rows.map((row) => row.content)).toEqual([valid.content]);
  expect(repo.findAcceptedChapter(BOOK, 2)).toBeNull();
  expect(repo.getById(BOOK, "archived")).toEqual(archived);
  expect(repo.getById("other-book", other.id)).toEqual(other);
  expect((await service.getHistory(BOOK, "old-2")).map((row) => row.content)).toEqual(["数据库原文：old-2", first.content]);
  expect(await service.getById(BOOK, first.id)).toBeNull();
  expect((await service.list(BOOK, { includeDeleted: true })).filter((row) => row.deletedAt !== null)).toHaveLength(2);
  expect((await listChapterFiles(root)).map((row) => row.number)).toEqual([3]);
  expect((await app.request(`${path}/${entry.trashId}`, request("DELETE"))).status).toBe(200);
  expect(await service.findAcceptedChapter(BOOK, 2)).toBeNull();
  await service.create(BOOK, { chapterNumber: 2, title: "新稿", content: "独立稿", status: "accepted", type: "chapter" });
  expect((await service.update(BOOK, first.id, { content: "新稿修改" })).content).toBe("新稿修改");
  expect(repo.getById(BOOK, first.id)?.content).toBe(first.content);
});

it("升级前遗留行不能按旧 ID 或章号重新物化；另存不占旧书正式章号，成功后退役来源行", async () => {
  const app = createChapterTrashRouter({ resolveBookRoot: () => root });
  const repo = createWritingResourceRepository(storage);
  await writeChapter(2, fileName, body);
  const { restore } = await trash(app);
  const prior = legacy("old");
  const occupied = legacy("occupied", 4);
  const service = createWritingResourceService({ storage, resolveBookDir: () => root });
  expect(await service.getById(BOOK, prior.id)).toBeNull();
  expect(await service.findAcceptedChapter(BOOK, 2)).toBeNull();
  await expect(service.update(BOOK, prior.id, { content: "误写" })).rejects.toThrow();
  expect(await listChapterFiles(root)).toEqual([]);
  expect((await restore({ newChapterNumber: 4 })).status).toBe(409);
  expect(repo.getById(BOOK, occupied.id)).toEqual(occupied);
  expect(repo.getById(BOOK, prior.id)).toEqual(prior);
  expect((await restore({ newChapterNumber: 5 })).status).toBe(200);
  expect(repo.findAcceptedChapter(BOOK, 2)).toBeNull();
  expect((await service.findAcceptedChapter(BOOK, 5))?.content).toBe(body);
});

it("清除旧回收记录时，退役失败要恢复回收站索引与正文", async () => {
  const app = createChapterTrashRouter({ resolveBookRoot: () => root });
  await writeChapter(2, fileName, body);
  const { entry } = await trash(app);
  const prior = legacy("old");
  storage.sqlite.exec(`CREATE TRIGGER reject_retirement BEFORE UPDATE OF deleted_at ON writing_resource
    BEGIN SELECT RAISE(ABORT, '测试退役失败'); END`);
  expect((await app.request(`${path}/${entry.trashId}`, request("DELETE"))).status).toBe(503);
  expect(await (await app.request(path)).json()).toEqual({ entries: [entry] });
  expect(await readFile(join(root, `.novelfork/trash/${entry.trashId}.md`), "utf8")).toBe(body);
  expect(createWritingResourceRepository(storage).getById(BOOK, prior.id)).toEqual(prior);
});

it("已结算章回收后停止召回事实、摘要和派生记录；原稿恢复后同指纹也须重新结算", async () => {
  const app = createChapterTrashRouter({ resolveBookRoot: () => root });
  await writeChapter(1, "0001_洞府.md", "韩立抵达洞府。");
  await settle(1, "韩立抵达洞府。", "洞府");
  await writeChapter(2, fileName, body);
  await settle(2, body, "石桥");
  const actions = () => listChapterStateDeltas(storage, BOOK).map((delta) => delta.chapterNumber);
  const summaries = () => loadConfirmedChapterSummaries(storage, BOOK).map((row) => row.chapter);
  expect(actions()).toEqual([1, 2]);
  expect(summaries()).toEqual([1, 2]);
  expect(visibleLocations()).toEqual(["石桥"]);
  expect((await readBookSettlementFreshness(storage, BOOK, root)).chapters[1]?.status).toBe("fresh");

  const { entry, restore } = await trash(app);
  expect(await readFile(join(root, `.novelfork/trash/${entry.trashId}.md`), "utf8")).toBe(body);
  expect(visibleLocations()).toEqual(["洞府"]);
  expect(actions()).toEqual([1]);
  expect(summaries()).toEqual([1]);
  expect(settlement(2)).toBeUndefined();
  expect(settlement(1)).toBeDefined();
  for (const table of ["narrative_settlement_artifact", "narrative_chapter_mention", "narrative_state_change"]) {
    expect(storage.sqlite.prepare<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table} WHERE book_id = ? AND chapter_number = 2`).get(BOOK)?.count).toBe(0);
  }

  expect((await restore()).status).toBe(200);
  expect(await readFile(join(root, original), "utf8")).toBe(body);
  expect((await readChapterIndex(root)).find((row) => row.number === 2)?.contentHash).toBe(chapterContentFingerprint(body));
  expect((await readBookSettlementFreshness(storage, BOOK, root)).unsettledChapters).toEqual([2]);
  expect(visibleLocations()).toEqual(["洞府"]);
  expect(summaries()).toEqual([1]);
  expect((await buildChapterTimeline(storage, BOOK, root)).chapters[1]?.summary).toBeNull();
  await settle(2, body, "石桥");
  expect(visibleLocations()).toEqual(["石桥"]);
  expect(summaries()).toEqual([1, 2]);
});

it("同章号另存、重复章号与占用冲突不会把旧结算套给另一份稿", async () => {
  const app = createChapterTrashRouter({ resolveBookRoot: () => root });
  await writeChapter(2, fileName, body);
  await settle(2, body, "石桥");
  const duplicate = "chapters/0002_同号副本.md";
  await writeFile(join(root, duplicate), "另一份正文");
  expect((await app.request(path, request("POST", { chapterNumber: 2 }))).status).toBe(409);
  legacy("duplicate");
  const duplicateTrash = await trash(app, { chapterNumber: 2, relativePath: duplicate });
  expect(createWritingResourceRepository(storage).findAcceptedChapter(BOOK, 2)).toBeNull();
  expect(await readFile(join(root, original), "utf8")).toBe(body);
  expect(settlement(2)?.contentFingerprint).toBe(chapterContentFingerprint(body));
  expect((await duplicateTrash.restore({ newChapterNumber: 2 })).status).toBe(400);
  expect((await duplicateTrash.restore()).status).toBe(409);

  const { restore } = await trash(app);
  const replacement = "韩立抵达渡口。";
  await writeChapter(2, "0002_重写.md", replacement);
  await settle(2, replacement, "渡口");
  expect((await restore()).status).toBe(409);
  expect(visibleLocations()).toEqual(["渡口"]);
  expect((await restore({ overwrite: true })).status).toBe(200);
  expect(visibleLocations()).toEqual([]);
  expect(settlement(2)).toBeUndefined();
  const { entries } = await (await app.request(path)).json();
  const displaced = entries.find((value: { relativePath: string }) => value.relativePath === "chapters/0002_重写.md");
  expect(await readFile(join(root, `.novelfork/trash/${displaced.trashId}.md`), "utf8")).toBe(replacement);
  expect((await duplicateTrash.restore({ newChapterNumber: 4 })).status).toBe(200);
  expect((await readBookSettlementFreshness(storage, BOOK, root)).unsettledChapters).toEqual([2, 4]);
  expect(settlement(4)).toBeUndefined();
});

it("回收站副本被改写后按实际正文恢复，不沿用旧索引和结算", async () => {
  const app = createChapterTrashRouter({ resolveBookRoot: () => root });
  await writeChapter(2, fileName, body);
  await settle(2, body, "石桥");
  const { entry, restore } = await trash(app);
  const revised = "# 改终点\n\n韩立到了新建的渡口。";
  await writeFile(join(root, `.novelfork/trash/${entry.trashId}.md`), revised);
  const result = await restore();
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ entry: { title: "改终点" } });
  expect(await readFile(join(root, original), "utf8")).toBe(revised);
  expect((await readChapterIndex(root))[0]).toMatchObject({ title: "改终点", contentHash: chapterContentFingerprint(revised) });
  expect((await readBookSettlementFreshness(storage, BOOK, root)).unsettledChapters).toEqual([2]);
  expect(visibleLocations()).toEqual([]);
});

it.each([false, true])("数据库派生清理失败时还原文件与结算（覆盖：%s）", async (overwrite) => {
  const app = createChapterTrashRouter({ resolveBookRoot: () => root });
  await writeChapter(2, fileName, body);
  await settle(2, body, "石桥");
  const originalTrash = overwrite ? await trash(app) : null;
  const live = overwrite ? "韩立抵达渡口。" : body;
  if (overwrite) {
    await writeChapter(2, fileName, live);
    await settle(2, live, "渡口");
  }
  const indexBefore = await readFile(join(root, index), "utf8");
  const settlementBefore = settlement(2);
  const beforeId = await readChapterManuscriptId(root, 2);
  const historical = legacy("prior");
  storage.sqlite.exec(`CREATE TRIGGER reject_chapter_cleanup BEFORE DELETE ON narrative_settlement_artifact
    WHEN OLD.book_id = 'book-1' AND OLD.chapter_number = 2 BEGIN SELECT RAISE(ABORT, '测试派生清理失败'); END`);
  const response = originalTrash ? await originalTrash.restore({ overwrite: true })
    : await app.request(path, request("POST", { chapterNumber: 2 }));
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ error: { code: "CHAPTER_TRASH_DOMAIN_CLEANUP_FAILED" } });
  expect(await readFile(join(root, original), "utf8")).toBe(live);
  expect(await readFile(join(root, index), "utf8")).toBe(indexBefore);
  expect(settlement(2)).toEqual(settlementBefore);
  expect(await readChapterManuscriptId(root, 2)).toBe(beforeId);
  expect(createWritingResourceRepository(storage).getById(BOOK, historical.id)).toEqual(historical);
  expect(visibleLocations()).toEqual([overwrite ? "渡口" : "石桥"]);
  expect(await (await app.request(path)).json()).toEqual({ entries: originalTrash ? [originalTrash.entry] : [] });
});

it.each(["提取", "摘要"])("回收时挂起的%s结算即使恢复同指纹原稿也不能写回", async (stage) => {
  const app = createChapterTrashRouter({ resolveBookRoot: () => root });
  await writeChapter(2, fileName, body);
  let ready!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { ready = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const inFlight = settleConfirmedChapter({ bookId: BOOK, chapterNumber: 2, content: body }, {
    storage, bookRoot: root,
    llmExtractor: async () => {
      if (stage === "提取") { ready(); await gate; }
      return [{ eventType: "location_changed", subject: "韩立", predicate: "抵达", object: "石桥",
        evidenceText: body, confidence: 0.99, source: "settle" }];
    },
    kernelGenerateText: async ({ messages }) => {
      if (messages[0]?.content.includes("章节摘要器")) {
        if (stage === "摘要") { ready(); await gate; }
        return { text: '{"summary":"韩立抵达石桥。"}' };
      }
      return { text: '{"plot_tension":72,"emotional_tension":70,"pacing_tension":66}' };
    },
  });
  try {
    await Promise.race([started, inFlight.then(() => { throw new Error("结算未进入预期阶段"); })]);
    const { restore } = await trash(app);
    expect((await restore()).status).toBe(200);
  } finally {
    release();
  }
  expect(await inFlight).toMatchObject({ status: "failed" });
  expect(visibleLocations()).toEqual([]);
  expect(settlement(2)).toBeUndefined();
  expect(loadConfirmedChapterSummaries(storage, BOOK)).toEqual([]);
});

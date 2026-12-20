import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeStorageDatabase, initializeStorageDatabase, runStorageMigrations } from "@vivy1024/novelfork-core";
import type { ToolExecutionContext } from "@vivy1024/novelfork-core/plugins";
import { afterEach, describe, expect, it } from "vitest";
import { createBookRepository } from "../engine/jingwei/repositories/book-repo.js";
import { createNarrativeEvent, persistNarrativeEvents } from "../engine/narrative-memory/events.js";
import { chapterContentFingerprint, recordChapterSettlement } from "../engine/narrative-memory/settlement-idempotency.js";
import { ensureNarrativeMemorySchema, getNarrativeEventById } from "../engine/narrative-memory/storage.js";
import { listWorldMapHistory, loadWorldMap, saveWorldMap } from "../engine/world-map/store.js";
import { createEmptyWorldMap } from "../engine/world-map/types.js";
import { readWorldBeliefs, type WorldBeliefInput } from "../engine/world-map/world-beliefs.js";
import { NOVEL_RUNTIME_CONTRIBUTION } from "../runtime-contribution.js";

const bookId = "tide";
const letter = "许穗读信：石桥还可通行。";
const witness = "许穗亲眼看见桥面断了。";
const older = "沈掌柜看着桥面断了。";
const chapters = new Map([
  [12, older],
  [13, `---\nnote: 未披露设定\n---\n# 第十三章 密函\n${letter}旁白藏着真相。\n<!-- 作者备注 -->\n~~~\n未定草案\n~~~`],
  [14, "读者看见北岸已经封港。"], [16, witness],
]);
const belief: WorldBeliefInput = {
  observer: { characterId: "xu" }, claim: { routeId: "bridge", passable: true },
  chapterNumber: 13, evidenceText: letter, source: "letter", sourceCharacterId: "shen", action: "misbelief",
};
let root: string;

afterEach(async () => {
  closeStorageDatabase();
  if (root) await rm(root, { recursive: true, force: true });
});

async function fixture() {
  root = await mkdtemp(join(tmpdir(), "novelfork-world-belief-"));
  const bookRoot = join(root, "books", bookId);
  const storage = initializeStorageDatabase({ databasePath: join(root, "test.db") });
  runStorageMigrations(storage);
  ensureNarrativeMemorySchema(storage);
  const now = new Date();
  for (const id of [bookId, "other"]) {
    await createBookRepository(storage).create({ id, name: id, currentChapter: 16, jingweiMode: "dynamic", createdAt: now, updatedAt: now });
  }
  const addEntity = storage.sqlite.prepare(`INSERT INTO narrative_entity
    (id,book_id,canonical_name,entity_type,aliases_json,attrs_json,first_chapter,last_chapter,lifecycle,source,confidence,created_at,updated_at)
    VALUES (?,?,?,?,'[]','{}',?,16,'active','settlement',1,?,?)`);
  addEntity.run("xu", bookId, "许穗", "character", 13, +now, +now);
  addEntity.run("shen", bookId, "沈掌柜", "character", 12, +now, +now);
  addEntity.run("later", bookId, "新船主", "character", 16, +now, +now);
  addEntity.run("foreign", "other", "许穗", "character", 1, +now, +now);
  addEntity.run("port", bookId, "北岸", "location", 1, +now, +now);
  const fileName = (number: number) => `卷01/${String(number).padStart(4, "0")}-石桥.md`;
  const chapterFile = (number: number) => join(bookRoot, "chapters", fileName(number));
  const settle = (chapterNumber: number, content: string) => recordChapterSettlement(storage, {
    bookId, chapterNumber, contentFingerprint: chapterContentFingerprint(content), eventIds: [], settledAt: now.toISOString(),
  });
  await mkdir(join(bookRoot, "chapters", "卷01"), { recursive: true });
  await writeFile(join(bookRoot, "book.json"), JSON.stringify({ id: bookId, title: "潮汐簿" }));
  await writeFile(join(bookRoot, "chapters", "index.json"), JSON.stringify([...chapters].map(([number, content]) => ({
    number, title: "石桥", fileName: fileName(number), wordCount: content.length, updatedAt: now.toISOString(),
  }))));
  for (const [number, content] of chapters) {
    await writeFile(chapterFile(number), content);
    settle(number, content);
  }
  const map = createEmptyWorldMap();
  map.locations.push({ id: "south", name: "南岸", kind: "port" }, { id: "north", name: "北岸", kind: "port" });
  map.edges.push({ id: "bridge", fromLocationId: "south", toLocationId: "north", terrain: "road", distance: 1, bidirectional: true });
  const { revision } = await saveWorldMap(bookRoot, { map });
  const context: ToolExecutionContext = {
    runtimeProjectId: "test", projectRoot: root, projectType: "novel", sessionId: "test",
    enabledPluginIds: ["novelfork-novel"], resourceBindings: { "novel.book": { kind: "novel.book", bookId, root: bookRoot } },
  };
  const tool = (name: string) => NOVEL_RUNTIME_CONTRIBUTION.tools!.find((tool) => tool.definition.name === name)!;
  const write = (input: Record<string, unknown>, ctx = context) => tool("jingwei.write").handler(input, ctx);
  const read = (input: Record<string, unknown>) => tool("jingwei.read").handler({ scope: "spatial", ...input }, context);
  const request = { action: "map", mapAction: "record_belief", reason: "核对断桥剧情", expectedRevision: revision, belief };
  const record = (patch: Record<string, unknown> = {}) => write({ ...request, belief: { ...belief, ...patch } });
  const replay = (asOfChapter?: number) => readWorldBeliefs({ storage, bookId, observer: "author", asOfChapter });
  return { storage, bookRoot, chapterFile, settle, revision, context, request, write, read, record, replay };
}

describe("jingwei.write 记录地图认知（真实工具、隔离书库）", () => {
  it("返回事件 ID，按章回放和纠正；不改图集、普通事件或事实", async () => {
    const { storage, bookRoot, revision, read, record, replay } = await fixture();
    const [normal] = persistNarrativeEvents(storage, [createNarrativeEvent({
      bookId, chapterNumber: 13, eventType: "timeline_advanced", subject: "许穗", predicate: "收到", object: "信",
      evidenceText: letter, source: "manual", confidence: 1,
    })]);
    expect(await read({ spatialAction: "overview" })).toMatchObject({ ok: true, data: { revision } });
    const result = await record();
    expect(result).toMatchObject({ ok: true, data: {
      renderer: "generic", revision, previousRevision: revision, eventId: expect.any(String), rejected: [],
    } });
    const eventId = (result.data as { eventId: string }).eventId;
    expect(replay(12).current).toEqual([]);
    expect(replay(13).current).toMatchObject([{ eventId, ...belief }]);
    const author = await read({ spatialAction: "evidence", observer: "author", chapterNumber: 13, routeId: "bridge" });
    expect(author).toMatchObject({ ok: true, data: { evidence: { records: [{ eventId, ...belief }] } } });
    const role = await read({ spatialAction: "scene", observer: "character", povCharacter: "xu", chapterNumber: 13 });
    expect(role).toMatchObject({ ok: true, data: { scene: { records: [{ claim: belief.claim }] } } });
    expect(JSON.stringify(role)).not.toMatch(/误信|misbelief|旁白藏着真相|evidenceText|eventId|sourceCharacterId/u);
    const corrected = await record({
      chapterNumber: 16, claim: { routeId: "bridge", passable: false }, source: "witness", sourceCharacterId: undefined,
      action: "correct", replacesEventId: eventId, evidenceText: witness,
    });
    expect(corrected.ok).toBe(true);
    // 不能引用未来章，也不能因切到旧章就绕过后续作者已做的修正。
    for (const target of [eventId, (corrected.data as { eventId: string }).eventId]) {
      expect(await record({ action: "correct", replacesEventId: target }))
        .toMatchObject({ ok: false, error: "invalid-belief-replacement" });
    }
    expect(replay(15).current).toMatchObject([{ eventId, claim: { passable: true } }]);
    expect(replay(16).current).toMatchObject([{ action: "correct", replacesEventId: eventId, claim: { passable: false } }]);
    expect(replay().history).toHaveLength(2);
    expect(getNarrativeEventById(storage, bookId, eventId)).toBeUndefined();
    expect(getNarrativeEventById(storage, bookId, normal.id)).toMatchObject({ id: normal.id, predicate: "收到" });
    expect(storage.sqlite.prepare("SELECT id FROM narrative_fact").all()).toEqual([]);
    expect((await loadWorldMap(bookRoot)).revision).toBe(revision);
    expect(await listWorldMapHistory(bookRoot)).toEqual([]);
  });

  it("同章独立记录客观路况与见证者，不把转述等同于客观事实", async () => {
    const { record, read, replay } = await fixture();
    const broken = { claim: { routeId: "bridge", passable: false }, chapterNumber: 12,
      sourceCharacterId: undefined, evidenceText: older, action: "learn" };
    expect((await record({ ...broken, observer: "objective", source: "narration" })).ok).toBe(true);
    expect((await record({ ...broken, observer: { characterId: "shen" }, source: "witness" })).ok).toBe(true);
    expect((await record({ action: "relay" })).ok).toBe(true);
    expect(replay(12).current).toHaveLength(2);
    expect(replay(13).current).toHaveLength(3);
    const evidence = await read({ spatialAction: "evidence", chapterNumber: 13, observer: "character", povCharacter: "xu" });
    expect(evidence).toMatchObject({ ok: true, data: { evidence: { total: 1, records: [{ claim: belief.claim }] } } });
    expect(JSON.stringify(evidence)).not.toMatch(/断了|objective|"passable":false|shen|沈掌柜|sourceCharacterId/u);
  });

  it("缺失绑定、伪造宿主字段、跨书角色、错误实体和地图引用均不落库", async () => {
    const { storage, context, request, write, record } = await fixture();
    expect(await write(request, { ...context, resourceBindings: {} })).toMatchObject({ ok: false, error: "missing-resource-binding" });
    expect(await write(request, { ...context, resourceBindings: {
      "novel.book": { ...context.resourceBindings["novel.book"], bookId: "other" },
    } })).toMatchObject({ ok: false, error: "book-binding-mismatch" });
    expect(await write({ ...request, bookId: "other" })).toMatchObject({ ok: false, error: "forged-host-field" });
    expect(await record({ bookRoot: root })).toMatchObject({ ok: false, error: "forged-host-field" });
    for (const observer of ["foreign", "later", "port", "许穗"]) {
      expect(await record({ observer: { characterId: observer } })).toMatchObject({ ok: false, error: "invalid-belief-character" });
    }
    expect(await record({ sourceCharacterId: "foreign" })).toMatchObject({ ok: false, error: "invalid-belief-character" });
    for (const claim of [{ routeId: "missing", passable: true }, { locationId: "北岸", state: "封港" }]) {
      expect(await record({ claim })).toMatchObject({ ok: false, error: "invalid-belief-target" });
    }
    expect(storage.sqlite.prepare("SELECT id FROM narrative_event").all()).toEqual([]);
  });

  it("拒绝伪造、标题、批注、其他章节、未结算、重复章号、越界时间及旧地图基准", async () => {
    const { storage, chapterFile, request, write, record } = await fixture();
    for (const evidenceText of ["石桥还可通船。", older, "密函", "未披露设定", "作者备注", "未定草案"]) {
      expect(await record({ evidenceText })).toMatchObject({ ok: false, error: "invalid-belief-evidence", data: { explanation: {
        what: expect.any(String), why: expect.any(String), next: expect.any(String),
      } } });
    }
    for (const patch of [{ chapterNumber: 0 }, { chapterNumber: 13.5 }, { occurredChapter: 14 }, { contentFingerprint: "forged" }, { observer: "objective" }]) {
      expect(await record(patch)).toMatchObject({ ok: false, error: "invalid-belief" });
    }
    expect(await record({ chapterNumber: 15 })).toMatchObject({ ok: false, error: "invalid-belief-chapter" });
    expect(await write({ ...request, reason: "" })).toMatchObject({ ok: false, error: "missing-reason" });
    expect(await write({ ...request, expectedRevision: undefined })).toMatchObject({ ok: false, error: "missing-map-revision" });
    expect(await write({ ...request, expectedRevision: "stale" })).toMatchObject({ ok: false, error: "WORLD_MAP_REVISION_CONFLICT" });
    storage.sqlite.prepare("DELETE FROM narrative_chapter_settlement WHERE book_id = ? AND chapter_number = 13").run(bookId);
    expect(await record()).toMatchObject({ ok: false, error: "belief-settlement-not-fresh" });
    await writeFile(chapterFile(13).replace("石桥.md", "来信.md"), letter);
    expect(await record()).toMatchObject({ ok: false, error: "invalid-belief-chapter" });
    expect(storage.sqlite.prepare("SELECT id FROM narrative_event").all()).toEqual([]);
  });

  it("旧稿拒写；重结算后不会复活旧稿认知，保留其他章独立依据", async () => {
    const { chapterFile, settle, record, replay, read } = await fixture();
    expect((await record()).ok).toBe(true);
    expect((await record({ observer: "reader", claim: { locationId: "north", state: "封港" }, chapterNumber: 14,
      occurredChapter: 12, evidenceText: chapters.get(14), action: "learn", source: "narration", sourceCharacterId: undefined })).ok).toBe(true);
    const changed = `${letter}\n许穗没有采信此信。`;
    await writeFile(chapterFile(13), changed);
    expect(await record()).toMatchObject({ ok: false, error: "belief-settlement-not-fresh" });
    expect(await record({ chapterNumber: 16, evidenceText: witness, action: "correct", replacesEventId: replay(13).current[0]?.eventId }))
      .toMatchObject({ ok: false, error: "invalid-belief-replacement" });
    expect(await read({ spatialAction: "evidence", observer: "author", chapterNumber: 14 })).toMatchObject({
      ok: true, data: { evidence: { total: 1, staleChapters: [13] } },
    });
    settle(13, changed);
    expect(replay().history).toMatchObject([{ observer: "reader", chapterNumber: 14, occurredChapter: 12 }]);
    expect((await record({ action: "doubt", evidenceText: "许穗没有采信此信。" })).ok).toBe(true);
    expect(replay(13).current).toMatchObject([{ action: "doubt" }]);
  });

  it("只能替代同观察者、同目标、同章或更早的当前认知；并发撤回只生效一次", async () => {
    const { record, replay } = await fixture();
    const result = await record();
    const replacesEventId = (result.data as { eventId: string }).eventId;
    const retract = { action: "retract", replacesEventId };
    for (const patch of [
      { action: "correct" }, { ...retract, replacesEventId: "unknown" }, { ...retract, observer: "reader" },
      { ...retract, claim: { routeId: "bridge", passable: false } },
      { action: "correct", replacesEventId, claim: { locationId: "north", state: "封港" } },
    ]) {
      expect(await record(patch)).toMatchObject({ ok: false, error: "invalid-belief-replacement" });
    }
    const outcomes = await Promise.all([record(retract), record(retract)]);
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
    expect(outcomes.find((outcome) => !outcome.ok)?.error).toBe("invalid-belief-replacement");
    expect(replay().current).toEqual([]);
    expect(replay().history).toMatchObject([{ eventId: replacesEventId }, retract]);
  });
});

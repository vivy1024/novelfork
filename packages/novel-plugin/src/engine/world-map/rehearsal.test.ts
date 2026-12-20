import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createBookRepository } from "../jingwei/repositories/book-repo.js";
import { upsertMediaAssetRecord, writeMediaAssetBinary } from "../media-assets/store.js";
import { persistNarrativeEvents } from "../narrative-memory/events.js";
import { chapterContentFingerprint, recordChapterSettlement } from "../narrative-memory/settlement-idempotency.js";
import { writeChapterIndex } from "../writing-resource/chapter-layout.js";
import type { RehearsalRequest, RehearsalScene, RehearsalStart } from "./rehearsal-contract.js";
import { openRehearsalIllustration, runWorldRehearsal } from "./rehearsal.js";
import { loadWorldMap, saveWorldMap, WORLD_MAP_RELATIVE_PATH, WorldMapError } from "./store.js";
import { createEmptyWorldMap } from "./types.js";
import { createWorldBeliefEvent, type WorldBeliefInput } from "./world-beliefs.js";

let home: string;
let storage: StorageDatabase;
const now = new Date("2026-01-01T00:00:00Z");
const start: RehearsalStart = { branch: "a", asOfChapter: 13, locationId: "south", povCharacter: "许穗" };
const root = (bookId = "first") => join(home, "books", bookId);
const branchDir = () => join(root(), ".world-rehearsal");
const chapterPath = () => join(root(), "chapters", "0012_石桥.md");
const original = "石桥断了。秘密伏兵在山后。";

async function seed(bookId: string, passable: boolean) {
  const bookRoot = root(bookId);
  await mkdir(bookRoot, { recursive: true });
  await writeFile(join(bookRoot, "book.json"), JSON.stringify({ id: bookId }));
  await createBookRepository(storage).create({
    id: bookId, name: "断桥试演", jingweiMode: "dynamic", currentChapter: 13, createdAt: now, updatedAt: now,
  });
  for (const [id, name] of [["xu", "许穗"], ["shen", "沈掌柜"]]) {
    storage.sqlite.prepare(`INSERT INTO narrative_entity (id, book_id, canonical_name, entity_type, aliases_json,
      attrs_json, first_chapter, last_chapter, lifecycle, source, confidence, created_at, updated_at)
      VALUES (?, ?, ?, 'character', '[]', '{}', 1, 13, 'active', 'settlement', 1, ?, ?)`)
      .run(`${bookId}:${id}`, bookId, name, now.getTime(), now.getTime());
  }
  const map = createEmptyWorldMap();
  map.locations.push(
    { id: "south", name: "南岸", kind: "port", summary: "秘密伏兵" },
    { id: "north", name: "北岸", kind: "city", legacyGeo: { lat: 35, lng: 125 } },
    { id: "blind", name: "山后密道", kind: "city" },
  );
  const road = { fromLocationId: "south", toLocationId: "north", terrain: "road", bidirectional: false, distance: 1 } as const;
  map.edges.push(
    { ...road, id: "bridge", label: "作者笔记：伏兵守桥", blockedReason: "被人炸毁" },
    { ...road, id: "隐藏捷径" },
    { ...road, id: "blind-route", toLocationId: "blind" },
  );
  await saveWorldMap(bookRoot, { map });
  const fileName = "0012_石桥.md";
  const text = passable ? "石桥仍然完好。" : original;
  await writeChapterIndex(bookRoot, [{ number: 12, title: "石桥", fileName, wordCount: 12, updatedAt: now.toISOString() }]);
  await writeFile(join(bookRoot, "chapters", fileName), text);
  const contentFingerprint = chapterContentFingerprint(text);
  recordChapterSettlement(storage, { bookId, contentFingerprint, chapterNumber: 12, settledAt: now.toISOString(), eventIds: [] });
  const event = (observer: WorldBeliefInput["observer"], claim: WorldBeliefInput["claim"],
    overrides: Partial<WorldBeliefInput> = {}) => createWorldBeliefEvent({
      bookId, observer, claim, action: "learn", chapterNumber: 12, source: "witness", evidenceText: "原句夹带伏兵位置。", ...overrides,
      ...(overrides.chapterNumber ? {} : { contentFingerprint }),
    });
  persistNarrativeEvents(storage, [
    event("objective", { routeId: "bridge", passable }),
    event({ characterId: `${bookId}:shen` }, { routeId: "bridge", passable }),
    event({ characterId: `${bookId}:xu` }, { routeId: "bridge", passable: true }, {
      action: "misbelief", source: "letter", chapterNumber: 13, sourceCharacterId: "秘密写信人",
    }),
    event({ characterId: `${bookId}:xu` }, { routeId: "blind-route", passable: true }, { chapterNumber: 16 }),
  ]);
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "novelfork-rehearsal-"));
  const databasePath = join(home, "test.db");
  for (const [name, value] of Object.entries({
    NOVELFORK_HOME: home, NOVELFORK_PROJECT_ROOT: home, NOVELFORK_BOOKS_ROOT: join(home, "books"),
    NOVELFORK_RUNTIME_DIR: join(home, "runtime"), NOVELFORK_SESSION_STORE_DIR: join(home, "sessions"),
    NOVELFORK_STORAGE_DB_PATH: databasePath, NOVELFORK_NO_BROWSER: "1", NARRAFORK_HOME: join(home, "runtime"),
  })) vi.stubEnv(name, value);
  storage = createStorageDatabase({ databasePath });
  runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
  await seed("first", false);
  await seed("second", true);
  storage.sqlite.exec("PRAGMA query_only = ON");
});

afterEach(async () => {
  storage.close();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

function run(request: unknown, bookId = "first", bookRoot = root(bookId)) {
  return runWorldRehearsal({ storage, bookId, bookRoot, request });
}
function open(changes: Partial<RehearsalStart> = {}, bookId?: string) {
  return run({ ...start, ...changes, action: "open" }, bookId);
}
function command(scene: RehearsalScene, action: Exclude<RehearsalRequest["action"], "open">, choiceId?: string) {
  const { branch, povCharacter, asOfChapter, locationId, baseRevision, version } = scene;
  return { branch, povCharacter, asOfChapter, locationId, baseRevision, version, action, ...(choiceId ? { choiceId } : {}) };
}
function choose(scene: RehearsalScene, kind: "move" | "observe", bookId?: string) {
  const id = scene.choices.find((choice) => choice.kind === kind)!.id;
  return run(command(scene, "choose", id), bookId);
}

describe("世界试演：角色选择和实际通行分开判定", () => {
  it("试演配图精确绑定已披露地点、观察者、章末和版本；不带出标题、提示词与底图", async () => {
    const assetId = "ma_scene_1234abcd";
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=", "base64");
    const { byteSize, mimeType, fileName } = await writeMediaAssetBinary(root(), assetId, png, "image");
    const asset = await upsertMediaAssetRecord(root(), {
      assetId, bookId: "first", kind: "image", title: "桥已断", prompt: "伏兵藏在桥下", revision: 1,
      status: "ready", model: "", protocol: "author-upload", providerId: "local", fingerprint: "12345678",
      boundEntityRef: { scope: "location", entityId: "south" }, createdAt: +now, updatedAt: +now, byteSize, mimeType, fileName,
    });
    const { map } = await loadWorldMap(root());
    map.locations[0].rehearsalImages = [{ chapterNumber: 13, characterId: "first:xu", assetId, revision: 1 }];
    await saveWorldMap(root(), { map });
    expect(await open()).not.toHaveProperty("illustration"); // 来信只有地名，未披露实景
    for (const name of ["许穗", "沈掌柜"]) {
      map.characterPins.push({ id: name, characterName: name, chapterNumber: 12, locationId: "south", source: "author" });
    }
    await saveWorldMap(root(), { map });
    const visible = await open();
    expect(visible.illustration).toMatch(/^[a-f0-9]{64}$/);
    const image = (changes: Record<string, unknown> = {}) => openRehearsalIllustration({
      bookRoot: root(), bookId: "first", storage, request: { ...start, ...changes },
    }, visible.illustration!);
    expect((await image())?.bytes).toEqual(png);
    expect(await image({ branch: "b" })).toBeUndefined();
    expect(await image({ action: "save" })).toBeUndefined();
    expect(await image({ povCharacter: "沈掌柜" })).toBeUndefined();
    expect(JSON.stringify(visible)).not.toMatch(/桥已断|伏兵|prompt|fileName|boundEntityRef|ma_scene/);
    expect(await open({ povCharacter: "沈掌柜" })).not.toHaveProperty("illustration");
    expect(await open({ asOfChapter: 14 })).not.toHaveProperty("illustration");
    await upsertMediaAssetRecord(root(), { ...asset, revision: 2 });
    expect(await image()).toBeUndefined();
    expect(await open()).not.toHaveProperty("illustration");
    await upsertMediaAssetRecord(root(), { ...asset, boundEntityRef: { scope: "world-map-layer", entityId: "south" } });
    expect(await open()).not.toHaveProperty("illustration");
    await upsertMediaAssetRecord(root(), asset);
    await writeFile(chapterPath(), "改稿。");
    expect(await open()).not.toHaveProperty("illustration");
  });
  it("同地两位角色有各自行动；只有选择后才遇阻，不自动走平行暗路", async () => {
    const xu = await open();
    const shen = await open({ povCharacter: "first:shen" });
    expect(await readdir(root())).not.toContain(".world-rehearsal");
    expect(xu.environment).toMatch(/试演假设.*传闻/u);
    expect(xu.choices).toMatchObject([{ kind: "move", label: "步行前往北岸", hint: expect.stringContaining("来信") }, { kind: "observe" }]);
    expect(JSON.stringify(xu)).not.toMatch(/桥断|伏兵|炸毁|秘密|沈掌柜|作者|隐藏|密道|blind|bridge|误信|blocked|不可通行|坐标|lat|objective|evidenceText/u);
    expect(shen.environment).toContain("亲眼所见");
    expect(shen.choices).toMatchObject([{ kind: "observe" }]);
    expect(JSON.stringify(shen)).not.toMatch(/来信|许穗|伏兵/u);
    await expect(run(command(shen, "choose", xu.choices[0]!.id))).rejects.toBeInstanceOf(WorldMapError);
    expect((await choose(shen, "observe")).outcome?.kind).toBe("observed");
    const blocked = await choose(xu, "move");
    expect(blocked).toMatchObject({ step: 1, location: { id: "south" }, outcome: { kind: "blocked" }, choices: [{ kind: "observe" }] });
    expect(JSON.stringify(blocked)).not.toMatch(/伏兵|炸毁|秘密|隐藏|密道|blind|bridge|误信|沈掌柜/u);
    expect(await open({ povCharacter: "first:xu" })).toEqual({ ...blocked, povCharacter: "first:xu" });
  });

  it("双分支各自存读档、回退与重载，只存选择差异，数据库和正史只读", async () => {
    const mapPath = join(root(), WORLD_MAP_RELATIVE_PATH);
    const mapBefore = await readFile(mapPath, "utf8");
    const a = await run(command(await choose(await open(), "move"), "save"));
    const b = await run(command(await choose(await open({ branch: "b" }), "observe"), "save"));
    expect(b.outcome?.kind).toBe("observed");
    const undone = await run(command(a, "undo"));
    expect(undone).toMatchObject({ step: 0, canUndo: false, canLoad: true, outcome: null });
    expect(undone.choices[0]?.kind).toBe("move");
    expect((await run(command(undone, "load"))).outcome?.kind).toBe("blocked");
    expect(await open({ branch: "b" })).toEqual(b);
    const advanced = await choose(b, "move");
    expect((await run(command(advanced, "load"))).outcome?.kind).toBe("observed");
    expect((await open()).outcome?.kind).toBe("blocked");
    expect(await readFile(mapPath, "utf8")).toBe(mapBefore);
    expect(await readFile(chapterPath(), "utf8")).toBe(original);
    expect(await readdir(join(root(), "story"))).toEqual(["world-map.json"]);
    const files = await readdir(branchDir());
    expect(files).toHaveLength(2);
    for (const file of files) {
      const raw = await readFile(join(branchDir(), file), "utf8");
      expect(Object.keys(JSON.parse(raw))).toEqual(["schemaVersion", "baseRevision", "version", "choices", "saved"]);
      expect(raw).not.toMatch(/伏兵|南岸|北岸|许穗|沈掌柜|bridge|evidence|objective|south/u);
    }
  });

  it("同名角色和路线按书隔离，拒绝跨书、跨档复用基准，真正通过后不开放反向单行路", async () => {
    const a = await open();
    const other = await open({}, "second");
    expect(other.baseRevision).not.toBe(a.baseRevision);
    await expect(run(command(a, "save"), "second")).rejects.toMatchObject({ code: "WORLD_MAP_REVISION_CONFLICT" });
    await expect(run({ ...command(a, "save"), branch: "b" })).rejects.toMatchObject({ code: "WORLD_MAP_REVISION_CONFLICT" });
    await expect(run({ ...start, action: "open" }, "second", root())).rejects.toMatchObject({ code: "BOOK_NOT_FOUND" });
    const moved = await choose(other, "move", "second");
    expect(moved).toMatchObject({ locationId: "south", location: { id: "north" }, outcome: { kind: "arrived" }, choices: [{ kind: "observe" }] });
    expect(await open({}, "second")).toEqual(moved);
    expect(await open()).toEqual(a);
    expect(await readdir(root())).not.toContain(".world-rehearsal");
  });

  it("旧章改稿后分支及存档停止回放；新基准主动重开后才可继续，不沿用过期的断桥判断", async () => {
    const saved = await run(command(await choose(await open(), "move"), "save"));
    const path = join(branchDir(), (await readdir(branchDir()))[0]!);
    const before = await readFile(path, "utf8");
    await writeFile(join(root(), "chapters", "0014_后文.md"), "后来才知道这件事。");
    expect(await open()).toEqual(saved);
    await writeFile(chapterPath(), "石桥仍在，行人照常过桥。");
    const stale = await open();
    expect(stale).toMatchObject({ stale: true, choices: [], canLoad: false, canUndo: false, outcome: null, version: saved.version });
    expect(stale.notice).toContain("原稿基准已变化");
    expect(await run(command(saved, "load"))).toEqual(stale);
    expect(await run(command(saved, "choose", saved.choices[0]!.id))).toEqual(stale);
    await expect(run(command(saved, "restart"))).rejects.toMatchObject({ code: "WORLD_MAP_REVISION_CONFLICT" });
    expect(await readFile(path, "utf8")).toBe(before);
    const fresh = await run(command(stale, "restart"));
    expect(fresh).toMatchObject({ stale: false, step: 0, canLoad: false });
    expect((await choose(fresh, "move")).outcome?.kind).toBe("arrived");
    await writeFile(chapterPath(), "石桥改作木桥。");
    expect((await open()).stale).toBe(true);
  });

  it("改稿使起点失去最后一条依据，不再返回旧地名或旧行动，也不允许原地重开", async () => {
    const shen = { povCharacter: "沈掌柜" };
    const scene = await open(shen);
    await run(command(scene, "save"));
    await writeFile(chapterPath(), "另起一章。");
    const stale = await open(shen);
    expect(stale).toMatchObject({ stale: true, canRestart: false, canLoad: false, choices: [] });
    expect(JSON.stringify(stale)).not.toMatch(/南岸|北岸|不可通行|亲眼所见/u);
    await expect(run(command(stale, "restart"))).rejects.toMatchObject({ code: "WORLD_MAP_INVALID_INPUT" });
    await writeFile(chapterPath(), original);
    expect((await open(shen)).canLoad).toBe(true);
  });

  it("拒绝回放或覆盖损坏的分支，不把存档内容当成展示文字", async () => {
    const saved = await run(command(await open(), "save"));
    const file = join(branchDir(), (await readdir(branchDir()))[0]!);
    const damaged = JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), dialogue: "伪造的旁白" });
    await writeFile(file, damaged);
    for (const action of ["load", "restart"] as const) {
      const error = await run(command(saved, action)).catch((reason: unknown) => reason);
      expect(error).toMatchObject({ code: "WORLD_MAP_CORRUPTED" });
      expect(JSON.stringify(error)).not.toMatch(/伪造|novelfork-rehearsal|\.world-rehearsal/u);
    }
    expect(await readFile(file, "utf8")).toBe(damaged);
    expect((await open({ branch: "b" })).stale).toBe(false);
  });

  it("拒绝越权字段、隐藏地点和不合法操作，同版本并发仅成功一次", async () => {
    const current = await open();
    for (const request of [
      { ...start, action: "open", bookRoot: root("second") }, { ...start, action: "open", observer: "author" },
      { ...start, action: "open", locationId: "blind" }, { ...start, action: "open", povCharacter: "second:xu" },
      { ...start, action: "open", branch: "../外部" }, { ...start, action: "save" },
      command(current, "undo"), command(current, "load"), command(current, "choose", "0".repeat(64)),
    ]) await expect(run(request)).rejects.toMatchObject({ code: "WORLD_MAP_INVALID_INPUT", explanation: expect.any(Object) });
    const results = await Promise.allSettled([choose(current, "move"), choose(current, "observe")]);
    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(results.find(({ status }) => status === "rejected")).toMatchObject({ reason: { code: "WORLD_MAP_REVISION_CONFLICT" } });
    expect((await open()).version).toBe(1);
  });

  it("拒绝演练目录联接，不读写别书，异常不携带路径", async () => {
    const scene = await open();
    const before = await readdir(root("second"));
    await symlink(root("second"), branchDir(), process.platform === "win32" ? "junction" : "dir");
    const error = await run(command(scene, "save")).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(WorldMapError);
    expect(JSON.stringify(error)).not.toMatch(/novelfork-rehearsal|\.world-rehearsal|second/u);
    expect(await readdir(root("second"))).toEqual(before);
  });

  it("损坏的章节索引保持原位，试演不会代替正史入口改名或重建", async () => {
    const index = join(root(), "chapters", "index.json");
    await writeFile(index, "{损坏内容");
    const error = await open().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(WorldMapError);
    expect(JSON.stringify(error)).not.toMatch(/novelfork-rehearsal|损坏内容|index.json/u);
    expect(await readFile(index, "utf8")).toBe("{损坏内容");
    expect(await readdir(root())).not.toContain(".world-rehearsal");
  });
});

import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { createJingweiRouter } from "../../routes/jingwei.js";
import { createBookRepository } from "./repositories/book-repo.js";
import { applyCharacterRename, previewCharacterRename } from "./character-rename.js";

let root: string;
let storage: StorageDatabase | undefined;
const first = "chapters/卷01/0001_雨.md";
const second = "chapters/卷02/0002_夜.md";
const third = "chapters/卷02/0003_雪.md";
async function put(path: string, text: string) {
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, text);
}
function get(path: string) { return readFile(join(root, path), "utf8"); }
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "novelfork-rename-")); });
afterEach(async () => { storage?.close(); storage = undefined; await rm(root, { recursive: true, force: true }); });

describe("角色改名", () => {
  it("预览零写入、限制上下文条数、单字提示；只修改作用范围内的所选章", async () => {
    await put(first, "宁在第一章");
    await put(second, "宁去了城里。\n宁看着远处的钟楼和灯塔，道路非常遥远。\n宁回到了乡下。");
    await put(third, "宁已经在路上");
    const params = { bookRoot: root, oldName: "宁", newName: "阿岚", fromChapter: 2 };
    const preview = await previewCharacterRename(params);
    expect(preview.ambiguityWarning).toContain("只有一个字");
    expect(preview.chapters.map(({ chapterNumber, count }) => [chapterNumber, count])).toEqual([[2, 3], [3, 1]]);
    expect(preview.chapters[0]?.contexts).toHaveLength(2);
    expect(await readdir(root)).toEqual(["chapters"]);
    const result = await applyCharacterRename({ ...params, expectedRevision: preview.revision, selectedChapters: [1, 3] });
    expect(result.chapterNumbers).toEqual([3]);
    expect(await get(first)).toBe("宁在第一章");
    expect(await get(second)).toContain("宁去了城里");
    expect(await get(third)).toBe("阿岚已经在路上");
    const history = JSON.parse(await get(`.novelfork/rename-history/${result.historyId}.json`));
    expect(history).toMatchObject({ status: "applied", chapters: [{ chapterNumber: 3, before: "宁已经在路上" }] });
  });

  it("改名后按英文书词数更新索引，保留 UTF-8 BOM 与 CRLF", async () => {
    await put("book.json", JSON.stringify({ language: "en" }));
    await put(first, "\ufeff# Old\r\n\r\nAnne came back.\r\n");
    await put("chapters/index.json", JSON.stringify([{ number: 1, title: "Old", fileName: "卷01/0001_雨.md", wordCount: 3, updatedAt: "before", audit: "keep" }]));
    const result = await applyCharacterRename({ bookRoot: root, oldName: "Anne", newName: "Cat Bell" });
    expect(result.replacementCount).toBe(1);
    expect(await get(first)).toBe("\ufeff# Old\r\n\r\nCat Bell came back.\r\n");
    expect(JSON.parse(await get("chapters/index.json"))).toMatchObject([{ number: 1, wordCount: 4, audit: "keep" }]);
  });

  it("按字面替换并拒绝过期预览，不重复替换已经出现的新名", async () => {
    await put(first, "A+B、A+B!、AAB");
    const params = { bookRoot: root, oldName: "A+B", newName: "A+B!" };
    const preview = await previewCharacterRename(params);
    expect(preview.totalMatches).toBe(1);
    await put(first, "A+B 新稿");
    await expect(applyCharacterRename({ ...params, expectedRevision: preview.revision })).rejects.toMatchObject({ code: "CHARACTER_RENAME_STALE_PREVIEW" });
    expect(await get(first)).toBe("A+B 新稿");
  });

  it("HTTP 预览章纲/同名歧义，执行时更新真实角色卡与曾用名但不修改章纲", async () => {
    storage = createStorageDatabase({ databasePath: join(root, "test.db") });
    runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
    await createBookRepository(storage).create({ id: "book-1", name: "试读", jingweiMode: "dynamic", currentChapter: 2, createdAt: new Date(), updatedAt: new Date() });
    const onCharacterRename = vi.fn();
    const app = createJingweiRouter({ storage, resolveBookRoot: () => root, onCharacterRename });
    const post = (path: string, body: unknown) => app.request(`/api/books/book-1/jingwei${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const character = await (await post("/entries", { title: "雨生", aliases: ["阿雨"], category: "characters", contentMd: "主角" })).json();
    const overlap = await post("/entries", { title: "白雨生", category: "characters", contentMd: "另一角色" });
    expect(overlap.status).toBe(201);
    const outline = await (await post("/entries", { title: "第2章 计划", category: "outline", contentMd: "雨生进城", fields: { targetChapterNumber: 2 } })).json();
    await put(first, "雨生在第 1 章");
    await put(second, "雨生和白雨生");
    const params = { entryId: character.entry.id, oldName: "雨生", newName: "江澜", fromChapter: 2 };
    const previewResponse = await post("/character-rename/preview", params);
    expect(previewResponse.status).toBe(200);
    const preview = await previewResponse.json();
    expect(preview).toMatchObject({ chapters: [{ chapterNumber: 2, count: 1, outlineCount: 1 }], ambiguityWarning: expect.stringContaining("白雨生") });
    expect(onCharacterRename).not.toHaveBeenCalled();
    const response = await post("/character-rename/apply", { ...params, expectedRevision: preview.revision });
    expect(response.status).toBe(200);
    expect(onCharacterRename).toHaveBeenCalledExactlyOnceWith("book-1", [{ chapterNumber: 2, path: second, kind: "modified", wordCount: 6 }]);
    expect(await response.json()).toMatchObject({ chapterNumbers: [2], replacementCount: 1, entry: { title: "江澜", aliases: ["阿雨", "雨生"] } });
    expect(await get(first)).toBe("雨生在第 1 章");
    expect(await get(second)).toBe("江澜和白雨生");
    const row = storage.sqlite.prepare<{ content_md: string }>("SELECT content_md FROM story_jingwei_entry WHERE id = ?").get(outline.entry.id);
    expect(row?.content_md).toBe("雨生进城");
  });
});

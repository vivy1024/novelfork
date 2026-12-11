import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as atomicWrite from "../writing-resource/atomic-write.js";
import { listTrashedChapters, moveChapterToTrash, purgeTrashedChapter, restoreTrashedChapter } from "./trash-store.js";

let root: string;
const chapter = "chapters/卷01/0002_雨.md";
const note = "story/annotations/chapter-0002.json";
const manuscript = "# 夜雨\n\n雨过天青。\n";
const notes = '{"chapterNumber":2,"annotations":[]}\n';
const index = "chapters/index.json";

async function put(path: string, text: string) {
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, text);
}
function get(path: string) { return readFile(join(root, path), "utf8"); }
function row(number: number, fileName: string) { return { number, fileName, title: "夜雨", updatedAt: "2026-01-01T00:00:00Z", wordCount: 4, audit: { status: "ok" } }; }

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "novelfork-trash-test-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("章节回收站", () => {
  it("空回收站的读取不建目录", async () => {
    expect(await listTrashedChapters(root)).toEqual([]);
    expect(await readdir(root)).toEqual([]);
  });

  it("回收中间章不重排；原位恢复正文、索引元数据及旁批", async () => {
    const rows = [row(2, "卷01/0002_雨.md"), row(3, "卷01/0003_路.md")];
    await put(index, JSON.stringify(rows));
    await put(chapter, manuscript);
    await put(note, notes);
    const entry = await moveChapterToTrash(root, { chapterNumber: 2 });
    expect(entry).toMatchObject({ chapterNumber: 2, title: "夜雨", wordCount: 4, relativePath: chapter, volumeDirectory: "卷01" });
    expect(JSON.parse(await get(index))).toEqual([rows[1]]);
    await expect(get(chapter)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(get(note)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await get(`.novelfork/trash/${entry.trashId}.md`)).toBe(manuscript);
    expect(await listTrashedChapters(root)).toEqual([entry]);
    await restoreTrashedChapter(root, entry.trashId);
    expect(await get(chapter)).toBe(manuscript);
    expect(await get(note)).toBe(notes);
    expect(JSON.parse(await get(index))).toEqual(rows);
    expect(await listTrashedChapters(root)).toEqual([]);
  });

  it("同一章号改用新标题也会冲突，覆盖前把新稿保留在回收站", async () => {
    await put(chapter, manuscript);
    const entry = await moveChapterToTrash(root, { relativePath: chapter });
    const replacement = "chapters/卷01/0002_重写.md";
    await put(replacement, "新版");
    await expect(restoreTrashedChapter(root, entry.trashId)).rejects.toMatchObject({ statusCode: 409, code: "CHAPTER_TRASH_RESTORE_CONFLICT" });
    expect(await get(replacement)).toBe("新版");
    expect(await restoreTrashedChapter(root, entry.trashId, { overwrite: true })).toMatchObject({ displacedRelativePath: replacement });
    const [displaced] = await listTrashedChapters(root);
    expect(displaced?.relativePath).toBe(replacement);
    expect(await get(`.novelfork/trash/${displaced!.trashId}.md`)).toBe("新版");
    expect(await get(chapter)).toBe(manuscript);
    await purgeTrashedChapter(root, displaced!.trashId);
    expect(await listTrashedChapters(root)).toEqual([]);
    await expect(get(`.novelfork/trash/${displaced!.trashId}.md`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([false, true])("覆盖恢复写旁批失败时，按实际版本回滚（外部编辑：%s）", async (externalEdit) => {
    const originalRow = row(2, "卷01/0002_雨.md");
    await put(index, JSON.stringify([originalRow]));
    await put(chapter, manuscript);
    await put(note, notes);
    const entry = await moveChapterToTrash(root, { relativePath: chapter });
    const replacementBody = "# 现稿\n\n窗外是晴天。\n";
    const replacementNotes = '{"chapterNumber":2,"annotations":[],"version":1}\n';
    const replacementRow = { ...originalRow, title: "现稿" };
    await put(index, JSON.stringify([replacementRow]));
    await put(chapter, replacementBody);
    await put(note, replacementNotes);

    const write = atomicWrite.writeFileAtomic;
    const fault = vi.spyOn(atomicWrite, "writeFileAtomic").mockImplementation(async (path, content) => {
      if (path === join(root, note) && content === notes) {
        if (externalEdit) await put(chapter, "外部编辑的新正文");
        throw new Error("旁批写入失败");
      }
      return write(path, content);
    });
    try {
      const restore = restoreTrashedChapter(root, entry.trashId, { overwrite: true });
      if (externalEdit) await expect(restore).rejects.toMatchObject({ code: "CHAPTER_TRASH_ROLLBACK_INCOMPLETE" });
      else await expect(restore).rejects.toThrow("旁批写入失败");
    } finally { fault.mockRestore(); }

    const pending = await listTrashedChapters(root);
    const copies = new Map(await Promise.all(pending.map(async ({ trashId }) => [trashId, await get(`.novelfork/trash/${trashId}.md`)] as const)));
    expect(copies.get(entry.trashId)).toBe(manuscript);
    if (externalEdit) {
      expect(await get(chapter)).toBe("外部编辑的新正文");
      expect([...copies.values()]).toContain(replacementBody);
      expect(JSON.parse(await get(index))).toEqual([]);
      await expect(get(note)).rejects.toMatchObject({ code: "ENOENT" });
    } else {
      expect(await get(chapter)).toBe(replacementBody);
      expect(await get(note)).toBe(replacementNotes);
      expect(JSON.parse(await get(index))).toEqual([replacementRow]);
      expect(pending).toEqual([entry]);
    }
  });

  it("另存到自选章号，同卷迁移旁批，不覆盖原位置", async () => {
    await put(chapter, manuscript);
    await put(note, notes);
    const entry = await moveChapterToTrash(root, { relativePath: chapter });
    await put(chapter, "重写稿");
    const restored = await restoreTrashedChapter(root, entry.trashId, { newChapterNumber: 5 });
    expect(restored.relativePath).toBe("chapters/卷01/0005_夜雨.md");
    expect(await get(restored.relativePath)).toBe(manuscript);
    expect(await get(chapter)).toBe("重写稿");
    expect(JSON.parse(await get("story/annotations/chapter-0005.json")).chapterNumber).toBe(5);
  });

  it("无法无损解码稿件时原样保留文件", async () => {
    const target = join(root, chapter);
    await mkdir(dirname(target), { recursive: true });
    const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0xff]);
    await writeFile(target, bytes);
    await expect(moveChapterToTrash(root, { chapterNumber: 2 })).rejects.toMatchObject({ code: "CHAPTER_TRASH_INVALID_ENCODING" });
    expect(await readFile(target)).toEqual(bytes);
    expect(await listTrashedChapters(root)).toEqual([]);
  });

  it("拒绝越界路径，不覆写损坏索引", async () => {
    await put(index, "not-json");
    await put(chapter, manuscript);
    await expect(moveChapterToTrash(root, { relativePath: "chapters/../other.md" })).rejects.toMatchObject({ statusCode: 403 });
    await expect(moveChapterToTrash(root, { chapterNumber: 2 })).rejects.toMatchObject({ code: "CHAPTER_TRASH_INVALID_INDEX" });
    expect(await get(index)).toBe("not-json");
    expect(await get(chapter)).toBe(manuscript);
  });
});

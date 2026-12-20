import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { chapterAnnotationsRevision } from "../engine/chapter-annotations/store.js";
import { moveChapterToTrash, purgeTrashedChapter, restoreTrashedChapter } from "../engine/chapter-trash/trash-store.js";
import { createChapterAnnotationsRouter } from "./chapter-annotations.js";

const tempDirs: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function listTree(root: string): Promise<string[]> {
  const result: string[] = [];
  const walk = async (relative: string): Promise<void> => {
    const entries = await readdir(join(root, relative), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      result.push(path);
      if (entry.isDirectory()) await walk(path);
    }
  };
  await walk("");
  return result.sort();
}

function annotation(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    quote: "韩立走进药园",
    quoteOffset: 12,
    kind: "instruction",
    text: `批注 ${id}`,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    ...overrides,
  };
}

async function setup(existingChapter?: number) {
  const bookRoot = await tempDir("novelfork-annotations-");
  const chaptersRoot = join(bookRoot, "chapters");
  await mkdir(chaptersRoot, { recursive: true });
  if (existingChapter !== undefined) {
    const stem = String(existingChapter).padStart(4, "0");
    await writeFile(join(chaptersRoot, `${stem}_药园.md`), "韩立走进药园。", "utf8");
  }
  const router = createChapterAnnotationsRouter({ resolveBookRoot: () => bookRoot });
  const url = (chapter: string | number) => `/api/books/book-1/chapters/${chapter}/annotations`;
  const put = (chapter: string | number, body: unknown) =>
    router.request(url(chapter), { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { bookRoot, router, url, put };
}

describe("createChapterAnnotationsRouter", () => {
  it("GET 零写入：文件不存在返回空数组与 revision missing，不建文件也不建目录", async () => {
    const { bookRoot, router, url } = await setup();
    const before = await listTree(bookRoot);
    const response = await router.request(url(3));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ bookId: "book-1", chapterNumber: 3, version: 1, annotations: [], revision: "missing" });
    expect(await listTree(bookRoot)).toEqual(before);
    await expect(stat(join(bookRoot, "story"))).rejects.toThrow();
  });

  it("正文不存在时拒绝旁批保存，不生成孤立旁批文件", async () => {
    const { bookRoot, put } = await setup();
    const before = await listTree(bookRoot);
    const response = await put(3, { revision: "missing", annotations: [annotation("a")] });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "CHAPTER_ANNOTATIONS_CHAPTER_MISSING" } });
    expect(await listTree(bookRoot)).toEqual(before);
  });

  it("PUT 后 GET 一致：落盘为带 version 的每章文件，保留锚点、类型、内容与时间字段", async () => {
    const { bookRoot, router, url, put } = await setup(3);
    const saved = await put(3, { revision: "missing", annotations: [annotation("a"), annotation("b", { kind: "note", sentAt: "2026-01-03T00:00:00.000Z" })] });
    expect(saved.status).toBe(200);
    const savedBody = await saved.json() as { revision: string; annotations: unknown[] };
    expect(savedBody.annotations).toHaveLength(2);
    expect(savedBody.revision).not.toBe("missing");

    const raw = await readFile(join(bookRoot, "story", "annotations", "chapter-0003.json"), "utf8");
    expect(JSON.parse(raw)).toEqual({ version: 1, chapterNumber: 3, annotations: [annotation("a"), annotation("b", { kind: "note", sentAt: "2026-01-03T00:00:00.000Z" })] });
    expect(savedBody.revision).toBe(chapterAnnotationsRevision(raw));

    const loaded = await (await router.request(url(3))).json() as { revision: string; annotations: unknown[] };
    expect(loaded.revision).toBe(savedBody.revision);
    expect(loaded.annotations).toEqual(savedBody.annotations);
    // 其他章互不相串
    expect((await (await router.request(url(4))).json() as { annotations: unknown[] }).annotations).toEqual([]);
  });

  it("revision 不一致返回 409（带 currentRevision 与 explanation），磁盘不被覆盖", async () => {
    const { bookRoot, put } = await setup(5);
    const first = await (await put(5, { revision: "missing", annotations: [annotation("a")] })).json() as { revision: string };
    const path = join(bookRoot, "story", "annotations", "chapter-0005.json");
    const before = await readFile(path, "utf8");

    // 另一个窗口以旧基准（missing）再存一次
    const stale = await put(5, { revision: "missing", annotations: [annotation("x")] });
    expect(stale.status).toBe(409);
    const body = await stale.json() as { error: { code: string }; currentRevision: string; explanation: Record<string, string> };
    expect(body.error.code).toBe("CHAPTER_ANNOTATIONS_REVISION_CONFLICT");
    expect(body.currentRevision).toBe(first.revision);
    expect(body.explanation.whatHappened).toBeTruthy();
    expect(body.explanation.whyItMatters).toBeTruthy();
    expect(body.explanation.suggestedAction).toBeTruthy();
    expect(await readFile(path, "utf8")).toBe(before);

    // 带上最新 revision 就能存
    expect((await put(5, { revision: first.revision, annotations: [annotation("a"), annotation("x")] })).status).toBe(200);
  });

  it("坏条目逐条丢弃；清空整章时删掉文件、revision 回到 missing", async () => {
    const { bookRoot, put } = await setup(6);
    const saved = await (await put(6, {
      revision: "missing",
      annotations: [null, { id: "x" }, { id: "good", quote: "锚点", kind: "随便", text: "内容", quoteOffset: "oops" }, annotation("good")],
    })).json() as { revision: string; annotations: Array<{ id: string; kind: string; quoteOffset?: number }> };
    expect(saved.annotations).toHaveLength(1);
    expect(saved.annotations[0]).toMatchObject({ id: "good", kind: "note" });
    expect(saved.annotations[0].quoteOffset).toBeUndefined();

    const cleared = await (await put(6, { revision: saved.revision, annotations: [] })).json() as { revision: string; annotations: unknown[] };
    expect(cleared).toMatchObject({ revision: "missing", annotations: [] });
    await expect(stat(join(bookRoot, "story", "annotations", "chapter-0006.json"))).rejects.toThrow();
  });

  it("换稿后相同旁批内容也不接受旧修订号，普通改字、清空旁批和清除回收记录不换稿", async () => {
    const { bookRoot, put, router, url } = await setup(7);
    const read = async () => (await (await router.request(url(7))).json()) as { revision: string };
    const note = annotation("a");
    await put(7, { revision: "missing", annotations: [note] });
    const original = await read();
    const first = await moveChapterToTrash(bookRoot, { chapterNumber: 7 });
    await writeFile(join(bookRoot, "chapters/0007_药园.md"), "第二稿");
    const replacement = await read();
    expect(replacement.revision).not.toBe("missing");
    expect((await put(7, { revision: "missing", annotations: [note] })).status).toBe(409);
    await writeFile(join(bookRoot, "chapters/0007_药园.md"), "第二稿正常改字");
    expect((await put(7, { revision: replacement.revision, annotations: [note] })).status).toBe(200);
    const second = await read();
    await restoreTrashedChapter(bookRoot, first.trashId, { overwrite: true });
    const restored = await read();
    for (const stale of [original, second]) {
      const result = await put(7, { revision: stale.revision, annotations: [] });
      expect(result.status).toBe(409);
      expect(await result.json()).toMatchObject({ error: { code: "CHAPTER_ANNOTATIONS_MANUSCRIPT_CHANGED" } });
    }
    const cleared = await put(7, { revision: restored.revision, annotations: [] });
    expect(cleared.status).toBe(200);
    const clearedRevision = (await cleared.json() as { revision: string }).revision;
    expect(clearedRevision).not.toBe(replacement.revision);
    const [displaced] = JSON.parse(await readFile(join(bookRoot, ".novelfork/trash/index.json"), "utf8"));
    await purgeTrashedChapter(bookRoot, displaced.trashId);
    expect((await read()).revision).toBe(clearedRevision);
    expect((await put(7, { revision: clearedRevision, annotations: [note] })).status).toBe(200);
  });

  it("旧版裸数组旁批另存到新章时仍可读取，不混入被替换章节的旁批", async () => {
    const { bookRoot, router, url } = await setup(3);
    await mkdir(join(bookRoot, "story/annotations"), { recursive: true });
    const raw = JSON.stringify([annotation("legacy")]);
    await writeFile(join(bookRoot, "story/annotations/chapter-0003.json"), raw);
    const entry = await moveChapterToTrash(bookRoot, { chapterNumber: 3 });
    await restoreTrashedChapter(bookRoot, entry.trashId, { newChapterNumber: 5 });
    expect(await readFile(join(bookRoot, "story/annotations/chapter-0005.json"), "utf8")).toBe(raw);
    expect(await (await router.request(url(5))).json()).toMatchObject({ annotations: [annotation("legacy")] });
  });

  it("稿件标记路径越界或已损坏时，不能降级成未换稿", async () => {
    const { bookRoot, put, router, url } = await setup(2);
    const outside = await tempDir("novelfork-annotations-id-");
    const metadata = join(bookRoot, ".novelfork");
    const directory = join(metadata, "chapter-generations");
    await mkdir(metadata);
    await symlink(outside, directory, "junction");
    expect((await router.request(url(2))).status).toBe(403);
    expect((await put(2, { revision: "missing", annotations: [annotation("a")] })).status).toBe(403);
    expect(await readdir(outside)).toEqual([]);
    await rm(directory, { recursive: true });
    await mkdir(directory);
    await writeFile(join(directory, "2.txt"), "无法识别");
    expect((await router.request(url(2))).status).toBe(503);
    expect((await put(2, { revision: "missing", annotations: [annotation("a")] })).status).toBe(503);
  });

  it("越界章号与残缺请求体被拒绝，且不写盘", async () => {
    const { bookRoot, router, url, put } = await setup();
    const before = await listTree(bookRoot);
    for (const chapter of ["0", "-1", "abc", "3.5", "03", "1e3", "..%2F..%2Fescape"]) {
      expect((await router.request(url(chapter))).status, `GET ${chapter}`).toBe(400);
      expect((await put(chapter, { revision: "missing", annotations: [annotation("a")] })).status, `PUT ${chapter}`).toBe(400);
    }
    // `%2E%2E` 在 URL 解析时就折叠成上级目录，根本匹配不到旁批路由。
    expect((await put("%2E%2E", { revision: "missing", annotations: [annotation("a")] })).status).toBe(404);
    expect((await put(3, { annotations: [annotation("a")] })).status).toBe(400);
    expect((await put(3, { revision: "missing", annotations: "不是数组" })).status).toBe(400);
    expect((await router.request(url(3), { method: "PUT", headers: { "content-type": "application/json" }, body: "{坏 JSON" })).status).toBe(400);
    expect(await listTree(bookRoot)).toEqual(before);
  });

  it("story 是指向书外的目录联接时拒绝读写（403），书外不落任何文件", async () => {
    const { bookRoot, router, url, put } = await setup();
    const outside = await tempDir("novelfork-annotations-outside-");
    await symlink(outside, join(bookRoot, "story"), "junction");

    const read = await router.request(url(3));
    expect(read.status).toBe(403);
    expect((await read.json() as { error: { code: string } }).error.code).toBe("CHAPTER_ANNOTATIONS_PATH_OUTSIDE_BOOK");
    expect((await put(3, { revision: "missing", annotations: [annotation("a")] })).status).toBe(403);
    expect(await readdir(outside)).toEqual([]);
  });

  it("整份读不懂的旧文件：GET 给出 warning 不写盘；下次保存先留 .corrupt- 备份再覆盖", async () => {
    const { bookRoot, router, url, put } = await setup(7);
    const dir = join(bookRoot, "story", "annotations");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "chapter-0007.json"), "{ 坏掉的 JSON", "utf8");

    const loaded = await (await router.request(url(7))).json() as { annotations: unknown[]; revision: string; warning?: { code: string } };
    expect(loaded.annotations).toEqual([]);
    expect(loaded.warning?.code).toBe("CHAPTER_ANNOTATIONS_UNREADABLE");
    expect(await readdir(dir)).toEqual(["chapter-0007.json"]);

    expect((await put(7, { revision: loaded.revision, annotations: [annotation("a")] })).status).toBe(200);
    const names = await readdir(dir);
    expect(names).toContain("chapter-0007.json");
    const backup = names.find((name) => name.startsWith("chapter-0007.json.corrupt-"));
    expect(backup).toBeTruthy();
    expect(await readFile(join(dir, backup!), "utf8")).toBe("{ 坏掉的 JSON");
  });

  it("内容与磁盘一致时不重写文件", async () => {
    const { bookRoot, put } = await setup(8);
    const first = await (await put(8, { revision: "missing", annotations: [annotation("a")] })).json() as { revision: string };
    const path = join(bookRoot, "story", "annotations", "chapter-0008.json");
    const mtimeBefore = (await stat(path)).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const again = await (await put(8, { revision: first.revision, annotations: [annotation("a")] })).json() as { revision: string };
    expect(again.revision).toBe(first.revision);
    expect((await stat(path)).mtimeMs).toBe(mtimeBefore);
  });
});

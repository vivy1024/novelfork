import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { writeChapterIndex } from "./chapter-layout.js";
import { createEvidenceSourceResolver } from "./evidence-source.js";

let root: string;
const chapter = { number: 1, title: "回信", fileName: "0001_回信.md", wordCount: 10, updatedAt: new Date().toISOString() };
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nf-evidence-"));
  await writeChapterIndex(root, [chapter, { ...chapter, number: 2, fileName: "0002_失踪.md" }]);
  await writeFile(join(root, "chapters", chapter.fileName), "灯灭了。桥还在。灯灭了。");
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("同一章多份依据只给唯一原句，改稿后新请求不沿用缓存", async () => {
  const source = await createEvidenceSourceResolver(root);
  expect(await Promise.all([source(1, " 灯灭了。"), source(1, "桥还在。"), source(1, "旧句"), source(2, "旧句")])).toEqual([
    { chapterAvailable: true }, { chapterAvailable: true, quote: "桥还在。" }, { chapterAvailable: true }, { chapterAvailable: false },
  ]);
  await writeFile(join(root, "chapters", chapter.fileName), "雾已散。灯灭了。");
  expect(await (await createEvidenceSourceResolver(root))(1, "桥还在。")).toEqual({ chapterAvailable: true });
});

it("不回退到外部路径、重号章节或损坏的索引，也不改写索引", async () => {
  await writeFile(join(root, "外部.md"), "不应读取");
  await writeChapterIndex(root, [chapter, { ...chapter }, { ...chapter, number: 3, fileName: "../外部.md" }]);
  const source = await createEvidenceSourceResolver(root);
  expect(await source(1, "桥还在。")).toEqual({ chapterAvailable: false });
  expect(await source(3, "不应读取")).toEqual({ chapterAvailable: false });
  const index = join(root, "chapters", "index.json");
  await writeFile(index, "{");
  expect(await (await createEvidenceSourceResolver(root))(1)).toEqual({ chapterAvailable: false });
  expect(await readFile(index, "utf8")).toBe("{");
});

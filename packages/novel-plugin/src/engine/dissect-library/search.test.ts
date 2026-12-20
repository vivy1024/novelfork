// @vitest-environment node
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  buildDissectLibrary, deleteDissectBook, getDissectChapterPair, getDissectLibraryTree, saveDissectDocument,
} from "./dissect-library.js";
import { searchDissectLibrary } from "./search.js";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "dissect-search-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const folder = "story/dissect-library/小说/样书";
const search = (q: string, kind: "all" | "knowledge" | "novel" = "all") => searchDissectLibrary(root, { q, kind, limit: 30 });

it("按阅读器段号命中小说、知识书、批注、技法、研究笔记与库根横评", async () => {
  await buildDissectLibrary(root, { bookTitle: "样书", text: "第1章 起\n窗外。\n第2章 承\n起身。\n转头。\n\n古桥[A+B]。" });
  await buildDissectLibrary(root, { bookTitle: "讲义", bookKind: "knowledge", text: "第一章 布局\n引入。\n古桥[A+B]。" });
  const annotation = `${folder}/精读/批注/第0002章.md`;
  const note = `${folder}/研究笔记/精读第2章-01.md`;
  const report = `${folder}/报告/技法库.md`;
  const comparison = "story/dissect-library/研究笔记/横评-abc.md";
  await saveDissectDocument(root, annotation, "# 章评\n### [2-2]\n古桥[A+B]。\n> **批注**：暗线呼应 [1-1]。\n## 跨章查证\n旁证。");
  await saveDissectDocument(root, note, "# 研究\n暗线呼应。");
  await saveDissectDocument(root, comparison, "# 横评\n暗线呼应。");
  await saveDissectDocument(root, report, "| 2 | 暗线呼应 | 原句 |\n");
  const sourceHits = (await search("[a+b]")).hits.filter(hit => hit.type === "source");
  expect(sourceHits).toMatchObject([
    { slug: "样书", chapterNumber: 2, paragraph: 2, path: null, snippet: "古桥[A+B]。" },
    { slug: "讲义", chapterNumber: 1, paragraph: 2, path: null, snippet: "古桥[A+B]。" },
  ]);
  for (const hit of sourceHits) {
    const pair = await getDissectChapterPair(root, hit.slug!, hit.chapterNumber!);
    expect(pair.paragraphs[hit.paragraph! - 1]).toBe(hit.snippet);
  }
  expect((await search("暗线呼应")).hits).toMatchObject([
    { type: "annotation", slug: "样书", chapterNumber: 2, paragraph: 2, path: annotation },
    { type: "note", slug: "样书", chapterNumber: 2, paragraph: null, path: note },
    { type: "technique", slug: "样书", chapterNumber: 2, path: report },
    { type: "note", slug: null, bookKind: null, chapterNumber: null, path: comparison },
  ]);
  expect((await search("旁证")).hits[0]?.paragraph).toBeNull();
  expect((await search("暗线呼应", "knowledge")).hits).toEqual([]);
  expect((await search("暗线呼应", "novel")).hits).toHaveLength(3);
});

it("同名不同个人根互不可见，外部原文变动、保存、删除和重建后立即可见", async () => {
  const other = join(root, "other");
  await mkdir(other);
  await buildDissectLibrary(other, { bookTitle: "样书", text: "甲方独有。" });
  await buildDissectLibrary(root, { bookTitle: "样书", text: "乙方独有。" });
  expect((await searchDissectLibrary(other, { q: "甲方", limit: 1, kind: "all" })).hits[0]?.slug).toBe("样书");
  expect((await search("甲方")).hits).toEqual([]);
  expect((await search("乙方")).hits[0]?.type).toBe("source");
  await writeFile(join(root, folder, "_source.txt"), "丙方新文。");
  expect((await getDissectChapterPair(root, "样书", 1)).sourceText).toBe("丙方新文。");
  expect((await search("丙方")).hits[0]?.type).toBe("source");
  const note = `${folder}/研究笔记/摘要.md`;
  await saveDissectDocument(root, note, "第一次记录");
  expect((await search("第一次记录")).hits).toHaveLength(1);
  await saveDissectDocument(root, note, "第二次记录");
  expect((await search("第一次记录")).hits).toHaveLength(0);
  await deleteDissectBook(root, "样书");
  expect((await search("丙方")).hits).toEqual([]);
  await buildDissectLibrary(root, { bookTitle: "样书", text: "换书了。" });
  expect((await search("换书了")).hits[0]?.type).toBe("source");
});

it("不穿越笔记目录链接、文件硬链接和缓存后被替换的原文，不搜索原始参考文件", async () => {
  await buildDissectLibrary(root, { bookTitle: "样书", text: "缓存正文。" });
  expect((await search("缓存正文")).hits[0]?.type).toBe("source");
  const elsewhere = join(root, "非书库");
  await mkdir(elsewhere);
  const secret = join(elsewhere, "私有.md");
  await writeFile(secret, "不可外泄。");
  await symlink(elsewhere, join(root, folder, "研究笔记"), "junction");
  const source = join(root, folder, "_source.txt");
  await rm(source);
  await link(secret, source);
  await link(secret, join(root, "story/dissect-library", "受限.md"));
  expect((await search("不可外泄")).hits).toEqual([]);
  expect((await search("缓存正文")).hits.some(h => h.type === "source")).toBe(false);
  expect(JSON.stringify((await getDissectLibraryTree(root)).tree)).not.toContain("受限.md");
});

it("损坏的知识书索引不影响可读的分析，忽略内部 JSON 和超限文档", async () => {
  await buildDissectLibrary(root, { bookTitle: "讲义", bookKind: "knowledge", text: "第一章 布局\n引入。\n桥边。" });
  const path = "story/dissect-library/知识书/讲义";
  await writeFile(join(root, path, "_sections.json"), JSON.stringify({ sections: [null] }));
  const analysis = `${path}/学习分析/第1节.md`;
  await saveDissectDocument(root, analysis, "# 讲义\n> - 第 1 节 布局 · 段 2 · 定位原句：“桥边伏笔”\n<!-- NovelFork 知识书精华分析数据 v1 -->\n无效伏笔");
  await saveDissectDocument(root, `${path}/研究笔记/超限.md`, "伏笔" + "x".repeat(4 * 1024 * 1024));
  const result = await search("伏笔");
  expect(result.truncated).toBe(true);
  expect(result.hits).toMatchObject([{ type: "technique", slug: "讲义", path: analysis, chapterNumber: 1, paragraph: 2 }]);
});

it.runIf(process.env.NOVELFORK_BENCH_DISSECT === "1")("千章建库、目录树与跳章实测", async () => {
  const body = "山里的风带着潮气，石阶上都是昨夜落下的细叶。\n".repeat(135);
  const text = Array.from({ length: 1000 }, (_, i) => `第${i + 1}章 归来\n${body}落款编号${i + 1}。`).join("\n");
  const times: Record<string, number> = {};
  async function measure<T>(name: string, fn: () => Promise<T>) {
    const start = performance.now();
    const result = await fn();
    times[name] = Math.round((performance.now() - start) * 10) / 10;
    return result;
  }
  await measure("建库", () => buildDissectLibrary(root, { bookTitle: "千章", text }));
  const tree = await measure("首次树", () => getDissectLibraryTree(root));
  expect(tree.tree.children?.find(n => n.title === "小说")?.children?.[0]?.meta?.totalChapters).toBe(1000);
  await measure("重复树", () => getDissectLibraryTree(root));
  for (const n of [1000, 501, 2]) {
    const pair = await measure(`第${n}章`, () => getDissectChapterPair(root, "千章", n));
    expect(pair.sourceText).toContain(`落款编号${n}。`);
  }
  for (const n of [1000, 999]) {
    const result = await measure(`检索第${n}章`, () => searchDissectLibrary(root, { q: `落款编号${n}。`, kind: "all", limit: 30 }));
    expect(result.hits).toMatchObject([{ type: "source", chapterNumber: n, paragraph: 136 }]);
  }
  console.info("千章耗时（毫秒）", times, "原文字节", Buffer.byteLength(text));
}, 120_000);

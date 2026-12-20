/**
 * 拆书库「知识书」召回的纯读取契约：
 * - 无目录 / 无知识书 / 报告缺失都安静返回 null；
 * - 优先读《本书精华.md》，缺失时退《方法论清单.md》；
 * - 有 query 时关键词命中条目优先，未命中取最靠前核心要点；
 * - 总字数封顶、软链接跳过。
 */
import { mkdir, rm, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { extractQueryTokens, focusedKnowledgeExcerpt, loadKnowledgeBookGuidance } from "./knowledge-recall.js";

it("专项横评读取第七个手写小节，长条目保留命中处，模型材料不超过 2500 字", () => {
  const unrelated = Array.from({ length: 6 }, (_, i) => `## 无关${i}\n略。`).join("\n");
  const essence = `${unrelated}\n## 练习\n${"甲".repeat(3200)}人物对白中的停顿。${"乙".repeat(3200)}`;
  const catalog = "## 对白\n让称谓随距离改变。\n## 转场\n不要送入的例子。";
  const result = focusedKnowledgeExcerpt(essence, catalog, ["对白"]);
  expect(result?.excerpt.length).toBeLessThanOrEqual(2500);
  expect(result?.excerpt).toContain("人物对白中的停顿");
  expect(result?.excerpt).toContain("让称谓随距离改变");
  expect(result?.excerpt).not.toMatch(/无关|不要送入/u);
  expect(focusedKnowledgeExcerpt(essence, catalog, ["悬念"])).toBeNull();
});
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createBookRoot(): Promise<string> {
  const dir = join(tmpdir(), `novelfork-knowledge-recall-${crypto.randomUUID()}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

function essenceMarkdown(bookTitle: string, items: ReadonlyArray<{ title: string; body: string }>): string {
  const sections = items.map((item) => [
    `### ${item.title}`,
    "",
    `**核心方法** · 操作技巧`,
    "",
    item.body,
    "",
    "> 回看原文，自行核对",
    "> - 第 1 节 · 段 2 · 定位原句：“原文略”",
    "",
  ].join("\n")).join("\n");
  return [
    "---",
    '类型: "本书精华"',
    "---",
    `# 《${bookTitle}》本书精华`,
    "",
    "> 全书精华 · 已精炼 3 / 3 节。",
    "",
    "## 这本书能给你什么",
    "",
    "一本讲故事结构的书。",
    "",
    "## 值得掌握的核心内容",
    "",
    sections,
  ].join("\n");
}

async function plantKnowledgeBook(
  root: string,
  dirName: string,
  files: Record<"essence" | "catalog", string | null>,
): Promise<void> {
  const reportDir = join(root, "story", "dissect-library", "知识书", dirName, "报告");
  await mkdir(reportDir, { recursive: true });
  if (files.essence !== null) await writeFile(join(reportDir, "本书精华.md"), files.essence, "utf8");
  if (files.catalog !== null) await writeFile(join(reportDir, "方法论清单.md"), files.catalog, "utf8");
}

describe("loadKnowledgeBookGuidance：安静降级", () => {
  it("没有拆书库目录、目录为空、书内无报告时都返回 null", async () => {
    const root = await createBookRoot();
    expect(await loadKnowledgeBookGuidance(root)).toBeNull();

    await mkdir(join(root, "story", "dissect-library", "知识书"), { recursive: true });
    expect(await loadKnowledgeBookGuidance(root)).toBeNull();

    // 有一本书目录但没有任何报告文件。
    await mkdir(join(root, "story", "dissect-library", "知识书", "空书", "报告"), { recursive: true });
    expect(await loadKnowledgeBookGuidance(root)).toBeNull();
  });

  it("以下划线开头的内部目录不参与召回", async () => {
    const root = await createBookRoot();
    await plantKnowledgeBook(root, "_分类", {
      essence: essenceMarkdown("内部索引", [{ title: "不该出现", body: "内部文件内容。" }]),
      catalog: null,
    });
    expect(await loadKnowledgeBookGuidance(root)).toBeNull();
  });
});

describe("loadKnowledgeBookGuidance：读取与抽取", () => {
  it("优先读《本书精华.md》：按 ### 小节抽条目，剥掉 front matter 与原文定位引用行", async () => {
    const root = await createBookRoot();
    await plantKnowledgeBook(root, "雪花写作法", {
      essence: essenceMarkdown("雪花写作法", [
        { title: "一句话概括", body: "用一句话写出故事核心，不超过二十五字。" },
        { title: "三幕结构", body: "灾难推动情节，三幕各有一次大灾难。" },
      ]),
      catalog: null,
    });

    const guidance = await loadKnowledgeBookGuidance(root);
    expect(guidance).not.toBeNull();
    expect(guidance!.totalBooks).toBe(1);
    expect(guidance!.items[0]!.bookTitle).toBe("雪花写作法");
    expect(guidance!.items[0]!.sourcePath).toBe("story/dissect-library/知识书/雪花写作法/报告/本书精华.md");
    expect(guidance!.items[0]!.excerpt).toContain("一句话概括");
    expect(guidance!.items[0]!.excerpt).toContain("不超过二十五字");
    // 定位锚点引用行不进摘要。
    expect(guidance!.items[0]!.excerpt).not.toContain("回看原文");
    expect(guidance!.items[0]!.excerpt).not.toContain("定位原句");
    // front matter 不泄进摘要。
    expect(guidance!.items[0]!.excerpt).not.toContain("类型:");
    expect(guidance!.formattedText).toContain("【知识书参考 · 拆书库方法论】");
    expect(guidance!.formattedText).toContain("《雪花写作法》");
    expect(guidance!.charCount).toBe(guidance!.formattedText.length);
  });

  it("《本书精华.md》缺失时退《方法论清单.md》，按表格行抽条目", async () => {
    const root = await createBookRoot();
    await plantKnowledgeBook(root, "故事工程", {
      essence: null,
      catalog: [
        "# 《故事工程》方法论速查清单",
        "",
        "共 2 条核心条目。",
        "",
        "| # | 核心条目 | 主题 | 类型 | 解决什么问题 | 原文锚点 |",
        "| --- | --- | --- | --- | --- | --- |",
        "| 1 | 第一情节点 | 结构 | 操作技巧 | 主角何时不可回头 | 第3节 |",
        "| 2 | 中点转变 | 结构 | 理解与判断 | 被动变主动的拐点 | 第5节 |",
        "",
      ].join("\n"),
    });

    const guidance = await loadKnowledgeBookGuidance(root);
    expect(guidance).not.toBeNull();
    expect(guidance!.items[0]!.bookTitle).toBe("故事工程");
    expect(guidance!.items[0]!.excerpt).toContain("第一情节点");
    expect(guidance!.items[0]!.excerpt).toContain("主角何时不可回头");
  });
});

describe("loadKnowledgeBookGuidance：query 命中与预算", () => {
  it("关键词命中的条目排在未命中之前；命中书优先给命中条目", async () => {
    const root = await createBookRoot();
    await plantKnowledgeBook(root, "雪花写作法", {
      essence: essenceMarkdown("雪花写作法", [
        { title: "人物弧线", body: "主角从错误道德前提走向正确前提。" },
        { title: "场景清单", body: "每个场景列出视点人物、目标、冲突、挫折。" },
        { title: "大纲扩张", body: "一页纸大纲扩成四页。" },
      ]),
      catalog: null,
    });

    const guidance = await loadKnowledgeBookGuidance(root, { query: "本章写客栈冲突场景，主角受挫" });
    expect(guidance).not.toBeNull();
    const excerpt = guidance!.items[0]!.excerpt;
    // 「场景」命中场景清单条目，它必须出现在摘要里且排在最前。
    const sceneIndex = excerpt.indexOf("场景清单");
    expect(sceneIndex).toBeGreaterThanOrEqual(0);
    const arcIndex = excerpt.indexOf("人物弧线");
    if (arcIndex >= 0) expect(sceneIndex).toBeLessThan(arcIndex);
  });

  it("query 无任何命中时仍取最靠前的核心要点，不返回 null", async () => {
    const root = await createBookRoot();
    await plantKnowledgeBook(root, "雪花写作法", {
      essence: essenceMarkdown("雪花写作法", [
        { title: "一句话概括", body: "用一句话写出故事核心。" },
        { title: "三幕结构", body: "灾难推动情节。" },
      ]),
      catalog: null,
    });

    const guidance = await loadKnowledgeBookGuidance(root, { query: "写一章完全无关的烹饪日常" });
    expect(guidance).not.toBeNull();
    expect(guidance!.items[0]!.excerpt).toContain("一句话概括");
  });

  it("总字数封顶：maxChars 截断后摘录合计不超预算", async () => {
    const root = await createBookRoot();
    const longBody = "这是一条很长的方法论条目。".repeat(40);
    await plantKnowledgeBook(root, "甲书", {
      essence: essenceMarkdown("甲书", [
        { title: "长条目一", body: longBody },
        { title: "长条目二", body: longBody },
      ]),
      catalog: null,
    });
    await plantKnowledgeBook(root, "乙书", {
      essence: essenceMarkdown("乙书", [{ title: "乙条目", body: longBody }]),
      catalog: null,
    });

    const guidance = await loadKnowledgeBookGuidance(root, { maxChars: 600, maxBooks: 3 });
    expect(guidance).not.toBeNull();
    const totalExcerpt = guidance!.items.reduce((sum, item) => sum + item.excerpt.length, 0);
    expect(totalExcerpt).toBeLessThanOrEqual(600);
    expect(guidance!.items.length).toBeLessThanOrEqual(3);
  });

  it("软链接的书目录与报告文件被跳过", async () => {
    const root = await createBookRoot();
    const outside = join(tmpdir(), `novelfork-knowledge-outside-${crypto.randomUUID()}`);
    tempDirs.push(outside);
    await mkdir(join(outside, "报告"), { recursive: true });
    await writeFile(join(outside, "报告", "本书精华.md"), essenceMarkdown("越界书", [{ title: "越界", body: "不该被读到。" }]), "utf8");

    const libraryDir = join(root, "story", "dissect-library", "知识书");
    await mkdir(libraryDir, { recursive: true });
    let linked = true;
    try {
      await symlink(outside, join(libraryDir, "链接书"), { type: "junction" });
    } catch {
      linked = false;
    }
    if (!linked) return; // 无权限建链接的环境跳过该断言。
    expect(await loadKnowledgeBookGuidance(root)).toBeNull();
  });
});

describe("extractQueryTokens", () => {
  it("长中文词叠加 bigram；单字与标点不进词表", () => {
    const tokens = extractQueryTokens("写客栈冲突场景，主角受挫");
    expect(tokens).toContain("冲突");
    expect(tokens).toContain("场景");
    expect(tokens.length).toBeLessThanOrEqual(24);
    expect(tokens.every((token) => token.length >= 2)).toBe(true);
  });
});

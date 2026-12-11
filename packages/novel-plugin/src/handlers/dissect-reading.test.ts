/**
 * 全局共享拆书精读中心 handler 级集成测试：
 * reading_begin 方法卡下发、宿主拼原文、承重段/黑话打回、跨章引用一票否决 vs 查证放行、
 * 双重哈希手改拦截与 .bak 备份、横评野生数字熔断、安全素材卡脱敏、跨书共享发现。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  handleCompare,
  handleEvidenceLog,
  handleLookupParagraph,
  handleReadingBegin,
  handleReadingListBooks,
  handleReadingSave,
  handleReadingWindow,
  handleSafeReference,
  handleSearchEvidence,
} from "./dissect-reading.js";

let root: string;
let savedEnv: string | undefined;

const PARAGRAPHS = [
  "唐三站在村口，望着远处的山峦。",
  "父亲递给他一把生锈的铁锤。",
  "“记住，”父亲说道，“锤子在手里，命就在手里。”",
  "唐三点了点头。",
  "山风呼啸而过。",
  "他没有说话，只是把锤子握得更紧了。",
  "就在这时，村口传来一阵急促的马蹄声。",
  "一队黑衣骑士冲进村子。",
  "为首之人冷冷扫视众人。",
  "“谁是唐三？”",
];

function chapterText(index: number): string {
  if (index === 1) return PARAGRAPHS.join("\n\n");
  // 其余章用差异化文本，第 3 章埋「马蹄声」伏笔供跨章引用测试。
  // 注意：正文行不能以「第N章」开头——会被章标题正则误识别成新章。
  const filler = Array.from({ length: 8 }, (_, i) => `本章(${index})第${i + 1}段的日常推进，${index === 3 && i === 2 ? "远处又响起马蹄声。" : "人物各司其职。"}`);
  return filler.join("\n\n");
}

/** 建一个最小可用的拆书库目录（等价于 buildDissectLibrary 的关键产物）。 */
async function seedLibrary(bookRoot: string, title: string, chapterCount: number, extra = "") {
  const dir = join(bookRoot, "story", "dissect-library", "小说", title);
  await mkdir(dir, { recursive: true });
  const chapters = Array.from({ length: chapterCount }, (_, i) => `第${i + 1}章 章节${i + 1}\n\n${chapterText(i + 1)}`);
  await writeFile(join(dir, "_source.txt"), chapters.join("\n\n"), "utf8");
  await writeFile(
    join(dir, "_meta.json"),
    JSON.stringify({ bookTitle: title, bookKind: "novel", category: "仙侠", totalChapters: chapterCount, updatedAt: new Date().toISOString() }, null, 2),
    "utf8",
  );
  await writeFile(
    join(dir, "_chapters.json"),
    JSON.stringify({
      version: 2,
      chapters: Array.from({ length: chapterCount }, (_, i) => ({
        number: i + 1,
        title: `章节${i + 1}`,
        words: 2000 + i,
        tension: i + 1 === chapterCount ? 90 : 30,
        dialogueRatio: 0.4,
        hookCount: 1,
      })),
    }),
    "utf8",
  );
  void extra;
  return dir;
}

function deps() {
  return { bookRoot: root };
}

/** 构造一批能过质量门禁的批注（10 段，半数短批注，1/5 读者体感）。 */
function validAnnotations(paragraphCount = 10) {
  return Array.from({ length: paragraphCount }, (_, index) => ({
    paragraphIndex: index + 1,
    note: index % 2 === 0 ? "交代处境。" : `这一段写出人物的具体动作与选择，场景落点清晰，第${index + 1}步推进明确。`,
    ...(index % 5 === 0 ? { readerSense: "读者此刻会好奇后面要出什么事，悬着一口气。" } : {}),
  }));
}

const validReview = {
  mainline: "唐三要被点名，敌人进村，冲突将起",
  turningPoint: "马蹄声进村",
  hook: "谁是唐三——追杀钩",
  valueShift: "安稳日常 → 危机降临",
  conclusion: "真正的危机不需要预告，马蹄声比任何形容词都快",
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dissect-reading-handler-"));
  savedEnv = process.env.NOVELFORK_HOME;
  // 方法卡全局目录必须隔离到临时目录——绝不写真实 ~/.novelfork
  process.env.NOVELFORK_HOME = join(root, ".novelfork-home");
});

afterEach(async () => {
  if (savedEnv === undefined) delete process.env.NOVELFORK_HOME;
  else process.env.NOVELFORK_HOME = savedEnv;
  await rm(root, { recursive: true, force: true });
});

describe("全局共享拆书库发现", () => {
  it("列出当前书的拆书库（兼容既有单书数据布局）", async () => {
    await seedLibrary(root, "测试书", 5);
    const result = await handleReadingListBooks(deps());
    expect(result.ok).toBe(true);
    const books = (result.data?.books ?? []) as { bookTitle: string; scope: string }[];
    expect(books.map((book) => book.bookTitle)).toContain("测试书");
    expect(books[0]?.scope).toBe("current-book");
  });

  it("兄弟书的拆书库全局共享可见", async () => {
    // 结构：<booksRoot>/<分组>/当前书 与 <booksRoot>/<分组>/另一本书
    const group = join(root, "books");
    const currentBook = join(group, "当前书");
    const siblingBook = join(group, "另一本书");
    await mkdir(currentBook, { recursive: true });
    await seedLibrary(siblingBook, "共享书", 5);
    const result = await handleReadingListBooks({ bookRoot: currentBook });
    expect(result.ok).toBe(true);
    const books = (result.data?.books ?? []) as { bookTitle: string; scope: string }[];
    expect(books.map((book) => book.bookTitle)).toContain("共享书");
    expect(books.find((book) => book.bookTitle === "共享书")?.scope).toBe("shared");
  });
});

describe("reading_begin 精读会话", () => {
  it("下发《精读方法卡》并创建会话，短书全员进计划", async () => {
    await seedLibrary(root, "测试书", 12);
    const result = await handleReadingBegin(deps(), { bookTitle: "测试书" });
    expect(result.ok).toBe(true);
    const instructions = String(result.data?.instructions ?? "");
    // 方法卡内容随会话一次性下发
    expect(instructions).toContain("精读方法卡");
    expect(instructions).toContain("两步删减法");
    expect(instructions).toContain("黑话黑名单");
    expect(instructions).toContain("reading_window");
    expect(result.data?.planOrdinals).toHaveLength(12);
    expect(result.data?.nextOrdinal).toBe(1);
    // 会话已落盘
    const sessionRaw = await readFile(join(root, "story", "dissect-library", "小说", "测试书", "精读", "session.json"), "utf8");
    expect(JSON.parse(sessionRaw).version).toBe(1);
  });

  it("长书默认走千章漏斗抽样（预算内、含黄金三章）", async () => {
    await seedLibrary(root, "长书", 300);
    const result = await handleReadingBegin(deps(), { bookTitle: "长书" });
    expect(result.ok).toBe(true);
    expect(result.data?.funnel).toBe(true);
    const plan = result.data?.planOrdinals as number[];
    expect(plan.length).toBeLessThanOrEqual(30);
    expect(plan.slice(0, 3)).toEqual([1, 2, 3]);
  });

  it("找不到书时给出可共享书单提示", async () => {
    await seedLibrary(root, "在库书", 5);
    const result = await handleReadingBegin(deps(), { bookTitle: "不存在" });
    expect(result.ok).toBe(false);
    expect(result.summary).toContain("在库书");
  });
});

describe("reading_window 宿主拼原文", () => {
  it("窗口内每段带 [章-段] 锚点，正文与磁盘原文逐字一致", async () => {
    await seedLibrary(root, "测试书", 5);
    const result = await handleReadingWindow(deps(), { bookTitle: "测试书", ordinal: 1 });
    expect(result.ok).toBe(true);
    const content = String(result.data?.content ?? "");
    expect(content).toContain("[1-1] 唐三站在村口，望着远处的山峦。");
    expect(content).toContain("[1-10] “谁是唐三？”");
    // 宿主拼原文：全部 10 段原文一字不差都在窗口里
    for (const paragraph of PARAGRAPHS) expect(content).toContain(paragraph);
  });
});

describe("reading_save 质量门禁与落盘", () => {
  it("合格提交：成品 md 100% 含原文，记录 json 同步落盘，会话推进", async () => {
    await seedLibrary(root, "测试书", 5);
    await handleReadingBegin(deps(), { bookTitle: "测试书" });
    const result = await handleReadingSave(deps(), {
      bookTitle: "测试书",
      ordinal: 1,
      annotations: validAnnotations(),
      review: validReview,
    });
    expect(result.ok).toBe(true);
    const mdPath = join(root, "story", "dissect-library", "小说", "测试书", "精读", "批注", "第0001章.md");
    const md = await readFile(mdPath, "utf8");
    for (const paragraph of PARAGRAPHS) expect(md).toContain(paragraph);
    expect(md).toContain("### [1-1]");
    expect(md).toContain("**主线**");
    const recordRaw = await readFile(join(root, "story", "dissect-library", "小说", "测试书", "精读", "records", "第0001章.json"), "utf8");
    expect(JSON.parse(recordRaw).stats.paragraphs).toBe(10);
    expect((result.data?.completedOrdinals as number[]).includes(1)).toBe(true);
  });

  it("承重段超标打回且不写盘", async () => {
    await seedLibrary(root, "测试书", 5);
    const annotations = validAnnotations().map((a, i) => ({ ...a, isLoadBearing: i < 3 }));
    const result = await handleReadingSave(deps(), { bookTitle: "测试书", ordinal: 1, annotations, review: validReview });
    expect(result.ok).toBe(false);
    expect(result.error).toBe("reading-rejected");
    const problems = result.data?.problems as string[];
    expect(problems.some((p) => p.includes("承重段"))).toBe(true);
    // 打回不落盘
    await expect(readFile(join(root, "story", "dissect-library", "小说", "测试书", "精读", "批注", "第0001章.md"), "utf8")).rejects.toThrow();
  });

  it("黑话拦截打回", async () => {
    await seedLibrary(root, "测试书", 5);
    const annotations = validAnnotations().map((a, i) => (i === 0 ? { ...a, note: "这里满足了读者的期待视野。" } : a));
    const result = await handleReadingSave(deps(), { bookTitle: "测试书", ordinal: 1, annotations, review: validReview });
    expect(result.ok).toBe(false);
    expect((result.data?.problems as string[]).some((p) => p.includes("期待视野"))).toBe(true);
  });

  it("跨章未查证引用一票否决；lookup_paragraph 查证后放行", async () => {
    await seedLibrary(root, "测试书", 5);
    const annotations = validAnnotations().map((a, i) =>
      i === 0 ? { ...a, note: "这里回收第 3 章段 3 埋下的马蹄声伏笔，两处对照明显。" } : a,
    );
    const payload = { bookTitle: "测试书", ordinal: 1, annotations, review: validReview };
    const rejected = await handleReadingSave(deps(), payload);
    expect(rejected.ok).toBe(false);
    expect((rejected.data?.problems as string[]).some((p) => p.includes("一票否决"))).toBe(true);
    expect((rejected.data?.uncitedReferences as { ordinal: number }[]).some((cite) => cite.ordinal === 3)).toBe(true);

    // 查证：回读第 3 章段 1–5（含段 3），登记进证据档案
    const lookup = await handleLookupParagraph(deps(), { bookTitle: "测试书", ordinal: 3, segmentFrom: 1, segmentTo: 5 });
    expect(lookup.ok).toBe(true);
    expect(String(lookup.data?.content ?? "")).toContain("[3-3]");

    // 原样重交 → 放行
    const accepted = await handleReadingSave(deps(), payload);
    expect(accepted.ok).toBe(true);

    // 证据档案里能看到回读登记
    const evidence = await handleEvidenceLog(deps(), { bookTitle: "测试书" });
    expect(evidence.ok).toBe(true);
    expect(String(evidence.data?.content ?? "")).toContain("[3] 段 1–5");
  });

  it("search_evidence 命中登记后引用对应段放行", async () => {
    await seedLibrary(root, "测试书", 5);
    const search = await handleSearchEvidence(deps(), { bookTitle: "测试书", query: "马蹄声" });
    expect(search.ok).toBe(true);
    const hits = search.data?.hits as { ordinal: number; segment: number }[];
    expect(hits.length).toBeGreaterThan(0);
    const hit = hits.find((h) => h.ordinal === 3);
    expect(hit).toBeDefined();

    const annotations = validAnnotations().map((a, i) =>
      i === 0 ? { ...a, note: `与第 ${hit!.ordinal} 章段 ${hit!.segment} 的马蹄声呼应。` } : a,
    );
    const result = await handleReadingSave(deps(), { bookTitle: "测试书", ordinal: 1, annotations, review: validReview });
    expect(result.ok).toBe(true);
  });
});

describe("双重哈希手改保护", () => {
  it("作者手改产物后拒绝静默覆盖；force 时留存 .bak 副本", async () => {
    await seedLibrary(root, "测试书", 5);
    const payload = { bookTitle: "测试书", ordinal: 1, annotations: validAnnotations(), review: validReview };
    const first = await handleReadingSave(deps(), payload);
    expect(first.ok).toBe(true);

    const mdPath = join(root, "story", "dissect-library", "小说", "测试书", "精读", "批注", "第0001章.md");
    // 模拟作者在阅读器里手改
    const original = await readFile(mdPath, "utf8");
    await writeFile(mdPath, `${original}\n\n> 作者亲笔：这段点评我改过了。\n`, "utf8");

    // 重跑被拒
    const blocked = await handleReadingSave(deps(), payload);
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toBe("user-modified");
    expect(blocked.summary).toContain("forceOverwriteUserEdits");
    // 文件未被覆盖，作者手改内容还在
    expect(await readFile(mdPath, "utf8")).toContain("作者亲笔");

    // 显式 force：留存 .bak 后覆盖
    const forced = await handleReadingSave(deps(), { ...payload, forceOverwriteUserEdits: true });
    expect(forced.ok).toBe(true);
    expect(forced.data?.userModifiedOverwritten).toBe(true);
    const backups = (await readdir(join(root, "story", "dissect-library", "小说", "测试书", "精读", "批注"))).filter((name) => name.endsWith(".bak"));
    expect(backups.length).toBe(1);
    // .bak 里保存的是作者手改版
    expect(await readFile(join(root, "story", "dissect-library", "小说", "测试书", "精读", "批注", backups[0]!), "utf8")).toContain("作者亲笔");
    // 正式文件回到 AI 拼装版
    expect(await readFile(mdPath, "utf8")).not.toContain("作者亲笔");
  });

  it("未手改时重复保存不拦截（幂等重跑）", async () => {
    await seedLibrary(root, "测试书", 5);
    const payload = { bookTitle: "测试书", ordinal: 1, annotations: validAnnotations(), review: validReview };
    expect((await handleReadingSave(deps(), payload)).ok).toBe(true);
    expect((await handleReadingSave(deps(), payload)).ok).toBe(true);
  });
});

describe("横评零正文与野生数字熔断", () => {
  it("第一步只给数字账本；带 draft 校验，野生数字熔断打回", async () => {
    await seedLibrary(root, "甲书", 30);
    const group = join(root, "books");
    const currentBook = join(group, "当前书");
    await mkdir(currentBook, { recursive: true });
    const sibling = join(group, "另一本书");
    await seedLibrary(sibling, "乙书", 30);

    const callDeps = { bookRoot: currentBook };
    // 甲书也挪进共享范围：在当前书里建库
    await seedLibrary(currentBook, "甲书", 30);

    const ledgerResult = await handleCompare(callDeps, { bookTitles: ["甲书", "乙书"] });
    expect(ledgerResult.ok).toBe(true);
    const ledgerText = String(ledgerResult.data?.ledgerText ?? "");
    expect(ledgerText).toContain("甲书");
    expect(ledgerText).toContain("乙书");
    expect(ledgerText).toContain("账本");

    // 合法数字的草稿通过
    const goodDraft = "甲书 30 章与乙书 30 章对比，第 30 章张力 90 分是全书峰值。";
    const pass = await handleCompare(callDeps, { bookTitles: ["甲书", "乙书"], draft: goodDraft });
    expect(pass.ok).toBe(true);

    // 野生数字熔断
    const badDraft = "甲书均章 9999 字，张力峰值 188 分，远超乙书。";
    const blocked = await handleCompare(callDeps, { bookTitles: ["甲书", "乙书"], draft: badDraft });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toBe("wild-numbers");
    expect(blocked.summary).toContain("野生数字");
    expect(blocked.summary).toContain("9999");
  });
});

describe("防洗稿安全素材卡", () => {
  it("专名脱敏为槽位词，卡面带防照抄护栏", async () => {
    await seedLibrary(root, "测试书", 5);
    const result = await handleSafeReference(deps(), {
      bookTitle: "测试书",
      techniqueCut: "先抑后扬：压制三拍再兑现",
      beats: ["主角被黑衣骑士围堵", "主角握锤不出手", "最后一刻反杀立威"],
      material: "唐三握着锤子站在村口，黑衣骑士为首之人冷冷扫视。",
      entities: ["唐三"],
    });
    expect(result.ok).toBe(true);
    const card = String(result.data?.card ?? "");
    expect(card).toContain("防照抄护栏");
    expect(card).not.toContain("唐三");
    expect(card).toContain("主角");
    expect((result.data?.replacementCount as number) >= 1).toBe(true);
  });

  it("缺 techniqueCut 或 material 直接失败", async () => {
    await seedLibrary(root, "测试书", 5);
    expect((await handleSafeReference(deps(), { bookTitle: "测试书", material: "x" })).ok).toBe(false);
    expect((await handleSafeReference(deps(), { bookTitle: "测试书", techniqueCut: "x" })).ok).toBe(false);
  });
});

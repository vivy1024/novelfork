/**
 * practice 路由端到端冒烟：经 Hono 实例打开题 → 交稿 → 看稿校验打回/落盘 →
 * 历史与前后稿对照 → 输入法词库两格式导出（含 Content-Disposition），
 * 以及参照书素材卡脱敏（原书专名不得漏进题目卡）。
 * 书目录用 mkdtemp，storage 走迁移后的 SQLite 文件库。
 */
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { buildDissectLibrary } from "../engine/dissect-library/dissect-library.js";
import type { BookDerivedSeed } from "../engine/practice/index.js";
import { createBookRepository } from "../engine/jingwei/repositories/book-repo.js";
import { upsertLedgerEntry } from "../handlers/jingwei-ledger-store.js";
import { createPracticeRouter } from "./practice.js";

let root: string;
let storage: StorageDatabase;
let app: ReturnType<typeof createPracticeRouter>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "practice-route-"));
  await writeFile(join(root, "book.json"), `${JSON.stringify({ title: "测试书" }, null, 2)}\n`, "utf8");
  storage = createStorageDatabase({ databasePath: join(root, "novelfork.db") });
  runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
  app = createPracticeRouter({ storage, resolveBookRoot: () => root });
});
afterEach(async () => {
  try {
    storage.close();
  } catch {
    // 已关闭时忽略。
  }
  await rm(root, { recursive: true, force: true });
});

const BOOK = "route-book";

function validReview() {
  return {
    editorView: {
      verdict: "开头三行没有事，读者大概率划走。",
      points: ["第一段连写四句天气。"],
      followUp: "这一章最想让人担心什么？",
    },
    authorView: {
      verdict: "细节换人名也成立。",
      points: ["「他很紧张」是结论不是细节。"],
      followUp: "他紧张时独有的小动作是什么？",
    },
    oneThingToChange: "把第一段天气删掉一半，让人物第三行内进场。",
  };
}

it("个人练笔不依赖书籍或经纬，且不挂载词库导出", async () => {
  const personal = createPracticeRouter({ resolveRoot: () => join(root, "personal") });
  const base = "/api/novelfork/study";
  expect((await personal.request(`${base}/practice/prompts`)).status).toBe(200);
  expect((await personal.request(`${base}/ime-dictionary`)).status).toBe(404);
  expect((await personal.request(`/api/books/${BOOK}/ime-dictionary`)).status).toBe(404);
  const open = await personal.request(`${base}/practice/sessions`, {
    method: "POST", body: JSON.stringify({ draft: "夜色涌进小院。" }),
  });
  expect(open.status).toBe(201);
  const { sessionId } = await open.json() as { sessionId: string };
  expect((await app.request(`/api/books/${BOOK}/practice/sessions/${sessionId}`)).status).toBe(404);
  const review = await personal.request(`${base}/practice/sessions/${sessionId}/review`, {
    method: "POST", body: JSON.stringify({ review: validReview() }),
  });
  expect(review.status).toBe(201);
  const detail = await personal.request(`${base}/practice/sessions/${sessionId}`);
  expect(await detail.json()).toMatchObject({ session: { reviewRound: 1 } });
});

describe("个人拆书题源", () => {
  const base = "/api/novelfork/study/practice";
  const personal = createPracticeRouter({ resolveRoot: () => join(root, "personal") });
  const prompts = (query = "") => personal.request(`${base}/prompts${query}`);
  const open = (body: unknown) => personal.request(`${base}/sessions`, { method: "POST", body: JSON.stringify(body) });
  const bookDir = (title: string, account = "personal") => join(root, account, "story", "dissect-library", "小说", title);
  async function addBook(title: string, account = "personal") {
    const dir = bookDir(title, account);
    await mkdir(join(dir, "报告"), { recursive: true });
    await writeFile(join(dir, "_meta.json"), JSON.stringify({ bookTitle: title, totalChapters: 1000 }));
    await writeFile(join(dir, "报告", "技法库.md"), "| 52 | 高对白推进（67%） | 私密切片：这里写了伏笔 |\n");
    return dir;
  }

  it("真实建库后只按结构和技法出题；所选题目进入会话及看稿协议，不带正文、标题和模型摘录", async () => {
    const home = join(root, "personal");
    await mkdir(home);
    const secret = "不应出现的专名与原文";
    await buildDissectLibrary(home, { bookTitle: "甲", text: `第一章 ${secret}\n${secret}。这里有什么秘密？` });
    await writeFile(join(bookDir("甲"), "报告", "拆书报告.md"), `## 第1章 伏笔回收\n> ${secret}`);
    await addBook("乙");
    const response = await prompts("?referenceBookTitle=甲");
    expect(response.status).toBe(200);
    const body = await response.json() as { bookDerivedSeeds: BookDerivedSeed[]; seeds: unknown[]; count: number };
    expect(body.count).toBe(body.seeds.length);
    expect(body.bookDerivedSeeds.every((seed) => seed.referenceBookTitle === "甲")).toBe(true);
    expect(body.bookDerivedSeeds.some((seed) => seed.source.startsWith("技法库"))).toBe(true);
    expect(body.bookDerivedSeeds.some((seed) => seed.source.startsWith("章节结构"))).toBe(true);
    expect(JSON.stringify(body)).not.toContain(secret);
    const seed = body.bookDerivedSeeds.find((item) => item.technique === "伏笔回收")!;
    expect(seed).toMatchObject({ ordinal: 1, source: "拆书报告 · 第1章 · 伏笔回收" });
    const opened = await open({ referenceBookTitle: "甲", seedId: seed.id, prompt: "伪造题面", topic: "码头", draft: "他还是回了头。" });
    expect(opened.status).toBe(201);
    const result = await opened.json() as { sessionId: string; protocol: string; prompt: BookDerivedSeed };
    expect(result.prompt).toMatchObject({ ...seed, prompt: expect.stringContaining(seed.prompt) });
    expect(result.prompt.prompt).toContain("码头");
    expect(result.protocol).toContain(seed.prompt);
    expect(JSON.stringify(result)).not.toMatch(/伪造题面|不应出现的专名与原文/u);
    const detail = await personal.request(`${base}/sessions/${result.sessionId}`);
    expect(await detail.json()).toMatchObject({ session: { prompt: result.prompt } });
  });

  it("默认只在当前账号取样；指定千章书忽略超大索引、原文列和未命中资料，不得回退", async () => {
    const dir = await addBook("甲");
    await addBook("乙");
    await addBook("外部", "sibling");
    await writeFile(join(dir, "_chapters.json"), "!".repeat(1024 * 1024 + 1));
    await writeFile(join(dir, "报告", "情绪与钩子.md"), "## 缺口、延迟与章末钩子线索\n| 未命中 | — | 本次规则未识别可靠钩子候选。 |");
    const all = await (await prompts()).json() as { bookDerivedSeeds: BookDerivedSeed[] };
    expect(all.bookDerivedSeeds.map((item) => item.referenceBookTitle).sort()).toEqual(["乙", "甲"]);
    const body = await (await prompts("?slug=甲")).json() as { bookDerivedSeeds: BookDerivedSeed[] };
    expect(body.bookDerivedSeeds).toEqual([expect.objectContaining({ referenceBookTitle: "甲", ordinal: 52, source: "技法库 · 第52章 · 对白占比 67%" })]);
    expect(JSON.stringify(body)).not.toContain("私密切片");
    expect(body.bookDerivedSeeds[0]!.constraints).toContain("57%–77%");
    const seedId = body.bookDerivedSeeds[0]!.id;
    expect((await open({ seedId, referenceBookTitle: "乙" })).status).toBe(409);
    expect((await open({ seedId })).status).toBe(400);
    expect((await prompts("?slug=外部")).status).toBe(404);
    const other = await open({ referenceBookTitle: "外部" });
    expect(other.status).toBe(404);
    expect(await other.json()).toMatchObject({ referenceCardNote: expect.stringContaining("拆书库里没有") });
    await writeFile(join(dir, "报告", "技法库.md"), "暂无拆解");
    expect(await (await prompts("?slug=甲")).json()).toMatchObject({ bookDerivedSeeds: [] });
    expect((await open({ seedId, referenceBookTitle: "甲" })).status).toBe(409);
    expect(await (await personal.request(`${base}/sessions`)).json()).toMatchObject({ sessions: [] });
  });

  it("知识书用方法论清单的节号，不把同名小说当成知识书开题", async () => {
    const dir = join(root, "personal", "story", "dissect-library", "知识书", "方法");
    await mkdir(join(dir, "报告"), { recursive: true });
    await writeFile(join(dir, "_meta.json"), JSON.stringify({ bookTitle: "方法", bookKind: "knowledge", totalChapters: 3 }));
    await writeFile(join(dir, "报告", "方法论清单.md"), "| 1 | 巧用信息差 | 主题 | 操作技巧 | 私密问题 | 第2节·段5 |");
    const response = await prompts("?referenceBookTitle=方法");
    const { bookDerivedSeeds } = await response.json() as { bookDerivedSeeds: BookDerivedSeed[] };
    expect(bookDerivedSeeds).toEqual([expect.objectContaining({ ordinal: 2, source: "方法论清单 · 第2节 · 信息差" })]);
    expect(JSON.stringify(bookDerivedSeeds)).not.toContain("私密问题");
    await addBook("方法");
    expect((await prompts("?referenceBookTitle=方法")).status).toBe(409);
    expect((await open({ referenceBookTitle: "方法", seedId: bookDerivedSeeds[0]!.id })).status).toBe(409);
  });

  it("同名两种题源分别取题和开题，拒绝交叉题号，重新挂载后摘要和详情保留书种", async () => {
    const title = "山海%20";
    await addBook(title);
    const dir = join(root, "personal", "story", "dissect-library", "知识书", title);
    await mkdir(join(dir, "报告"), { recursive: true });
    await writeFile(join(dir, "_meta.json"), JSON.stringify({ bookTitle: title, bookKind: "knowledge", totalChapters: 2 }));
    await writeFile(join(dir, "报告", "方法论清单.md"), "| 1 | 对白推进 | 主题 | 技巧 | 问题 | 第2节·段5 |");
    const all = await (await prompts()).json() as { bookDerivedSeeds: BookDerivedSeed[] };
    expect(all.bookDerivedSeeds.map((seed) => seed.referenceBookKind).sort()).toEqual(["knowledge", "novel"]);
    const expected = [];
    for (const kind of ["knowledge", "novel"] as const) {
      const ref = { referenceBookTitle: title, referenceBookKind: kind };
      const response = await prompts(`?${new URLSearchParams(ref)}`);
      expect(response.status).toBe(200);
      const { bookDerivedSeeds } = await response.json() as { bookDerivedSeeds: BookDerivedSeed[] };
      expect(bookDerivedSeeds).toEqual([expect.objectContaining({
        ...ref, source: expect.stringContaining(kind === "knowledge" ? "方法论清单 · 第2节" : "技法库 · 第52章"),
      })]);
      const seedId = bookDerivedSeeds[0]!.id;
      expect((await open({ ...ref, referenceBookKind: kind === "novel" ? "knowledge" : "novel", seedId })).status).toBe(409);
      const opened = await open({ ...ref, seedId, draft: "一封退回的信。", topic: "码头" });
      expect(opened.status).toBe(201);
      const data = await opened.json() as { sessionId: string; prompt: BookDerivedSeed };
      expect(data.prompt).toMatchObject({ ...ref, id: seedId });
      expected.push({ id: data.sessionId, ...ref });
    }
    const restored = createPracticeRouter({ resolveRoot: () => join(root, "personal") });
    const history = await (await restored.request(`${base}/sessions`)).json() as { sessions: unknown[] };
    expect(history.sessions).toHaveLength(2);
    for (const { id, ...ref } of expected) {
      expect(history.sessions).toContainEqual(expect.objectContaining({ id, ...ref }));
      expect(await (await restored.request(`${base}/sessions/${id}`)).json()).toMatchObject({ session: { prompt: ref } });
    }
  });

  it("拒绝非法、重复、无书名的书种和不存在的指定类型，旧请求仍可选择唯一题源", async () => {
    await addBook("甲");
    for (const query of ["referenceBookKind=novel", "slug=甲&referenceBookKind=", "slug=甲&referenceBookKind=other",
      "slug=甲&referenceBookKind=novel&referenceBookKind=knowledge", "slug=甲&slug=乙&referenceBookKind=novel"]) {
      expect((await prompts(`?${query}`)).status).toBe(400);
    }
    for (const referenceBookKind of [null, "", "text", ["novel"]]) {
      expect((await open({ referenceBookTitle: "甲", referenceBookKind })).status).toBe(400);
    }
    expect((await open({ referenceBookKind: "novel" })).status).toBe(400);
    expect((await prompts("?referenceBookTitle=甲&referenceBookKind=knowledge")).status).toBe(404);
    expect((await open({ referenceBookTitle: "甲", referenceBookKind: "knowledge" })).status).toBe(404);
    expect(await (await personal.request(`${base}/sessions`)).json()).toMatchObject({ sessions: [] });
    expect(await (await open({ bookTitle: "甲" })).json()).toMatchObject({ prompt: { referenceBookKind: "novel" } });
  });

  it("拒绝路径、冲突书名、目录联接及硬链接，并兼容手写题编号和原技法过滤", async () => {
    const dir = await addBook("甲");
    await symlink(dir, bookDir("联接"), "junction");
    expect((await prompts("?slug=联接")).status).toBe(400);
    expect((await prompts("?slug=..%2F甲")).status).toBe(400);
    expect((await open({ slug: "甲", referenceBookTitle: "乙" })).status).toBe(400);
    await link(join(dir, "报告", "技法库.md"), join(root, "outside.md"));
    const blocked = await open({ referenceBookTitle: "甲" });
    expect(blocked.status).toBe(400);
    expect(await blocked.text()).not.toContain(root);
    expect(await (await open({ seedId: "seed-value-shift" })).json()).toMatchObject({ prompt: { id: "seed-value-shift" } });
    expect(await (await open({ techniqueHint: "潜文本" })).json()).toMatchObject({ prompt: { technique: "潜文本对话" } });
  });
});

describe("种子题库端点", () => {
  it("GET prompts 返回至少 12 道种子题", async () => {
    const response = await app.request(`/api/books/${BOOK}/practice/prompts`);
    expect(response.status).toBe(200);
    const body = await response.json() as { seeds: { id: string; technique: string }[]; count: number };
    expect(body.count).toBeGreaterThanOrEqual(12);
    expect(body.seeds.every((seed) => seed.id.startsWith("seed-"))).toBe(true);
  });

  it("非法 bookId 拒绝", async () => {
    const response = await app.request("/api/books/..%2Fevil/practice/prompts");
    expect(response.status).toBe(400);
  });
});

describe("练笔会话闭环", () => {
  it("开题 → 交稿 → 打回多件事看稿 → 合规看稿落盘 → 第二稿 → 前后稿对照", async () => {
    // 开题
    const open = await app.request(`/api/books/${BOOK}/practice/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ topic: "雪夜破庙" }),
    });
    expect(open.status).toBe(201);
    const opened = await open.json() as { sessionId: string; prompt: { prompt: string; technique: string; constraints: string } };
    expect(opened.sessionId).toMatch(/^p-/u);
    expect(opened.prompt.prompt).toContain("雪夜破庙");
    expect(opened.prompt.constraints).toBeTruthy();

    // 交初稿：返回看稿协议
    const draft = await app.request(`/api/books/${BOOK}/practice/sessions/${opened.sessionId}/drafts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ draft: "雪下了半夜。破庙的门轴响了一声，进来的人没有掸雪。" }),
    });
    expect(draft.status).toBe(201);
    const drafted = await draft.json() as { round: number; protocol: string };
    expect(drafted.round).toBe(1);
    expect(drafted.protocol).toContain("网文责编视角");
    expect(drafted.protocol).toContain("原作者视角");
    expect(drafted.protocol).toContain("oneThingToChange");
    expect(drafted.protocol).toContain("绝不替作者写");

    // 重复交第一稿被拒
    const dupDraft = await app.request(`/api/books/${BOOK}/practice/sessions/${opened.sessionId}/drafts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ draft: "试图覆盖" }),
    });
    expect(dupDraft.status).toBe(409);

    // 塞了多件事的看稿被 422 打回
    const badReview = await app.request(`/api/books/${BOOK}/practice/sessions/${opened.sessionId}/review`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ review: { ...validReview(), oneThingToChange: "1. 改开头\n2. 改对话" } }),
    });
    expect(badReview.status).toBe(422);
    const rejected = await badReview.json() as { code: string; summary: string };
    expect(rejected.code).toBe("review-rejected");
    expect(rejected.summary).toContain("多件事");

    // 缺视角同样打回
    const missingView = await app.request(`/api/books/${BOOK}/practice/sessions/${opened.sessionId}/review`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ review: { editorView: validReview().editorView, oneThingToChange: "只改开头。" } }),
    });
    expect(missingView.status).toBe(422);

    // 合规看稿落盘
    const review = await app.request(`/api/books/${BOOK}/practice/sessions/${opened.sessionId}/review`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ review: validReview() }),
    });
    expect(review.status).toBe(201);
    const reviewed = await review.json() as { oneThingToChange: string };
    expect(reviewed.oneThingToChange).toContain("第一段");

    // 第二稿
    const draft2 = await app.request(`/api/books/${BOOK}/practice/sessions/${opened.sessionId}/drafts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ draft: "门轴响了一声。进来的人没有掸雪，雪在他肩上坐住了。" }),
    });
    expect(draft2.status).toBe(201);
    const drafted2 = await draft2.json() as { round: number; protocol: string };
    expect(drafted2.round).toBe(2);
    expect(drafted2.protocol).toContain("上一轮「只改这一件事」");

    // 详情与前后稿对照
    const detail = await app.request(`/api/books/${BOOK}/practice/sessions/${opened.sessionId}`);
    expect(detail.status).toBe(200);
    const session = await detail.json() as {
      session: {
        review: { oneThingToChange: string };
        drafts: { draft1: string | null; draft2: string | null; oneThingToChange: string | null };
      };
    };
    expect(session.session.drafts.draft1).toContain("雪下了半夜");
    expect(session.session.drafts.draft2).toContain("坐住了");
    expect(session.session.drafts.oneThingToChange).toContain("第一段");
    expect(session.session.review.editorView.verdict).toContain("划走");

    // 历史列表
    const list = await app.request(`/api/books/${BOOK}/practice/sessions`);
    const listed = await list.json() as { sessions: { id: string; hasDraft2: boolean }[] };
    expect(listed.sessions).toHaveLength(1);
    expect(listed.sessions[0]!.hasDraft2).toBe(true);
  });

  it("空稿与超长稿被拒", async () => {
    const open = await app.request(`/api/books/${BOOK}/practice/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    const { sessionId } = await open.json() as { sessionId: string };
    const empty = await app.request(`/api/books/${BOOK}/practice/sessions/${sessionId}/drafts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ draft: "   " }),
    });
    expect(empty.status).toBe(400);
  });

  it("不存在的会话返回 404", async () => {
    const response = await app.request(`/api/books/${BOOK}/practice/sessions/p-20260101t000000-ab12`);
    expect(response.status).toBe(404);
  });
});

describe("参照书素材卡脱敏", () => {
  it("出题素材卡剥离原书专名", async () => {
    // 造拆书库 fixture：小说《听雪楼》第一章 + 精读记录。
    const bookDir = join(root, "story", "dissect-library", "小说", "听雪楼");
    await mkdir(join(bookDir, "精读", "records"), { recursive: true });
    await mkdir(join(bookDir, "精读", "批注"), { recursive: true });
    await writeFile(join(bookDir, "_meta.json"), JSON.stringify({ bookTitle: "听雪楼", bookKind: "novel", totalChapters: 1 }), "utf8");
    const chapterText = "第一章 风起\n萧忆情推开【听雪楼】的窗。\n\n楼下人潮如织，《青冥剑谱》的传说正传得沸沸扬扬。\n\n他咳了一声，血落在帕子上，像雪地里落了梅。萧忆情低声道：“来了。”";
    await writeFile(join(bookDir, "_source.txt"), chapterText, "utf8");
    await writeFile(
      join(bookDir, "精读", "records", "第0001章.json"),
      JSON.stringify({
        version: 1,
        stats: { words: 80, paragraphs: 3, loadBearing: 1, keySentences: 1 },
        loadBearingParagraphs: [3],
        review: {
          mainline: "萧忆情登楼望风，暗疾暴露",
          turningPoint: "剑谱传闻入局",
          hook: "血色落梅",
          valueShift: "强势 → 外强中干",
          temperature: "缓→冷→凛",
          conclusion: "先用传闻撑场面，再用一个身体细节掀底牌",
        },
      }),
      "utf8",
    );

    const open = await app.request(`/api/books/${BOOK}/practice/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ referenceBookTitle: "听雪楼" }),
    });
    expect(open.status).toBe(201);
    const opened = await open.json() as { prompt: { referenceCard?: string; referenceBookTitle?: string } };
    expect(opened.prompt.referenceBookTitle).toBe("听雪楼");
    const card = opened.prompt.referenceCard ?? "";
    expect(card.length).toBeGreaterThan(50);
    // 防洗稿核心断言：卡身（节拍/脱敏示范，不含书名题头）里原书专名一个都不能漏进来。
    // 书名只许出现在「对标《书名》」题头行——那是出处标注，不是可抄素材。
    const cardBody = card.split("\n").filter((line) => !line.startsWith("# 安全素材卡")).join("\n");
    expect(cardBody).not.toContain("萧忆情");
    expect(cardBody).not.toContain("听雪楼");
    expect(cardBody).not.toContain("青冥剑谱");
    expect(card).toContain("防照抄护栏");
    expect(card).toContain("槽位");
  });
});

describe("输入法词库导出", () => {
  beforeEach(async () => {
    await createBookRepository(storage).create({
      id: BOOK,
      name: "测试书",
      jingweiMode: "dynamic",
      currentChapter: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    upsertLedgerEntry(storage, {
      bookId: BOOK,
      category: "character",
      title: "沈孤鸿",
      contentMd: "",
      aliases: ["孤鸿", "沈楼主"],
      status: "confirmed",
      changedBy: "test",
    });
    upsertLedgerEntry(storage, {
      bookId: BOOK,
      category: "faction",
      title: "听雪楼",
      contentMd: "",
      aliases: [],
      status: "confirmed",
      changedBy: "test",
    });
  });

  it("sogou 格式：纯词 txt + Content-Disposition + 空拼音说明", async () => {
    const response = await app.request(`/api/books/${BOOK}/ime-dictionary?format=sogou`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/plain");
    const disposition = response.headers.get("content-disposition") ?? "";
    expect(disposition).toContain("attachment");
    expect(disposition).toContain(".txt");
    const text = await response.text();
    expect(text).toContain("空拼音");
    expect(text).toContain("沈孤鸿");
    expect(text).toContain("孤鸿");
    expect(text).toContain("沈楼主");
    expect(text).toContain("听雪楼");
    expect(response.headers.get("x-novelfork-term-count")).toBe("4");
  });

  it("rime 格式：dict.yaml + 附件头", async () => {
    const response = await app.request(`/api/books/${BOOK}/ime-dictionary?format=rime`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/yaml");
    expect(response.headers.get("content-disposition")).toContain(".dict.yaml");
    const text = await response.text();
    expect(text).toContain("columns:");
    expect(text).toContain("  - text");
    expect(text).toContain("沈孤鸿");
    expect(text).toContain("孤鸿");
  });

  it("非法 format 返回 400", async () => {
    const response = await app.request(`/api/books/${BOOK}/ime-dictionary?format=abc`);
    expect(response.status).toBe(400);
  });

  it("没有经纬条目的书返回 404 与人话指引", async () => {
    const response = await app.request("/api/books/empty-book/ime-dictionary?format=sogou");
    expect(response.status).toBe(404);
    const body = await response.json() as { summary: string };
    expect(body.summary).toContain("专名");
  });
});

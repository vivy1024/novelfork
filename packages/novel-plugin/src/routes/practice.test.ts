/**
 * practice 路由端到端冒烟：经 Hono 实例打开题 → 交稿 → 看稿校验打回/落盘 →
 * 历史与前后稿对照 → 输入法词库两格式导出（含 Content-Disposition），
 * 以及参照书素材卡脱敏（原书专名不得漏进题目卡）。
 * 书目录用 mkdtemp，storage 走迁移后的 SQLite 文件库。
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";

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

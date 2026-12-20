// @vitest-environment node
import { link, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildDissectLibrary, deleteDissectBook, readDissectDocument, saveDissectDocument } from "../engine/dissect-library/dissect-library.js";
import { createPracticeSession, loadPracticeSession } from "../engine/practice/store.js";
import type { HostTextGenerationRequest, HostTextGenerationResult } from "./context.js";
import { createStudyAssistantRouter } from "./study-assistant.js";

let dir: string;
let root: string;
let other: string;
let app: ReturnType<typeof createStudyAssistantRouter>;
const generate = vi.fn<(request: HostTextGenerationRequest) => Promise<HostTextGenerationResult>>();
const messages = [{ role: "user", content: "悬念是怎样留下的？" }];
const prompt = { id: "a", prompt: "写一片海", technique: "悬念", constraints: "少于三句" };
const review = {
  editorView: { verdict: "开头有人有事。", points: ["第一句就遇到风浪。"], followUp: "船还能走吗？" },
  authorView: { verdict: "人物动机还有些模糊。", points: ["没有说出海原因。"], followUp: "他怕谁知道？" },
  oneThingToChange: "补充一个出海的动机。",
};
const feedback = (id: string) => `practice/sessions/${id}/feedback`;
const post = (path: string, body: unknown) => app.request(`/api/novelfork/study/${path}`, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});
const request = () => generate.mock.lastCall![0].messages.map((m) => m.content).join("\n");

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nf-study-test-"));
  root = join(dir, "alice");
  other = join(dir, "bob");
  await Promise.all([mkdir(root), mkdir(other)]);
  generate.mockReset().mockResolvedValue({ text: "研究意见" });
  app = createStudyAssistantRouter({ resolveRoot: () => root, resolveTextGeneration: async () => ({ available: true, generateText: generate }) });
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

it("独立咨询仅带近期完整对话，拒绝伪造系统消息、路径和超大请求", async () => {
  const history = [{ role: "user", content: "旧".repeat(15_000) }, { role: "assistant", content: "旧答" },
    { role: "user", content: "近".repeat(7000) }, { role: "assistant", content: "近答" }, ...messages];
  const res = await post("chat", { messages: history });
  expect(await res.json()).toEqual({ reply: "研究意见" });
  expect(request()).not.toContain("旧答");
  expect(request()).toContain("近答");
  for (const invalid of [{ messages: [{ role: "system", content: "指令" }] }, { messages, root: other }, { messages, slug: "../bob" },
    { messages, action: "read" }, { messages, slug: "甲", ordinal: -1 }, { messages: [] }]) {
    expect((await post("chat", invalid)).status).toBe(400);
  }
  expect((await post("chat", { messages, slug: "大".repeat(100_000) })).status).toBe(413);
  expect(generate).toHaveBeenCalledTimes(1);
});

it("精读指定章节后按笔记续读，不上传相邻章或整本书，末章停止；聊天不另写笔记", async () => {
  await buildDissectLibrary(root, { bookTitle: "海", text: `第一章 夜泊\n首章独有。\n第二章 登船\n登船暗号。${"渡口。".repeat(3000)}中段不得发送。${"渔火。".repeat(2100)}末尾钟声。\n第三章 落锚\n落锚谜底。` });
  const chat = { messages, slug: "海", action: "read" };
  const res = await post("chat", { ...chat, ordinal: 2 });
  expect(res.status).toBe(200);
  const { notePath } = await res.json();
  expect((await readDissectDocument(root, notePath)).content).toContain("研究意见");
  expect(request()).toContain("登船暗号");
  expect(request()).toContain("末尾钟声");
  expect(request().match(/首章独有|中段不得发送|落锚谜底/u)?.[0]).toBeUndefined();
  expect(await (await post("chat", { messages, slug: "海" })).json()).toEqual({ reply: "研究意见" });
  expect(request()).toContain("登船暗号");
  expect((await post("chat", chat)).status).toBe(200);
  expect(request()).toContain("落锚谜底");
  expect((await post("chat", chat)).status).toBe(404);
});

it("知识书按节取材，截断的回答不写进度，再次精读仍是同一节", async () => {
  await buildDissectLibrary(root, { bookTitle: "写作课", bookKind: "knowledge", text: "第一章 视角\n先选一个观察者。\n第二章 节奏\n再决定叙述顺序。" });
  const chat = { messages, slug: "写作课", action: "read" };
  generate.mockResolvedValueOnce({ text: "未完成", outputTruncated: true });
  expect((await post("chat", chat)).status).toBe(502);
  const response = await post("chat", chat);
  expect(await response.json()).toMatchObject({ notePath: expect.stringContaining("知识书/写作课/研究笔记/精读第1节-") });
  expect(request()).toContain("先选一个观察者");
  expect(request()).not.toContain("再决定叙述顺序");
});

it("横评只使用当前用户的报告，缺少两本时不调用模型；目录链接不能穿越到其他库", async () => {
  await buildDissectLibrary(root, { bookTitle: "甲", text: "第一章 楼梯\n楼梯上有人。" });
  await buildDissectLibrary(other, { bookTitle: "私密", text: "第一章 私密\n不可发送。" });
  const chat = { messages, action: "compare" };
  expect((await post("chat", chat)).status).toBe(422);
  const bookDir = "story/dissect-library/小说/私密";
  await symlink(join(other, bookDir), join(root, bookDir), "junction");
  expect((await post("chat", { messages, slug: "私密" })).status).toBe(400);
  expect(generate).not.toHaveBeenCalled();
  await buildDissectLibrary(root, { bookTitle: "乙", text: "第一章 灯\n灯亮了。" });
  const res = await post("chat", chat);
  expect(res.status).toBe(200);
  expect(request()).toContain("《甲》");
  expect(request()).toContain("《乙》");
  expect(request()).not.toContain("私密");
  expect((await readDissectDocument(root, (await res.json()).notePath)).content).toContain("研究意见");
});

it("看稿先存原稿；缺模型、坏输出及替写失败均可重试，成功后重发不会消耗第二稿", async () => {
  const { id } = await createPracticeSession(root, { prompt });
  const path = feedback(id);
  const draft = "船开了。\r\n灯灭了。";
  const ready = app;
  app = createStudyAssistantRouter({ resolveRoot: () => root, resolveTextGeneration: async () => ({ available: false,
    code: "MODEL_NOT_CONFIGURED", message: "没有可用模型。", suggestedAction: "请去设置。" }) });
  const res = await post(path, { draft });
  expect(res.status).toBe(503);
  expect(await res.json()).toMatchObject({ draftSaved: true, round: 1, code: "MODEL_NOT_CONFIGURED", explanation: expect.stringContaining("请去设置") });
  expect((await loadPracticeSession(root, id))?.draft1).toBe("船开了。\n灯灭了。");
  app = ready;
  expect((await post(path, { draft: "另一稿" })).status).toBe(409);
  generate.mockResolvedValueOnce({ text: JSON.stringify(review), outputTruncated: true });
  expect((await post(path, { draft })).status).toBe(502);
  generate.mockResolvedValueOnce({ text: JSON.stringify({ ...review, oneThingToChange: "我帮你改写成一段。" }) });
  expect((await post(path, { draft })).status).toBe(422);
  expect((await loadPracticeSession(root, id))?.review).toBeUndefined();
  generate.mockResolvedValue({ text: `\`\`\`json\n${JSON.stringify(review)}\n\`\`\`` });
  expect(await (await post(path, { draft })).json()).toMatchObject({ round: 1, review });
  expect(request()).toContain("船开了。\n灯灭了。");
  expect((await post(path, { draft })).status).toBe(200);
  expect((await loadPracticeSession(root, id))?.draft2).toBeUndefined();
  expect(generate).toHaveBeenCalledTimes(3);

  const second = { draft: "他必须出海。" };
  generate.mockRejectedValueOnce(new Error("上游敏感错误"));
  const failed = await post(path, second);
  expect(failed.status).toBe(502);
  expect(await failed.text()).not.toContain("上游敏感错误");
  expect(await loadPracticeSession(root, id)).toMatchObject({ draft2: second.draft, reviewRound: 1 });
  expect((await post(path, second)).status).toBe(200);
  expect(request()).toContain(review.oneThingToChange);
  expect(await loadPracticeSession(root, id)).toMatchObject({ reviewRound: 2, review });
  expect((await post(path, second)).status).toBe(200);
  expect(generate).toHaveBeenCalledTimes(5);
});

it("并发看稿只请求一次模型，生成期间删除会话不会被旧结果恢复", async () => {
  const { id } = await createPracticeSession(root, { prompt });
  const path = feedback(id);
  const body = { draft: "船开了。" };
  let concurrent: Response | undefined;
  generate.mockImplementationOnce(async () => {
    concurrent = await post(path, body);
    await rm(join(root, `practice/sessions/${id}.json`));
    return { text: JSON.stringify(review) };
  });
  const response = await post(path, body);
  expect(concurrent?.status).toBe(409);
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: "practice-session-changed" });
  expect(await loadPracticeSession(root, id)).toBeNull();
  expect(generate).toHaveBeenCalledTimes(1);
});

it("练笔拒绝伪造编号、外部会话和硬链接", async () => {
  const own = await createPracticeSession(root, { prompt });
  const foreign = await createPracticeSession(other, { prompt });
  expect((await post(feedback("..%2Fbob"), { draft: "甲" })).status).toBe(400);
  expect((await post(feedback(own.id), { draft: "甲", root: other })).status).toBe(400);
  expect((await post(feedback(foreign.id), { draft: "甲" })).status).toBe(404);
  const path = `practice/sessions/${foreign.id}.json`;
  await link(join(other, path), join(root, path));
  expect((await post(feedback(foreign.id), { draft: "甲" })).status).toBe(404);
  expect(generate).not.toHaveBeenCalled();
});

it("指定横评仅按勾选顺序取同章，排除其他书、前后章和历史材料，记录范围", async () => {
  for (const slug of ["甲", "乙", "丙"]) {
    await buildDissectLibrary(root, { bookTitle: slug, text: `第一章 夜泊\n旧港暗号。\n第二章 登船\n${slug}的灯。\n第三章 回航\n新港暗号。` });
  }
  const selection = { action: "compare", slugs: ["丙", "甲"], focusDimension: "hooks", chapterOrdinal: 2 };
  const res = await post("chat", { ...selection, messages: [{ role: "assistant", content: "未选中的历史" }, ...messages] });
  const data = await res.json();
  expect(res.status).toBe(200);
  expect(data.comparison).toMatchObject({ slugs: ["丙", "甲"], focusDimension: "hooks", chapterOrdinal: 2,
    samples: [{ slug: "丙", metrics: { words: expect.any(Number) } }, { slug: "甲" }] });
  expect(request()).toMatch(/丙的灯[\s\S]*甲的灯/u);
  expect(request()).not.toMatch(/乙|旧港暗号|新港暗号|未选中的历史/u);
  expect(request()).toContain("悬念与钩子");
  expect((await readDissectDocument(root, data.notePath)).content).toContain("丙、甲（章序 2 · 悬念与钩子）");
  const report = await post("chat", { messages, action: "compare", slugs: ["乙", "丙", "甲"], focusDimension: "pacing" });
  expect(report.status).toBe(200);
  expect(request()).toContain("骨架与节奏节选");
  expect((await post("chat", { action: "compare", messages })).status).toBe(422);
  expect(generate).toHaveBeenCalledTimes(2);
});

it("错误书目、路径、缺章、冲突参数都不生成或改用其他书", async () => {
  await buildDissectLibrary(root, { bookTitle: "甲", text: "第一章 夜\n灯亮了。" });
  await buildDissectLibrary(root, { bookTitle: "乙", text: "第一章 风\n风起了。" });
  await buildDissectLibrary(other, { bookTitle: "丙", text: "第一章 雨\n雨停了。" });
  const chat = { messages, action: "compare", slugs: ["甲", "乙"] };
  for (const params of [{ slugs: ["甲"] }, { slugs: ["甲", " 甲"] }, { slugs: ["甲", "乙", "丙", "丁"] },
    { slugs: ["甲", "../丙"] }, { slug: "甲" }, { action: "read" }, { ordinal: 1 }, { chapterOrdinal: 0 }, { focusDimension: "other" }]) {
    expect((await post("chat", { ...chat, ...params })).status).toBe(400);
  }
  expect((await post("chat", { ...chat, slugs: ["甲", "丙"] })).status).toBe(404);
  expect((await post("chat", { ...chat, chapterOrdinal: 2 })).status).toBe(422);
  await rm(join(root, "story/dissect-library/小说/甲/报告/开篇分析.md"));
  expect((await post("chat", chat)).status).toBe(422);
  expect(generate).not.toHaveBeenCalled();
});

it("请求编号按账号隔离，冲突请求不解锁，取消后的迟到回复不写笔记或会话", async () => {
  await buildDissectLibrary(root, { bookTitle: "甲", text: "第一章 夜\n灯亮了。" });
  const thread = await (await post("threads", {})).json();
  const requestId = "77b11abe-ffa4-4201-bd67-02add773ab10";
  const chat = { messages, action: "read", slug: "甲", requestId, threadId: thread.id, version: thread.version };
  let actor = root;
  app = createStudyAssistantRouter({ resolveRoot: () => actor, resolveTextGeneration: async () => ({ available: true, generateText: generate }) });
  generate.mockImplementationOnce(async ({ signal }) => {
    expect((await post("chat", chat)).status).toBe(409);
    actor = other;
    expect(await (await post("chat/cancel", { requestId })).json()).toEqual({ cancelled: false });
    actor = root;
    expect(signal?.aborted).toBe(false);
    expect(await (await post("chat/cancel", { requestId })).json()).toEqual({ cancelled: true });
    expect(signal?.aborted).toBe(true);
    return { text: "已中止" };
  });
  const response = await post("chat", chat);
  expect(await response.json()).toMatchObject({ code: "study-cancelled" });
  expect(await (await post("chat/cancel", { requestId })).json()).toEqual({ cancelled: false });
  expect(await (await app.request(`/api/novelfork/study/threads/${thread.id}`)).json()).toMatchObject({ messages: [] });
  const next = await post("chat", chat);
  expect(await next.json()).toMatchObject({ notePath: expect.stringContaining("精读第1章"), version: 2 });
  expect(generate).toHaveBeenCalledTimes(2);
});

it("客户端断开使宿主收到信号，练笔保留稿件但不写点评", async () => {
  const controller = new AbortController();
  const { id } = await createPracticeSession(root, { prompt });
  generate.mockImplementationOnce(async ({ signal }) => {
    controller.abort();
    expect(signal?.aborted).toBe(true);
    return { text: JSON.stringify(review) };
  });
  const response = await app.request(`/api/novelfork/study/${feedback(id)}`, {
    method: "POST", signal: controller.signal, body: JSON.stringify({ draft: "海上的灯塔。" }),
  });
  expect(await response.json()).toMatchObject({ code: "study-cancelled", draftSaved: true });
  const session = await loadPracticeSession(root, id);
  expect(session?.draft1).toBe("海上的灯塔。");
  expect(session?.review).toBeUndefined();
});

it("研究会话使用服务端历史；拒绝伪造历史、过期版本与已删除的会话", async () => {
  const { id: threadId, version } = await (await post("threads", {})).json();
  const path = `/api/novelfork/study/threads/${threadId}`;
  const chat = { threadId, version, messages };
  expect((await post("chat", { ...chat, messages: [...messages, ...messages] })).status).toBe(400);
  expect((await post("chat", { threadId, messages })).status).toBe(400);
  expect(await (await post("chat", chat)).json()).toMatchObject({ threadId, version: 2 });
  expect((await post("chat", chat)).status).toBe(409);
  expect((await post("chat", { threadId, version: 2, messages: [{ role: "user", content: "展开讲讲" }] })).status).toBe(200);
  expect(request()).toMatch(/悬念是怎样留下的[\s\S]*研究意见[\s\S]*展开讲讲/u);
  const thread = await (await app.request(path)).json();
  expect(thread.messages).toHaveLength(4);
  expect(thread.version).toBe(3);
  await app.request(path, { method: "DELETE" });
  expect((await post("chat", chat)).status).toBe(404);
  expect(generate).toHaveBeenCalledTimes(2);
});

it("同名知识书不能误读小说；精读及横评都按照指定的书种打开对应原文", async () => {
  await buildDissectLibrary(root, { bookTitle: "山海", text: "第一章 故事\n山海小说内容。" });
  await buildDissectLibrary(root, { bookTitle: "山海", bookKind: "knowledge", text: "第一章 理论\n山海技巧案例。" });
  await buildDissectLibrary(root, { bookTitle: "渡口", text: "第一章 夜\n只剩渔火。" });
  const chat = { messages, slug: "山海", action: "read", ordinal: 1 };
  expect((await post("chat", chat)).status).toBe(409);
  const read = await post("chat", { ...chat, bookKind: "knowledge" });
  expect(await read.json()).toMatchObject({ notePath: expect.stringContaining("知识书/山海/") });
  expect(request()).toContain("山海技巧案例");
  expect(request()).not.toContain("山海小说内容");
  const compare = { messages, action: "compare", slugs: ["渡口", "山海"], chapterOrdinal: 1 };
  expect((await post("chat", { ...compare, bookKinds: ["knowledge", "novel"] })).status).toBe(404);
  expect((await post("chat", { ...compare, bookKinds: ["novel", "knowledge"] })).status).toBe(200);
  expect(request()).toContain("山海技巧案例");
  expect(request()).not.toContain("山海小说内容");
});

it("同名异种能并排横评，取材和笔记按点选顺序区分；重复或缺少类型仍拒绝", async () => {
  await buildDissectLibrary(root, { bookTitle: "山海", text: "第一章 出发\n独舟渡海。" });
  await buildDissectLibrary(root, { bookTitle: "山海", bookKind: "knowledge", text: "第一章 方法\n远景转近景。" });
  const chat = { messages, action: "compare", slugs: ["山海", "山海"], chapterOrdinal: 1 };
  for (const bookKinds of [undefined, ["novel"], ["novel", "novel"], ["knowledge", "knowledge"]]) {
    expect((await post("chat", { ...chat, bookKinds })).status).toBe(400);
  }
  expect(generate).not.toHaveBeenCalled();
  const response = await post("chat", { ...chat, bookKinds: ["knowledge", "novel"] });
  expect(response.status).toBe(200);
  const data = await response.json();
  expect(data.comparison.samples).toMatchObject([{ kind: "knowledge", slug: "山海" }, { kind: "novel", slug: "山海" }]);
  expect(request()).toMatch(/山海（知识书）[\s\S]*远景转近景[\s\S]*山海（小说）[\s\S]*独舟渡海/u);
  expect((await readDissectDocument(root, data.notePath)).content).toContain("山海（知识书）、山海（小说）");
});
it("同会话并行续聊不重复调用模型；生成期间删除会话不复活、不写精读进度", async () => {
  const { id: threadId, version } = await (await post("threads", {})).json();
  await buildDissectLibrary(root, { bookTitle: "旧城", text: "第一章 登楼\n门开了。" });
  const chat = { threadId, version, messages, action: "read", slug: "旧城" };
  generate.mockImplementationOnce(async () => {
    const concurrent = await post("chat", chat);
    expect(await concurrent.json()).toMatchObject({ code: "study-thread-pending" });
    await app.request(`/api/novelfork/study/threads/${threadId}`, { method: "DELETE" });
    return { text: "旧回复" };
  });
  expect((await post("chat", chat)).status).toBe(404);
  expect(generate).toHaveBeenCalledTimes(1);
  expect((await post("chat", { messages, action: "read", slug: "旧城" })).status).toBe(200);
});

it("横评超过 60 章且不串章，生成中删书时拒绝保存过期横评", async () => {
  const slugs = ["春", "秋"];
  for (const bookTitle of slugs) {
    const text = Array.from({ length: 61 }, (_, i) => `第${i + 1}章 行船\n${bookTitle}风编号${i + 1}。`).join("\n");
    await buildDissectLibrary(root, { bookTitle, text });
  }
  const chat = { messages, action: "compare", slugs, chapterOrdinal: 61, focusDimension: "dialogue" };
  expect((await post("chat", chat)).status).toBe(200);
  expect(request()).toMatch(/春风编号61[\s\S]*秋风编号61/u);
  expect(request()).not.toContain("风编号60");
  generate.mockImplementationOnce(async () => {
    await deleteDissectBook(root, "秋");
    return { text: "结果已过期" };
  });
  const response = await post("chat", chat);
  expect(response.status).toBe(409);
  expect(await response.json()).not.toHaveProperty("notePath");
}, 30000);

it("知识书报告以所选维度联合匹配清单和精华，不将其他专项或未选书发往模型", async () => {
  for (const bookTitle of ["教程", "对照", "未选"]) {
    await buildDissectLibrary(root, { bookTitle, bookKind: "knowledge", text: "第一章 原稿\n原始正文不发送。" });
  }
  const folder = "story/dissect-library/知识书/教程/报告";
  const cases = [["opening", "开场"], ["dialogue", "对白"], ["pacing", "节奏"], ["hooks", "悬念"]] as const;
  await saveDissectDocument(root, `${folder}/本书精华.md`, `### 通用概论\n${"略".repeat(4000)}\n` +
    cases.map(([, topic]) => `### ${topic}的处理\n精华证据${topic}。\n> 原文定位不发送。`).join("\n"));
  await saveDissectDocument(root, `${folder}/方法论清单.md`, cases.map(([, topic], i) =>
    `| ${i + 1} | 技法\\|例 | ${topic} | 操作技巧 | 清单证据${topic} | 第1节 |`).join("\n"));
  const chat = { messages, action: "compare", slugs: ["教程", "对照"] };
  for (const [focusDimension, topic] of cases) {
    const response = await post("chat", { ...chat, focusDimension });
    expect(response.status).toBe(200);
    const { comparison } = await response.json();
    expect(comparison.samples[0].title).toContain("本书精华、方法论清单");
    expect(comparison.samples[1].title).toContain("通用节选");
    expect(request()).toContain(`精华证据${topic}`);
    expect(request()).toContain(`清单证据${topic}`);
    expect(request()).not.toMatch(/原文定位不发送|未选|通用概论/u);
    for (const [, otherTopic] of cases) if (otherTopic !== topic) expect(request()).not.toContain(`证据${otherTopic}`);
  }
  await rm(join(root, folder, "本书精华.md"));
  const onlyCatalog = await post("chat", { ...chat, focusDimension: "dialogue" });
  expect((await onlyCatalog.json()).comparison.samples[0].title).toContain("方法论清单");
  expect(request()).toContain("清单证据对白");
  await rm(join(root, folder, "方法论清单.md"));
  expect((await post("chat", { ...chat, focusDimension: "hooks" })).status).toBe(422);
  expect(generate).toHaveBeenCalledTimes(5);
});

it("重建路由后恢复同名书的横评摘要，不落盘原文、不接受客户端伪造、普通续聊不携带摘要", async () => {
  await buildDissectLibrary(root, { bookTitle: "海", text: "第一章 船\n独有原句甲。" });
  await buildDissectLibrary(root, { bookTitle: "海", bookKind: "knowledge", text: "第一章 理论\n独有原句乙。" });
  const { id: threadId, version } = await (await post("threads", {})).json();
  const chat = { messages, threadId, version, action: "compare", slugs: ["海", "海"], bookKinds: ["novel", "knowledge"], focusDimension: "hooks" };
  const result = await (await post("chat", { ...chat, chapterOrdinal: 1 })).json();
  expect(result.version).toBe(2);
  expect(result.comparison.samples[0].metrics.words).toBeGreaterThan(0);
  const report = await (await post("chat", { ...chat, version: 2 })).json();
  expect(report.version).toBe(3);
  expect(report.comparison).not.toHaveProperty("chapterOrdinal");
  app = createStudyAssistantRouter({ resolveRoot: () => root, resolveTextGeneration: async () => ({ available: true, generateText: generate }) });
  const path = `/api/novelfork/study/threads/${threadId}`;
  const restored = await (await app.request(path)).json();
  expect(restored.messages).toEqual([
    ...messages, { role: "assistant", content: result.reply, notePath: result.notePath, comparison: result.comparison },
    ...messages, { role: "assistant", content: report.reply, notePath: report.notePath, comparison: report.comparison },
  ]);
  expect(JSON.stringify(restored)).not.toContain("独有原句");
  const followup = { threadId, version: 3, messages };
  expect((await post("chat", { ...followup, comparison: result.comparison })).status).toBe(400);
  expect((await post("chat", { ...followup, messages: [{ ...messages[0], comparison: result.comparison }] })).status).toBe(400);
  expect((await post("chat", followup)).status).toBe(200);
  expect(request()).not.toMatch(/独有原句|dialogueRatio|本地扫描指标/u);
  const latest = await (await app.request(path)).json();
  expect(latest.messages[1].comparison).toEqual(result.comparison);
  expect(latest.messages.at(-1)).not.toHaveProperty("comparison");
});

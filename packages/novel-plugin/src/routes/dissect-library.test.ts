// @vitest-environment node
import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDissectLibraryRouter } from "./dissect-library";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dissect-route-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const base = "/api/books/trusted/dissect-library";
const json = (body: unknown, method = "POST") => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

it("可信书根下完整 HTTP 建库、工作台读取、逐章对照、读写、列树、删除", async () => {
  const app = createDissectLibraryRouter({
    resolveBookRoot: (id) => {
      expect(id).toBe("trusted");
      return root;
    },
  });
  expect((await app.request(`${base}/tree`)).status).toBe(200);

  const preview = await app.request(`${base}/preview`, json({ text: "第一章 开山\n少年握紧长剑。\n第二章 试炼\n风雪交加。" }));
  expect(preview.status).toBe(200);
  expect((await preview.json()).totalChapters).toBe(2);

  const build = await app.request(
    `${base}/build`,
    json({ bookTitle: "测试", text: "第一章 开山\n唐三说道：“敌人来了！”\n秘密是什么？" }),
  );
  expect(build.status).toBe(200);
  expect((await build.json()).generatedDocuments).toBe(14);

  const workspaceRes = await app.request(`${base}/books/${encodeURIComponent("测试")}/workspace`);
  expect(workspaceRes.status).toBe(200);
  expect((await workspaceRes.json()).chapters).toHaveLength(1);

  const pairRes = await app.request(`${base}/books/${encodeURIComponent("测试")}/chapters/1`);
  expect(pairRes.status).toBe(200);
  expect((await pairRes.json()).sourceText).toContain("唐三说道");

  const path = "story/dissect-library/小说/测试/报告/开篇分析.md";
  expect((await app.request(`${base}/doc?path=${encodeURIComponent(path)}`)).status).toBe(200);
  expect((await app.request(`${base}/doc`, json({ path, content: "# 作者编辑" }, "PUT"))).status).toBe(200);
  expect(await (await app.request(`${base}/doc?path=${encodeURIComponent(path)}`)).json()).toMatchObject({ content: "# 作者编辑" });
  expect((await app.request(`${base}/books/${encodeURIComponent("测试")}`, { method: "DELETE" })).status).toBe(200);
});

it("个人库使用请求作用域，不读取客户端给出的书籍身份", async () => {
  const app = createDissectLibraryRouter({ resolveRoot: (c) => {
    expect(c.req.param("bookId")).toBeUndefined();
    return root;
  } });
  const study = "/api/novelfork/study/dissect-library";
  expect((await app.request(`${base}/tree`)).status).toBe(404);
  expect((await app.request(`${study}/tree?bookId=other`)).status).toBe(200);
  expect((await app.request(`${study}/preview`, json({ filePath: "../other/secret.txt" }))).status).toBe(400);
  expect((await app.request(`${study}/build`, json({ bookTitle: "../other", text: "正文" }))).status).toBe(400);
  expect((await app.request(`${study}/doc`, json({ path: "story/dissect-library/../../secret.md", content: "禁止写出" }, "PUT"))).status).toBe(400);
});

it("检索仅挂载在个人库，校验关键字、类型和上限，拒绝客户端指定根或身份", async () => {
  const study = "/api/novelfork/study/dissect-library";
  const app = createDissectLibraryRouter({ resolveRoot: () => root });
  const legacy = createDissectLibraryRouter({ resolveBookRoot: () => root });
  expect((await legacy.request(`${base}/search?q=风`)).status).toBe(404);
  for (const q of ["", "q=%20", `q=${"A".repeat(121)}`, "q=a&limit=0", "q=a&limit=101", "q=a&limit=1.5",
    "q=a&kind=other", "q=a&bookId=other", "q=a&root=..", "q=a&path=../data"]) {
    const response = await app.request(`${study}/search?${q}`);
    expect(response.status).toBe(400);
    expect((await response.json()).explanation).toBeTruthy();
  }
  expect(await (await app.request(`${study}/search?q=风`)).json()).toEqual({ hits: [], truncated: false });
  for (const bookKind of ["novel", "knowledge"]) {
    const text = `第一章 初遇\n${bookKind}。\n` + "有风。\n".repeat(35);
    expect((await app.request(`${study}/build`, json({ bookTitle: "同名", bookKind, text }))).status).toBe(200);
  }
  const result = await (await app.request(`${study}/search?q=风`)).json();
  expect(result.hits).toHaveLength(30);
  expect(result.truncated).toBe(true);
  const filtered = await (await app.request(`${study}/search?q=风&kind=knowledge&limit=1`)).json();
  expect(filtered.hits).toEqual([expect.objectContaining({ type: "source", slug: "同名", bookKind: "knowledge", chapterNumber: 1, paragraph: 2 })]);
  const pair = await (await app.request(`${study}/books/同名/chapters/1?kind=knowledge`)).json();
  expect(pair.paragraphs[0]).toBe("knowledge。");
  expect(pair.paragraphs[filtered.hits[0].paragraph - 1]).toBe("有风。");
});

it.each(["novel", "knowledge"] as const)("同名异种按 kind 读取工作区与删除 %s，旧请求不误删，重复删除不影响另一本", async (kind) => {
  const personal = kind === "knowledge";
  const prefix = personal ? "/api/novelfork/study/dissect-library" : base;
  const app = createDissectLibraryRouter(personal ? { resolveRoot: () => root } : { resolveBookRoot: () => root });
  const bookTitle = "山海%20笔记";
  const book = `${prefix}/books/${encodeURIComponent(bookTitle)}`;
  const build = (body: object) => app.request(`${prefix}/build`, json({ bookTitle, ...body }));
  const remove = (suffix: string) => app.request(`${book}${suffix}`, { method: "DELETE" });
  const other = personal ? "novel" : "knowledge";
  for (const bookKind of ["novel", "knowledge"]) {
    const text = bookKind === "novel" ? "第一章 渡海\n潮起。" : "第一章 留扣\n方法甲。\n第二章 伏笔\n方法乙。";
    expect((await build({ bookKind, text })).status).toBe(200);
  }
  for (const suffix of ["?kind=all", "?kind=", "?kind=typo", "?kind=novel&kind=knowledge"]) {
    expect((await app.request(`${book}/workspace${suffix}`)).status).toBe(400);
    expect((await app.request(`${book}/chapters/1${suffix}`)).status).toBe(400);
    expect((await remove(suffix)).status).toBe(400);
  }
  expect((await app.request(`${book}/workspace`)).status).toBe(409);
  expect((await app.request(`${book}/chapters/1`)).status).toBe(409);
  const ambiguous = await remove("");
  expect(ambiguous.status).toBe(409);
  expect((await ambiguous.json()).explanation.whatHappened).toContain("同名");
  expect((await build({ reuseStoredSource: true })).status).toBe(409);
  const workspace = (type: string) => app.request(`${book}/workspace?kind=${type}`);
  for (const type of [kind, other]) {
    expect((await build({ bookKind: type, reuseStoredSource: true })).status).toBe(200);
    const data = await (await workspace(type)).json();
    expect(data).toMatchObject({ slug: bookTitle, bookKind: type, meta: { totalChapters: type === "novel" ? 1 : 2 } });
    expect(data.chapters[0].head).toContain(type === "novel" ? "潮起" : "方法甲");
    expect(Boolean(data.essence)).toBe(type === "knowledge");
    expect((await app.request(`${book}/chapters/1?kind=${type}`)).status).toBe(200);
  }
  const before = await (await workspace(other)).json();
  await app.request(`${prefix}/tree`);
  expect(await (await remove(`?kind=${kind}`)).json()).toEqual({ deleted: true });
  expect((await workspace(kind)).status).toBe(404);
  expect((await remove(`?kind=${kind}`)).status).toBe(404);
  expect((await build({ bookKind: kind, reuseStoredSource: true })).status).toBe(404);
  expect((await app.request(`${book}/chapters/1?kind=${kind}`)).status).toBe(404);
  expect(await (await workspace(other)).json()).toEqual(before);
  expect(await (await app.request(`${book}/workspace`)).json()).toEqual(before);
  expect((await (await app.request(`${book}/chapters/1`)).json()).bookKind).toBe(other);
  const tree = await (await app.request(`${prefix}/tree`)).text();
  expect(tree).toContain(`/${other === "novel" ? "小说" : "知识书"}/${bookTitle}`);
  expect(tree).not.toContain(`/${kind === "novel" ? "小说" : "知识书"}/${bookTitle}`);
});
it("支持 multipart 上传本地文件进行预览与建库", async () => {
  const app = createDissectLibraryRouter({ resolveBookRoot: () => root });
  const previewForm = new FormData();
  previewForm.append("files", new File(["第一章 初遇\n夜色如水。\n\n第二章 转折\n剑光一闪。"], "demo.txt", { type: "text/plain" }));
  const previewRes = await app.request(`${base}/preview`, { method: "POST", body: previewForm });
  expect(previewRes.status).toBe(200);
  expect((await previewRes.json()).totalChapters).toBe(2);

  const buildForm = new FormData();
  buildForm.set("bookTitle", "上传测试");
  buildForm.set("category", "玄幻");
  buildForm.set("chapterSelection", JSON.stringify({ preset: "first5" }));
  buildForm.set("dissectMode", "per-chapter");
  buildForm.set("useModel", "false");
  buildForm.append("files", new File(["第一章 初遇\n夜色如水。\n\n第二章 转折\n剑光一闪。"], "demo.txt", { type: "text/plain" }));
  const buildRes = await app.request(`${base}/build`, { method: "POST", body: buildForm });
  expect(buildRes.status).toBe(200);
  expect((await buildRes.json()).slug).toBe("上传测试");
});

it("拒绝非法字段、越界、坏 JSON 和无模型精炼", async () => {
  const app = createDissectLibraryRouter({ resolveBookRoot: () => root });
  expect((await app.request(`${base}/build`, json({ bookTitle: "测试", text: "正文", bookRoot: "/untrusted" }))).status).toBe(400);
  expect((await app.request(`${base}/build`, { method: "POST", body: "bad" })).status).toBe(400);
  expect((await app.request(`${base}/doc?path=../../secret.md`)).status).toBe(400);
  expect((await app.request(`${base}/build`, json({ bookTitle: "测试", text: "正文", useModel: true }))).status).toBe(422);
});

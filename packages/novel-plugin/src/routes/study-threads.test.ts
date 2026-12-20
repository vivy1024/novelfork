// @vitest-environment node
import { randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { appendStudyTurn, readStudyThread, type StudyThread } from "../engine/dissect-library/study-threads.js";
import { mountStudyThreads } from "./study-threads.js";

const prefix = "/api/novelfork/study/threads";
const turn = { expectedVersion: 1, question: "  悬念\n  如何留下？  ", reply: "从看不见的细节入手。" };
const note = "story/dissect-library/小说/渡口/研究笔记/精读第1章-01.md";
let dir: string;
let root: string;
let other: string;
let app: Hono;

function router(personalRoot: string) {
  const hono = new Hono();
  mountStudyThreads(hono, { resolveRoot: () => personalRoot });
  return hono;
}

function send(method: string, path: string, body?: unknown) {
  return app.request(prefix + path, { method, body: JSON.stringify(body) });
}

async function create(title?: string): Promise<StudyThread> {
  const response = await send("POST", "", { title });
  expect(response.status).toBe(201);
  return response.json();
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nf-study-threads-"));
  root = join(dir, "alice");
  other = join(dir, "bob");
  await Promise.all([mkdir(root), mkdir(other)]);
  app = router(root);
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

it("只读空列表不建目录；重建路由后恢复完整问答与笔记，摘要分页不返回正文", async () => {
  expect(await (await send("GET", "")).json()).toEqual({ threads: [], total: 0, offset: 0, limit: 20 });
  expect(await readdir(root)).toEqual([]);
  const { id } = await create();
  const second = await create("另一个");
  const saved = await appendStudyTurn(root, id, { ...turn, saveNote: async () => note });
  expect(saved).toMatchObject({ id, title: "悬念 如何留下？", version: 2, messageCount: 2, messages: [
    { role: "user", content: turn.question.trim() }, { role: "assistant", content: turn.reply, notePath: note },
  ] });
  app = router(root);
  expect(await (await send("GET", `/${id}`)).json()).toEqual(saved);
  const page = await (await send("GET", "?offset=0&limit=1")).json();
  expect(page).toMatchObject({ total: 2, limit: 1, offset: 0, threads: [{ id, title: saved.title, messageCount: 2 }] });
  expect(page.threads[0]).not.toHaveProperty("messages");
  expect(await (await send("GET", "?offset=1&limit=1")).json()).toMatchObject({ threads: [{ id: second.id }] });
  expect(await readdir(join(root, "threads"))).toHaveLength(2);
});

it("相同会话编号不能跨个人根访问、改名、删除或追加", async () => {
  const { id } = await create("私密");
  app = router(other);
  expect(await (await send("GET", "")).json()).toMatchObject({ total: 0 });
  for (const method of ["GET", "PATCH", "DELETE"]) {
    const res = await send(method, `/${id}`, method === "PATCH" ? { title: "新标题", version: 1 } : undefined);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("私密");
  }
  await expect(appendStudyTurn(other, id, turn)).rejects.toMatchObject({ status: 404 });
  expect((await readStudyThread(root, id)).title).toBe("私密");
});

it("拒绝伪造根、编号、正文、版本和分页参数；请求按实际字节限额", async () => {
  for (const input of [{ root: other }, { id: randomUUID() }, { messages: [] }, { title: " " }, { title: "汉".repeat(81) }, { title: "分\n行" }]) {
    expect((await send("POST", "", input)).status).toBe(400);
  }
  for (const path of ["/..%2Fbob", "/%5C..%5C", "?limit=0", "?limit=51", "?offset=-1", "?offset=1.2", "?root=bob"]) {
    expect((await send("GET", path)).status).toBe(400);
  }
  const huge = await app.request(prefix, { method: "POST", headers: { "Content-Length": "2" }, body: "汉".repeat(1024) });
  expect(huge.status).toBe(413);
  expect((await app.request(prefix, { method: "POST", body: "{" })).status).toBe(400);
  const { id } = await create();
  expect((await send("PATCH", `/${id}`, { title: "改名" })).status).toBe(400);
  expect((await send("DELETE", `/${id}?version=0`)).status).toBe(400);
});

it("同版本并发只能成功一轮，冲突不调笔记；过期版本不能改名、删除或覆盖历史", async () => {
  const { id } = await create();
  const saveNote = vi.fn(async () => note);
  const results = await Promise.allSettled([1, 2].map(() => appendStudyTurn(root, id, { ...turn, saveNote })));
  expect(results).toMatchObject([{ status: "fulfilled" }, { status: "rejected", reason: { status: 409 } }]);
  expect(saveNote).toHaveBeenCalledTimes(1);
  await expect(readStudyThread(root, id, 1)).rejects.toMatchObject({ status: 409 });
  expect((await send("PATCH", `/${id}`, { title: "改名", version: 1 })).status).toBe(409);
  expect((await send("DELETE", `/${id}?version=1`)).status).toBe(409);
  const renamed = await send("PATCH", `/${id}`, { title: "新标题", version: 2 });
  expect(await renamed.json()).toMatchObject({ title: "新标题", messageCount: 2, version: 3 });
  expect(await (await send("DELETE", `/${id}?version=3`)).json()).toEqual({ ok: true });
  await expect(appendStudyTurn(root, id, { ...turn, expectedVersion: 3, saveNote })).rejects.toMatchObject({ status: 404 });
  expect(saveNote).toHaveBeenCalledTimes(1);
  expect(await readdir(join(root, "threads"))).toEqual([]);
});

it("取消、笔记失败、非完整轮次不留半条消息；写入前已删除的文件不会复活", async () => {
  const initial = await create("保留");
  const { id } = initial;
  const controller = new AbortController();
  const saveNote = vi.fn(async () => { controller.abort(); return note; });
  const attempt = () => appendStudyTurn(root, id, { ...turn, signal: controller.signal, saveNote });
  await expect(attempt()).rejects.toMatchObject({ code: "study-thread-cancelled" });
  await expect(attempt()).rejects.toMatchObject({ code: "study-thread-cancelled" });
  expect(saveNote).toHaveBeenCalledTimes(1);
  await expect(appendStudyTurn(root, id, { ...turn, saveNote: async () => { throw new Error("笔记失败"); } })).rejects.toThrow("笔记失败");
  await expect(appendStudyTurn(root, id, { ...turn, reply: " " })).rejects.toMatchObject({ status: 400 });
  expect(await readStudyThread(root, id)).toEqual(initial);
  const folder = join(root, "threads");
  await expect(appendStudyTurn(root, id, { ...turn, saveNote: async () => {
    await unlink(join(folder, `${id}.json`));
    return note;
  } })).rejects.toMatchObject({ status: 404 });
  expect(await readdir(folder)).toEqual([]);
});

it("目录联接点、文件硬链接不能读写其他用户记录，异常不泄露服务端路径", async () => {
  const thread = await create("不应出现的标题");
  const { id } = thread;
  const folder = join(other, "threads");
  await symlink(join(root, "threads"), folder, "junction");
  app = router(other);
  for (const [method, path] of [["GET", ""], ["POST", ""], ["GET", `/${id}`], ["DELETE", `/${id}`]]) {
    const res = await send(method, path);
    expect(res.status).toBe(400);
    expect(await res.text()).not.toMatch(/nf-study-threads-|不应出现的标题/u);
  }
  await unlink(folder);
  await mkdir(folder);
  const file = `${id}.json`;
  await link(join(root, "threads", file), join(folder, file));
  expect((await send("GET", `/${id}`)).status).toBe(400);
  await expect(appendStudyTurn(other, id, turn)).rejects.toMatchObject({ status: 400 });
  await unlink(join(folder, file));
  expect(await readStudyThread(root, id)).toEqual(thread);
  app = router(join(dir, "missing"));
  const res = await send("POST", "");
  expect(res.status).toBe(500);
  expect(await res.text()).not.toMatch(/nf-study-threads-|ENOENT|missing/u);
});

it("损坏、超大及路径异常的记录拒绝读取与覆盖，不阻断其他会话", async () => {
  const { id } = await create();
  const valid = await create("可用");
  const file = join(root, "threads", `${id}.json`);
  const raw = JSON.parse(await readFile(file, "utf8"));
  for (const damaged of ["{", JSON.stringify({ ...raw, id: valid.id }), JSON.stringify({ ...raw, messages: [
    { role: "user", content: "问题" }, { role: "assistant", content: "答", notePath: dir },
  ] })]) {
    await writeFile(file, damaged);
    expect((await send("GET", `/${id}`)).status).toBe(422);
    await expect(appendStudyTurn(root, id, turn)).rejects.toMatchObject({ status: 422 });
    expect(await readFile(file, "utf8")).toBe(damaged);
  }
  await writeFile(file, "x".repeat(1024 * 1024 + 1));
  expect((await send("GET", `/${id}`)).status).toBe(413);
  expect(await (await send("GET", "")).json()).toMatchObject({ threads: [{ id: valid.id }] });
});

it("按会话数、消息数和实际字节限额拒写，不裁掉早期轮次或额外保存笔记", async () => {
  const { id } = await create();
  const folder = join(root, "threads");
  const file = join(folder, `${id}.json`);
  const raw = JSON.parse(await readFile(file, "utf8"));
  const saveNote = vi.fn(async () => note);
  for (const [count, length] of [[100, 4], [11, 15_700]]) {
    const pair = [{ role: "user", content: "问".repeat(length) }, { role: "assistant", content: "答".repeat(length) }];
    const content = JSON.stringify({ ...raw, messages: Array(count).fill(pair).flat() });
    await writeFile(file, content);
    expect((await readStudyThread(root, id)).messageCount).toBe(count * 2);
    await expect(readStudyThread(root, id, 1, pair[0].content)).rejects.toMatchObject({ status: 413 });
    await expect(appendStudyTurn(root, id, { ...turn, question: pair[0].content, reply: pair[1].content, saveNote })).rejects.toMatchObject({ status: 413 });
    expect(await readFile(file, "utf8")).toBe(content);
  }
  expect(saveNote).not.toHaveBeenCalled();
  await Promise.all(Array.from({ length: 98 }, async () => {
    const key = randomUUID();
    await writeFile(join(folder, `${key}.json`), JSON.stringify({ ...raw, id: key }));
  }));
  const pair = await Promise.all([send("POST", ""), send("POST", "")]);
  expect(pair.map((res) => res.status).sort()).toEqual([201, 413]);
});

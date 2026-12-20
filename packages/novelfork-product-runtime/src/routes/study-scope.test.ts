import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { novelForkProductIntegration } from "../index";
import { novelDomainRoutes } from "./domain";

const base = "/api/novelfork/study";
const originalHome = process.env.NOVELFORK_HOME;
let home: string;
beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "novelfork-study-"));
	process.env.NOVELFORK_HOME = home;
});
afterEach(async () => {
	if (originalHome === undefined) delete process.env.NOVELFORK_HOME;
	else process.env.NOVELFORK_HOME = originalHome;
	await rm(home, { recursive: true, force: true });
});

function asUser(sub?: unknown, role: "user" | "admin" = "user") {
	const app = new Hono<{ Variables: { user: { sub: unknown; role: string } } }>();
	app.use("*", async (c, next) => {
		if (sub !== undefined) c.set("user", { sub, role });
		await next();
	});
	novelForkProductIntegration.mountAuthenticatedGuards?.(app as never);
	novelForkProductIntegration.mountAuthenticatedRoutes?.(app as never);
	return (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => app.request(base + path, {
		method,
		...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
	});
}

const sessions = "/practice/sessions";
const library = "/dissect-library";
const title = "小城夜雨";
const slug = encodeURIComponent(title);
const source = "第一章 夜雨\n只有雨声。";

describe("生产挂载的个人拆书与练笔", () => {
	test("复用全部书籍拆书、练笔路径，不挂载个人词库或书籍路由", () => {
		const paths = novelDomainRoutes.routes.map(({ method, path }) => `${method} ${path}`);
		const shared = paths.filter((path) => /\/api\/books\/:bookId\/(practice|dissect-library)\//u.test(path));
		expect(shared.length).toBeGreaterThan(10);
		for (const path of shared) expect(paths).toContain(path.replace("/api/books/:bookId", base));
		expect(paths).toContain("GET /api/books/:bookId/ime-dictionary");
		expect(paths).not.toContain(`GET ${base}/ime-dictionary`);
		expect(paths).toContain(`POST ${base}/chat`);
		expect(paths).toContain(`POST ${base}${sessions}/:id/feedback`);
	});

	test("无登录身份或 sub 无效时拒绝读写与助手请求，不建立目录", async () => {
		const anonymous = asUser();
		for (const path of ["", `${library}/tree`, sessions, "/practice/prompts", "/threads", `${library}/search?q=abc`]) {
			expect((await anonymous(path)).status).toBe(401);
		}
		for (const path of [sessions, `${library}/build`, "/chat", "/chat/cancel", "/threads", `${sessions}/x/feedback`]) {
			expect((await anonymous(path, {})).status).toBe(401);
		}
		for (const id of ["   ", 1, null]) expect((await asUser(id)("")).status).toBe(401);
		expect(await readdir(home)).toEqual([]);
	});

	test("空库可并发打开；草稿标识不含原始身份、路径，客户端参数不能改变账号", async () => {
		const alice = asUser("../../alice\\:alice");
		const [scope, tree, list] = await Promise.all([alice(""), alice(`${library}/tree`), alice(sessions)]);
		expect(scope.status).toBe(200);
		expect(scope.headers.get("cache-control")).toContain("no-store");
		const value = await scope.json() as { scopeId: string };
		expect(value).toEqual({ scopeId: expect.stringMatching(/^[a-f0-9]{64}$/u) });
		expect(await (await alice("?sub=bob&bookId=bob")).json()).toEqual(value);
		expect(await (await asUser("bob")(`?scopeId=${value.scopeId}`)).json()).not.toEqual(value);
		expect(await tree.json()).toMatchObject({ tree: { children: [] }, referenceFiles: [] });
		expect(await list.json()).toMatchObject({ sessions: [] });
		expect((await alice("/ime-dictionary")).status).toBe(404);
		expect(await readdir(home)).toEqual([".study"]);
		const accounts = await readdir(join(home, ".study"));
		expect(accounts).toHaveLength(2);
		expect(accounts).not.toContain(value.scopeId);
		for (const account of accounts) expect(account).toMatch(/^[a-f0-9]{64}$/u);
	});

	test("不建书即可建库和交稿；管理员也不能读取、覆盖或删除另一账号的内容", async () => {
		const alice = asUser("alice");
		const bob = asUser("bob", "admin");
		const build = await alice(`${library}/build`, { bookTitle: title, text: source });
		expect(build.status).toBe(200);
		const chapter = `${library}/books/${slug}/chapters/1`;
		expect(await (await alice(chapter)).json()).toMatchObject({ sourceText: expect.stringContaining("只有雨声") });
		expect((await bob(chapter)).status).toBe(404);
		expect(await (await bob(`${library}/tree`)).text()).not.toContain(title);
		const ref = await bob(sessions, { referenceBookTitle: title });
		expect(await ref.json()).toMatchObject({ referenceCardNote: expect.stringContaining("拆书库里没有") });
		const opened = await alice(sessions, { topic: "雨夜", bookId: "bob", userId: "bob", bookRoot: home });
		expect(opened.status).toBe(201);
		const { sessionId } = await opened.json() as { sessionId: string };
		const detail = `${sessions}/${sessionId}`;
		expect((await bob(detail)).status).toBe(404);
		expect((await bob(`${detail}/drafts`, { draft: "试图代交" })).status).toBe(404);
		expect((await bob(`${detail}/feedback`, { draft: "试图看稿" })).status).toBe(404);
		expect((await bob(detail, undefined, "DELETE")).status).toBe(404);
		expect((await alice(`${detail}/drafts`, { draft: "我的初稿" })).status).toBe(201);
		expect(await (await alice(detail)).json()).toMatchObject({ session: { draft1: "我的初稿" } });
		expect((await bob(`${library}/build`, { bookTitle: title, text: "第一章 夜雨\n另一份资料。" })).status).toBe(200);
		expect((await bob(`${library}/books/${slug}`, undefined, "DELETE")).status).toBe(200);
		expect(await (await alice(chapter)).json()).toMatchObject({ sourceText: expect.stringContaining("只有雨声") });
	});

	test("按书种删除受个人根约束，并发重试不能删除另一书种", async () => {
		const alice = asUser("alice");
		const bob = asUser("bob", "admin");
		const book = `${library}/books/${slug}`;
		for (const bookKind of ["novel", "knowledge"]) {
			expect((await alice(`${library}/build`, { bookTitle: title, bookKind, text: source })).status).toBe(200);
		}
		expect((await bob(`${book}/workspace?kind=knowledge`)).status).toBe(404);
		expect((await bob(`${book}?kind=knowledge`, undefined, "DELETE")).status).toBe(404);
		expect((await alice(book, undefined, "DELETE")).status).toBe(409);
		const remove = () => alice(`${book}?kind=knowledge`, undefined, "DELETE");
		const results = await Promise.all([remove(), remove()]);
		expect(results.map(r => r.status).sort()).toEqual([200, 404]);
		expect((await alice(`${book}/workspace?kind=knowledge`)).status).toBe(404);
		expect(await (await alice(`${book}/workspace?kind=novel`)).json()).toMatchObject({ bookKind: "novel", slug: title });
	});
	test("研究会话只归登录人，管理员不可跨账号续聊、修改或删除；新建客户端仍能读取", async () => {
		const alice = asUser("alice");
		const bob = asUser("bob", "admin");
		const created = await alice("/threads", { title: "节奏笔记" });
		expect(created.status).toBe(201);
		const { id, version } = await created.json() as { id: string; version: number };
		const path = `/threads/${id}`;
		expect(await (await asUser("alice")(path)).json()).toMatchObject({ id, title: "节奏笔记", version: 1 });
		expect(await (await bob("/threads")).json()).toMatchObject({ threads: [], total: 0 });
		expect((await bob(path)).status).toBe(404);
		expect((await bob(path, { title: "改名", version }, "PATCH")).status).toBe(404);
		expect((await bob(path, undefined, "DELETE")).status).toBe(404);
		const chat = { threadId: id, version, messages: [{ role: "user", content: "如何提速？" }] };
		expect((await bob("/chat", chat)).status).toBe(404);
		expect(await (await bob("/chat/cancel", { requestId: id })).json()).toEqual({ cancelled: false });
		expect((await alice(path, { title: "开篇节奏", version }, "PATCH")).status).toBe(200);
		expect((await alice("/chat", chat)).status).toBe(409);
		expect((await alice(`${path}?version=2`, undefined, "DELETE")).status).toBe(200);
		expect((await alice(path)).status).toBe(404);
	});

	test("指定书种的取题和开题只使用登录人的题源，不读取另一账号同名书或其历史", async () => {
		const alice = asUser("alice");
		const bob = asUser("bob", "admin");
		expect((await alice(`${library}/build`, { bookTitle: title, text: source })).status).toBe(200);
		expect((await bob(`${library}/build`, { bookTitle: title, bookKind: "knowledge", text: source })).status).toBe(200);
		const ref = { referenceBookTitle: title, referenceBookKind: "novel" };
		const path = `/practice/prompts?${new URLSearchParams(ref)}`;
		const { bookDerivedSeeds } = await (await alice(path)).json() as { bookDerivedSeeds: { id: string; referenceBookKind: string }[] };
		expect(bookDerivedSeeds[0]?.referenceBookKind).toBe("novel");
		const body = { ...ref, seedId: bookDerivedSeeds[0]!.id };
		expect((await bob(path)).status).toBe(404);
		expect((await bob(sessions, { ...body, userId: "alice" })).status).toBe(404);
		const opened = await alice(sessions, body);
		expect(opened.status).toBe(201);
		const { sessionId } = await opened.json() as { sessionId: string };
		expect((await bob(`${sessions}/${sessionId}`)).status).toBe(404);
		expect(await (await bob(sessions)).json()).toMatchObject({ sessions: [] });
		expect(await (await asUser("alice")(sessions)).json()).toMatchObject({ sessions: [{ id: sessionId, ...ref }] });
	});

	test("跨书检索、定向题源和指定横评都不能取到其他账号的参考书", async () => {
		const alice = asUser("alice");
		const bob = asUser("bob", "admin");
		expect((await alice(`${library}/build`, { bookTitle: title, text: source })).status).toBe(200);
		const query = `${library}/search?q=${encodeURIComponent("只有雨声")}&kind=novel&limit=10`;
		expect(await (await alice(query)).json()).toMatchObject({ hits: expect.arrayContaining([
			expect.objectContaining({ type: "source", slug: title, chapterNumber: 1, paragraph: 1 }),
		]) });
		expect(await (await bob(query)).json()).toMatchObject({ hits: [] });
		expect((await bob(`/practice/prompts?referenceBookTitle=${slug}`)).status).toBe(404);
		expect((await alice(`/practice/prompts?referenceBookTitle=${slug}`)).status).toBe(200);
		const compare = { messages: [{ role: "user", content: "对比两书" }], action: "compare", slugs: [title, "另一册"] };
		expect((await bob("/chat", compare)).status).toBe(404);
		expect((await alice("/chat", { ...compare, slugs: [title, title] })).status).toBe(400);
	});
	test("拒绝上级目录联接，不返回系统路径", async () => {
		const elsewhere = join(home, "outside");
		await mkdir(elsewhere);
		await symlink(elsewhere, join(home, ".study"), "junction");
		const blocked = await asUser("alice")("");
		expect(blocked.status).toBe(503);
		expect(await blocked.text()).not.toContain(home);
		expect(await readdir(elsewhere)).toEqual([]);
	});

	test("拒绝通过练笔目录链接写出", async () => {
		const user = asUser("alice");
		const elsewhere = join(home, "outside");
		await mkdir(elsewhere);
		expect((await user("")).status).toBe(200);
		const study = join(home, ".study");
		const [account] = await readdir(study);
		const root = join(study, account!, "private", "library");
		await symlink(elsewhere, join(root, "practice"), "junction");
		expect((await user(sessions, { draft: "不允许写出" })).status).toBe(503);
		expect(await readdir(elsewhere)).toEqual([]);
	});
});

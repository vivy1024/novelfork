import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppError } from "@vivy1024/narrafork-runtime-bridge";
import { getStorageDatabase } from "@vivy1024/novelfork-core";
import { Hono } from "hono";
import { novelForkProductIntegration } from "../index";
import { initializeNovelRuntimeStorage } from "../adapters/storage";
import { createWritingResourceRepository } from "../../../novel-plugin/src/engine/writing-resource/repository";
import { listChapterFiles } from "../../../novel-plugin/src/engine/writing-resource/chapter-layout";

const user = { sub: `trash-owner-${crypto.randomUUID()}`, role: "user" as const };
const app = new Hono<{ Variables: { user: typeof user } }>();
let root: string;
let bookId: string;
let prefix: string;

beforeAll(async () => {
	initializeNovelRuntimeStorage();
	app.use("*", async (c, next) => { c.set("user", user); await next(); });
	novelForkProductIntegration.mountAuthenticatedGuards!(app);
	novelForkProductIntegration.mountAuthenticatedRoutes!(app);
	app.onError((error, c) => error instanceof AppError
		? c.json({ code: error.code }, error.statusCode as never)
		: c.json({ error: String(error) }, 500));
	root = await realpath(await mkdtemp(join(tmpdir(), "novelfork-trash-gateway-")));
	const response = await app.request("/api/novelfork/books", {
		method: "POST",
		headers: { "content-type": "application/json", "Idempotency-Key": `trash-${crypto.randomUUID()}` },
		body: JSON.stringify({ title: "回收验证", projectInit: { source: "existing", workspaceRoot: root, managedByNovelFork: false } }),
	});
	expect(response.status).toBe(201);
	bookId = ((await response.json()) as { bookId: string }).bookId;
	prefix = `/api/books/${bookId}`;
});

afterAll(async () => {
	try {
		if (bookId) await app.request(`/api/novelfork/books/${bookId}`, { method: "DELETE" });
	} finally {
		if (root) await rm(root, { recursive: true, force: true, maxRetries: 5 });
	}
});

function write(path: string, body: object, method = "POST") {
	return app.request(`${prefix}/${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

async function create(chapterNumber: number) {
	const response = await write("chapters", { chapterNumber });
	expect(response.status).toBe(201);
	return ((await response.json()) as { chapter: { path: string; content: string; metadata: { chapterContentHash: string; manuscriptId: string | null } } }).chapter;
}

async function trash(chapterNumber: number) {
	const response = await write("chapter-trash", { chapterNumber });
	expect(response.status).toBe(201);
	return ((await response.json()) as { entry: { trashId: string } }).entry.trashId;
}

test.each([false, true])("回收后只读工作区与新建章节均不让旧正式副本复活（升级前回收：%s）", async (preexisting) => {
	const chapterNumber = preexisting ? 11 : 1;
	const repo = createWritingResourceRepository(getStorageDatabase());
	const { path } = await create(chapterNumber);
	const row = {
		bookId, chapterNumber, id: `legacy-${crypto.randomUUID()}`, type: "chapter", status: "accepted",
		title: "旧稿", content: "数据库中的历史正文", createdAt: 1, updatedAt: 1,
	} as const;
	if (!preexisting) repo.create(row);
	const trashId = await trash(chapterNumber);
	// 模拟升级前回收站已有记录、库中仍有正式行，浏览动作不能偷偷迁移。
	if (preexisting) repo.create(row);
	const workspace = await app.request(`${prefix}/workspace`);
	expect(workspace.status).toBe(200);
	const { resources } = (await workspace.json()) as { resources: Array<{ id: string }> };
	expect(resources.some((item) => item.id === `chapter:${chapterNumber}`)).toBe(false);
	const historical = repo.getById(bookId, row.id)!;
	expect(historical.content).toBe(row.content);
	expect(historical.deletedAt === null).toBe(preexisting);
	await create(chapterNumber + 1);
	expect((await listChapterFiles(root)).some((item) => item.number === chapterNumber)).toBe(false);
	expect((await app.request(`${prefix}/chapter-trash/${trashId}`, { method: "DELETE" })).status).toBe(200);
	expect(repo.findAcceptedChapter(bookId, chapterNumber)).toBeNull();
	await expect(readFile(join(root, path))).rejects.toMatchObject({ code: "ENOENT" });
	expect((await create(chapterNumber)).content).not.toContain(row.content);
});

test("同号同文重建不会接受上代草稿，新建与保存回包保留当前稿件身份", async () => {
	const original = await create(19);
	await trash(19);
	const next = await create(19);
	expect(next.metadata.chapterContentHash).toBe(original.metadata.chapterContentHash);
	const path = "workspace/resources/chapter%3A19";
	const oldSave = await write(path, { content: "上代延迟保存", expectedHash: original.metadata.chapterContentHash, expectedManuscriptId: null }, "PUT");
	expect(oldSave.status).toBe(409);
	expect(await oldSave.json()).toMatchObject({ code: "CHAPTER_CONTENT_CONFLICT" });
	expect(await readFile(join(root, next.path), "utf8")).toBe(next.content);
	expect(next.metadata.manuscriptId).toBeTruthy();
	expect((await create(19)).metadata.manuscriptId).toBe(next.metadata.manuscriptId);
	const save = await write(path, { content: "本代修改", expectedHash: next.metadata.chapterContentHash, expectedManuscriptId: next.metadata.manuscriptId }, "PUT");
	expect(save.status).toBe(200);
	expect(await save.json()).toMatchObject({ resource: { metadata: { manuscriptId: next.metadata.manuscriptId } } });
});

test("无旁批同号稿被覆盖恢复，旧窗口即使是首次 PUT 也不能写到另一份稿", async () => {
	const original = await create(21);
	const readIdentity = async (path: string) => {
		const response = await app.request(`${prefix}/files/read?path=${encodeURIComponent(path)}`);
		expect(response.status).toBe(200);
		return ((await response.json()) as { manuscriptId: string | null }).manuscriptId;
	};
	expect(await readIdentity(original.path)).toBeNull();
	const trashId = await trash(21);
	const replacement = await create(21);
	const openedId = await readIdentity(replacement.path);
	expect(openedId).toBeTruthy();
	const notes = "chapters/21/annotations";
	const read = async () => (await (await app.request(`${prefix}/${notes}`)).json()) as { revision: string; annotations: unknown[] };
	const opened = await read();
	expect(opened.annotations).toEqual([]);
	expect(opened.revision).toBe(`${openedId}:missing`);
	expect((await write(`chapter-trash/${trashId}/restore`, { overwrite: true })).status).toBe(200);
	expect(await readIdentity(original.path)).not.toBe(openedId);
	const annotations = [{ id: "mine", text: "新稿的旁批", quote: "新稿" }];
	const late = await write(notes, { revision: opened.revision, annotations }, "PUT");
	expect(late.status).toBe(409);
	expect(await late.json()).toMatchObject({ error: { code: "CHAPTER_ANNOTATIONS_MANUSCRIPT_CHANGED" } });
	const current = await read();
	expect(current.annotations).toEqual([]);
	expect((await write(notes, { revision: current.revision, annotations }, "PUT")).status).toBe(200);
});

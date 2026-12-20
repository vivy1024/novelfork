import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { AppError } from "@vivy1024/narrafork-runtime-bridge";
import { getStorageDatabase } from "@vivy1024/novelfork-core";
import { createWritingResourceService } from "../../../novel-plugin/src/engine/writing-resource/service";
import { novelForkProductIntegration } from "../index";
import { initializeNovelRuntimeStorage } from "../adapters/storage";
import { moveChapterToTrash, restoreTrashedChapter } from "../../../novel-plugin/src/engine/chapter-trash/trash-store";
import { withChapterIndexLock } from "../../../novel-plugin/src/engine/writing-resource/chapter-index-lock";
import { proseSha256 } from "../../../novel-plugin/src/engine/writing-resource/prose-digest";

// 章节旁批经产品网关：书级 ACL 守卫生效、书根只经可信绑定解析、GET 零写入、PUT 落进书目录。

const owner = { sub: `annotations-owner-${crypto.randomUUID()}`, role: "user" as const };
const outsider = { sub: `annotations-outsider-${crypto.randomUUID()}`, role: "user" as const };
let bookRoot = "";
let bookId: string | null = null;

function productApp(user: typeof owner) {
	const app = new Hono<{ Variables: { user: typeof owner } }>();
	const { mountAuthenticatedGuards, mountAuthenticatedRoutes } = novelForkProductIntegration;
	if (!mountAuthenticatedGuards || !mountAuthenticatedRoutes) {
		throw new Error("NovelFork product integration did not provide authenticated HTTP mounts");
	}
	app.use("*", async (c, next) => {
		c.set("user", user as never);
		await next();
	});
	mountAuthenticatedGuards(app);
	mountAuthenticatedRoutes(app);
	app.onError((error, c) =>
		error instanceof AppError
			? c.json({ code: error.code, error: error.message, details: error.details }, error.statusCode as never)
			: c.json({ error: String(error) }, 500),
	);
	return app;
}

async function listTree(root: string): Promise<string[]> {
	const result: string[] = [];
	const walk = async (relative: string): Promise<void> => {
		const entries = await readdir(join(root, relative), { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			const path = relative ? `${relative}/${entry.name}` : entry.name;
			result.push(path);
			if (entry.isDirectory()) await walk(path);
		}
	};
	await walk("");
	return result.sort();
}

const annotation = {
	id: "ann-gateway",
	quote: "韩立走进药园",
	quoteOffset: 4,
	kind: "instruction",
	text: "这里改得更冷峻",
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
};

function write(app: ReturnType<typeof productApp>, url: string, body: object, method = "PUT") {
	return app.request(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

async function createChapter(app: ReturnType<typeof productApp>, chapterNumber: number) {
	const response = await write(app, `/api/books/${bookId}/chapters`, { chapterNumber }, "POST");
	const payload = await response.json();
	expect({ status: response.status, payload }).toMatchObject({ status: 201 });
	return (payload as { chapter: { path: string; content: string; metadata: { chapterContentHash: string } } }).chapter;
}

beforeAll(async () => {
	initializeNovelRuntimeStorage();
	bookRoot = await realpath(await mkdtemp(join(tmpdir(), "novelfork-annotations-gateway-")));
	const create = await productApp(owner).request("/api/novelfork/books", {
		method: "POST",
		headers: { "content-type": "application/json", "Idempotency-Key": `annotations-${crypto.randomUUID()}` },
		body: JSON.stringify({
			title: "旁批网关测试书",
			projectInit: { source: "existing", workspaceRoot: bookRoot, managedByNovelFork: false },
		}),
	});
	const operation = (await create.json()) as { bookId?: string };
	if (create.status !== 201 || !operation.bookId) throw new Error(`fixture did not create a book: ${create.status}`);
	bookId = operation.bookId;
});

afterAll(async () => {
	if (bookId) {
		try {
			await productApp(owner).request(`/api/novelfork/books/${bookId}`, { method: "DELETE" });
		} catch {
			// Best-effort fixture cleanup.
		}
	}
	await rm(bookRoot, { recursive: true, force: true });
});

describe("章节旁批产品网关", () => {
	test("GET 零写入；PUT 写进书目录 story/annotations/；之后 GET 一致；revision 过期返回 409", async () => {
		const app = productApp(owner);
		const url = `/api/books/${bookId}/chapters/2/annotations`;
		await createChapter(app, 2);
		const before = await listTree(bookRoot);

		const empty = await app.request(url);
		expect(empty.status).toBe(200);
		expect(await empty.json()).toMatchObject({ annotations: [], revision: "missing", version: 1 });
		expect(await listTree(bookRoot)).toEqual(before);

		const saved = await app.request(url, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ revision: "missing", annotations: [annotation] }),
		});
		expect(saved.status).toBe(200);
		const savedBody = (await saved.json()) as { revision: string };
		const file = JSON.parse(await readFile(join(bookRoot, "story", "annotations", "chapter-0002.json"), "utf8"));
		expect(file).toEqual({ version: 1, chapterNumber: 2, annotations: [annotation] });

		const loaded = (await (await app.request(url)).json()) as { annotations: unknown[]; revision: string };
		expect(loaded).toMatchObject({ annotations: [annotation], revision: savedBody.revision });

		const stale = await app.request(url, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ revision: "missing", annotations: [] }),
		});
		expect(stale.status).toBe(409);
		await stat(join(bookRoot, "story", "annotations", "chapter-0002.json"));
	});

	test("网关正文及旁批先保存时，回收保留最新稿件和旁批", async () => {
		const app = productApp(owner);
		const { path, metadata } = await createChapter(app, 10);
		const body = "# 新稿\r\n\r\n这是最新正文。\r\n";
		const prefix = `/api/books/${bookId}`;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const saved = withChapterIndexLock(bookRoot, async () => {
			await gate;
			expect((await write(app, `${prefix}/files`, { path, content: body, expectedHash: metadata.chapterContentHash })).status).toBe(200);
			expect((await write(app, `${prefix}/chapters/10/annotations`, { revision: "missing", annotations: [annotation] })).status).toBe(200);
		});
		const moved = moveChapterToTrash(bookRoot, { relativePath: path });
		release();
		const [, entry] = await Promise.all([saved, moved]);
		expect(await readFile(join(bookRoot, ".novelfork/trash", `${entry.trashId}.md`), "utf8")).toBe(body);
		await expect(readFile(join(bookRoot, path))).rejects.toMatchObject({ code: "ENOENT" });
		await expect(stat(join(bookRoot, "story/annotations/chapter-0010.json"))).rejects.toMatchObject({ code: "ENOENT" });
		expect(JSON.parse(await readFile(join(bookRoot, "chapters/index.json"), "utf8"))).not.toContainEqual(expect.objectContaining({ number: 10 }));
		await restoreTrashedChapter(bookRoot, entry.trashId);
		expect(JSON.parse(await readFile(join(bookRoot, "story/annotations/chapter-0010.json"), "utf8"))).toMatchObject({ annotations: [annotation] });
	});

	test("回收先发生时，迟到的正文窗口和首次旁批不能重建原稿", async () => {
		const app = productApp(owner);
		const { path, content, metadata } = await createChapter(app, 11);
		const prefix = `/api/books/${bookId}`;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const moved = withChapterIndexLock(bookRoot, async () => {
			await gate;
			return moveChapterToTrash(bookRoot, { relativePath: path });
		});
		const editing = write(app, `${prefix}/files`, { path, content: "迟到的正文", expectedHash: metadata.chapterContentHash });
		const saving = write(app, `${prefix}/chapters/11`, { content: "迟到的正文", expectedHash: metadata.chapterContentHash });
		const annotating = write(app, `${prefix}/chapters/11/annotations`, { revision: "missing", annotations: [annotation] });
		try {
			// 与章稿无关的保存不必等章节锁释放。
			expect((await write(app, `${prefix}/files`, { path: "story/回归确认.md", content: "独立写入" })).status).toBe(200);
		} finally { release(); }
		const [entry, raw, chapter, notes] = await Promise.all([moved, editing, saving, annotating]);
		expect([raw.status, chapter.status, notes.status]).toEqual([409, 409, 409]);
		expect(await chapter.json()).toMatchObject({ code: "CHAPTER_CONTENT_CONFLICT" });
		expect(await notes.json()).toMatchObject({ error: { code: "CHAPTER_ANNOTATIONS_CHAPTER_MISSING" } });
		await expect(stat(join(bookRoot, path))).rejects.toMatchObject({ code: "ENOENT" });
		await expect(stat(join(bookRoot, "story/annotations/chapter-0011.json"))).rejects.toMatchObject({ code: "ENOENT" });
		expect(JSON.parse(await readFile(join(bookRoot, "chapters/index.json"), "utf8"))).not.toContainEqual(expect.objectContaining({ number: 11 }));
		expect(await readFile(join(bookRoot, ".novelfork/trash", `${entry.trashId}.md`), "utf8")).toBe(content);
	});

	test("原文换行变化触发 CAS；按路径与按章读取同一原文，保存基准可连续推进", async () => {
		const app = productApp(owner);
		const { path, content, metadata } = await createChapter(app, 12);
		const prefix = `/api/books/${bookId}`;
		const filename = join(bookRoot, path);
		const newer = content.replaceAll("\n", "\r\n");
		await writeFile(filename, newer);
		const indexBefore = await readFile(join(bookRoot, "chapters/index.json"), "utf8");
		const stale = await write(app, `${prefix}/chapters/12`, { content: "旧稿覆盖", expectedHash: metadata.chapterContentHash });
		expect(stale.status).toBe(409);
		expect(await stale.json()).toMatchObject({ code: "CHAPTER_CONTENT_CONFLICT" });
		expect(await readFile(filename, "utf8")).toBe(newer);
		expect(await readFile(join(bookRoot, "chapters/index.json"), "utf8")).toBe(indexBefore);
		const hash = proseSha256(newer);
		const raw = await app.request(`${prefix}/files/read?path=${encodeURIComponent(path)}`);
		expect(await raw.json()).toMatchObject({ content: newer, chapterContentHash: hash });
		const chapter = await app.request(`${prefix}/chapters/12`);
		expect(await chapter.json()).toMatchObject({ content: newer, chapterContentHash: hash });
		const save = await write(app, `${prefix}/chapters/12`, { content: "改稿一", expectedHash: hash });
		expect(save.status).toBe(200);
		expect(await save.json()).toMatchObject({ chapterContentHash: proseSha256("改稿一") });
		const next = await write(app, `${prefix}/chapters/12`, { content: "改稿二", expectedHash: proseSha256("改稿一") });
		expect(next.status).toBe(200);
		expect(await readFile(filename, "utf8")).toBe("改稿二");
	});

	test("三种覆盖入口均拒绝无基准与已过期的稿件，不改正文、索引或变更流水", async () => {
		const app = productApp(owner);
		const base = `/api/books/${bookId}`;
		const { path, metadata } = await createChapter(app, 14);
		const chapter = `${base}/chapters/14`;
		const files = `${base}/files`;
		const workspace = `${base}/workspace/resources/chapter%3A14`;
		const reconcile = async (since?: number) => (await write(app, `${base}/chapters/reconcile${since === undefined ? "" : `?since=${since}`}`, {}, "POST")).json();
		const baseline = await reconcile();
		const content = "新窗口写下的正文。\r\n";
		const saved = await write(app, chapter, { content, expectedHash: metadata.chapterContentHash });
		expect(saved.status).toBe(200);
		const { chapterContentHash } = await saved.json();
		expect(chapterContentHash).toBe(proseSha256(content));
		const feed = await reconcile(baseline.revision);
		expect(feed.changes).toContainEqual(expect.objectContaining({ chapterNumber: 14, path, kind: "modified" }));
		const index = await readFile(join(bookRoot, "chapters/index.json"), "utf8");
		for (const url of [chapter, workspace, files]) {
			for (const expectedHash of [undefined, metadata.chapterContentHash]) {
				const stale = await write(app, url, { ...(url === files ? { path } : {}), content: "旧窗口覆盖", expectedHash });
				expect(stale.status).toBe(409);
				expect(await stale.json()).toMatchObject({ code: "CHAPTER_CONTENT_CONFLICT", details: { explanation: {
					whatHappened: expect.any(String), whyItMatters: expect.any(String), suggestedAction: expect.any(String),
				} } });
			}
		}
		expect(await readFile(join(bookRoot, path), "utf8")).toBe(content);
		expect(await readFile(join(bookRoot, "chapters/index.json"), "utf8")).toBe(index);
		expect((await reconcile(feed.revision)).changes).toEqual([]);
		const lfOnly = content.replace("\r\n", "\n");
		const accepted = await write(app, files, { path, content: lfOnly, expectedHash: chapterContentHash });
		expect(accepted.status).toBe(200);
		expect(await accepted.json()).toMatchObject({ path, chapterContentHash: proseSha256(lfOnly) });
		expect((await reconcile(feed.revision)).changes).toContainEqual(expect.objectContaining({ path, kind: "modified" }));
		expect((await write(app, workspace, { content: "过期基准", expectedHash: chapterContentHash })).status).toBe(409);
		expect(await readFile(join(bookRoot, path), "utf8")).toBe(lfOnly);
	});

	test("旧书缺失或过期的基准不能物化库稿、迁移扁平章或改动索引；正确基准仍能首次保存", async () => {
		if (!bookId) throw new Error("未完成测试建书");
		const app = productApp(owner);
		const base = `/api/books/${bookId}`;
		const legacy = await createWritingResourceService({ storage: getStorageDatabase() }).create(bookId, {
			type: "chapter", status: "accepted", chapterNumber: 17, title: "旧稿", content: "旧书的正文。\r\n",
		});
		const flat = join(bookRoot, "chapters/0018_平铺.md");
		await writeFile(flat, "平铺原文");
		const before = await listTree(bookRoot);
		const index = await readFile(join(bookRoot, "chapters/index.json"), "utf8");
		for (const url of [`${base}/chapters/17`, `${base}/workspace/resources/${legacy.id}`, `${base}/chapters/18`]) {
			for (const expectedHash of [undefined, proseSha256("过期基准")]) {
				expect((await write(app, url, { content: "过期覆盖", expectedHash })).status).toBe(409);
			}
		}
		expect(await listTree(bookRoot)).toEqual(before);
		expect(await readFile(flat, "utf8")).toBe("平铺原文");
		expect(await readFile(join(bookRoot, "chapters/index.json"), "utf8")).toBe(index);
		const saved = await write(app, `${base}/workspace/resources/chapter%3A17`, { content: "确认后的新稿", expectedHash: proseSha256(legacy.content) });
		expect(saved.status).toBe(200);
		const { resource } = await saved.json();
		expect(await readFile(join(bookRoot, resource.path), "utf8")).toBe("确认后的新稿");
	});

	test("同一基准并发覆盖只成功一次；新建与普通 Markdown 不强制版本", async () => {
		const app = productApp(owner);
		const base = `/api/books/${bookId}`;
		const { path, metadata } = await createChapter(app, 15);
		const expectedHash = metadata.chapterContentHash;
		const attempts = await Promise.all([
			write(app, `${base}/chapters/15`, { content: "甲稿", expectedHash }),
			write(app, `${base}/files`, { path, content: "乙稿", expectedHash }),
			write(app, `${base}/workspace/resources/chapter%3A15`, { content: "丙稿", expectedHash }),
		]);
		expect(attempts.map(({ status }) => status).sort()).toEqual([200, 409, 409]);
		expect(await readFile(join(bookRoot, path), "utf8")).toBe(["甲稿", "乙稿", "丙稿"][attempts.findIndex((response) => response.ok)]!);
		const file = (path: string, content: string, mode: "create" | "overwrite") => write(app, `${base}/files`, { path, content, mode });
		const fresh = "chapters/卷01/0016_新章.md";
		expect((await file(fresh, "初稿", "create")).status).toBe(200);
		expect((await file(fresh, "不应覆盖", "create")).status).toBe(409);
		expect(await readFile(join(bookRoot, fresh), "utf8")).toBe("初稿");
		for (const note of ["chapters/写作笔记.md", "story/0001_提纲.md", "chapters/_discarded/0001_旧稿.md"]) {
			expect((await file(note, "笔记", "create")).status).toBe(200);
			expect((await file(note, "新笔记", "overwrite")).status).toBe(200);
		}
	});

	test("覆盖恢复后的工作区保存拒绝旧基准，当前资源可继续保存", async () => {
		const app = productApp(owner);
		const { path, content } = await createChapter(app, 13);
		const entry = await moveChapterToTrash(bookRoot, { relativePath: path });
		await createChapter(app, 13);
		const prefix = `/api/books/${bookId}/workspace`;
		const resourceUrl = `${prefix}/resources/chapter%3A13`;
		const before = await write(app, resourceUrl, { content: "替换稿", expectedHash: proseSha256(content) });
		expect(before.status).toBe(200);
		expect(await before.json()).toMatchObject({ resource: { metadata: { chapterContentHash: proseSha256("替换稿") } } });
		await restoreTrashedChapter(bookRoot, entry.trashId, { overwrite: true });
		const stale = await write(app, resourceUrl, { content: "过期稿", expectedHash: proseSha256("替换稿") });
		expect(stale.status).toBe(409);
		expect(await stale.json()).toMatchObject({ code: "CHAPTER_CONTENT_CONFLICT" });
		expect(await readFile(join(bookRoot, path), "utf8")).toBe(content);
		const workspace = await app.request(prefix);
		expect(await workspace.json()).toMatchObject({ resources: expect.arrayContaining([
			expect.objectContaining({ id: "chapter:13", content, metadata: expect.objectContaining({ chapterContentHash: proseSha256(content) }) }),
		]) });
		const saved = await write(app, resourceUrl, { content: "恢复后续稿", expectedHash: proseSha256(content) });
		expect(saved.status).toBe(200);
		expect(await readFile(join(bookRoot, path), "utf8")).toBe("恢复后续稿");
	});

	test("非本书作者读写都被书级守卫拒绝，书目录不被改动", async () => {
		const app = productApp(outsider);
		const url = `/api/books/${bookId}/chapters/3/annotations`;
		const before = await listTree(bookRoot);
		expect((await app.request(url)).status).toBeGreaterThanOrEqual(403);
		const write = await app.request(url, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ revision: "missing", annotations: [annotation] }),
		});
		expect(write.status).toBeGreaterThanOrEqual(403);
		expect(await listTree(bookRoot)).toEqual(before);
	});

	test("非法章号被拒绝（400）", async () => {
		const app = productApp(owner);
		expect((await app.request(`/api/books/${bookId}/chapters/0/annotations`)).status).toBe(400);
		expect((await app.request(`/api/books/${bookId}/chapters/abc/annotations`)).status).toBe(400);
	});
});

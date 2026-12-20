import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { AppError } from "@vivy1024/narrafork-runtime-bridge";
import { StateManager } from "@vivy1024/novelfork-core";
import { novelForkProductIntegration } from "../index";
import { initializeNovelRuntimeStorage } from "../adapters/storage";

// 章节对账轮询免锁：写作台每 5 秒 POST …/chapters/reconcile。
// 磁盘与索引一致时不加书籍写锁、不在书根建删锁文件（书根修改时间不变，同步盘与文件监视不被频繁触发）；
// 有外部改动时照常加锁落库并返回变更；并发的两次轮询只有一次真正加锁对账（锁内复检）。

const owner = { sub: `reconcile-lockfree-${crypto.randomUUID()}`, role: "user" as const };
let bookRoot = "";
let bookId: string | null = null;

type FeedRead = { epoch: string; revision: number; changes: Array<{ chapterNumber: number; path: string; kind: string; wordCount: number }> };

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
			? c.json({ code: error.code, error: error.message }, error.statusCode as never)
			: c.json({ error: String(error) }, 500),
	);
	return app;
}

async function hashBookTree(root: string): Promise<Map<string, string>> {
	const result = new Map<string, string>();
	const walk = async (relativeDir: string): Promise<void> => {
		const entries = await readdir(join(root, relativeDir), { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			const relativePath = join(relativeDir, entry.name).replaceAll("\\", "/");
			if (entry.isDirectory()) await walk(relativePath);
			else if (entry.isFile()) {
				result.set(relativePath, createHash("sha256").update(new Uint8Array(await readFile(join(root, relativePath)))).digest("hex"));
			}
		}
	};
	await walk("");
	return result;
}

/** 统计对账期间书籍写锁的获取次数（产品服务内 new StateManager(...).acquireBookLock）。 */
async function countBookLocks<T>(task: () => Promise<T>): Promise<{ result: T; locks: number }> {
	const original = StateManager.prototype.acquireBookLock;
	let locks = 0;
	StateManager.prototype.acquireBookLock = async function (this: StateManager, ...args: Parameters<typeof original>) {
		locks += 1;
		return original.apply(this, args);
	};
	try {
		return { result: await task(), locks };
	} finally {
		StateManager.prototype.acquireBookLock = original;
	}
}

async function reconcile(app: ReturnType<typeof productApp>, since?: number): Promise<FeedRead> {
	const query = since === undefined ? "" : `?since=${since}`;
	const response = await app.request(`/api/books/${bookId}/chapters/reconcile${query}`, { method: "POST" });
	expect(response.status).toBe(200);
	return (await response.json()) as FeedRead;
}

async function chapterPath(number: number): Promise<string> {
	const name = (await readdir(join(bookRoot, "chapters", "卷01"))).find((entry) => entry.startsWith(`${String(number).padStart(4, "0")}_`));
	if (!name) throw new Error(`chapter ${number} missing`);
	return join(bookRoot, "chapters", "卷01", name);
}

beforeAll(async () => {
	initializeNovelRuntimeStorage();
	bookRoot = await mkdtemp(join(tmpdir(), "novelfork-reconcile-lockfree-"));
	const app = productApp(owner);
	const create = await app.request("/api/novelfork/books", {
		method: "POST",
		headers: { "content-type": "application/json", "Idempotency-Key": `lockfree-${crypto.randomUUID()}` },
		body: JSON.stringify({
			title: "对账免锁测试书",
			projectInit: { source: "existing", workspaceRoot: bookRoot, managedByNovelFork: false },
		}),
	});
	const operation = (await create.json()) as { bookId?: string };
	if (create.status !== 201 || !operation.bookId) throw new Error(`fixture did not create a book: ${create.status}`);
	bookId = operation.bookId;
	const chapter = await app.request(`/api/books/${bookId}/chapters`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ title: "第一章" }),
	});
	expect(chapter.status).toBe(201);
	// 先落一次，让索引带齐指纹与观察时间。
	await reconcile(app);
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

describe("章节对账轮询免锁", () => {
	test("目录只回传章节元数据；文件另读带原文基准，新增和移除附注触发增量刷新", async () => {
		const app = productApp(owner);
		const base = `/api/books/${bookId}`;
		const workspace = await (await app.request(`${base}/workspace?chapters=metadata`)).json();
		expect(workspace.draftOwnerId).toBe(owner.sub);
		const chapter = workspace.resources.find((r: {id: string}) => r.id === "chapter:1");
		expect(chapter).not.toHaveProperty("content");
		expect(chapter.metadata).not.toHaveProperty("chapterContentHash");
		expect(chapter.metadata.chapterStamp).toBeTruthy();
		const detail = await (await app.request(`${base}/files/read?path=${encodeURIComponent(chapter.path)}`)).json();
		expect(detail.chapterContentHash).toBe(createHash("sha256").update(detail.content).digest("hex"));
		const stamp = async () => (await (await app.request(`${base}/chapters/reconcile?workspace=1&since=${workspace.chapterCursor.revision}`, {method:"POST"})).json()).workspaceStamp;
		expect(await stamp()).toBe(workspace.chapterCursor.workspaceStamp);
		const note = join(bookRoot, "chapters", "作者说.md");
		await writeFile(note, "卷首");
		expect(await stamp()).not.toBe(workspace.chapterCursor.workspaceStamp);
		await rm(note);
		expect(await stamp()).toBe(workspace.chapterCursor.workspaceStamp);
	});
	test("无差异时连续轮询不加书籍写锁、不建锁文件，书根修改时间与全部文件不变", async () => {
		const app = productApp(owner);
		const baseline = await reconcile(app);
		const treeBefore = await hashBookTree(bookRoot);
		const rootMtimeBefore = (await stat(bookRoot)).mtimeMs;
		const chaptersMtimeBefore = (await stat(join(bookRoot, "chapters"))).mtimeMs;

		const { result: feeds, locks } = await countBookLocks(async () => {
			const results: FeedRead[] = [];
			for (let round = 0; round < 5; round += 1) {
				results.push(await reconcile(app, baseline.revision));
				await new Promise((resolve) => setTimeout(resolve, 15));
			}
			return results;
		});

		expect(locks).toBe(0);
		for (const feed of feeds) expect(feed).toEqual({ epoch: baseline.epoch, revision: baseline.revision, changes: [] });
		expect((await stat(bookRoot)).mtimeMs).toBe(rootMtimeBefore);
		expect((await stat(join(bookRoot, "chapters"))).mtimeMs).toBe(chaptersMtimeBefore);
		expect(await hashBookTree(bookRoot)).toEqual(treeBefore);
		expect((await readdir(bookRoot)).filter((name) => name.endsWith(".lock"))).toEqual([]);
	});

	test("外部改动照常加锁落库并返回变更；落库之后的轮询又回到免锁", async () => {
		const app = productApp(owner);
		const baseline = await reconcile(app);
		const path = await chapterPath(1);
		await writeFile(path, `# 第一章\n\n${"外".repeat(300)}`, "utf8");
		const later = new Date(Date.now() + 5_000);
		await utimes(path, later, later);
		const indexBefore = await readFile(join(bookRoot, "chapters", "index.json"), "utf8");

		const { result: polled, locks } = await countBookLocks(() => reconcile(app, baseline.revision));
		expect(locks).toBe(1);
		expect(polled.revision).toBe(baseline.revision + 1);
		expect(polled.changes).toEqual([expect.objectContaining({ chapterNumber: 1, kind: "modified", wordCount: 300 })]);
		expect(await readFile(join(bookRoot, "chapters", "index.json"), "utf8")).not.toBe(indexBefore);

		const { result: after, locks: locksAfter } = await countBookLocks(() => reconcile(app, polled.revision));
		expect(locksAfter).toBe(0);
		expect(after.changes).toEqual([]);
	});

	test("新出现的章节与 chapters/ 根下的平铺章节都算差异：加锁补索引并搬进卷目录", async () => {
		const app = productApp(owner);
		const baseline = await reconcile(app);
		await mkdir(join(bookRoot, "chapters", "卷01"), { recursive: true });
		await writeFile(join(bookRoot, "chapters", "卷01", "0002_外部新增.md"), "# 外部新增\n\n第二章正文。\n", "utf8");
		await writeFile(join(bookRoot, "chapters", "0003_平铺残留.md"), "# 平铺残留\n\n第三章正文。\n", "utf8");

		const { result: polled, locks } = await countBookLocks(() => reconcile(app, baseline.revision));
		expect(locks).toBe(1);
		expect(polled.changes.map((change) => change.chapterNumber).sort()).toEqual([2, 3]);
		expect(polled.changes.every((change) => change.kind === "created")).toBe(true);
		expect(await readdir(join(bookRoot, "chapters"))).not.toContain("0003_平铺残留.md");
		const index = JSON.parse(await readFile(join(bookRoot, "chapters", "index.json"), "utf8")) as Array<{ number: number }>;
		expect(index.map((entry) => entry.number).sort()).toEqual([1, 2, 3]);

		const { locks: locksAfter } = await countBookLocks(() => reconcile(app, polled.revision));
		expect(locksAfter).toBe(0);
	});

	test("并发的两次轮询只有一次真正加锁对账，变更只记一次（锁内复检）", async () => {
		const app = productApp(owner);
		const baseline = await reconcile(app);
		const path = await chapterPath(2);
		await writeFile(path, `# 外部新增\n\n${"并".repeat(120)}`, "utf8");
		const later = new Date(Date.now() + 10_000);
		await utimes(path, later, later);

		const { result, locks } = await countBookLocks(() => Promise.all([
			reconcile(app, baseline.revision),
			reconcile(app, baseline.revision),
		]));
		expect(locks).toBe(1);
		for (const feed of result) {
			expect(feed.revision).toBe(baseline.revision + 1);
			expect(feed.changes).toEqual([expect.objectContaining({ chapterNumber: 2, kind: "modified", wordCount: 120 })]);
		}
	});

	test("章节索引损坏时不走免锁快路径：交给加锁对账照原逻辑留底重建", async () => {
		const app = productApp(owner);
		const indexPath = join(bookRoot, "chapters", "index.json");
		await writeFile(indexPath, "{ 坏掉的索引", "utf8");
		const { locks } = await countBookLocks(async () => {
			await app.request(`/api/books/${bookId}/chapters/reconcile`, { method: "POST" });
		});
		expect(locks).toBe(1);
		const names = await readdir(join(bookRoot, "chapters"));
		expect(names.some((name) => name.startsWith("index.json.corrupt-"))).toBe(true);
	});
});

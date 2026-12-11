import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { AppError } from "@vivy1024/narrafork-runtime-bridge";
import { getStorageDatabase } from "@vivy1024/novelfork-core";
import { novelForkProductIntegration } from "../index";
import { initializeNovelRuntimeStorage } from "../adapters/storage";

// 红测：浏览类 GET 零隐式写。
// 1. GET /workspace、GET /（书籍详情）、GET /chapters/:n 不产生任何文件或数据库写入：
//    章节目录、index.json、book.json 的字节哈希与 writing_log 行数在 GET 前后完全一致。
// 2. 外部编辑器新增/改动章节后，GET 返回的内存视图照样包含这些章节与最新正文（目录不少章），
//    并用 pendingReconcile 报告有待对账的章节数；真正落库只发生在显式 POST …/chapters/reconcile 之后。
// 3. 索引损坏时 GET 报错但不改名留底（改名也是写）；损坏修复交给显式写路径。

const owner = { sub: `readonly-owner-${crypto.randomUUID()}`, role: "user" as const };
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
			? c.json({ code: error.code, error: error.message }, error.statusCode as never)
			: c.json({ error: String(error) }, 500),
	);
	return app;
}

/** 书目录下全部文件的「相对路径 → 内容哈希」快照；目录结构或内容有任何变化都会反映出来。 */
async function hashBookTree(root: string): Promise<Map<string, string>> {
	const result = new Map<string, string>();
	const walk = async (relativeDir: string): Promise<void> => {
		const entries = await readdir(join(root, relativeDir), { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			const relativePath = join(relativeDir, entry.name).replaceAll("\\", "/");
			if (entry.isDirectory()) {
				await walk(relativePath);
			} else if (entry.isFile()) {
			const content = await readFile(join(root, relativePath));
			result.set(relativePath, createHash("sha256").update(new Uint8Array(content)).digest("hex"));
			}
		}
	};
	await walk("");
	return result;
}

function writingLogRowCount(): number {
	try {
		const row = getStorageDatabase().sqlite
			.prepare("SELECT COUNT(*) AS count FROM writing_log")
			.get() as { count: number } | undefined;
		return row?.count ?? -1;
	} catch {
		return -1;
	}
}

async function getWorkspace(app: ReturnType<typeof productApp>) {
	return app.request(`/api/books/${bookId}/workspace`);
}

beforeAll(async () => {
	initializeNovelRuntimeStorage();
	bookRoot = await mkdtemp(join(tmpdir(), "novelfork-readonly-"));
	const app = productApp(owner);
	const create = await app.request("/api/novelfork/books", {
		method: "POST",
		headers: { "content-type": "application/json", "Idempotency-Key": `readonly-${crypto.randomUUID()}` },
		body: JSON.stringify({
			title: "只读浏览测试书",
			projectInit: { source: "existing", workspaceRoot: bookRoot, managedByNovelFork: false },
		}),
	});
	const operation = (await create.json()) as { bookId?: string; state?: string };
	if (create.status !== 201 || !operation.bookId) throw new Error(`fixture did not create a book: ${create.status}`);
	bookId = operation.bookId;
	// 先建一章：让 index.json 存在且内容完整（带指纹与观察时间），之后的 GET 才考验真实路径。
	const chapter = await app.request(`/api/books/${bookId}/chapters`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ title: "第一章" }),
	});
	expect(chapter.status).toBe(201);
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

describe("浏览类 GET 零隐式写", () => {
	test("索引已最新时 GET /workspace 不产生任何文件或数据库写入", async () => {
		const app = productApp(owner);
		const before = await hashBookTree(bookRoot);
		const logsBefore = writingLogRowCount();

		for (let round = 0; round < 3; round += 1) {
			const response = await getWorkspace(app);
			expect(response.status).toBe(200);
			const payload = (await response.json()) as { pendingReconcile?: number; resources?: unknown[] };
			expect(payload.pendingReconcile).toBe(0);
			expect(Array.isArray(payload.resources)).toBe(true);
		}

		expect(await hashBookTree(bookRoot)).toEqual(before);
		expect(writingLogRowCount()).toBe(logsBefore);
	});

	test("外部新增/修改章节后 GET 只读：视图含最新正文与待对账数，磁盘与数据库原样", async () => {
		const app = productApp(owner);
		// 模拟外部编辑器：新增一章（卷内）、平铺一章（未迁移布局）、改写第一章。
		await mkdir(join(bookRoot, "chapters", "卷01"), { recursive: true });
		await writeFile(join(bookRoot, "chapters", "卷01", "0002_外部新增.md"), "# 外部新增\n\n第二章正文。\n", "utf8");
		await writeFile(join(bookRoot, "chapters", "0003_平铺残留.md"), "# 平铺残留\n\n第三章正文。\n", "utf8");
		const chapter1 = (await readdir(join(bookRoot, "chapters", "卷01"))).find((name) => name.startsWith("0001_"));
		expect(chapter1).toBeTruthy();
		await writeFile(join(bookRoot, "chapters", "卷01", chapter1!), "# 第一章\n\n被外部编辑器改过的正文。\n", "utf8");

		const before = await hashBookTree(bookRoot);
		const logsBefore = writingLogRowCount();

		const response = await getWorkspace(app);
		expect(response.status).toBe(200);
		const payload = (await response.json()) as {
			pendingReconcile?: number;
			resources?: Array<{ id: string; content: string; metadata?: Record<string, unknown> }>;
		};
		// 待对账：第一章被改 + 两章新出现。
		expect(payload.pendingReconcile).toBe(3);
		const resources = payload.resources ?? [];
		const chapter2 = resources.find((resource) => resource.id === "chapter:2");
		const chapter3 = resources.find((resource) => resource.id === "chapter:3");
		const chapter1Resource = resources.find((resource) => resource.id === "chapter:1");
		expect(chapter2?.content).toContain("第二章正文");
		expect(chapter3?.content).toContain("第三章正文");
		expect(chapter1Resource?.content).toContain("被外部编辑器改过的正文");
		// 平铺文件按现状展示（内存视图不替作者搬文件）。
		expect(String(chapter3?.metadata?.fileName ?? "")).toBe("0003_平铺残留.md");

		// 浏览之后磁盘与数据库逐字节不变：没有索引落盘、没有布局迁移、没有时间戳、没有写作日志。
		expect(await hashBookTree(bookRoot)).toEqual(before);
		expect(writingLogRowCount()).toBe(logsBefore);
	});

	test("GET / 与 GET /chapters/:n 同样只读，未索引新章也能读到", async () => {
		const app = productApp(owner);
		const before = await hashBookTree(bookRoot);
		const logsBefore = writingLogRowCount();

		const detail = await app.request(`/api/books/${bookId}`);
		expect(detail.status).toBe(200);
		const detailPayload = (await detail.json()) as { chapters?: Array<{ number?: number }>; nextChapter?: number };
		const numbers = (detailPayload.chapters ?? []).map((chapter) => chapter.number);
		expect(numbers).toContain(2);
		expect(numbers).toContain(3);
		expect(detailPayload.nextChapter).toBe(4);

		const chapter = await app.request(`/api/books/${bookId}/chapters/2`);
		expect(chapter.status).toBe(200);
		const chapterPayload = (await chapter.json()) as { content?: string };
		expect(chapterPayload.content).toContain("第二章正文");

		expect(await hashBookTree(bookRoot)).toEqual(before);
		expect(writingLogRowCount()).toBe(logsBefore);
	});

	test("显式 POST /chapters/reconcile 才落库：索引更新、之后 GET 无待对账", async () => {
		const app = productApp(owner);
		const indexPath = join(bookRoot, "chapters", "index.json");
		const indexBefore = createHash("sha256").update(new Uint8Array(await readFile(indexPath))).digest("hex");

		const reconcile = await app.request(`/api/books/${bookId}/chapters/reconcile`, { method: "POST" });
		expect(reconcile.status).toBe(200);
		const feed = (await reconcile.json()) as { revision?: number; epoch?: string };
		expect(typeof feed.revision).toBe("number");

		const indexAfter = createHash("sha256").update(new Uint8Array(await readFile(indexPath))).digest("hex");
		expect(indexAfter).not.toBe(indexBefore);
		const indexEntries = JSON.parse(await readFile(indexPath, "utf8")) as Array<{ number: number }>;
		expect(indexEntries.map((entry) => entry.number).sort()).toEqual([1, 2, 3]);

		const response = await getWorkspace(app);
		const payload = (await response.json()) as { pendingReconcile?: number };
		expect(payload.pendingReconcile).toBe(0);
	});

	test("索引损坏时 GET 报错但不改名留底（不新增 .corrupt 文件）", async () => {
		const app = productApp(owner);
		const indexPath = join(bookRoot, "chapters", "index.json");
		const original = await readFile(indexPath, "utf8");
		await writeFile(indexPath, "{ 这不是合法 JSON", "utf8");
		try {
			const response = await getWorkspace(app);
			expect(response.status).toBeGreaterThanOrEqual(400);
			const chaptersDir = await readdir(join(bookRoot, "chapters"));
			expect(chaptersDir.filter((name) => name.includes("corrupt"))).toEqual([]);
			expect(await readFile(indexPath, "utf8")).toBe("{ 这不是合法 JSON");
		} finally {
			await writeFile(indexPath, original, "utf8");
		}
	});

	test("静态文件 GET /files/tree 也不产生写入", async () => {
		const app = productApp(owner);
		const before = await hashBookTree(bookRoot);
		const response = await app.request(`/api/books/${bookId}/files/tree`);
		expect(response.status).toBe(200);
		expect(await hashBookTree(bookRoot)).toEqual(before);
	});
});

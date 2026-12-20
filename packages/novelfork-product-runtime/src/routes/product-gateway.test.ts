import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { access, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { AppError } from "@vivy1024/narrafork-runtime-bridge";
import { novelForkProductIntegration } from "../index";
import { initializeNovelRuntimeStorage } from "../adapters/storage";
import { foreshadowDebtThresholdsForBook } from "../../../novel-plugin/src/engine/narrative-taxonomy/foreshadow-debts";

const owner = { sub: `gateway-owner-${crypto.randomUUID()}`, role: "user" as const };
const outsider = { sub: `gateway-outsider-${crypto.randomUUID()}`, role: "user" as const };
let externalBookRoot = "";
let newExternalBookRoot = "";
let reboundBookRoot = "";
let bookId: string | null = null;
let bookNarratorId: string | null = null;
let newBookId: string | null = null;

function productApp(user: typeof owner) {
	const app = new Hono<{ Variables: { user: typeof owner } }>();
	const { mountAuthenticatedGuards, mountAuthenticatedRoutes } = novelForkProductIntegration;
	if (!mountAuthenticatedGuards || !mountAuthenticatedRoutes) {
		throw new Error("NovelFork product integration did not provide authenticated HTTP mounts");
	}
	app.use("*", async (c, next) => { c.set("user", user as never); await next(); });
	mountAuthenticatedGuards(app);
	mountAuthenticatedRoutes(app);
	app.onError((error, c) => error instanceof AppError ? c.json({ code: error.code, error: error.message }, error.statusCode as never) : c.json({ error: String(error) }, 500));
	return app;
}

type WorkspaceTreeNode = {
	path: string;
	children?: WorkspaceTreeNode[];
};

function flattenTreePaths(tree: WorkspaceTreeNode[]): string[] {
	const paths: string[] = [];
	const walk = (node: WorkspaceTreeNode) => {
		paths.push(node.path);
		node.children?.forEach(walk);
	};
	tree.forEach(walk);
	return paths;
}

beforeAll(async () => {
	initializeNovelRuntimeStorage();
	externalBookRoot = await mkdtemp(join(tmpdir(), "novelfork-existing-workspace-"));
	newExternalBookRoot = await mkdtemp(join(tmpdir(), "novelfork-new-workspace-"));
	reboundBookRoot = await mkdtemp(join(tmpdir(), "novelfork-rebound-workspace-"));
	await mkdir(join(externalBookRoot, "jingwei"), { recursive: true });
	await writeFile(join(externalBookRoot, "source-marker.md"), "keep this source file intact\n", "utf8");
	await writeFile(join(externalBookRoot, "jingwei", "source-material.md"), "# 已有经纬资料\n\n必须从外部 workspace 读取。\n", "utf8");
});

afterAll(async () => {
	for (const id of [bookId, newBookId]) {
		if (!id) continue;
		try {
			await productApp(owner).request(`/api/novelfork/books/${id}`, { method: "DELETE" });
		} catch {
			// Best-effort fixture cleanup.
		}
	}
	await rm(externalBookRoot, { recursive: true, force: true });
	await rm(newExternalBookRoot, { recursive: true, force: true });
	await rm(reboundBookRoot, { recursive: true, force: true });
});

describe("NovelFork trusted narrator binding gateway", () => {
	test("binds an existing workspace through the product gateway without overwriting source files", async () => {
		const app = productApp(owner);
		const create = await app.request("/api/novelfork/books", {
			method: "POST",
			headers: { "content-type": "application/json", "Idempotency-Key": `external-workspace-${crypto.randomUUID()}` },
			body: JSON.stringify({ title: "External workspace novel", projectInit: { source: "existing", workspaceRoot: externalBookRoot, managedByNovelFork: false } }),
		});
		const operation = await create.json() as { bookId?: string; narratorId?: string; state?: string; errorMessage?: string | null };
		expect({ status: create.status, operation }).toMatchObject({ status: 201, operation: { state: "ready", errorMessage: null } });
		if (!operation.bookId || !operation.narratorId) throw new Error("product gateway did not create a trusted binding");
		bookId = operation.bookId;
		bookNarratorId = operation.narratorId;

		const config = JSON.parse(await readFile(join(externalBookRoot, "book.json"), "utf8")) as { id?: string; novelforkExternalWorkspace?: boolean };
		expect(config).toMatchObject({ id: bookId, novelforkExternalWorkspace: true });
		expect(await readFile(join(externalBookRoot, "source-marker.md"), "utf8")).toBe("keep this source file intact\n");

		const narrators = await app.request(`/api/books/${bookId}/narrators`);
		expect(narrators.status).toBe(200);
		expect(await narrators.json()).toMatchObject({ narrators: [expect.objectContaining({ id: operation.narratorId, bookId, cwd: externalBookRoot })] });
		const workspace = await app.request(`/api/books/${bookId}/workspace`);
		expect(workspace.status).toBe(200);
		expect(await workspace.json()).toMatchObject({ resources: expect.arrayContaining([expect.objectContaining({ path: "jingwei/source-material.md", content: "# 已有经纬资料\n\n必须从外部 workspace 读取。\n" })]) });
	});

	test("地图、人物与伏笔证据入口通过本书绑定鉴权，不向其他账号暴露内容", async () => {
		if (!bookId) throw new Error("gateway fixture missing");
		const app = productApp(owner);
		const other = productApp(outsider);
		const base = `/api/books/${bookId}`;
		const routes = [
			["world-map/evidence?observer=author&locationId=missing", 404, { code: "WORLD_MAP_NOT_FOUND" }],
			["narrative-memory/knowledge?perspective=pov&entryId=missing&chapter=1", 200, { status: "empty", knows: [] }],
			["narrative-structure/foreshadowing/missing/evidence?chapter=1", 404, { error: "foreshadow-not-found" }],
		] as const;
		for (const [path, status, shape] of routes) {
			const response = await app.request(`${base}/${path}`);
			expect(response.status).toBe(status);
			expect(await response.json()).toMatchObject(shape);
			const denied = await other.request(`${base}/${path}`);
			expect([403, 404]).toContain(denied.status);
			expect(await denied.text()).not.toMatch(/foreshadow-not-found|WORLD_MAP_NOT_FOUND|"knows"/u);
		}
	});

	test("向导与正式写作法共用生效配置；同书重试不重复建档，旧页面和其他账号不能覆盖", async () => {
		if (!bookId) throw new Error("gateway fixture missing");
		const app = productApp(owner);
		const path = `/api/books/${bookId}/guided-setup`;
		const before = await (await app.request(path)).json() as { method: { id: string } };
		const submit = (id: string) => app.request(path, {
			method: "POST", headers: { "content-type": "application/json" },
			body: JSON.stringify({ expectedMethodId: before.method.id, answers: {
				writingMethod: { mode: "preset", value: id },
				premise: { mode: "custom", value: "雾港的灯塔从未熄灭" },
				protagonist: { mode: "custom", value: "苏晚" },
			} }),
		});
		expect((await submit("invalid-method")).ok).toBe(false);
		expect(await (await submit("mckee-three-act")).json()).toMatchObject({ ok: true, writingMethodId: "mckee-three-act", createdEntries: 2 });
		expect(await (await submit("mckee-three-act")).json()).toMatchObject({ ok: true, createdEntries: 0 });
		expect((await submit("snowflake")).ok).toBe(false);
		expect(await (await app.request(path)).json()).toMatchObject({ method: { id: "mckee-three-act" }, premise: "雾港的灯塔从未熄灭" });
		expect(await (await app.request(`/api/books/${bookId}/writing-method`)).json()).toMatchObject({ method: { id: "mckee-three-act" } });
		const query = `/api/books/${bookId}/search?q=${encodeURIComponent("苏晚")}`;
		expect(await (await app.request(query)).json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ kind: "entry", title: "主角" })]), unavailable: [] });
		for (const endpoint of [path, query, `/api/books/${bookId}/cover`]) {
			expect([403, 404]).toContain((await productApp(outsider).request(endpoint)).status);
		}
	});

	test("文风预设经真实产品路由存到绑定的外部书籍目录，统计更新保留作者指南", async () => {
		if (!bookId) throw new Error("gateway fixture missing");
		const app = productApp(owner);
		const presetPath = `/api/books/${bookId}/style/preset`;
		const initial = await app.request(presetPath);
		expect(initial.status).toBe(200);
		const { revision } = await initial.json() as { revision: string | null };
		const preset = {
			schemaVersion: 1, name: "外部书籍文风", generalRules: ["用动作表现犹豫，不直接解释情绪"], sources: [],
			bookVoice: { tone: "克制", narrativeVoice: "限知第三人称", principles: ["保持角色视角边界"] }, fingerprint: null,
		};
		const saved = await app.request(presetPath, {
			method: "PUT", headers: { "content-type": "application/json" },
			body: JSON.stringify({ expectedRevision: revision, preset }),
		});
		expect(saved.status).toBe(200);
		const written = JSON.parse(await readFile(join(externalBookRoot, "story", "style_preset.json"), "utf8")) as Record<string, unknown>;
		expect(written).toMatchObject(preset);
		// schema 落盘时补默认键；以后新增默认键也要覆盖此习惯（不覆盖则视为功能退化）
		expect(written.customConstraints).toEqual([]);
		const layers = await (await app.request(`/api/books/${bookId}/writing-layers`)).json() as { styleGuideText: string };
		expect(layers.styleGuideText).toContain(preset.generalRules[0]);
		const stale = await app.request(presetPath, {
			method: "PUT", headers: { "content-type": "application/json" },
			body: JSON.stringify({ expectedRevision: revision, preset }),
		});
		expect(stale.status).toBe(409);
		const distill = await app.request(`/api/books/${bookId}/style/distill`, {
			method: "POST", headers: { "content-type": "application/json" },
			body: JSON.stringify({ samples: ["她捏住杯沿，没有喝。门外又响了两下。"] }),
		});
		expect(distill.status).toBe(200);
		const loaded = await (await app.request(presetPath)).json() as { preset: typeof preset; guideText: string };
		expect(loaded.preset.generalRules).toEqual(preset.generalRules);
		expect(loaded.preset.fingerprint).not.toBeNull();
		expect(loaded.guideText).toContain("限知第三人称");
	});

	test("file gateway creates missing parent directories inside the book and still rejects escapes", async () => {
		if (!bookId) throw new Error("gateway fixture missing");
		const app = productApp(owner);
		const write = await app.request(`/api/books/${bookId}/files`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ path: "notes/deep/new-idea.md", content: "# 灵感\n" }),
		});
		expect(write.status).toBe(200);
		expect(await readFile(join(externalBookRoot, "notes", "deep", "new-idea.md"), "utf8")).toBe("# 灵感\n");

		const mkdirResponse = await app.request(`/api/books/${bookId}/files/mkdir`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ path: "drafts/a/b" }),
		});
		expect(mkdirResponse.status).toBe(201);
		expect((await stat(join(externalBookRoot, "drafts", "a", "b"))).isDirectory()).toBe(true);

		const escape = await app.request(`/api/books/${bookId}/files`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ path: "../outside/x.md", content: "x" }),
		});
		expect(escape.status).toBeGreaterThanOrEqual(400);
		expect(escape.status).toBeLessThan(500);
	});

	test("caches the trusted workspace tree, refreshes on demand, and invalidates after mutations", async () => {
		if (!bookId) throw new Error("gateway fixture missing");
		const app = productApp(owner);
		await mkdir(join(externalBookRoot, "chapters"), { recursive: true });
		await writeFile(join(externalBookRoot, "chapters", "0001_设备故障.md"), "# 第 1 章\n", "utf8");
		const largeTreeFiles = Array.from({ length: 600 }, (_, index) => {
			const shard = String(Math.floor(index / 150)).padStart(2, "0");
			const file = `entry-${String(index).padStart(4, "0")}.md`;
			return join(externalBookRoot, "large-tree", `shard-${shard}`, file);
		});
		await mkdir(join(externalBookRoot, "large-tree"), { recursive: true });
		await Promise.all(largeTreeFiles.map(async (file) => {
			await mkdir(join(file, ".."), { recursive: true });
			await writeFile(file, "# 大目录缓存测试\n", "utf8");
		}));

		const first = await app.request(`/api/books/${bookId}/files/tree?depth=8`);
		expect(first.status).toBe(200);
		const firstPayload = await first.json() as {
			tree: WorkspaceTreeNode[];
			cache: { hit: boolean; stale: boolean; refreshing: boolean };
		};
		expect(firstPayload.cache).toMatchObject({ hit: false, stale: false, refreshing: false });
		const firstPaths = flattenTreePaths(firstPayload.tree);
		expect(firstPaths).toContain("chapters/0001_设备故障.md");
		expect(firstPaths.filter((path) => path.startsWith("large-tree/") && path.endsWith(".md"))).toHaveLength(600);

		await writeFile(join(externalBookRoot, "cached-after-first.md"), "# 外部新增\n", "utf8");
		const cached = await app.request(`/api/books/${bookId}/files/tree?depth=8`);
		const cachedPayload = await cached.json() as {
			tree: WorkspaceTreeNode[];
			cache: { hit: boolean };
		};
		expect(cachedPayload.cache.hit).toBe(true);
		expect(flattenTreePaths(cachedPayload.tree)).not.toContain("cached-after-first.md");

		const refreshed = await app.request(`/api/books/${bookId}/files/tree?depth=8&refresh=1`);
		const refreshedPayload = await refreshed.json() as { tree: WorkspaceTreeNode[] };
		expect(flattenTreePaths(refreshedPayload.tree)).toContain("cached-after-first.md");

		const write = await app.request(`/api/books/${bookId}/files`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ path: "created-through-api.md", content: "# API 新建\n" }),
		});
		expect(write.status).toBe(200);
		const afterMutation = await app.request(`/api/books/${bookId}/files/tree?depth=8`);
		const afterMutationPayload = await afterMutation.json() as {
			tree: WorkspaceTreeNode[];
			cache: { hit: boolean };
		};
		expect(afterMutationPayload.cache.hit).toBe(false);
		expect(flattenTreePaths(afterMutationPayload.tree)).toContain("created-through-api.md");

		const originalDateNow = Date.now;
		const staleNow = originalDateNow() + 31_000;
		Date.now = () => staleNow;
		try {
			await writeFile(join(externalBookRoot, "external-editor-update.md"), "# 外部编辑器更新\n", "utf8");
			const stale = await app.request(`/api/books/${bookId}/files/tree?depth=8`);
			const stalePayload = await stale.json() as {
				tree: WorkspaceTreeNode[];
				cache: { hit: boolean; stale: boolean; refreshing: boolean };
			};
			expect(stalePayload.cache).toMatchObject({ hit: true, stale: true, refreshing: true });
			expect(flattenTreePaths(stalePayload.tree)).not.toContain("external-editor-update.md");

			const rebuilt = await app.request(`/api/books/${bookId}/files/tree?depth=8&refresh=1`);
			const rebuiltPayload = await rebuilt.json() as {
				tree: WorkspaceTreeNode[];
				cache: { stale: boolean; refreshing: boolean };
			};
			expect(rebuiltPayload.cache).toMatchObject({ stale: false, refreshing: false });
			expect(flattenTreePaths(rebuiltPayload.tree)).toContain("external-editor-update.md");
		} finally {
			Date.now = originalDateNow;
		}

		const read = await app.request(`/api/books/${bookId}/files/read?path=${encodeURIComponent("chapters/0001_设备故障.md")}`);
		expect(await read.json()).toEqual({ path: "chapters/0001_设备故障.md", content: "# 第 1 章\n", chapterContentHash: expect.stringMatching(/^[\da-f]{64}$/u), manuscriptId: null });
		expect((await app.request(`/api/books/${bookId}/files/read?path=../outside.txt`)).status).toBe(400);
		expect((await productApp(outsider).request(`/api/novelfork/books/${bookId}`, { method: "DELETE" })).status).toBe(404);
		await access(externalBookRoot);
	});

	test("file tree whitelist hides engineering sources, hidden dirs and noise dirs but keeps book zones and reference texts", async () => {
		if (!bookId) throw new Error("gateway fixture missing");
		const app = productApp(owner);
		// 模拟作者把工程目录当选书目录：源码、依赖、隐藏配置混在作品旁边。
		await mkdir(join(externalBookRoot, "src", "core"), { recursive: true });
		await writeFile(join(externalBookRoot, "src", "core", "engine.ts"), "export {}\n", "utf8");
		await writeFile(join(externalBookRoot, "src", "README.md"), "# 工程说明（markdown 参考文本可见）\n", "utf8");
		await mkdir(join(externalBookRoot, "node_modules", "some-dep"), { recursive: true });
		await writeFile(join(externalBookRoot, "node_modules", "some-dep", "index.js"), "x\n", "utf8");
		await writeFile(join(externalBookRoot, "package.json"), "{}\n", "utf8");
		await mkdir(join(externalBookRoot, ".idea"), { recursive: true });
		await writeFile(join(externalBookRoot, ".idea", "workspace.xml"), "<x/>\n", "utf8");
		await writeFile(join(externalBookRoot, ".env"), "SECRET_KEY=abc\n", "utf8");
		await mkdir(join(externalBookRoot, ".novelfork", "checkpoints", "c1"), { recursive: true });
		await writeFile(join(externalBookRoot, ".novelfork", "checkpoints", "c1", "state.json"), "{}\n", "utf8");
		await mkdir(join(externalBookRoot, ".novelfork", "skills", "demo-skill"), { recursive: true });
		await writeFile(join(externalBookRoot, ".novelfork", "skills", "demo-skill", "SKILL.md"), "# demo\n", "utf8");
		// 参考区里嵌套的噪声目录也要收起。
		await mkdir(join(externalBookRoot, "refs", "node_modules", "dep"), { recursive: true });
		await writeFile(join(externalBookRoot, "refs", "参考大纲.txt"), "参考文本\n", "utf8");
		// 受控区（story）里的媒体资产（非文本）仍然可见。
		await mkdir(join(externalBookRoot, "story", "media-assets"), { recursive: true });
		await writeFile(join(externalBookRoot, "story", "media-assets", "cover.png"), "png-bytes", "utf8");

		const response = await app.request(`/api/books/${bookId}/files/tree?depth=8&refresh=1`);
		expect(response.status).toBe(200);
		const payload = await response.json() as {
			tree: WorkspaceTreeNode[];
			hidden: { count: number; samples: string[] };
		};
		const paths = flattenTreePaths(payload.tree);

		// 受控区完整：章节、story 媒体资产、.novelfork/skills。
		expect(paths).toContain("chapters/0001_设备故障.md");
		expect(paths).toContain("story/media-assets/cover.png");
		expect(paths).toContain(".novelfork/skills/demo-skill/SKILL.md");
		// 参考区：.md/.txt 文本可见（含嵌套），目录结构可见。
		expect(paths).toContain("src/README.md");
		expect(paths).toContain("refs/参考大纲.txt");
		// 工程源码、package.json、隐藏敏感条目、噪声目录、.novelfork 内部状态全部不出现。
		for (const forbidden of [
			"src/core/engine.ts",
			"package.json",
			"node_modules",
			".idea",
			".env",
			".git",
			".novelfork/checkpoints",
			"refs/node_modules",
		]) {
			expect(paths).not.toContain(forbidden);
			expect(paths.filter((path) => path.startsWith(`${forbidden}/`))).toEqual([]);
		}
		// 收起汇总带计数与样例，供界面提示作者。
		expect(payload.hidden.count).toBeGreaterThan(0);
		expect(payload.hidden.samples.length).toBeGreaterThan(0);
		expect(payload.hidden.samples.length).toBeLessThanOrEqual(12);
	});

	test("materializes project writing skills without storing selection in book.json", async () => {
		if (!bookId) throw new Error("gateway fixture missing");
		const app = productApp(owner);
		const current = JSON.parse(await readFile(join(externalBookRoot, "book.json"), "utf8")) as Record<string, unknown>;
		await writeFile(join(externalBookRoot, "book.json"), JSON.stringify({
			...current,
			narrativeMemory: { preservedForWritingSettingsTest: true },
		}, null, 2), "utf8");

		const skillsResponse = await app.request(`/api/books/${bookId}/writing-skills`);
		expect(skillsResponse.status).toBe(200);
		const skills = await skillsResponse.json() as { skills?: Array<{ id: string; slug: string; mode?: string }> };
		const skill = skills.skills?.find((candidate) => candidate.mode !== "always");
		const skillId = skill?.id;
		const skillSlug = skill?.slug;
		if (!skillId || !skillSlug) throw new Error("expected a builtin writing skill");
		expect((await app.request(`/api/books/${bookId}/writing-skills`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ addSkillIds: [skillId] }),
		})).status).toBe(200);

		const update = await app.request(`/api/books/${bookId}`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				title: "External workspace novel updated",
				chapterWordCount: 3200,
				targetChapters: 180,
				arcTrackingMode: "rule",
				customSensitiveWords: "测试敏感词",
			}),
		});
		expect(update.status).toBe(200);
		expect(await update.json()).toMatchObject({
			book: {
				title: "External workspace novel updated",
				chapterWordCount: 3200,
				targetChapters: 180,
				arcTrackingMode: "rule",
			},
		});

		const saved = JSON.parse(await readFile(join(externalBookRoot, "book.json"), "utf8")) as Record<string, unknown>;
		expect(saved).toMatchObject({
			id: bookId,
			novelforkExternalWorkspace: true,
			narrativeMemory: { preservedForWritingSettingsTest: true },
			chapterWordCount: 3200,
		});
		expect(saved).not.toHaveProperty("enabledWritingSkillIds");
		await access(join(externalBookRoot, ".novelfork", "skills", skillSlug, "SKILL.md"));
	});

	test("book settings reject the retired foreshadow threshold field; unmigrated books still resolve it through the pacing profile", async () => {
		if (!bookId) throw new Error("gateway fixture missing");
		const app = productApp(owner);
		const put = (body: unknown) => app.request(`/api/books/${bookId}`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		const readBook = async () => JSON.parse(await readFile(join(externalBookRoot, "book.json"), "utf8")) as Record<string, unknown>;

		// 每章字数下限与 core BookConfigSchema 一致（1000）：999 拒收，book.json 不变。
		expect((await put({ chapterWordCount: 999 })).status).toBe(400);
		expect(await readBook()).toMatchObject({ chapterWordCount: 3200 });

		// 旧伏笔阈值字段已停止写入：书籍设置接口按未知字段拒收，book.json 不变。
		expect((await put({ foreshadowDebtThresholds: { watchChapters: 8, overdueChapters: 30 } })).status).toBe(400);
		expect(await readBook()).not.toHaveProperty("foreshadowDebtThresholds");

		// 启动后才外挂进来、还没迁移的书：叙事结构快照经可信绑定读到同一个 book.json，并按节奏档案折算旧值。
		await writeFile(join(externalBookRoot, "book.json"), JSON.stringify({ ...(await readBook()), foreshadowDebtThresholds: { watchChapters: 8, overdueChapters: 30 } }), "utf8");
		const snapshot = await app.request(`/api/books/${bookId}/narrative-structure`);
		expect(snapshot.status).toBe(200);
		expect(await snapshot.json()).toMatchObject({ foreshadowThresholds: { watchChapters: 8, overdueChapters: 30 } });

		// 没有旧字段也没有覆写时回到节奏档案的规则默认（伏笔留意 1 万字、逾期 3 万字，按本书每章字数换算）。
		const { foreshadowDebtThresholds: _legacy, ...withoutLegacy } = await readBook();
		await writeFile(join(externalBookRoot, "book.json"), JSON.stringify(withoutLegacy), "utf8");
		const resetSnapshot = await app.request(`/api/books/${bookId}/narrative-structure`);
		expect(await resetSnapshot.json()).toMatchObject({ foreshadowThresholds: foreshadowDebtThresholdsForBook({ chapterWordCount: 3200 }) });
	});

	test("workflow runs: narrator ownership is verified, revisions are enforced, outsiders see nothing", async () => {
		if (!bookId || !bookNarratorId) throw new Error("gateway fixture missing");
		const app = productApp(owner);
		const post = (path: string, body: unknown) => app.request(`/api/books/${bookId}/workflow-runs${path}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});

		// 不属于这本书的叙述者不能启动运行。
		const forged = await post("", { recipeId: "fanqie-xuanhuan-serial", chapterNumber: 1, narratorId: "forged-narrator" });
		expect(forged.status).toBe(404);

		const started = await post("", { recipeId: "fanqie-xuanhuan-serial", chapterNumber: 1, narratorId: bookNarratorId });
		expect(started.status).toBe(201);
		const detail = await started.json() as {
			run: { id: string; status: string; revision: number; currentStepId: string };
			brief: string;
			graph: { nodes: Array<{ id: string }>; edges: unknown[] };
		};
		expect(detail.run).toMatchObject({ status: "running", revision: 0, currentStepId: "step-context" });
		// 运行详情带上所用方案的快照结构，画布据此叠加各工序状态。
		expect(detail.graph.nodes.map((node) => node.id)).toEqual(expect.arrayContaining(["start", "step-context", "end"]));
		expect(detail.graph.edges.length).toBeGreaterThan(0);
		expect(detail.brief).toContain("当前工序（共 6 道）");
		const runPath = `/${encodeURIComponent(detail.run.id)}`;

		const listed = await app.request(`/api/books/${bookId}/workflow-runs?narratorId=${encodeURIComponent(bookNarratorId)}`);
		expect(await listed.json()).toMatchObject({ active: { run: { id: detail.run.id } } });

		// 同一叙述者不能同时开第二个。
		expect((await post("", { recipeId: "fanqie-xuanhuan-serial", chapterNumber: 2, narratorId: bookNarratorId })).status).toBe(409);
		// 没带版本号 → 400；版本号过期 → 409；当前工序不在等待确认 → 409。
		expect((await post(`${runPath}/cancel`, {})).status).toBe(400);
		expect((await post(`${runPath}/cancel`, { expectedRevision: 7 })).status).toBe(409);
		expect((await post(`${runPath}/steps/step-context/approve`, { expectedRevision: 0 })).status).toBe(409);

		// 其他用户看不到这本书的运行。
		expect((await productApp(outsider).request(`/api/books/${bookId}/workflow-runs`)).status).toBe(404);
		expect((await productApp(outsider).request(`/api/books/${bookId}/workflow-runs${runPath}`)).status).toBe(404);

		const cancelled = await post(`${runPath}/cancel`, { expectedRevision: 0 });
		expect(cancelled.status).toBe(200);
		expect(await cancelled.json()).toMatchObject({ run: { status: "cancelled", revision: 1 } });
		const after = await app.request(`/api/books/${bookId}/workflow-runs?narratorId=${encodeURIComponent(bookNarratorId)}`);
		expect(await after.json()).toMatchObject({ active: null, recent: [expect.objectContaining({ id: detail.run.id, status: "cancelled" })] });
	});

	test("workflow recipes: per-recipe save enforces revisions and publish checks, outsiders are denied", async () => {
		if (!bookId) throw new Error("gateway fixture missing");
		const app = productApp(owner);
		const put = (user: typeof owner, recipe: Record<string, unknown>, expectedRevision: number) => productApp(user).request(`/api/books/${bookId}/workflow-recipes/${String(recipe.id)}`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ recipe, expectedRevision }),
		});
		const draft = {
			schemaVersion: 2,
			id: "gateway-flow",
			name: "网关流程",
			commandId: "/novel:gateway",
			description: "",
			status: "draft",
			revision: 0,
			nodes: [
				{ id: "start", type: "start", label: "开始" },
				{ id: "a", type: "step", label: "写", kind: "writer-generate", enabled: true },
				{ id: "end", type: "end", label: "完成" },
			],
			edges: [{ id: "e1", source: "start", target: "a", kind: "next" }],
			resultStrategy: "formal-chapter",
			maxRetries: 1,
		};

		// 外人不能写这本书的方案。
		expect((await put(outsider, draft, 0)).status).toBe(404);

		// 缺一条连线的草稿可以存，列表里带出结构问题；带问题发布被拒并给出说明。
		const saved = await put(owner, draft, 0);
		expect(saved.status).toBe(200);
		expect(await saved.json()).toMatchObject({ recipe: { id: "gateway-flow", revision: 1, status: "draft" } });
		const listed = (await (await app.request(`/api/books/${bookId}/workflow-recipes`)).json()) as { issues: Record<string, Array<{ code: string }>> };
		expect(listed.issues["gateway-flow"]!.map((issue) => issue.code)).toContain("step-dangling");
		const publishBroken = await put(owner, { ...draft, status: "published" }, 1);
		expect(publishBroken.status).toBe(400);
		expect(await publishBroken.json()).toMatchObject({ code: "graph-invalid", explanation: { action: expect.stringContaining("草稿") } });

		// 补上连线后发布成功；按旧版本再存返回 409。
		const fixed = { ...draft, status: "published", edges: [...draft.edges, { id: "e2", source: "a", target: "end", kind: "next" }] };
		expect((await put(owner, fixed, 1)).status).toBe(200);
		expect((await put(owner, fixed, 1)).status).toBe(409);

		// 删除同样核对版本，外人删不了。
		expect((await productApp(outsider).request(`/api/books/${bookId}/workflow-recipes/gateway-flow?expectedRevision=2`, { method: "DELETE" })).status).toBe(404);
		expect((await app.request(`/api/books/${bookId}/workflow-recipes/gateway-flow?expectedRevision=2`, { method: "DELETE" })).status).toBe(200);
	});

	test("chapter reconcile picks up writes that bypass the product layer, once", async () => {
		if (!bookId) throw new Error("gateway fixture missing");
		const app = productApp(owner);
		const created = await app.request(`/api/books/${bookId}/chapters`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ title: "对账测试" }),
		});
		expect(created.status).toBe(201);
		const { chapter } = await created.json() as { chapter: { path: string; metadata: { chapterContentHash: string } } };
		const chapterNumber = Number(/\/(\d+)_/u.exec(chapter.path)?.[1]);
		expect(chapterNumber).toBeGreaterThan(0);

		const saved = await app.request(`/api/books/${bookId}/chapters/${chapterNumber}`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ content: `# 对账测试\n\n${"字".repeat(200)}`, expectedHash: chapter.metadata.chapterContentHash }),
		});
		expect(saved.status).toBe(200);

		type FeedRead = { epoch: string; revision: number; changes: unknown[]; truncated?: true };
		const reconcile = async (since?: number) => {
			const query = since === undefined ? "" : `?since=${since}`;
			return await (await app.request(`/api/books/${bookId}/chapters/reconcile${query}`, { method: "POST" })).json() as FeedRead;
		};
		// 首次读取只拿基准修订号；写作台自己的保存不算外部改动。
		const baseline = await reconcile();
		expect(baseline.changes).toEqual([]);
		expect(await reconcile(baseline.revision)).toEqual({ epoch: baseline.epoch, revision: baseline.revision, changes: [] });

		// 模拟叙述者用通用 Write 工具或外部编辑器直接改文件。
		const absolutePath = join(externalBookRoot, chapter.path);
		await writeFile(absolutePath, `# 对账测试\n\n${"字".repeat(500)}`, "utf8");
		const later = new Date(Date.now() + 5_000);
		await utimes(absolutePath, later, later);
		const configBefore = JSON.parse(await readFile(join(externalBookRoot, "book.json"), "utf8")) as { updatedAt?: string };

		// 浏览零隐式写：加载工作区（GET）只在内存里合并出对账后的视图，不落库、不改 book.json 时间戳；
		// 落库收归显式的对账 POST，轮询方照样能取回这次外部改动。
		const workspace = await app.request(`/api/books/${bookId}/workspace`);
		expect(workspace.status).toBe(200);
		const configAfter = JSON.parse(await readFile(join(externalBookRoot, "book.json"), "utf8")) as { updatedAt?: string };
		expect(configAfter.updatedAt).toBe(configBefore.updatedAt);

		const polled = await reconcile(baseline.revision);
		expect(polled).toEqual({
			epoch: baseline.epoch,
			revision: baseline.revision + 1,
			changes: [{ chapterNumber, path: chapter.path, kind: "modified", wordCount: 500 }],
		});
		expect((await reconcile(polled.revision)).changes).toEqual([]);

		const invalid = await app.request(`/api/books/${bookId}/chapters/reconcile?since=-1`, { method: "POST" });
		expect(invalid.status).toBe(400);
		const outsiderResponse = await productApp(outsider).request(`/api/books/${bookId}/chapters/reconcile`, { method: "POST" });
		expect(outsiderResponse.status).toBeGreaterThanOrEqual(403);

		// 回归：筹备台「直接铺开信纸手写」携带指定 chapterNumber 时正常落盘，且同章号重复点击返回已有正文不覆盖
		const explicitCreated = await app.request(`/api/books/${bookId}/chapters`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ title: "指定章号手写", chapterNumber: 9 }),
		});
		expect(explicitCreated.status).toBe(201);
		const explicitBody = await explicitCreated.json() as { chapter: { id: string; metadata: { chapterContentHash: string } } };
		expect(explicitBody.chapter.id).toBe("chapter:9");

		const written = await app.request(`/api/books/${bookId}/chapters/9`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ content: "# 指定章号手写\n\n手写第一段不可丢失", expectedHash: explicitBody.chapter.metadata.chapterContentHash }),
		});
		expect(written.status).toBe(200);
		const duplicateOpen = await app.request(`/api/books/${bookId}/chapters`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ title: "新名字不应覆盖", chapterNumber: 9 }),
		});
		expect(duplicateOpen.status).toBe(201);
		const duplicateBody = await duplicateOpen.json() as { chapter: { content: string } };
		expect(duplicateBody.chapter.content).toContain("手写第一段不可丢失");
	});

	test("character rename publishes chapter changes and rejects saving a stale workspace draft", async () => {
		if (!bookId) throw new Error("gateway fixture missing");
		const app = productApp(owner);
		const base = `/api/books/${bookId}`;
		const write = (path: string, method: "POST" | "PUT", payload: object) => app.request(base + path, {
			method, headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
		});
		const created = await write("/chapters", "POST", { title: "版本冲突测试" });
		expect(created.status).toBe(201);
		const { chapter } = await created.json();
		const resourcePath = `/workspace/resources/${encodeURIComponent(chapter.id)}`;
		const saved = await write(resourcePath, "PUT", { content: "雨生在灯下。", expectedHash: chapter.metadata.chapterContentHash });
		expect(saved.status).toBe(200);
		const { resource } = await saved.json();
		const baseline = await (await app.request(base + "/chapters/reconcile", { method: "POST" })).json();
		const params = { oldName: "雨生", newName: "江澜", fromChapter: chapter.metadata.chapterNumber };
		const preview = await write("/jingwei/character-rename/preview", "POST", params);
		expect(preview.status).toBe(200);
		const applied = await write("/jingwei/character-rename/apply", "POST", { ...params, expectedRevision: (await preview.json()).revision });
		expect(applied.status).toBe(200);
		expect(await applied.json()).toMatchObject({ chapterNumbers: [chapter.metadata.chapterNumber] });

		const feed = await (await app.request(`${base}/chapters/reconcile?since=${baseline.revision}`, { method: "POST" })).json();
		expect(feed.changes).toEqual([expect.objectContaining({ path: chapter.path, kind: "modified" })]);
		const stale = await write(resourcePath, "PUT", { content: "雨生在门口。", expectedHash: resource.metadata.chapterContentHash });
		expect(stale.status).toBe(409);
		expect(await stale.json()).toMatchObject({ code: "CHAPTER_CONTENT_CONFLICT" });
		const noBaseline = await write(resourcePath, "PUT", { content: "不带基准的旧稿。" });
		expect(noBaseline.status).toBe(409);
		expect(await noBaseline.json()).toMatchObject({ code: "CHAPTER_CONTENT_CONFLICT" });
		expect(await readFile(join(externalBookRoot, chapter.path), "utf8")).toBe("江澜在灯下。");
	});

	test("rebinds an existing book to a marked external workspace", async () => {
		if (!bookId) throw new Error("gateway fixture missing");
		await writeFile(
			join(reboundBookRoot, "book.json"),
			JSON.stringify({
				id: bookId,
				title: "Rebound external workspace novel",
				chapterWordCount: 2800,
				preservedExternalSetting: true,
			}, null, 2),
			"utf8",
		);

		const app = productApp(owner);
		const rebind = await app.request(`/api/novelfork/books/${bookId}/rebind-workspace`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ workspaceRoot: reboundBookRoot }),
		});
		expect(rebind.status).toBe(200);
		expect(await rebind.json()).toMatchObject({ bookId, bookRoot: reboundBookRoot });

		const saved = JSON.parse(await readFile(join(reboundBookRoot, "book.json"), "utf8")) as Record<string, unknown>;
		expect(saved).toMatchObject({
			id: bookId,
			title: "Rebound external workspace novel",
			novelforkExternalWorkspace: true,
			preservedExternalSetting: true,
		});
		const narrators = await app.request(`/api/books/${bookId}/narrators`);
		expect(await narrators.json()).toMatchObject({
			narrators: [expect.objectContaining({ bookId, cwd: reboundBookRoot })],
		});
	});

	test("creates a new workspace at the user-selected book_root instead of controlled books dir", async () => {
		const app = productApp(owner);
		const create = await app.request("/api/novelfork/books", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"Idempotency-Key": `new-workspace-${crypto.randomUUID()}`,
			},
			body: JSON.stringify({
				title: "New external workspace novel",
				projectInit: {
					source: "new",
					workspaceRoot: newExternalBookRoot,
					managedByNovelFork: false,
				},
			}),
		});
		const operation = await create.json() as {
			bookId?: string;
			narratorId?: string;
			state?: string;
			errorMessage?: string | null;
		};
		expect({ status: create.status, operation }).toMatchObject({
			status: 201,
			operation: { state: "ready", errorMessage: null },
		});
		if (!operation.bookId || !operation.narratorId) {
			throw new Error("product gateway did not create a new external binding");
		}
		newBookId = operation.bookId;

		const config = JSON.parse(
			await readFile(join(newExternalBookRoot, "book.json"), "utf8"),
		) as { id?: string; novelforkExternalWorkspace?: boolean };
		expect(config).toMatchObject({
			id: operation.bookId,
			novelforkExternalWorkspace: true,
		});

		const narrators = await app.request(`/api/books/${operation.bookId}/narrators`);
		expect(narrators.status).toBe(200);
		expect(await narrators.json()).toMatchObject({
			narrators: [
				expect.objectContaining({
					id: operation.narratorId,
					bookId: operation.bookId,
					cwd: newExternalBookRoot,
				}),
			],
		});
	});
});

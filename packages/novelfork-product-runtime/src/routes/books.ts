import { mkdir } from "node:fs/promises";
import { NotFoundError, skillService, ValidationError } from "@vivy1024/narrafork-runtime-bridge";
import { denyUnlessAdmin } from "./admin-write-guard";
import { getControlledBooksRoot } from "../services/book-binding";
import { getStorageDatabase } from "@vivy1024/novelfork-core";
import { searchBook } from "../../../novel-plugin/src/engine/book-search";
import { planWorkflowTeam, readWorkflowRecipes, workflowTeamIdForBook } from "@vivy1024/novelfork-novel-plugin/engine";
import {
	handleProjectWritingSkillDelete,
	handleProjectWritingSkillUpdate,
	handleWritingSkillsRead,
	handleWritingSkillsWrite,
} from "../../../novel-plugin/src/handlers/writing-skill-handlers";
import { Hono } from "hono";
import { z } from "zod/v4";
import {
	getProductModelStatus,
	novelForkProductBookService,
	type ProductBookBasicSettingsPatch,
	type ProductBookImportInput,
	type ProductBookInput,
	WORKSPACE_FILE_WRITE_MODES,
} from "../services/book-provision";
import type { BoundNarratorActor } from "../services/narrator-access";
import { seedSampleBook } from "../services/sample-book-seed";
import { resolveDomainBookRoot } from "./domain";
import { forwardErrorsToParent } from "./forward-errors";
import { getProductBootstrapContract } from "../services/product-contract";
import { getPublicStorageIntegrityAlert } from "../adapters/storage";
import { WORKFLOW_WORKER_TRAIT } from "../adapters/workflow-run-gate";
import {
	setWorkbenchFocus,
	type WorkbenchActiveFocusRecord,
} from "../services/workbench-focus";

const guidedSetupAnswerSchema = z
	.object({
		mode: z.string().trim().min(1).max(40),
		value: z.string().max(20_000),
	})
	.strict();

const guidedSetupSchema = z
	.object({
		expectedMethodId: z.string().trim().min(1).max(64).optional(),
		answers: z.record(z.string().trim().min(1).max(80), guidedSetupAnswerSchema),
	})
	.strict();

// 每章字数下限与 core BookConfigSchema 的 chapterWordCount.min(1000) 一致；低于它的书读回时会被 core 拒收。
const MIN_CHAPTER_WORD_COUNT = 1_000;

const bookInputSchema = z
	.object({
		bookId: z.string().trim().min(1).max(80).optional(),
		title: z.string().trim().min(1).max(200),
		genre: z.string().trim().max(100).optional(),
		language: z.enum(["zh", "en"]).optional(),
		platform: z.enum(["tomato", "feilu", "qidian", "other"]).optional(),
		projectInit: z.object({
			source: z.enum(["none", "new", "existing"]).optional(),
			repositorySource: z.enum(["none", "new", "existing"]).optional(),
			workspaceRoot: z.string().trim().min(1).max(2_000).optional(),
			managedByNovelFork: z.boolean().optional(),
		}).strict().optional(),
		chapterWordCount: z.number().int().min(MIN_CHAPTER_WORD_COUNT).max(100_000).optional(),
		targetChapters: z.number().int().min(1).max(100_000).optional(),
	})
	.strict();

const bookBasicSettingsPatchSchema = z
	.object({
		title: z.string().trim().min(1).max(200).optional(),
		genre: z.string().trim().min(1).max(100).optional(),
		language: z.enum(["zh", "en"]).optional(),
		platform: z.enum(["tomato", "feilu", "qidian", "other"]).optional(),
		status: z.enum(["incubating", "outlining", "active", "paused", "completed", "dropped"]).optional(),
		chapterWordCount: z.number().int().min(MIN_CHAPTER_WORD_COUNT).max(100_000).optional(),
		targetChapters: z.number().int().min(1).max(100_000).nullable().optional(),
		arcTrackingMode: z.enum(["off", "rule", "llm"]).optional(),
		customSensitiveWords: z.string().max(50_000).optional(),
		strictAcceptance: z.boolean().optional(),
		blockUnfulfilledBlueprint: z.boolean().optional(),
		volumeGoalReminder: z.boolean().optional(),
	})
	.strict()
	.refine((value) => Object.keys(value).length > 0, "至少提供一项可保存的书籍设置");

const writingSkillSelectionSchema = z
	.object({
		addSkillIds: z.array(z.string().trim().min(1).max(200)).max(200).optional(),
		removeSkillIds: z.array(z.string().trim().min(1).max(200)).max(200).optional(),
		refreshSkillIds: z.array(z.string().trim().min(1).max(200)).max(200).optional(),
	})
	.strict();

const projectWritingSkillUpdateSchema = z
	.object({ content: z.string().min(1).max(2_000_000) })
	.strict();

const bookImportSchema = z
	.object({
		sourcePath: z.string().trim().min(1).max(2_000),
		bookId: z.string().trim().min(1).max(80).optional(),
	})
	.strict();

const bookRebindWorkspaceSchema = z
	.object({
		workspaceRoot: z.string().trim().min(1).max(2_000),
	})
	.strict();

const workspaceResourceSaveSchema = z.object({
	content: z.string().max(2_000_000),
	expectedHash: z.string().regex(/^[a-f\d]{64}$/u).optional(),
	expectedManuscriptId: z.string().uuid().nullable().optional(),
}).strict();
const workspaceChapterCreateSchema = z
	.object({
		title: z.string().trim().min(1).max(200).optional(),
		chapterNumber: z.number().int().min(1).max(100_000).optional(),
	})
	.strict();
// mode：create 用于文件树新建与复制粘贴，目标已存在时拒绝；缺省为 overwrite（编辑器保存）。
const workspaceFileWriteSchema = z
	.object({
		path: z.string().trim().min(1).max(2_000),
		content: z.string().max(2_000_000),
		mode: z.enum(WORKSPACE_FILE_WRITE_MODES).optional(),
		expectedHash: workspaceResourceSaveSchema.shape.expectedHash,
	})
	.strict();
const workspacePathSchema = z.object({ path: z.string().trim().min(1).max(2_000) }).strict();
const workspaceRenameSchema = z.object({ from: z.string().trim().min(1).max(2_000), to: z.string().trim().min(1).max(2_000) }).strict();
const bookNarratorCreateSchema = z
	.object({ title: z.string().trim().min(1).max(200) })
	.strict();

function actor(c: {
	get: (key: "user") => { sub: string; role: "admin" | "user" };
}): BoundNarratorActor {
	const user = c.get("user");
	return { userId: user.sub, role: user.role };
}

function requiredParam(
	c: { req: { param: (name: string) => string | undefined } },
	name: string,
): string {
	const value = c.req.param(name);
	if (!value) throw new ValidationError(`${name} is required`);
	return value;
}

function handlerData(result: {
	ok: boolean;
	summary: string;
	error?: string;
	data?: unknown;
}): unknown {
	if (!result.ok) throw new ValidationError(result.summary || result.error || "书籍写作配置操作失败");
	return result.data ?? {};
}

/**
 * Auth is installed by app.ts. All book and narrator IDs are validated against a
 * server-owned binding before the route touches Runtime or Core data.
 */
export const novelForkProductBooksRoutes = forwardErrorsToParent(new Hono());

// 向导只推荐服务端实际用来建书的目录。首次使用还没有书时，目录可能尚不存在。
novelForkProductBooksRoutes.post("/prepare-library", async (c) => {
	const denied = await denyUnlessAdmin(c);
	if (denied) return denied;
	const path = getControlledBooksRoot();
	await mkdir(path, { recursive: true });
	return c.json({ path });
});

novelForkProductBooksRoutes.get("/bootstrap", async (c) => {
	const currentActor = actor(c);
	const [books, narrators] = await Promise.all([
		novelForkProductBookService.listReadyBooks(currentActor),
		novelForkProductBookService.listBoundNarrators(currentActor),
	]);
	return c.json({
		...getProductBootstrapContract(),
		books,
		narrators,
		model: getProductModelStatus(),
		// 启动完整性告警：健康时为 null；损坏时只带三段式说明与报告摘要，不含本机绝对路径。
		storageIntegrity: getPublicStorageIntegrityAlert(),
	});
});

novelForkProductBooksRoutes.get("/books", async (c) => {
	return c.json({ books: await novelForkProductBookService.listReadyBooks(actor(c)) });
});

novelForkProductBooksRoutes.post("/books", async (c) => {
	const parsed = bookInputSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const idempotencyKey = c.req.header("Idempotency-Key") ?? "";
	const operation = await novelForkProductBookService.create(
		actor(c),
		idempotencyKey,
		parsed.data as ProductBookInput,
	);
	return c.json(operation, operation.state === "ready" ? 201 : 202);
});

novelForkProductBooksRoutes.post("/books/sample", async (c) => {
	const result = await seedSampleBook(actor(c));
	return c.json(result, result.created ? 201 : 200);
});

novelForkProductBooksRoutes.post("/books/import", async (c) => {
	const parsed = bookImportSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const operation = await novelForkProductBookService.importExisting(
		actor(c),
		c.req.header("Idempotency-Key") ?? "",
		parsed.data as ProductBookImportInput,
	);
	return c.json(operation, operation.state === "ready" ? 201 : 202);
});

novelForkProductBooksRoutes.delete("/books/:bookId", async (c) => {
	await novelForkProductBookService.deleteBook(requiredParam(c, "bookId"), actor(c));
	return c.json({ ok: true });
});

novelForkProductBooksRoutes.get("/books/:bookId/status", async (c) => {
	return c.json(await novelForkProductBookService.status(requiredParam(c, "bookId"), actor(c)));
});

novelForkProductBooksRoutes.post("/books/:bookId/retry", async (c) => {
	return c.json(await novelForkProductBookService.retry(requiredParam(c, "bookId"), actor(c)));
});

novelForkProductBooksRoutes.post("/books/:bookId/claim", async (c) => {
	return c.json(await novelForkProductBookService.claim(requiredParam(c, "bookId"), actor(c)));
});

novelForkProductBooksRoutes.post("/books/:bookId/repair", async (c) => {
	return c.json(await novelForkProductBookService.repair(requiredParam(c, "bookId"), actor(c)));
});

novelForkProductBooksRoutes.post("/books/:bookId/rebind-workspace", async (c) => {
	const parsed = bookRebindWorkspaceSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(
		await novelForkProductBookService.rebindWorkspace(
			requiredParam(c, "bookId"),
			actor(c),
			parsed.data.workspaceRoot,
		),
	);
});

novelForkProductBooksRoutes.get("/books/:bookId/resources", async (c) => {
	return c.json(
		await novelForkProductBookService.getReadOnlyResources(requiredParam(c, "bookId"), actor(c)),
	);
});

/** Shared guard used before mounting novel-plugin domain routers. */
export async function assertBookProductAccess(
	currentActor: BoundNarratorActor,
	bookId: string,
): Promise<void> {
	await novelForkProductBookService.assertReadyBookAccess(bookId, currentActor);
}

/**
 * Compatibility-shaped book endpoints backed by the trusted Runtime product
 * binding. They keep the retained NovelFork workbench functional without
 * reviving the deleted Studio server.
 */
export const bookDomainRoutes = forwardErrorsToParent(new Hono());

const workbenchFocusPayloadSchema = z
	.object({
		focus: z
			.object({
				zone: z.string().trim().min(1).max(80),
				zoneLabel: z.string().trim().min(1).max(80),
				kind: z.enum(["zone", "map", "character", "chapter-prep", "chapter", "selection", "node"]),
				label: z.string().trim().min(1).max(200),
				targetId: z.string().trim().max(200).optional(),
				chapterNumber: z.number().int().min(1).max(100_000).optional(),
				selectedExcerpt: z.string().max(400).optional(),
				updatedAt: z.string().max(80).optional(),
			})
			.strict()
			.nullable(),
	})
	.strict();

/** 画布焦点轻量状态登记（T2.4）：PUT /api/books/:bookId/workbench-focus */
bookDomainRoutes.put("/workbench-focus", async (c) => {
	const parsed = workbenchFocusPayloadSchema.safeParse(await c.req.json().catch(() => ({})));
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const bookId = requiredParam(c, "bookId");
	// 确认当前用户有权访问本书（与同路由其他端点保持一致）
	await novelForkProductBookService.listBookNarrators(bookId, actor(c));
	const saved = setWorkbenchFocus(bookId, parsed.data.focus as WorkbenchActiveFocusRecord | null);
	return c.json({ ok: true, focus: saved });
});

const searchQuery = z.object({
	q: z.string().trim().min(1).max(160),
	offset: z.coerce.number().int().min(0).max(100_000).default(0),
	limit: z.coerce.number().int().min(1).max(80).default(30),
});

bookDomainRoutes.get("/search", async (c) => {
	const bookId = requiredParam(c, "bookId");
	const { root } = await novelForkProductBookService.getTrustedBookConfiguration(bookId, actor(c));
	const parsed = searchQuery.safeParse(c.req.query());
	if (!parsed.success) throw new ValidationError("请输入 1 至 160 字的搜索内容并检查分页参数。");
	return c.json(await searchBook({ ...parsed.data, bookRoot: root, bookId, storage: getStorageDatabase(), signal: c.req.raw.signal }));
});
bookDomainRoutes.get("/guided-setup", async (c) => {
	return c.json(await novelForkProductBookService.getGuidedSetup(requiredParam(c, "bookId"), actor(c)));
});
/** NewBookGuide completion: POST /api/books/:bookId/guided-setup */
bookDomainRoutes.post("/guided-setup", async (c) => {
	const parsed = guidedSetupSchema.safeParse(await c.req.json().catch(() => ({})));
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const result = await novelForkProductBookService.applyGuidedSetup(
		requiredParam(c, "bookId"),
		parsed.data,
		actor(c),
	);
	return c.json(result);
});

bookDomainRoutes.put("/", async (c) => {
	const parsed = bookBasicSettingsPatchSchema.safeParse(await c.req.json().catch(() => ({})));
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const book = await novelForkProductBookService.updateBasicSettings(
		requiredParam(c, "bookId"),
		parsed.data as ProductBookBasicSettingsPatch,
		actor(c),
	);
	return c.json({ book });
});

async function refreshRuntimeProjectSkillCache(bookRoot: string): Promise<void> {
	try {
		await skillService.loadSkillSummariesForContext(
			{ projectGitPath: bookRoot, cwd: bookRoot },
			{ forceRefresh: true },
		);
	} catch {
		// 缓存预热失败不影响产品路由写盘结果，Runtime TTL 到期仍会自动重扫。
	}
}

// 书籍级 Writing Skills。项目目录 `.novelfork/skills/` 的实际文件是唯一生效来源，
// 该路由只对指定 catalog Skill 执行增删/刷新，不维护 book.json 选择字段。
bookDomainRoutes.get("/writing-skills", async (c) => {
	const bookId = requiredParam(c, "bookId");
	const { root } = await novelForkProductBookService.getTrustedBookConfiguration(bookId, actor(c));
	const scope = c.req.query("scope") === "enabled" ? "enabled" : "available";
	const result = await handleWritingSkillsRead({ bookId, scope }, { bookRoot: root });
	return c.json(handlerData(result));
});

bookDomainRoutes.put("/writing-skills", async (c) => {
	const parsed = writingSkillSelectionSchema.safeParse(await c.req.json().catch(() => ({})));
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const bookId = requiredParam(c, "bookId");
	const { root } = await novelForkProductBookService.getTrustedBookConfiguration(bookId, actor(c));
	const result = await handleWritingSkillsWrite(
		{
			bookId,
			...(parsed.data.addSkillIds === undefined ? {} : { addSkillIds: parsed.data.addSkillIds }),
			...(parsed.data.removeSkillIds === undefined ? {} : { removeSkillIds: parsed.data.removeSkillIds }),
			...(parsed.data.refreshSkillIds === undefined ? {} : { refreshSkillIds: parsed.data.refreshSkillIds }),
		},
		{ bookRoot: root },
	);
	await refreshRuntimeProjectSkillCache(root);
	return c.json(handlerData(result));
});

bookDomainRoutes.put("/writing-skills/:slug{.+}", async (c) => {
	const parsed = projectWritingSkillUpdateSchema.safeParse(await c.req.json().catch(() => ({})));
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const bookId = requiredParam(c, "bookId");
	const { root } = await novelForkProductBookService.getTrustedBookConfiguration(bookId, actor(c));
	// 嵌套分组 slug（玄幻/打斗）：Hono 已对正则参数解码，安全校验在 handler 内 isSafeWritingSkillSlug 兜底。
	const result = await handleProjectWritingSkillUpdate(
		{ bookId, slug: requiredParam(c, "slug"), content: parsed.data.content },
		{ bookRoot: root },
	);
	await refreshRuntimeProjectSkillCache(root);
	return c.json(handlerData(result));
});

bookDomainRoutes.delete("/writing-skills/:slug{.+}", async (c) => {
	const bookId = requiredParam(c, "bookId");
	const { root } = await novelForkProductBookService.getTrustedBookConfiguration(bookId, actor(c));
	const result = await handleProjectWritingSkillDelete(
		{ bookId, slug: requiredParam(c, "slug") },
		{ bookRoot: root },
	);
	await refreshRuntimeProjectSkillCache(root);
	return c.json(handlerData(result));
});

bookDomainRoutes.get("/", async (c) => {
	const payload = await novelForkProductBookService.getReadOnlyResources(
		requiredParam(c, "bookId"),
		actor(c),
	);
	const chapters = Array.isArray(payload.chapters) ? payload.chapters : [];
	return c.json({
		...payload,
		nextChapter:
			chapters.reduce((max, chapter) => {
				if (!chapter || typeof chapter !== "object") return max;
				const number = Number((chapter as { number?: unknown }).number);
				return Number.isSafeInteger(number) && number > max ? number : max;
			}, 0) + 1,
	});
});

bookDomainRoutes.get("/chapters/:chapterNumber", async (c) => {
	const chapterNumber = Number(requiredParam(c, "chapterNumber"));
	if (!Number.isSafeInteger(chapterNumber) || chapterNumber < 1) {
		throw new ValidationError("chapterNumber must be a positive integer");
	}
	const resource = await novelForkProductBookService.readWorkspaceChapter(requiredParam(c, "bookId"), actor(c), chapterNumber);
	if (!resource || typeof resource.content !== "string") {
		return c.json({ error: "Chapter not found" }, 404);
	}
	return c.json({
		chapterNumber,
		filename: typeof resource.metadata?.fileName === "string" ? resource.metadata.fileName : null,
		content: resource.content,
		chapterContentHash: resource.metadata?.chapterContentHash,
	});
});

bookDomainRoutes.post("/chapters", async (c) => {
	const parsed = workspaceChapterCreateSchema.safeParse(await c.req.json().catch(() => ({})));
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const result = await novelForkProductBookService.createWorkspaceChapter(
		requiredParam(c, "bookId"),
		parsed.data,
		actor(c),
	);
	return c.json({ chapter: result.resource }, 201);
});

// 章节文件对账：写作台打开期间轮询。叙述者的通用写工具、Runtime 编辑器、外部编辑器改过的章节
// 在这里补做写作日志、审计过期、索引字数、书籍时间戳等附带动作，并按修订号返回变更流水供界面刷新。
bookDomainRoutes.post("/chapters/reconcile", async (c) => {
	const rawSince = c.req.query("since");
	const since = rawSince === undefined ? undefined : Number(rawSince);
	if (since !== undefined && (!Number.isSafeInteger(since) || since < 0)) {
		throw new ValidationError("since must be a non-negative integer");
	}
	return c.json(
		await novelForkProductBookService.reconcileWorkspaceChapters(
			requiredParam(c, "bookId"),
			actor(c),
			since,
			c.req.query("workspace") === "1",
		),
	);
});

bookDomainRoutes.put("/chapters/:chapterNumber", async (c) => {
	const chapterNumber = Number(requiredParam(c, "chapterNumber"));
	if (!Number.isSafeInteger(chapterNumber) || chapterNumber < 1) {
		throw new ValidationError("chapterNumber must be a positive integer");
	}
	const parsed = workspaceResourceSaveSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const { resource } = await novelForkProductBookService.saveWorkspaceResource(
		requiredParam(c, "bookId"),
		`chapter:${chapterNumber}`,
		parsed.data.content,
		actor(c),
		{ expectedHash: parsed.data.expectedHash, expectedManuscriptId: parsed.data.expectedManuscriptId },
	);
	return c.json({ ok: true, chapterNumber, chapterContentHash: resource.metadata?.chapterContentHash });
});

// Complete IDE filesystem gateway. Every operation resolves against the trusted
// book binding on the server; the browser only ever sends a relative path.
bookDomainRoutes.get("/files/tree", async (c) => {
	const rawDepth = Number(c.req.query("depth") ?? 8);
	const depth = Number.isFinite(rawDepth) ? rawDepth : 8;
	const refresh = c.req.query("refresh") === "1";
	return c.json(await novelForkProductBookService.getWorkspaceFileTree(
		requiredParam(c, "bookId"), actor(c), depth, { refresh },
	));
});

bookDomainRoutes.get("/files/read", async (c) => {
	const path = c.req.query("path");
	if (!path) throw new ValidationError("path is required");
	return c.json(await novelForkProductBookService.readWorkspaceFile(
		requiredParam(c, "bookId"), path, actor(c),
	));
});

bookDomainRoutes.put("/files", async (c) => {
	const parsed = workspaceFileWriteSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(await novelForkProductBookService.writeWorkspaceFile(
		requiredParam(c, "bookId"), parsed.data.path, parsed.data.content, actor(c), parsed.data.mode ?? "overwrite", parsed.data.expectedHash,
	));
});

bookDomainRoutes.post("/files/mkdir", async (c) => {
	const parsed = workspacePathSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(await novelForkProductBookService.mkdirWorkspacePath(
		requiredParam(c, "bookId"), parsed.data.path, actor(c),
	), 201);
});

bookDomainRoutes.post("/files/rename", async (c) => {
	const parsed = workspaceRenameSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(await novelForkProductBookService.renameWorkspacePath(
		requiredParam(c, "bookId"), parsed.data.from, parsed.data.to, actor(c),
	));
});

bookDomainRoutes.post("/files/delete", async (c) => {
	const parsed = workspacePathSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(await novelForkProductBookService.deleteWorkspacePath(
		requiredParam(c, "bookId"), parsed.data.path, actor(c),
	));
});

// Book-scoped workspace gateway. Mutable chapter resources use semantic IDs;
// all reads and writes resolve through the server-owned binding.
export const bookWorkspaceRoutes = forwardErrorsToParent(new Hono());

bookWorkspaceRoutes.get("/", async (c) => {
	const preview = c.req.query("chapters") === "metadata";
	const workspace = await novelForkProductBookService.getWorkspace(requiredParam(c, "bookId"), actor(c), preview);
	if (!preview) return c.json(workspace);
	return c.json({
		...workspace,
		resources: workspace.resources.map(resource => {
			if (resource.metadata.detailSource !== "list-preview") return resource;
			const { content: _, metadata: { chapterContentHash: _hash, ...metadata }, ...item } = resource;
			return { ...item, metadata };
		}),
	});
});

// GET /workspace 只返回内存视图、不落盘；磁盘与索引不一致（pendingReconcile > 0）时，
// 由写作台轮询的显式 POST /chapters/reconcile 落库（见上方 bookDomainRoutes）。

bookWorkspaceRoutes.post("/chapters", async (c) => {
	const parsed = workspaceChapterCreateSchema.safeParse(await c.req.json().catch(() => ({})));
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(
		await novelForkProductBookService.createWorkspaceChapter(
			requiredParam(c, "bookId"),
			parsed.data,
			actor(c),
		),
		201,
	);
});

bookWorkspaceRoutes.put("/resources/:resourceId", async (c) => {
	const parsed = workspaceResourceSaveSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(
		await novelForkProductBookService.saveWorkspaceResource(
			requiredParam(c, "bookId"),
			requiredParam(c, "resourceId"),
			parsed.data.content,
			actor(c),
			{ expectedHash: parsed.data.expectedHash, expectedManuscriptId: parsed.data.expectedManuscriptId },
		),
	);
});

// Book-scoped narrator history and creation for the NovelFork IDE shell. The
// embedded native NarratorPanel still uses Runtime's canonical /api/narrators
// and /ws/narrator contracts after this trusted product selection.
export const bookNarratorGatewayRoutes = forwardErrorsToParent(new Hono());

bookNarratorGatewayRoutes.get("/", async (c) => {
	const bookId = requiredParam(c, "bookId");
	return c.json({
		narrators: await novelForkProductBookService.listBookNarrators(bookId, actor(c)),
	});
});

bookNarratorGatewayRoutes.post("/", async (c) => {
	const parsed = bookNarratorCreateSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const narrator = await novelForkProductBookService.createBookNarrator(
		requiredParam(c, "bookId"),
		actor(c),
		parsed.data.title,
	);
	return c.json(narrator, 201);
});

const ensureWorkflowTeamSchema = z
	.object({
		recipeId: z.string().trim().min(1).max(120).optional(),
	})
	.strict();

/**
 * 组建/核对本书的工作流工人团队（narrator-team 编排的工人侧）。
 *
 * 委派工序由「工作流工人·<角色>」标题的产品叙述者承接：这里按配方幂等
 * 建/复用它们（同标题复用，不重复建）。新修的工人打上 `WORKFLOW_WORKER_TRAIT`，
 * 闸门据此在运行期间收口它的写入；老的在建工人没有这个标记，标题仍然认得，
 * 这里顺手补上（幂等，不重复写）。
 *
 * 返回里带 `teamId`：插件按 teamId 存团队配置，一本书一个，避免多本书同时跑时
 * 领导者把别的书的工人收编进来。
 */
bookNarratorGatewayRoutes.post("/ensure-workflow-team", async (c) => {
	const parsed = ensureWorkflowTeamSchema.safeParse(await c.req.json().catch(() => ({})));
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const bookId = requiredParam(c, "bookId");
	const recipes = await readWorkflowRecipes(resolveDomainBookRoot(bookId));
	const recipe = parsed.data.recipeId
		? recipes.find(
			(item) => item.id === parsed.data.recipeId || item.commandId === parsed.data.recipeId,
		)
		: recipes[0];
	if (!recipe) throw new NotFoundError("WorkflowRecipe", parsed.data.recipeId ?? "(第一本)");
	const plan = planWorkflowTeam(recipe);
	const existing = await novelForkProductBookService.listBookNarrators(bookId, actor(c));
	const byTitle = new Map(existing.map((narrator) => [narrator.title, narrator]));
	const members = [] as Array<{
		roleKey: string;
		title: string;
		narratorId: string;
		created: boolean;
		stepIds: readonly string[];
		model?: string;
	}>;
	for (const member of plan.members) {
		const hit = byTitle.get(member.title);
		if (hit) {
			await novelForkProductBookService.ensureNarratorTrait(hit.id, WORKFLOW_WORKER_TRAIT);
			members.push({ ...member, narratorId: hit.id, created: false });
			continue;
		}
		const narrator = await novelForkProductBookService.createBookNarrator(
			bookId,
			actor(c),
			member.title,
			[WORKFLOW_WORKER_TRAIT],
		);
		members.push({ ...member, narratorId: narrator.id, created: true });
	}
	return c.json({
		recipeId: recipe.id,
		recipeName: recipe.name,
		teamId: workflowTeamIdForBook(bookId),
		workerTrait: WORKFLOW_WORKER_TRAIT,
		members,
	});
});

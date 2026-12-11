/**
 * continuity 路由端到端冒烟：经 Hono 实例打豁免闭环、立书五步标脏/对齐、胶囊查询与 quiet-chapter 判据。
 * 书目录用 mkdtemp，storage 用内存 SQLite（检查端点依赖数据库时可缺省跑通的不管控）。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { createBookRepository } from "../engine/jingwei/repositories/book-repo.js";
import { insertNarrativeEvent, insertNarrativeFact } from "../engine/narrative-memory/storage.js";
import { createContinuityRouter } from "./continuity.js";
import { createJingweiRouter } from "./jingwei.js";

let root: string;
let storage: StorageDatabase;
let app: ReturnType<typeof createContinuityRouter>;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "continuity-route-"));
	await writeFile(join(root, "book.json"), `${JSON.stringify({ title: "测试书" }, null, 2)}\n`, "utf8");
	storage = createStorageDatabase({ databasePath: join(root, "novelfork.db") });
	app = createContinuityRouter({ storage, resolveBookRoot: () => root });
});
afterEach(async () => {
	try {
		storage.close();
	} catch {
		// 已关闭时忽略。
	}
	await rm(root, { recursive: true, force: true });
});

const BOOK = "route-book";

describe("豁免端点", () => {
	it("豁免 → 列表 → 取消闭环", async () => {
		const create = await app.request(`/api/books/${BOOK}/continuity/exemptions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ fingerprint: "dead-return-aaaaaaaa", kind: "dead-return", reason: "假死伏笔，第 80 章揭晓" }),
		});
		expect(create.status).toBe(200);
		const created = await create.json() as { exemption: { fingerprint: string } };
		expect(created.exemption.fingerprint).toBe("dead-return-aaaaaaaa");

		const list = await app.request(`/api/books/${BOOK}/continuity/exemptions`);
		const listed = await list.json() as { exemptions: unknown[] };
		expect(listed.exemptions).toHaveLength(1);

		const remove = await app.request(`/api/books/${BOOK}/continuity/exemptions/remove`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ fingerprint: "dead-return-aaaaaaaa" }),
		});
		const removed = await remove.json() as { removed: boolean };
		expect(removed.removed).toBe(true);
	});

	it("reason 必填，缺失返回 400 与人话原因", async () => {
		const response = await app.request(`/api/books/${BOOK}/continuity/exemptions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ fingerprint: "x-1", kind: "dead-return", reason: "" }),
		});
		expect(response.status).toBe(400);
		const body = await response.json() as { summary: string };
		expect(body.summary).toContain("原因");
	});

	it("kind 必须是 11 类之一", async () => {
		const response = await app.request(`/api/books/${BOOK}/continuity/exemptions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ fingerprint: "x-1", kind: "nonsense", reason: "测试" }),
		});
		expect(response.status).toBe(400);
	});

	it("非法 bookId 拒绝", async () => {
		const response = await app.request("/api/books/..%2Fevil/continuity/exemptions");
		expect(response.status).toBe(400);
	});
});

describe("连续性检查端点", () => {
	it("空库跑通并返回报告结构", async () => {
		const response = await app.request(`/api/books/${BOOK}/continuity/check`);
		expect(response.status).toBe(200);
		const body = await response.json() as {
			issues: unknown[];
			exempted: unknown[];
			completed: boolean;
			stats: Record<string, number>;
		};
		expect(Array.isArray(body.issues)).toBe(true);
		expect(body.completed).toBe(false);
	});

	it("从真实章节装配双原句，不把过时事件摘要当正文", async () => {
		await mkdir(join(root, "chapters"));
		await Promise.all([
			writeFile(join(root, "chapters", "0002_城门.md"), "# 城门\n大雪落地。林霜战死于城门前。"),
			writeFile(join(root, "chapters", "0003_深夜.md"), "# 深夜\n夜风吹过。林霜抬手叫住赵宁。"),
			writeFile(join(root, "chapters", "0004_庭院.md"), "# 庭院\n赵宁走到庭院中。"),
		]);
		const now = new Date().toISOString();
		insertNarrativeFact(storage, { id: "fact-1", bookId: BOOK, subject: "林霜", predicate: "生死", object: "死亡", category: "state", layer: "dynamic", confidence: 1, sourceType: "event", sourceChapter: 2, createdAt: now, updatedAt: now });
		for (const [chapterNumber, evidenceText] of [[3, "林霜抬手叫住赵宁。"], [4, "林霜又开口问候了赵宁。"]] as const) {
			insertNarrativeEvent(storage, { id: `event-${chapterNumber}`, bookId: BOOK, chapterNumber, eventType: "character_state_changed", subject: "林霜", predicate: "开口", object: "赵宁", evidenceText, confidence: 1, source: "settle", status: "applied", riskLevel: "low", createdAt: now });
		}
		const response = await app.request(`/api/books/${BOOK}/continuity/check`);
		expect(response.status).toBe(200);
		const body = await response.json() as { issues: { kind: string; chapter: number }[] };
		const [first, second] = body.issues.filter((issue) => issue.kind === "dead-return");
		expect(first).toMatchObject({ priorQuote: { chapter: 2, text: "林霜战死于城门前。" }, currentQuote: { chapter: 3, text: "林霜抬手叫住赵宁。" } });
		expect(second?.chapter).toBe(4);
		expect(second).not.toHaveProperty("currentQuote");
	});

	it("completed query 可临时切换完结口径", async () => {
		const response = await app.request(`/api/books/${BOOK}/continuity/check?completed=true`);
		const body = await response.json() as { completed: boolean };
		expect(body.completed).toBe(true);
	});
});

describe("后续章纲涟漪端点", () => {
	it("通过可信书根读旧章与章纲，不保存请求中的新正文", async () => {
		await mkdir(join(root, "story"));
		await mkdir(join(root, "chapters"));
		const old = "她打碎铜镜。";
		const chapter = join(root, "chapters", "0002_铜镜.md");
		await writeFile(chapter, old, "utf8");
		await writeFile(join(root, "story", "volume_outline.md"), "## 第 4 章 验证\n再次检查铜镜。", "utf8");
		const response = await app.request(`/api/books/${BOOK}/continuity/ripple-preview`, {
			method: "POST",
			body: JSON.stringify({ editedChapter: 2, updatedText: "她带走铜镜。", bookRoot: "ignored" }),
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			affectedBlueprints: [{ chapterNumber: 4, title: "验证", blueprintSummary: "再次检查铜镜。", sharedEntities: ["铜镜"] }],
			writtenLaterChaptersCount: 0,
		});
		expect(await readFile(chapter, "utf8")).toBe(old);
	});

	it("读取经纬大纲的结构化章号，只读访问真实已迁移的库", async () => {
		runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
		const now = new Date();
		await createBookRepository(storage).create({ id: BOOK, name: "测试书", jingweiMode: "dynamic", currentChapter: 2, createdAt: now, updatedAt: now });
		const stored = await createJingweiRouter({ storage }).request(`/api/books/${BOOK}/jingwei/entries`, {
			method: "POST",
			body: JSON.stringify({ title: "验镜", contentMd: "铜镜映出另一张脸。", category: "outline", fields: { chapterNumber: 6 } }),
		});
		expect(stored.status).toBe(201);
		storage.sqlite.exec("PRAGMA query_only = ON");
		const response = await app.request(`/api/books/${BOOK}/continuity/ripple-preview`, {
			method: "POST",
			body: JSON.stringify({ editedChapter: 2, previousText: "她藏好了铜镜。", updatedText: "她打碎了铜镜。" }),
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			affectedBlueprints: [{ chapterNumber: 6, title: "验镜", blueprintSummary: "铜镜映出另一张脸。", sharedEntities: ["铜镜"] }],
			writtenLaterChaptersCount: 0,
		});
	});

	it.each([null, [], { editedChapter: 0, updatedText: "正文" }, { editedChapter: 1, updatedText: "正文", previousText: 42 }])("拒绝非法请求 %j", async (input) => {
		const response = await app.request(`/api/books/${BOOK}/continuity/ripple-preview`, { method: "POST", body: JSON.stringify(input) });
		expect(response.status).toBe(400);
	});
});

describe("立书五步端点", () => {
	it("记录编辑 → 下游标脏 → 标记对齐 → 提醒清空", async () => {
		// 先写卷纲草稿。
		await app.request(`/api/books/${BOOK}/book-creation/steps/volume-beats/edits`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ note: "初稿" }),
		});
		// 改故事核，卷纲应标脏。
		const edit = await app.request(`/api/books/${BOOK}/book-creation/steps/story-core/edits`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ note: "故事核大改" }),
		});
		expect(edit.status).toBe(200);
		const edited = await edit.json() as { state: { steps: Record<string, { stale?: unknown }> }; reminders: unknown[] };
		expect(edited.state.steps["volume-beats"]!.stale).toBeDefined();
		expect(edited.reminders.length).toBeGreaterThan(0);

		// 标记对齐。
		const align = await app.request(`/api/books/${BOOK}/book-creation/steps/volume-beats/mark-aligned`, { method: "POST" });
		const aligned = await align.json() as { state: { steps: Record<string, { stale?: unknown }> }; reminders: unknown[] };
		expect(aligned.state.steps["volume-beats"]!.stale).toBeUndefined();
		expect(aligned.reminders).toHaveLength(0);
	});

	it("确认定稿端点", async () => {
		const response = await app.request(`/api/books/${BOOK}/book-creation/steps/protagonist/confirm`, { method: "POST" });
		const body = await response.json() as { state: { steps: Record<string, { status: string }> } };
		expect(body.state.steps.protagonist!.status).toBe("confirmed");
	});

	it("非法步骤名拒绝", async () => {
		const response = await app.request(`/api/books/${BOOK}/book-creation/steps/nonsense/edits`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{}",
		});
		expect(response.status).toBe(400);
	});

	it("GET 状态带步骤顺序与标签", async () => {
		const response = await app.request(`/api/books/${BOOK}/book-creation`);
		const body = await response.json() as { stepOrder: string[]; stepLabels: Record<string, string> };
		expect(body.stepOrder[0]).toBe("story-core");
		expect(body.stepLabels["story-core"]).toBeTruthy();
	});
});

describe("胶囊库端点", () => {
	it("全量胶囊 + 统计", async () => {
		const response = await app.request(`/api/books/${BOOK}/craft-capsules`);
		const body = await response.json() as { capsules: unknown[]; stats: { total: number } };
		expect(body.capsules.length).toBe(body.stats.total);
		expect(body.stats.total).toBeGreaterThanOrEqual(20);
	});

	it("按 stage 过滤", async () => {
		const response = await app.request(`/api/books/${BOOK}/craft-capsules?stage=outline-global`);
		const body = await response.json() as { capsules: unknown[] };
		expect(body.capsules).toHaveLength(8);
	});

	it("quiet-chapter 判据：舒缓章 + 突袭要求 → 误伤", async () => {
		const response = await app.request(`/api/books/${BOOK}/craft-capsules/quiet-chapter/inspect`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ intent: "战后余韵", evaluationText: "结尾建议安排刺客突袭" }),
		});
		const body = await response.json() as { quiet: boolean; violation: { hitRequirements: string[] } | null; summary: string };
		expect(body.quiet).toBe(true);
		expect(body.violation).not.toBeNull();
		expect(body.summary).toContain("潜文本张力");
	});

	it("quiet-chapter 判据：冲突章不误伤", async () => {
		const response = await app.request(`/api/books/${BOOK}/craft-capsules/quiet-chapter/inspect`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ intent: "正面决战", evaluationText: "章末必须反转" }),
		});
		const body = await response.json() as { quiet: boolean; violation: unknown };
		expect(body.quiet).toBe(false);
		expect(body.violation).toBeNull();
	});
});

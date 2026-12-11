/**
 * bookCreationState 标脏/清除单测：
 * 上游实质修改标脏下游（带差异摘要）→ 一键标记已对齐清除 → 确认稿不被误脏。
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	BOOK_CREATION_STEP_ORDER,
	bookCreationReminders,
	confirmBookCreationStep,
	downstreamStepsOf,
	isBookCreationStep,
	markBookCreationAligned,
	parseBookCreationState,
	readBookCreationState,
	recordBookCreationStepEdit,
} from "./state.js";

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "book-creation-"));
	await writeFile(join(root, "book.json"), `${JSON.stringify({ title: "测试书" }, null, 2)}\n`, "utf8");
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

describe("五步顺序与依赖", () => {
	it("五步顺序固定", () => {
		expect(BOOK_CREATION_STEP_ORDER).toEqual([
			"story-core", "protagonist", "relationship-web", "volume-beats", "chapter-scenes",
		]);
	});

	it("依赖单向传递：故事核影响全部，章纲无下游", () => {
		expect(downstreamStepsOf("story-core")).toHaveLength(4);
		expect(downstreamStepsOf("volume-beats")).toEqual(["chapter-scenes"]);
		expect(downstreamStepsOf("chapter-scenes")).toHaveLength(0);
	});

	it("isBookCreationStep 守卫", () => {
		expect(isBookCreationStep("story-core")).toBe(true);
		expect(isBookCreationStep("whatever")).toBe(false);
	});
});

describe("标脏与清除", () => {
	it("上游实质修改后，下游已写步骤标 stale 且带差异摘要", async () => {
		// 先把关系网和卷纲写成草稿。
		await recordBookCreationStepEdit(root, "relationship-web", { note: "初稿" });
		await recordBookCreationStepEdit(root, "volume-beats", { note: "初稿" });
		// 上游故事核改了。
		const state = await recordBookCreationStepEdit(root, "story-core", { note: "故事核从复仇改为寻亲", at: 1000 });

		expect(state.steps["story-core"].status).toBe("drafted");
		expect(state.steps["story-core"].updatedAt).toBe(1000);
		expect(state.steps.protagonist.stale).toBeUndefined(); // 空步骤不标脏
		expect(state.steps["relationship-web"].stale).toBeDefined();
		expect(state.steps["relationship-web"].stale!.summary).toContain("故事核从复仇改为寻亲");
		expect(state.steps["relationship-web"].stale!.upstreamSteps).toContain("story-core");
		expect(state.steps["volume-beats"].stale).toBeDefined();
	});

	it("链式传导：改主角只影响更下游，不影响故事核", async () => {
		await recordBookCreationStepEdit(root, "story-core", { note: "定稿" });
		await recordBookCreationStepEdit(root, "volume-beats", { note: "初稿" });
		const state = await recordBookCreationStepEdit(root, "protagonist", { note: "伤口改写" });
		expect(state.steps["story-core"].stale).toBeUndefined();
		expect(state.steps["volume-beats"].stale!.upstreamSteps).toContain("protagonist");
	});

	it("多个上游标脏时 upstreamSteps 去重累计", async () => {
		await recordBookCreationStepEdit(root, "chapter-scenes", { note: "初稿" });
		await recordBookCreationStepEdit(root, "story-core", { note: "改动一" });
		const state = await recordBookCreationStepEdit(root, "protagonist", { note: "改动二" });
		expect(state.steps["chapter-scenes"].stale!.upstreamSteps).toEqual(["story-core", "protagonist"]);
	});

	it("保存本步不自动清除本步的上游待核对", async () => {
		await recordBookCreationStepEdit(root, "volume-beats", { note: "初稿" });
		await recordBookCreationStepEdit(root, "story-core", { note: "改动", at: 10 });
		const saved = await recordBookCreationStepEdit(root, "volume-beats", { note: "换一个卷名", at: 20 });
		expect(saved.steps["volume-beats"]).toMatchObject({
			updatedAt: 20,
			changeNote: "换一个卷名",
			stale: { upstreamSteps: ["story-core"], markedAt: 10 },
		});
	});

	it("一键标记已对齐清除 stale", async () => {
		await recordBookCreationStepEdit(root, "volume-beats", { note: "初稿" });
		await recordBookCreationStepEdit(root, "story-core", { note: "改动" });
		let state = await readBookCreationState(root);
		expect(state.steps["volume-beats"].stale).toBeDefined();

		state = await markBookCreationAligned(root, "volume-beats");
		expect(state.steps["volume-beats"].stale).toBeUndefined();
		// 内容与状态元信息保留。
		expect(state.steps["volume-beats"].status).toBe("drafted");
	});

	it("确认定稿顺带清掉本步 stale", async () => {
		await recordBookCreationStepEdit(root, "volume-beats", { note: "初稿" });
		await recordBookCreationStepEdit(root, "story-core", { note: "改动" });
		const state = await confirmBookCreationStep(root, "volume-beats");
		expect(state.steps["volume-beats"].status).toBe("confirmed");
		expect(state.steps["volume-beats"].stale).toBeUndefined();
	});

	it("空步骤不标脏（还没写就无所谓对齐）", async () => {
		const state = await recordBookCreationStepEdit(root, "story-core", { note: "改动" });
		expect(state.steps.protagonist.stale).toBeUndefined();
		expect(state.steps["volume-beats"].stale).toBeUndefined();
	});

	it("提醒单只含 stale 步骤，含温和摘要", async () => {
		await recordBookCreationStepEdit(root, "volume-beats", { note: "初稿" });
		await recordBookCreationStepEdit(root, "chapter-scenes", { note: "初稿" });
		await recordBookCreationStepEdit(root, "story-core", { note: "故事核大改" });
		const state = await readBookCreationState(root);
		const reminders = bookCreationReminders(state);
		expect(reminders.length).toBeGreaterThanOrEqual(2);
		expect(reminders.every((reminder) => reminder.summary.length > 0)).toBe(true);
		expect(reminders[0]!.stepLabel).toBeTruthy();
		// 清除后提醒消失。
		await markBookCreationAligned(root, "volume-beats");
		await markBookCreationAligned(root, "chapter-scenes");
		const cleared = await readBookCreationState(root);
		expect(bookCreationReminders(cleared)).toHaveLength(0);
	});

	it("状态持久化在 book.json 且不破坏其他键", async () => {
		await recordBookCreationStepEdit(root, "story-core", { note: "改动" });
		const { readFile } = await import("node:fs/promises");
		const raw = JSON.parse(await readFile(join(root, "book.json"), "utf8")) as Record<string, unknown>;
		expect(raw.title).toBe("测试书");
		expect(raw.bookCreationState).toBeDefined();
	});

	it("无 book.json / 无状态时按全空解析", () => {
		expect(parseBookCreationState(null).steps["story-core"].status).toBe("empty");
		expect(parseBookCreationState({}).steps.protagonist.status).toBe("empty");
		expect(parseBookCreationState({ bookCreationState: "junk" }).steps.protagonist.status).toBe("empty");
	});
});

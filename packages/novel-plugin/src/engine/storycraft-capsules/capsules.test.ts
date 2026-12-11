/**
 * 胶囊库单测：结构完整性（字段齐全、自查三问、id 唯一、每步 2-4 条）
 * + quiet-chapter 反套路保护的判据正反用例。
 */
import { describe, expect, it } from "vitest";

import { BOOK_STEP_CAPSULES } from "./book-steps.js";
import { OUTLINE_HEURISTIC_CAPSULES } from "./heuristics.js";
import {
	ALL_CRAFT_CAPSULES,
	capsuleStats,
	BOOK_CREATION_STAGES,
	CAPSULE_STAGE_LABEL,
} from "./index.js";
import {
	detectQuietChapterViolation,
	isQuietChapter,
	QUIET_CHAPTER_CAPSULE,
	QUIET_CRITERIA,
	QUIET_INTENTS,
	resolveQuietIntent,
} from "./quiet-chapter.js";
import { capsulesByStage } from "./types.js";

describe("胶囊库结构完整性", () => {
	it("大纲铁律正好 14 条", () => {
		expect(OUTLINE_HEURISTIC_CAPSULES).toHaveLength(14);
	});

	it("所有胶囊 id 唯一", () => {
		const ids = ALL_CRAFT_CAPSULES.map((capsule) => capsule.id);
		expect(new Set(ids).size).toBe(ids.length);
	});

	it("每条胶囊字段齐全：大白话标题 + whyItBreaks + 自查三问 + 教练指令", () => {
		for (const capsule of ALL_CRAFT_CAPSULES) {
			expect(capsule.title.length, capsule.id).toBeGreaterThan(4);
			expect(capsule.whyItBreaks.length, capsule.id).toBeGreaterThan(30);
			expect(capsule.selfCheckQuestions, capsule.id).toHaveLength(3);
			expect(capsule.aiCoachPrompt.length, capsule.id).toBeGreaterThan(20);
			// 标题零黑话：不许出现术语腔。
			expect(capsule.title, capsule.id).not.toMatch(/结构性|范式|颗粒度|赋能|闭环|抓手/);
		}
	});

	it("aiCoachPrompt 遵循只追问纪律（不替作者写稿）", () => {
		for (const capsule of ALL_CRAFT_CAPSULES) {
			expect(capsule.aiCoachPrompt, capsule.id).toMatch(/追问|问/);
			expect(capsule.aiCoachPrompt, capsule.id).not.toMatch(/你可以这样写|我帮你写|示范段落/);
		}
	});

	it("立书五步每步 2-4 条胶囊", () => {
		for (const stage of BOOK_CREATION_STAGES) {
			const count = capsulesByStage(BOOK_STEP_CAPSULES, stage).length;
			expect(count, stage).toBeGreaterThanOrEqual(2);
			expect(count, stage).toBeLessThanOrEqual(4);
		}
	});

	it("quiet-chapter 胶囊挂在章纲场景步", () => {
		expect(QUIET_CHAPTER_CAPSULE.stage).toBe("chapter-scenes");
		expect(ALL_CRAFT_CAPSULES).toContain(QUIET_CHAPTER_CAPSULE);
	});

	it("每个 stage 都有中文标签", () => {
		for (const capsule of ALL_CRAFT_CAPSULES) {
			expect(CAPSULE_STAGE_LABEL[capsule.stage]).toBeTruthy();
		}
	});

	it("capsuleStats 总数对得上", () => {
		const stats = capsuleStats();
		expect(stats.total).toBe(ALL_CRAFT_CAPSULES.length);
		expect(stats.byStage["outline-global"]).toBe(8);
		expect(stats.byStage["outline-section"]).toBe(5);
		expect(stats.byStage["outline-opening"]).toBe(1);
	});
});

describe("quiet-chapter 反套路保护", () => {
	it("识别四种舒缓章意图", () => {
		expect(resolveQuietIntent("日常互动")).toBe("daily-interaction");
		expect(resolveQuietIntent("战后余韵")).toBe("aftermath");
		expect(resolveQuietIntent("情感升温")).toBe("bonding");
		expect(resolveQuietIntent("世界风物展开")).toBe("world-texture");
		expect(QUIET_INTENTS).toHaveLength(4);
	});

	it("同义说法也能归并", () => {
		expect(resolveQuietIntent("两人闲逛集市闲聊")).toBe("daily-interaction");
		expect(resolveQuietIntent("善后疗伤")).toBe("aftermath");
		expect(resolveQuietIntent("交心")).toBe("bonding");
		expect(resolveQuietIntent("节庆风土")).toBe("world-texture");
	});

	it("冲突章意图不误判为舒缓章", () => {
		expect(resolveQuietIntent("正面决战")).toBeNull();
		expect(resolveQuietIntent("逃亡追逐")).toBeNull();
		expect(isQuietChapter("突破境界的关键一战")).toBe(false);
		expect(isQuietChapter("")).toBe(false);
		expect(isQuietChapter(null)).toBe(false);
	});

	it("舒缓章被要求章末反转 → 误伤成立", () => {
		const violation = detectQuietChapterViolation("战后余韵", "本章结尾应当安排一次章末反转，让读者措手不及");
		expect(violation).not.toBeNull();
		expect(violation!.intent).toBe("aftermath");
		expect(violation!.hitRequirements).toContain("章末大反转");
		expect(violation!.shouldUseCriteria).toBe(QUIET_CRITERIA);
		expect(violation!.reason).toContain("特此性细节");
	});

	it("舒缓章被建议突袭黑影/倒计时危机 → 误伤成立", () => {
		expect(detectQuietChapterViolation("情感升温", "建议在结尾安排刺客突袭，制造紧张感")).not.toBeNull();
		expect(detectQuietChapterViolation("日常互动", "此处应有倒计时危机，迫使主角行动")).not.toBeNull();
	});

	it("舒缓章被要求强加悬念钩 → 误伤成立", () => {
		const violation = detectQuietChapterViolation("世界风物展开", "本章必须在结尾制造悬念钩子");
		expect(violation).not.toBeNull();
		expect(violation!.hitRequirements).toContain("强行悬念钩");
	});

	it("冲突章随便评不误伤", () => {
		expect(detectQuietChapterViolation("正面决战", "章末必须安排大反转")).toBeNull();
	});

	it("舒缓章的合格评估不误伤", () => {
		expect(detectQuietChapterViolation("战后余韵", "本章特此性细节到位，潜文本张力足，情绪落点准确")).toBeNull();
		expect(detectQuietChapterViolation("日常互动", "")).toBeNull();
		expect(detectQuietChapterViolation("日常互动", null)).toBeNull();
	});

	it("误伤报告里带三件套替代标准", () => {
		const violation = detectQuietChapterViolation("情感升温", "结尾需要一场突袭");
		expect(violation!.reason).toContain("潜文本张力");
		expect(violation!.reason).toContain("情绪落点");
	});
});

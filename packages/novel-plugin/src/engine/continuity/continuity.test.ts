/**
 * 11 类零 AI 连续性检查引擎的逐类正反用例单测。
 * 输入全部内存构造（检查器不碰数据库），断言：该报的报、不该报的不报、级别正确、指纹稳定。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	checkBilocation,
	checkCompletedUnresolved,
	checkDeadReturn,
	checkForeshadowDormant,
	checkForeshadowOverdue,
	checkItemOwnership,
	checkKnowledgeLeak,
	checkPrematureFamiliar,
	checkRealmContinuity,
	checkRelationContradiction,
	checkSynonymSlotConflicts,
} from "./checks.js";
import { excerptSentence } from "./checks-shared.js";
import { continuityFingerprint, stableHash32 } from "./fingerprint.js";
import {
	addContinuityExemption,
	listContinuityExemptions,
	removeContinuityExemption,
} from "./exemptions.js";
import { runContinuityChecks } from "./run.js";
import {
	adjudicateFieldConflicts,
	describeStateFieldKey,
	normalizeStateFieldKey,
} from "./state-fields.js";
import type { ContinuityInput } from "./types.js";

function baseInput(overrides: Partial<ContinuityInput> = {}): ContinuityInput {
	return {
		bookId: "book-test",
		completed: false,
		currentChapter: 20,
		dormantChaptersThreshold: 5,
		stateRecords: [],
		events: [],
		scenes: [],
		mentions: [],
		foreshadows: [],
		relations: [],
		entityFields: [],
		...overrides,
	};
}

function stateRecord(overrides: Partial<ContinuityInput["stateRecords"][number]> & {
	readonly subject: string;
	readonly rawKey: string;
	readonly value: string;
	readonly chapter: number;
}): ContinuityInput["stateRecords"][number] {
	return {
		id: `fact-${overrides.subject}-${overrides.chapter}-${overrides.rawKey}`,
		source: "unknown",
		...overrides,
	};
}

describe("连续性原句", () => {
	it("只摘取命中句，长句裁剪到 120 字且仍是原文连续片段", () => {
		const text = `# 林霜的铜镜\n旁人转身。${"脚步缓慢，".repeat(32)}林霜把铜镜递给赵宁。后来他离开了。`;
		const quote = excerptSentence(text, ["林霜", "铜镜"]);
		expect(quote).toContain("林霜把铜镜递给赵宁");
		expect(text).toContain(quote);
		expect(quote?.length).toBeLessThanOrEqual(120);
		expect(excerptSentence(text, ["不存在"])).toBeUndefined();
	});

	it("死亡回归携带双原句，不把行动摘要拼成原句", () => {
		const priorQuote = { chapter: 2, text: "林霜战死于城门前。" };
		const input = baseInput({
			stateRecords: [stateRecord({ subject: "林霜", chapter: 2, rawKey: "生死", value: "死亡", quote: priorQuote })],
			events: [
				{ id: "event-3", chapter: 3, kind: "dialogue", agent: "林霜", predicate: "对话", object: "赵宁", evidence: "夜色沉沉。林霜抬手叫住赵宁。" },
				{ id: "event-4", chapter: 4, kind: "dialogue", agent: "林霜", predicate: "对话", object: "赵宁", evidence: "林霜与赵宁对话，已知不是正文。", quote: null },
			],
		});
		const result = checkDeadReturn(input);
		expect(result[0]).toMatchObject({ priorQuote, currentQuote: { chapter: 3, text: "林霜抬手叫住赵宁。" } });
		expect(result[1]).not.toHaveProperty("currentQuote");
	});
});

// ─── 指纹 ────────────────────────────────────────────────────────────────────

describe("continuityFingerprint", () => {
	it("同一成因每次算出同一指纹", () => {
		const a = continuityFingerprint("dead-return", "张伟", 8, 12);
		const b = continuityFingerprint("dead-return", "张伟", 8, 12);
		expect(a).toBe(b);
	});

	it("不同成因指纹不同；空段占位防撞", () => {
		expect(continuityFingerprint("dead-return", "张伟", 8, 12))
			.not.toBe(continuityFingerprint("dead-return", "张伟", 8, 13));
		expect(continuityFingerprint("x", "a", "", "b")).not.toBe(continuityFingerprint("x", "a", "b", ""));
	});

	it("大小写与空白归一", () => {
		expect(continuityFingerprint("k", " 张伟 ")).toBe(continuityFingerprint("k", "张伟"));
		expect(stableHash32("test")).toMatch(/^[0-9a-f]{8}$/u);
	});
});

// ─── 同义词归一与冲突裁决 ────────────────────────────────────────────────────

describe("normalizeStateFieldKey", () => {
	it("境界族写法归一到 realm", () => {
		for (const key of ["境界", "修为", "等级", "品阶", "实力", "当前境界", "初始修为"]) {
			expect(normalizeStateFieldKey(key), key).toBe("realm");
		}
	});

	it("位置/身份/状态族归一", () => {
		expect(normalizeStateFieldKey("所在地")).toBe("location");
		expect(normalizeStateFieldKey("当前地点")).toBe("location");
		expect(normalizeStateFieldKey("身处")).toBe("location");
		expect(normalizeStateFieldKey("职位")).toBe("role");
		expect(normalizeStateFieldKey("头衔")).toBe("role");
		expect(normalizeStateFieldKey("生死")).toBe("vitalStatus");
		expect(normalizeStateFieldKey("存亡")).toBe("vitalStatus");
	});

	it("认不出的字段原样返回 null（只作记录）", () => {
		expect(normalizeStateFieldKey("口头禅")).toBeNull();
		expect(normalizeStateFieldKey("")).toBeNull();
		expect(normalizeStateFieldKey(null)).toBeNull();
	});

	it("透明提示文案", () => {
		expect(describeStateFieldKey("修为")).toContain("境界");
		expect(describeStateFieldKey("口头禅")).toContain("仅作记录");
	});
});

describe("adjudicateFieldConflicts", () => {
	it("作者手改压过 AI 推断", () => {
		const verdict = adjudicateFieldConflicts([
			{ value: "筑基", source: "author" },
			{ value: "金丹", source: "ai-inferred" },
		]);
		expect(verdict?.kind).toBe("adjudicated");
		if (verdict?.kind === "adjudicated") expect(verdict.winner.value).toBe("筑基");
	});

	it("原文明写压过 AI 推断", () => {
		const verdict = adjudicateFieldConflicts([
			{ value: "金丹", source: "explicit-text" },
			{ value: "筑基", source: "ai-inferred" },
		]);
		expect(verdict?.kind).toBe("adjudicated");
		if (verdict?.kind === "adjudicated") expect(verdict.winner.value).toBe("金丹");
	});

	it("同级冲突诚实亮明、不瞎猜", () => {
		const verdict = adjudicateFieldConflicts([
			{ value: "筑基", source: "author" },
			{ value: "金丹", source: "explicit-text" },
		]);
		expect(verdict?.kind).toBe("unresolved");
		if (verdict?.kind === "unresolved") {
			expect(verdict.reason).toContain("不替作者瞎猜");
			expect(verdict.candidates).toHaveLength(2);
		}
	});

	it("同为 AI 推断也亮明不裁决", () => {
		const verdict = adjudicateFieldConflicts([
			{ value: "筑基", source: "ai-inferred" },
			{ value: "金丹", source: "unknown" },
		]);
		expect(verdict?.kind).toBe("unresolved");
	});

	it("单一值不构成冲突", () => {
		expect(adjudicateFieldConflicts([{ value: "筑基", source: "author" }])).toBeNull();
	});
});

// ─── 1. dead-return ──────────────────────────────────────────────────────────

describe("checkDeadReturn", () => {
	const vitalRecords = [
		stateRecord({ subject: "张伟", rawKey: "生死", value: "死亡", chapter: 8 }),
	];

	it("死亡后作为活人行动 → error", () => {
		const input = baseInput({
			stateRecords: vitalRecords,
			mentions: [{ chapter: 12, name: "张伟", evidence: "张伟拔剑冲向敌阵", acting: true }],
		});
		const issues = checkDeadReturn(input);
		expect(issues).toHaveLength(1);
		expect(issues[0]!.kind).toBe("dead-return");
		expect(issues[0]!.severity).toBe("error");
		expect(issues[0]!.chapter).toBe(12);
		expect(issues[0]!.explanation.suggestedAction).toContain("豁免");
	});

	it("死亡章之前行动不报", () => {
		const input = baseInput({
			stateRecords: vitalRecords,
			mentions: [{ chapter: 5, name: "张伟", evidence: "张伟出场", acting: true }],
		});
		expect(checkDeadReturn(input)).toHaveLength(0);
	});

	it("有复活交代后不报", () => {
		const input = baseInput({
			stateRecords: [
				...vitalRecords,
				stateRecord({ subject: "张伟", rawKey: "生死", value: "复活", chapter: 10 }),
			],
			mentions: [{ chapter: 12, name: "张伟", evidence: "张伟归来", acting: true }],
		});
		expect(checkDeadReturn(input)).toHaveLength(0);
	});

	it("死后仅被提及/追忆不算再登场", () => {
		const input = baseInput({
			stateRecords: vitalRecords,
			mentions: [{ chapter: 12, name: "张伟", evidence: "众人怀念张伟", acting: false }],
			events: [{ id: "e1", chapter: 12, kind: "plot", agent: "李雷", predicate: "悼念", object: "张伟", evidence: "" }],
		});
		expect(checkDeadReturn(input)).toHaveLength(0);
	});

	it("丧葬追忆类事件不算行动", () => {
		const input = baseInput({
			stateRecords: vitalRecords,
			events: [{ id: "e1", chapter: 12, kind: "plot", agent: "张伟", predicate: "回忆中说到", object: "遗言", evidence: "" }],
		});
		expect(checkDeadReturn(input)).toHaveLength(0);
	});

	it("「存活」记录不解除死亡（死后记成存活正是矛盾本身）", () => {
		const input = baseInput({
			stateRecords: [
				...vitalRecords,
				stateRecord({ subject: "张伟", rawKey: "状态", value: "存活", chapter: 11 }),
			],
			mentions: [{ chapter: 12, name: "张伟", evidence: "张伟出手", acting: true }],
		});
		expect(checkDeadReturn(input)).toHaveLength(1);
	});
});

// ─── 2. premature-familiar ───────────────────────────────────────────────────

describe("checkPrematureFamiliar", () => {
	it("登场前被当熟人互动 → error", () => {
		const input = baseInput({
			mentions: [{ chapter: 10, name: "韩梅梅", acting: true }],
			events: [
				{ id: "e1", chapter: 6, kind: "relationship", agent: "李雷", predicate: "结拜为兄弟", object: "韩梅梅" },
				{ id: "e2", chapter: 10, kind: "plot", agent: "韩梅梅", predicate: "登场", object: "客栈" },
			],
		});
		const issues = checkPrematureFamiliar(input);
		expect(issues).toHaveLength(1);
		expect(issues[0]!.severity).toBe("error");
		expect(issues[0]!.chapter).toBe(6);
	});

	it("首章就登场不报", () => {
		const input = baseInput({
			mentions: [{ chapter: 1, name: "韩梅梅", acting: true }],
			events: [{ id: "e1", chapter: 1, kind: "relationship", agent: "李雷", predicate: "结拜", object: "韩梅梅" }],
		});
		expect(checkPrematureFamiliar(input)).toHaveLength(0);
	});

	it("初遇类谓词不报（那场就是初遇本身）", () => {
		const input = baseInput({
			mentions: [{ chapter: 10, name: "韩梅梅", acting: true }],
			events: [{ id: "e1", chapter: 6, kind: "relationship", agent: "李雷", predicate: "初识", object: "韩梅梅" }],
		});
		expect(checkPrematureFamiliar(input)).toHaveLength(0);
	});

	it("登场之后的熟识互动不报", () => {
		const input = baseInput({
			mentions: [{ chapter: 5, name: "韩梅梅", acting: true }],
			events: [{ id: "e1", chapter: 8, kind: "relationship", agent: "李雷", predicate: "结拜", object: "韩梅梅" }],
		});
		expect(checkPrematureFamiliar(input)).toHaveLength(0);
	});
});

// ─── 3. bilocation ───────────────────────────────────────────────────────────

describe("checkBilocation", () => {
	it("同章两处无交接 → warning", () => {
		const input = baseInput({
			stateRecords: [
				stateRecord({ subject: "张伟", rawKey: "所在", value: "城东", chapter: 12 }),
				stateRecord({ subject: "张伟", rawKey: "位置", value: "城西", chapter: 12 }),
			],
		});
		const issues = checkBilocation(input);
		expect(issues).toHaveLength(1);
		expect(issues[0]!.severity).toBe("warning");
	});

	it("有交接链不报（城东→城西）", () => {
		const input = baseInput({
			stateRecords: [
				stateRecord({ subject: "张伟", rawKey: "所在", value: "城东", chapter: 12 }),
				stateRecord({ subject: "张伟", rawKey: "位置", value: "城西", chapter: 12, previousValue: "城东" }),
			],
		});
		expect(checkBilocation(input)).toHaveLength(0);
	});

	it("有移动事件不报", () => {
		const input = baseInput({
			stateRecords: [
				stateRecord({ subject: "张伟", rawKey: "所在", value: "城东", chapter: 12 }),
				stateRecord({ subject: "张伟", rawKey: "位置", value: "城西", chapter: 12 }),
			],
			events: [{ id: "e1", chapter: 12, kind: "location", agent: "张伟", predicate: "赶往", object: "城西" }],
		});
		expect(checkBilocation(input)).toHaveLength(0);
	});

	it("同一地点重复记录不报", () => {
		const input = baseInput({
			stateRecords: [
				stateRecord({ subject: "张伟", rawKey: "所在", value: "城东", chapter: 12 }),
				stateRecord({ subject: "张伟", rawKey: "位置", value: "城东", chapter: 12 }),
			],
		});
		expect(checkBilocation(input)).toHaveLength(0);
	});
});

// ─── 4. realm-continuity ─────────────────────────────────────────────────────

describe("checkRealmContinuity", () => {
	it("无解释倒退 → error", () => {
		const input = baseInput({
			stateRecords: [
				stateRecord({ subject: "张伟", rawKey: "境界", value: "8", chapter: 5 }),
				stateRecord({ subject: "张伟", rawKey: "修为", value: "5", chapter: 12 }),
			],
		});
		const issues = checkRealmContinuity(input);
		expect(issues).toHaveLength(1);
		expect(issues[0]!.severity).toBe("error");
	});

	it("带原因的倒退不报（重伤跌境）", () => {
		const input = baseInput({
			stateRecords: [
				stateRecord({ subject: "张伟", rawKey: "境界", value: "8", chapter: 5 }),
				stateRecord({ subject: "张伟", rawKey: "修为", value: "5", chapter: 12, reason: "重伤跌境" }),
			],
		});
		expect(checkRealmContinuity(input)).toHaveLength(0);
	});

	it("同章有跌境事件解释不报", () => {
		const input = baseInput({
			stateRecords: [
				stateRecord({ subject: "张伟", rawKey: "境界", value: "8", chapter: 5 }),
				stateRecord({ subject: "张伟", rawKey: "修为", value: "5", chapter: 12 }),
			],
			events: [{ id: "e1", chapter: 12, kind: "plot", agent: "张伟", predicate: "修为被封印", object: "" }],
		});
		expect(checkRealmContinuity(input)).toHaveLength(0);
	});

	it("无解释跨两阶跳升 → warning", () => {
		const input = baseInput({
			stateRecords: [
				stateRecord({ subject: "张伟", rawKey: "境界", value: "3", chapter: 5 }),
				stateRecord({ subject: "张伟", rawKey: "境界", value: "6", chapter: 12 }),
			],
		});
		const issues = checkRealmContinuity(input);
		expect(issues).toHaveLength(1);
		expect(issues[0]!.severity).toBe("warning");
	});

	it("正常一阶提升不报", () => {
		const input = baseInput({
			stateRecords: [
				stateRecord({ subject: "张伟", rawKey: "境界", value: "3", chapter: 5 }),
				stateRecord({ subject: "张伟", rawKey: "境界", value: "4", chapter: 12 }),
			],
		});
		expect(checkRealmContinuity(input)).toHaveLength(0);
	});

	it("中文数字层阶解析（炼气五层 → 三层的倒退）", () => {
		const input = baseInput({
			stateRecords: [
				stateRecord({ subject: "张伟", rawKey: "境界", value: "炼气五层", chapter: 5 }),
				stateRecord({ subject: "张伟", rawKey: "境界", value: "炼气三层", chapter: 12 }),
			],
		});
		expect(checkRealmContinuity(input)).toHaveLength(1);
	});

	it("非数值境界名不猜顺序不报", () => {
		const input = baseInput({
			stateRecords: [
				stateRecord({ subject: "张伟", rawKey: "境界", value: "金丹", chapter: 5 }),
				stateRecord({ subject: "张伟", rawKey: "境界", value: "筑基", chapter: 12 }),
			],
		});
		expect(checkRealmContinuity(input)).toHaveLength(0);
	});
});

// ─── 5. item-ownership ───────────────────────────────────────────────────────

describe("checkItemOwnership", () => {
	it("转交后原主仍持有且无夺回 → error", () => {
		const input = baseInput({
			events: [
				{ id: "e1", chapter: 6, kind: "possession", agent: "张伟", predicate: "赠出", object: "青钢剑" },
			],
			stateRecords: [
				stateRecord({ subject: "张伟", rawKey: "持有", value: "青钢剑", chapter: 10 }),
			],
		});
		const issues = checkItemOwnership(input);
		expect(issues.some((issue) => issue.kind === "item-ownership" && issue.severity === "error")).toBe(true);
	});

	it("失去后重新夺回不报", () => {
		const input = baseInput({
			events: [
				{ id: "e1", chapter: 6, kind: "possession", agent: "张伟", predicate: "被夺", object: "青钢剑" },
				{ id: "e2", chapter: 8, kind: "possession", agent: "张伟", predicate: "夺回", object: "青钢剑" },
			],
			stateRecords: [
				stateRecord({ subject: "张伟", rawKey: "持有", value: "青钢剑", chapter: 10 }),
			],
		});
		expect(checkItemOwnership(input).filter((issue) => issue.severity === "error")).toHaveLength(0);
	});

	it("损毁与同章持有并存 → error", () => {
		const input = baseInput({
			events: [
				{ id: "e1", chapter: 8, kind: "possession", agent: "张伟", predicate: "损毁", object: "护身符" },
			],
			stateRecords: [
				stateRecord({ subject: "张伟", rawKey: "持有", value: "护身符", chapter: 8 }),
			],
		});
		const issues = checkItemOwnership(input);
		expect(issues.some((issue) => issue.title.includes("损毁"))).toBe(true);
	});

	it("同章多人同时持有唯一物品 → error", () => {
		const input = baseInput({
			stateRecords: [
				stateRecord({ subject: "张伟", rawKey: "持有", value: "青钢剑", chapter: 8 }),
				stateRecord({ subject: "李雷", rawKey: "持有", value: "青钢剑", chapter: 8 }),
			],
		});
		const issues = checkItemOwnership(input);
		expect(issues.some((issue) => issue.title.includes("多人"))).toBe(true);
	});

	it("正常持有无矛盾不报", () => {
		const input = baseInput({
			stateRecords: [
				stateRecord({ subject: "张伟", rawKey: "持有", value: "青钢剑", chapter: 8 }),
			],
		});
		expect(checkItemOwnership(input)).toHaveLength(0);
	});
});

// ─── 6. relation-contradiction ───────────────────────────────────────────────

describe("checkRelationContradiction", () => {
	it("同章敌对与盟友并存 → error", () => {
		const input = baseInput({
			relations: [
				{ id: "r1", a: "张伟", b: "李雷", label: "敌对", chapter: 8 },
				{ id: "r2", a: "张伟", b: "李雷", label: "盟友", chapter: 8 },
			],
		});
		const issues = checkRelationContradiction(input);
		expect(issues).toHaveLength(1);
		expect(issues[0]!.severity).toBe("error");
	});

	it("敌→友→敌三连翻转 → warning", () => {
		const input = baseInput({
			relations: [
				{ id: "r1", a: "张伟", b: "李雷", label: "敌对", chapter: 3 },
				{ id: "r2", a: "张伟", b: "李雷", label: "盟友", chapter: 6 },
				{ id: "r3", a: "张伟", b: "李雷", label: "敌对", chapter: 9 },
			],
		});
		const issues = checkRelationContradiction(input);
		expect(issues).toHaveLength(1);
		expect(issues[0]!.severity).toBe("warning");
	});

	it("单次敌转友（和解线）不报", () => {
		const input = baseInput({
			relations: [
				{ id: "r1", a: "张伟", b: "李雷", label: "敌对", chapter: 3 },
				{ id: "r2", a: "张伟", b: "李雷", label: "盟友", chapter: 6 },
			],
		});
		expect(checkRelationContradiction(input)).toHaveLength(0);
	});
});

// ─── 7. knowledge-leak ───────────────────────────────────────────────────────

describe("checkKnowledgeLeak", () => {
	it("获知前使用秘密 → warning", () => {
		const input = baseInput({
			stateRecords: [
				stateRecord({ subject: "张伟", rawKey: "知情", value: "密室藏宝图", chapter: 15 }),
			],
			events: [
				{ id: "e1", chapter: 8, kind: "dialogue", agent: "张伟", predicate: "说出", object: "", evidence: "张伟提到密室藏宝图的位置" },
			],
		});
		const issues = checkKnowledgeLeak(input);
		expect(issues).toHaveLength(1);
		expect(issues[0]!.severity).toBe("warning");
	});

	it("获知后使用不报", () => {
		const input = baseInput({
			stateRecords: [
				stateRecord({ subject: "张伟", rawKey: "知情", value: "密室藏宝图", chapter: 5 }),
			],
			events: [
				{ id: "e1", chapter: 8, kind: "dialogue", agent: "张伟", predicate: "说出", object: "", evidence: "张伟提到密室藏宝图的位置" },
			],
		});
		expect(checkKnowledgeLeak(input)).toHaveLength(0);
	});

	it("他人的场景不算张伟泄密", () => {
		const input = baseInput({
			stateRecords: [
				stateRecord({ subject: "张伟", rawKey: "知情", value: "密室藏宝图", chapter: 15 }),
			],
			scenes: [
				{ id: "s1", chapter: 8, ordinal: 1, title: "李雷独白", characters: ["李雷"], summary: "李雷发现密室藏宝图" },
			],
		});
		expect(checkKnowledgeLeak(input)).toHaveLength(0);
	});
});

// ─── 8/9/10. 伏笔 ────────────────────────────────────────────────────────────

describe("checkForeshadowDormant", () => {
	it("埋设后超阈值零提及 → warning", () => {
		const input = baseInput({
			currentChapter: 20,
			dormantChaptersThreshold: 5,
			foreshadows: [{ id: "f1", title: "神秘老者身份", status: "planted", plantedChapter: 3 }],
		});
		const issues = checkForeshadowDormant(input);
		expect(issues).toHaveLength(1);
		expect(issues[0]!.severity).toBe("warning");
		expect(issues[0]!.title).toContain("零提及");
	});

	it("有推进/提及记录不报", () => {
		const input = baseInput({
			foreshadows: [{ id: "f1", title: "神秘老者身份", status: "progressed", plantedChapter: 3, lastTouchedChapter: 10 }],
		});
		expect(checkForeshadowDormant(input)).toHaveLength(0);
	});

	it("未超阈值不报", () => {
		const input = baseInput({
			currentChapter: 6,
			foreshadows: [{ id: "f1", title: "神秘老者身份", status: "planted", plantedChapter: 3 }],
		});
		expect(checkForeshadowDormant(input)).toHaveLength(0);
	});

	it("已回收伏笔不报", () => {
		const input = baseInput({
			foreshadows: [{ id: "f1", title: "神秘老者身份", status: "resolved", plantedChapter: 3 }],
		});
		expect(checkForeshadowDormant(input)).toHaveLength(0);
	});
});

describe("checkForeshadowOverdue", () => {
	it("越过预定回收章仍 planted → warning", () => {
		const input = baseInput({
			currentChapter: 20,
			foreshadows: [{ id: "f1", title: "身世之谜", status: "planted", plantedChapter: 3, expectedPayoffChapter: 15 }],
		});
		const issues = checkForeshadowOverdue(input);
		expect(issues).toHaveLength(1);
		expect(issues[0]!.title).toContain("5 章");
	});

	it("未到回收章不报", () => {
		const input = baseInput({
			currentChapter: 10,
			foreshadows: [{ id: "f1", title: "身世之谜", status: "planted", plantedChapter: 3, expectedPayoffChapter: 15 }],
		});
		expect(checkForeshadowOverdue(input)).toHaveLength(0);
	});

	it("已回收不报", () => {
		const input = baseInput({
			foreshadows: [{ id: "f1", title: "身世之谜", status: "resolved", plantedChapter: 3, expectedPayoffChapter: 15 }],
		});
		expect(checkForeshadowOverdue(input)).toHaveLength(0);
	});
});

describe("checkCompletedUnresolved", () => {
	it("未完结时不启用", () => {
		const input = baseInput({
			completed: false,
			foreshadows: [{ id: "f1", title: "身世之谜", status: "planted", plantedChapter: 3 }],
		});
		expect(checkCompletedUnresolved(input)).toHaveLength(0);
	});

	it("完结书未回收伏笔升 error（原本只是 warning）", () => {
		const input = baseInput({
			completed: true,
			foreshadows: [{ id: "f1", title: "身世之谜", status: "planted", plantedChapter: 3 }],
		});
		const issues = checkCompletedUnresolved(input);
		expect(issues).toHaveLength(1);
		expect(issues[0]!.severity).toBe("error");
		expect(issues[0]!.explanation.whyItMatters).toContain("烂尾");
	});

	it("完结书核心悬念未闭合 → error 且标题点名核心", () => {
		const input = baseInput({
			completed: true,
			foreshadows: [{ id: "f1", title: "幕后黑手", status: "progressed", plantedChapter: 3, core: true }],
		});
		const issues = checkCompletedUnresolved(input);
		expect(issues[0]!.title).toContain("核心悬念");
		expect(issues[0]!.severity).toBe("error");
	});

	it("完结书里 dormant/overdue 不重复报", () => {
		const input = baseInput({
			completed: true,
			foreshadows: [{ id: "f1", title: "身世之谜", status: "planted", plantedChapter: 3, expectedPayoffChapter: 15 }],
		});
		expect(checkForeshadowDormant(input)).toHaveLength(0);
		expect(checkForeshadowOverdue(input)).toHaveLength(0);
	});

	it("已回收/已废弃的伏笔在完结书里也不报", () => {
		const input = baseInput({
			completed: true,
			foreshadows: [
				{ id: "f1", title: "身世之谜", status: "resolved", plantedChapter: 3 },
				{ id: "f2", title: "废弃线索", status: "abandoned", plantedChapter: 5 },
			],
		});
		expect(checkCompletedUnresolved(input)).toHaveLength(0);
	});
});

// ─── 11. synonym-slot-conflict ───────────────────────────────────────────────

describe("checkSynonymSlotConflicts", () => {
	it("同义槽位同值冲突（境界筑基 vs 修为金丹）同级 → error", () => {
		const input = baseInput({
			entityFields: [{
				entityId: "char-1",
				entityName: "张伟",
				entityKind: "character",
				fields: { 境界: "筑基", 修为: "金丹" },
			}],
		});
		const issues = checkSynonymSlotConflicts(input);
		expect(issues).toHaveLength(1);
		expect(issues[0]!.kind).toBe("synonym-slot-conflict");
		expect(issues[0]!.severity).toBe("error");
		expect(issues[0]!.detail).toContain("筑基");
		expect(issues[0]!.detail).toContain("金丹");
	});

	it("有作者手改高档位来源时降级 warning 且按裁决取值", () => {
		const input = baseInput({
			entityFields: [{
				entityId: "char-1",
				entityName: "张伟",
				entityKind: "character",
				fields: { 境界: "筑基", 修为: "金丹" },
				fieldSources: { 境界: "author", 修为: "ai-inferred" },
			}],
		});
		const issues = checkSynonymSlotConflicts(input);
		expect(issues).toHaveLength(1);
		expect(issues[0]!.severity).toBe("warning");
		expect(issues[0]!.explanation.suggestedAction).toContain("筑基");
	});

	it("同义槽位值一致不报", () => {
		const input = baseInput({
			entityFields: [{
				entityId: "char-1",
				entityName: "张伟",
				entityKind: "character",
				fields: { 境界: "筑基", 修为: "筑基" },
			}],
		});
		expect(checkSynonymSlotConflicts(input)).toHaveLength(0);
	});

	it("不同语义键各自独立不报", () => {
		const input = baseInput({
			entityFields: [{
				entityId: "char-1",
				entityName: "张伟",
				entityKind: "character",
				fields: { 境界: "筑基", 职位: "长老" },
			}],
		});
		expect(checkSynonymSlotConflicts(input)).toHaveLength(0);
	});

	it("状态流水同章同键多值 → warning", () => {
		const input = baseInput({
			stateRecords: [
				stateRecord({ subject: "张伟", rawKey: "境界", value: "筑基", chapter: 8 }),
				stateRecord({ subject: "张伟", rawKey: "修为", value: "金丹", chapter: 8 }),
			],
		});
		const issues = checkSynonymSlotConflicts(input);
		expect(issues.some((issue) => issue.title.includes("同章多值"))).toBe(true);
	});
});

// ─── 编排器与豁免 ────────────────────────────────────────────────────────────

describe("runContinuityChecks", () => {
	function deadReturnInput(): ContinuityInput {
		return baseInput({
			stateRecords: [stateRecord({ subject: "张伟", rawKey: "生死", value: "死亡", chapter: 8 })],
			mentions: [{ chapter: 12, name: "张伟", evidence: "张伟出手", acting: true }],
		});
	}

	it("未豁免时告警进 issues", () => {
		const report = runContinuityChecks(deadReturnInput());
		expect(report.issues).toHaveLength(1);
		expect(report.exempted).toHaveLength(0);
		expect(report.stats["dead-return"]).toBe(1);
	});

	it("命中豁免的告警进 exempted、不进 issues；豁免恢复", () => {
		const first = runContinuityChecks(deadReturnInput());
		const fingerprint = first.issues[0]!.fingerprint;
		const report = runContinuityChecks(deadReturnInput(), [
			{ fingerprint, kind: "dead-return", reason: "假死伏笔，第 80 章揭晓", createdAt: 1 },
		]);
		expect(report.issues).toHaveLength(0);
		expect(report.exempted).toHaveLength(1);
		// 取消豁免后再次检出（指纹稳定是豁免恢复的前提）
		const restored = runContinuityChecks(deadReturnInput());
		expect(restored.issues[0]!.fingerprint).toBe(fingerprint);
	});

	it("指纹对结果排序与时间戳不敏感", () => {
		const a = runContinuityChecks(deadReturnInput()).issues[0]!.fingerprint;
		const reversed = baseInput({
			stateRecords: [stateRecord({ subject: "张伟", rawKey: "生死", value: "死亡", chapter: 8 })],
			mentions: [{ chapter: 12, name: "张伟", evidence: "不同措辞的证据", acting: true }],
		});
		const b = runContinuityChecks(reversed).issues[0]!.fingerprint;
		expect(a).toBe(b);
	});

	it("干净输入报告全部通过", () => {
		const report = runContinuityChecks(baseInput());
		expect(report.issues).toHaveLength(0);
		expect(report.summary).toContain("全部通过");
	});
});

describe("exemptions 存储", () => {
	let root: string;
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "continuity-exemptions-"));
	});
	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	it("新增/列表/取消闭环", async () => {
		const record = await addContinuityExemption(root, {
			fingerprint: "dead-return-abc12345",
			kind: "dead-return",
			reason: "假死伏笔，第 80 章揭晓",
			titleSnapshot: "张伟第 8 章已死亡",
		});
		expect(record.reason).toContain("假死");
		const list = await listContinuityExemptions(root);
		expect(list).toHaveLength(1);
		expect(list[0]!.fingerprint).toBe("dead-return-abc12345");

		expect(await removeContinuityExemption(root, "dead-return-abc12345")).toBe(true);
		expect(await listContinuityExemptions(root)).toHaveLength(0);
		expect(await removeContinuityExemption(root, "dead-return-abc12345")).toBe(false);
	});

	it("reason 必填", async () => {
		await expect(addContinuityExemption(root, {
			fingerprint: "x", kind: "dead-return", reason: "  ",
		})).rejects.toThrow("原因");
	});

	it("同指纹幂等更新原因", async () => {
		await addContinuityExemption(root, { fingerprint: "fp-1", kind: "dead-return", reason: "旧原因" });
		await addContinuityExemption(root, { fingerprint: "fp-1", kind: "dead-return", reason: "新原因" });
		const list = await listContinuityExemptions(root);
		expect(list).toHaveLength(1);
		expect(list[0]!.reason).toBe("新原因");
	});

	it("坏文件不炸库按空列表", async () => {
		const { writeFile, mkdir } = await import("node:fs/promises");
		await mkdir(join(root, "story"), { recursive: true });
		await writeFile(join(root, "story", "continuity-exemptions.json"), "{not json", "utf8");
		expect(await listContinuityExemptions(root)).toHaveLength(0);
	});
});

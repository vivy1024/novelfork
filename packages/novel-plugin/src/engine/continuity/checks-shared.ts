/**
 * 11 类检查器共用的工具：实体归并、词表、数值解析、报告骨架。
 * 全部纯函数，零 AI。
 */
import type { ContinuityInput, ContinuityStateRecord } from "./types.js";
import { isStateFieldKey, normalizeStateFieldKey, type StateFieldKey } from "./state-fields.js";

/** 原句摘录始终是来源中的连续子串，不补标点、不拼接省略号。 */
export function excerptSentence(text: string, keywords: readonly (string | RegExp)[]): string | undefined {
	if (keywords.length === 0) return undefined;
	const lines = text.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u, "")
		.replace(/^\s*```[^\n]*\n[\s\S]*?^\s*```[^\n]*(?:\n|$)/gmu, "")
		.split(/\r?\n/u);
	for (const line of lines) {
		if (/^\s*#/u.test(line)) continue;
		for (const part of line.match(/.+?(?:[。！？!?；;]+[”’」』）]*|\.(?=\s|$)|$)/gu) ?? []) {
			const sentence = part.trim();
			const matches = keywords.map((keyword) => typeof keyword === "string"
				? { index: keyword.trim() ? sentence.toLowerCase().indexOf(keyword.trim().toLowerCase()) : -1, length: keyword.trim().length }
				: new RegExp(keyword.source, keyword.flags.replace(/[gy]/gu, "")).exec(sentence));
			if (matches.some((match) => !match || match.index < 0)) continue;
			const start = Math.min(...matches.map((match) => match!.index));
			const end = Math.max(...matches.map((match) => match!.index + (Array.isArray(match) ? match[0].length : match!.length)));
			if (end - start > 120) continue;
			const offset = Math.max(0, Math.min(start, sentence.length - 120, end - 120 + Math.floor((120 - (end - start)) / 2)));
			return sentence.slice(offset, offset + 120).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "").trim();
		}
	}
	return undefined;
}

export function keyOf(input: ContinuityInput, entity: { readonly subjectEntityId?: string; readonly subject: string }): string {
	return (entity.subjectEntityId ?? entity.subject).trim().toLowerCase();
}

export function sameEntity(a: string, b: string): boolean {
	return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** 按实体归并后的状态记录时间线（章号升序；同章按输入顺序稳定排）。 */
export function timelineOf(records: readonly ContinuityStateRecord[]): readonly ContinuityStateRecord[] {
	return [...records].sort((left, right) => left.chapter - right.chapter);
}

/** 取出某实体某语义键（经同义词归一）的状态记录。 */
export function recordsForKey(
	input: ContinuityInput,
	entityKey: string,
	key: StateFieldKey,
): readonly ContinuityStateRecord[] {
	return input.stateRecords.filter((record) =>
		keyOf(input, record) === entityKey && isStateFieldKey(record.rawKey, key),
	);
}

/** 全部状态记录按「实体 × 语义键」分组（同义写法并入同组）。 */
export function groupByEntityAndKey(
	input: ContinuityInput,
): ReadonlyMap<string, ReadonlyMap<StateFieldKey, readonly ContinuityStateRecord[]>> {
	const groups = new Map<string, Map<StateFieldKey, ContinuityStateRecord[]>>();
	for (const record of input.stateRecords) {
		const canonical = normalizeStateFieldKey(record.rawKey);
		if (!canonical) continue;
		const entityKey = keyOf(input, record);
		let byKey = groups.get(entityKey);
		if (!byKey) groups.set(entityKey, (byKey = new Map()));
		const list = byKey.get(canonical) ?? [];
		list.push(record);
		byKey.set(canonical, list);
	}
	return groups;
}

/** 生死词表。 */
export const DEATH_VALUE_WORDS = /死亡|死去|身亡|殒命|阵亡|去世|身死|毙命|丧命|战死|遇害|陨落|坐化|deceased|dead/iu;
export const REVIVE_VALUE_WORDS = /复活|复生|还魂|死而复生|起死回生|revived|resurrect/iu;
export const ALIVE_VALUE_WORDS = /存活|活着|生还|幸存|alive/iu;

/** 关系词归类（核心关系矛盾检查用）。 */
export const HOSTILE_RELATION_WORDS = /敌对|仇敌|仇|宿敌|死敌|对立|交恶|开战|刺杀|围剿|势不两立|enemy|hostile/iu;
export const FRIENDLY_RELATION_WORDS = /友好|结盟|盟友|同盟|挚友|和解|投靠|归附|效忠|ally|friend/iu;
export const KIN_RELATION_WORDS = /父|母|子|女|兄|弟|姐|妹|亲|族|师|徒|夫妻|伴侣|道侣|恋|爱侣/iu;

export type RelationTone = "hostile" | "friendly" | "kin" | "neutral";

export function relationTone(label: string): RelationTone {
	if (HOSTILE_RELATION_WORDS.test(label)) return "hostile";
	if (FRIENDLY_RELATION_WORDS.test(label)) return "friendly";
	if (KIN_RELATION_WORDS.test(label)) return "kin";
	return "neutral";
}

/** 突破 / 跌境类解释词：实力变化记录没带原因时，看同章是否有这类解释。 */
export const POWER_SHIFT_EXPLAIN_WORDS = /突破|晋级|晋升|跌境|跌落|封印|重伤|修为尽失|散功|废|传承|灌顶|觉醒|顿悟/iu;

/** 移动 / 赶路类解释词：异地分身检查的豁免判据。 */
export const TRAVEL_WORDS = /赶往|赶到|赶来|奔赴|前往|抵达|到达|启程|动身|出发|跋涉|传送|瞬移|挪移|飞遁|赶回/iu;

/** 获得 / 失去 / 损毁类词：物品归属时间线。 */
export const ACQUIRE_WORDS = /获得|得到|夺得|抢到|拾得|捡到|继承|获赠|赐|接过|拿回|夺回|取回|入手/iu;
export const LOSE_WORDS = /失去|丢失|遗失|被夺|被抢|交出|赠出|送出|转交|传给|抵押|典当|卖出/iu;
export const DESTROY_WORDS = /损毁|毁坏|摧毁|碎裂|崩碎|熔断|消耗|耗尽|燃尽|毁掉|销毁|毁掉|湮灭/iu;

/**
 * 境界 / 实力数值提取：纯数字（「5」「12」）或「N 层 / N 阶 / N 段 / N 重」（「炼气五层」「筑基三阶」）。
 * 中文数字一到二十以内直译。解析不出返回 undefined（不瞎猜）。
 */
const CN_DIGITS: Readonly<Record<string, number>> = {
	零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};

export function parseRealmLevel(raw: string | undefined): number | undefined {
	if (!raw) return undefined;
	const text = raw.trim();
	if (/^\d+(?:\.\d+)?$/u.test(text)) return Number(text);
	const match = text.match(/([零一二两三四五六七八九十\d]+)\s*(?:层|阶|段|重|级|品|星)/u);
	if (!match) return undefined;
	const digits = match[1]!;
	if (/^\d+$/u.test(digits)) return Number(digits);
	if (digits.length === 1) return CN_DIGITS[digits];
	// 「十五」= 15、「二十」= 20 这类简单中文数；复杂组合不猜。
	if (digits.length === 2 && digits[0] === "十") return 10 + (CN_DIGITS[digits[1]!] ?? 0);
	if (digits.length === 2 && digits[1] === "十") return (CN_DIGITS[digits[0]!] ?? 0) * 10;
	if (digits.length === 3 && digits[1] === "十") return (CN_DIGITS[digits[0]!] ?? 0) * 10 + (CN_DIGITS[digits[2]!] ?? 0);
	return undefined;
}

/**
 * 字段同义词无感归一字典（纯数据 + 纯函数，零 AI）。
 *
 * 背景：同一本书里，作者、AI 提炼、导入流程会用不同写法记同一个设定属性：
 * 「境界 / 修为 / 等级 / 品阶 / 实力」说的是同一回事；「位置 / 所在地 / 当前地点」也是。
 * 不把写法归一到同一个语义键，连续性检查会把「境界: 筑基」和「修为: 金丹」当成
 * 两个不相干的字段，同义槽位冲突（第 11 类检查）就永远查不出来。
 *
 * 归一原则（与 narrative-memory/state-predicate.ts 同一套哲学，宁可漏认不可错认）：
 * 1. 仅做确定性字典匹配：剥掉空白 / 括注 / 「当前 / 本章 / 初始」这类修饰前缀后精确命中词表；
 * 2. 认不出的字段原样保留，只作记录不参与归一——用户想记「口头禅」「发色」不该被硬归；
 * 3. 归一是展示层与检查层的读法，不改写存储原文：原字段名（displayKey）始终随记录保留，
 *    界面可以透明提示「将按〈境界〉参与检查」。
 */

/** 参与连续性归一检查的标准语义键。 */
export type StateFieldKey =
	| "realm" // 境界 / 修为 / 等级 / 品阶 / 实力 …
	| "location" // 位置 / 所在地 / 当前地点 / 身处 …
	| "role" // 身份 / 职位 / 头衔 …
	| "vitalStatus" // 状态 / 生死 / 存亡 …
	| "possession" // 持有 / 拥有 / 携带 …
	| "affiliation" // 所属 / 阵营 / 门派归属 …
	| "knowledge"; // 知情 / 知道 / 获悉 …

/** 标准键的中文展示名。 */
export const STATE_FIELD_LABEL: Readonly<Record<StateFieldKey, string>> = {
	realm: "境界",
	location: "位置",
	role: "身份",
	vitalStatus: "状态",
	possession: "持有",
	affiliation: "所属",
	knowledge: "知情",
};

/** 每个标准键参与哪条连续性检查，用于界面透明提示。 */
export const STATE_FIELD_USAGE: Readonly<Record<StateFieldKey, string>> = {
	realm: "实力 / 境界倒退与跳变检查",
	location: "异地分身与地点跳变检查",
	role: "身份前后一致性检查",
	vitalStatus: "死亡后再登场检查",
	possession: "关键物品归属冲突检查",
	affiliation: "阵营 / 人物关系矛盾检查",
	knowledge: "知情边界泄密检查",
};

/**
 * 同义词表。顺序有讲究：匹配按数组顺序逐个尝试，先命中先返回。
 * 互为包含的词，更长的、更专的语义必须排前面（如「修为」先于「为」这种陷阱——
 * 当前词表用剥修饰后精确匹配，不做子串命中，所以不存在误吞；新增词时仍需自检）。
 *
 * 与 state-predicate.ts 的分工：那里管「事实谓词 → 记忆槽位」的写入归一，
 * 这里管「设定字段名 → 语义键」的读法归一（条目 fields、状态流水、人工记录都用得上）。
 */
const SYNONYMS: ReadonlyArray<{ readonly key: StateFieldKey; readonly words: readonly string[] }> = [
	{
		key: "location",
		words: [
			"位置", "所在", "所在地", "所在位置", "所在地点", "当前位置", "当前地点", "身处", "身在", "落脚处", "行踪", "去向",
			"location", "place",
		],
	},
	{
		key: "possession",
		words: ["持有", "拥有", "携带", "佩有", "随身物品", "装备", "物品", "法宝", "possession", "item", "inventory"],
	},
	{
		key: "knowledge",
		words: ["知情", "知道", "获悉", "认知", "知识", "knowledge"],
	},
	{
		key: "realm",
		words: [
			"境界", "修为", "等级", "品阶", "实力", "位阶", "境界等级", "修为境界", "实力等级", "职级", "军衔", "段位",
			"realm", "power", "level", "rank",
		],
	},
	{
		key: "affiliation",
		words: ["所属", "阵营", "所属势力", "所属门派", "所属宗门", "门派归属", "势力归属", "归属", "立场阵营", "affiliation", "faction"],
	},
	{
		key: "role",
		words: ["身份", "职位", "头衔", "职务", "称号", "官职", "职业", "身份地位", "role", "title", "position"],
	},
	// vitalStatus 放最后：「状态」太泛，容易抢走其他语义（如「境界状态」应归 realm）。
	{
		key: "vitalStatus",
		words: ["状态", "生死", "存亡", "生死状态", "生命状态", "存活状态", "status", "alive"],
	},
];

/** 剥掉后再查词表的修饰前缀（剥完必须精确命中才算）。 */
const MODIFIER_PREFIXES: readonly string[] = [
	"本章", "当前", "目前", "现在", "初始", "最新", "最终", "公开", "表面", "真实",
];

function stripWord(raw: string): string[] {
	const start = raw.trim().replace(/\s+/gu, "");
	if (!start) return [];
	const candidates = new Set<string>([start]);
	const queue = [start];
	while (queue.length > 0 && candidates.size < 16) {
		const word = queue.shift()!;
		for (const prefix of MODIFIER_PREFIXES) {
			if (word.length > prefix.length && word.startsWith(prefix)) {
				const stripped = word.slice(prefix.length);
				if (!candidates.has(stripped)) {
					candidates.add(stripped);
					queue.push(stripped);
				}
			}
		}
		// 剥尾部括注：「境界（突破后）」→「境界」
		const noParen = word.replace(/[（(][^（）()]*[）)]$/u, "");
		if (noParen !== word && !candidates.has(noParen)) {
			candidates.add(noParen);
			queue.push(noParen);
		}
	}
	return [...candidates];
}

/**
 * 把字段名归一到标准语义键。大小写不敏感（realm / Realm / REALM 同键）。
 * 认不出返回 null——不是错误，那种字段只作记录不参与检查。
 */
export function normalizeStateFieldKey(rawKey: string | null | undefined): StateFieldKey | null {
	if (!rawKey?.trim()) return null;
	for (const word of stripWord(rawKey)) {
		const lower = word.toLowerCase();
		for (const { key, words } of SYNONYMS) {
			if (words.some((candidate) => candidate.toLowerCase() === lower)) return key;
		}
	}
	return null;
}

/** 判断某个字段名是否属于指定语义键。 */
export function isStateFieldKey(rawKey: string | null | undefined, key: StateFieldKey): boolean {
	return normalizeStateFieldKey(rawKey) === key;
}

/**
 * 界面透明提示文案。认得出就明说会参与哪条检查；认不出也明说只作记录——
 * 软件擅自拿字段去检查，和作者知道软件会这么做，是两件事。
 */
export function describeStateFieldKey(rawKey: string | null | undefined): string {
	const key = normalizeStateFieldKey(rawKey);
	if (!key) {
		return (rawKey ?? "").trim() ? "这个字段不参与连续性归一检查，仅作记录保存" : "";
	}
	return `将按〈${STATE_FIELD_LABEL[key]}〉参与连续性归一检查（${STATE_FIELD_USAGE[key]}）`;
}

/** 死亡判定用词：生死检查与退场检查共用。 */
export const DEATH_WORDS = /死亡|死去|身亡|殒命|阵亡|去世|身死|毙命|丧命|战死|遇害|陨落|坐化|deceased|dead/iu;

/** 复活 / 解除死亡的判定词（取值得带「活」义才解除）。 */
export const REVIVE_WORDS = /复活|复生|还魂|死而复生|起死回生|诈尸|revived|resurrect/iu;

// ─── 冲突裁决 ────────────────────────────────────────────────────────────────

/**
 * 字段值的来源档位。裁决只有一条硬规则：
 * 「作者手改 / 原文明写」压过「AI 推断」；同级冲突诚实亮明，绝不瞎猜覆盖。
 */
export type FieldValueSource = "author" | "explicit-text" | "ai-inferred" | "unknown";

export const FIELD_VALUE_SOURCE_LABEL: Readonly<Record<FieldValueSource, string>> = {
	author: "作者手改",
	"explicit-text": "原文明写",
	"ai-inferred": "AI 推断",
	unknown: "来源不明",
};

/** 来源档位强度：大者压小者；同级平手。 */
const SOURCE_STRENGTH: Readonly<Record<FieldValueSource, number>> = {
	author: 3,
	"explicit-text": 3,
	"ai-inferred": 1,
	unknown: 1,
};

export interface FieldValueCandidate {
	/** 字段原文值（如「筑基」「金丹」）。 */
	readonly value: string;
	readonly source: FieldValueSource;
	/** 产生这条值的章号（能定位时）；用于「时间上更新」的平局参考与报告。 */
	readonly chapter?: number;
	/** 写入这条值的原始字段名（如「修为」），报告里要露原貌。 */
	readonly displayKey?: string;
}

export type FieldConflictResolution =
	| {
		readonly kind: "adjudicated";
		/** 被「作者手改 / 原文明写」压过的赢家。 */
		readonly winner: FieldValueCandidate;
		readonly losers: readonly FieldValueCandidate[];
		readonly reason: string;
	}
	| {
		readonly kind: "unresolved";
		/** 同级冲突：不裁决，全部亮出。 */
		readonly candidates: readonly FieldValueCandidate[];
		readonly reason: string;
	};

/**
 * 冲突裁决规则（确定性，绝不调用 AI）：
 * 1. 有唯一一条「作者手改 / 原文明写」且其余都是低档位 → 取它，明说已按来源裁决；
 * 2. 多条高档位互撞，或所有候选同档 → unresolved：诚实亮明全部候选，一个都不覆盖；
 *    （时间上更新的那条会在报告里标注为参考，但绝不自动取用。）
 */
export function adjudicateFieldConflicts(candidates: readonly FieldValueCandidate[]): FieldConflictResolution | null {
	const distinct = new Map<string, FieldValueCandidate>();
	for (const candidate of candidates) {
		const key = candidate.value.trim();
		if (!key || distinct.has(key)) continue;
		distinct.set(key, candidate);
	}
	const unique = [...distinct.values()];
	if (unique.length <= 1) return null;

	const strong = unique.filter((candidate) => SOURCE_STRENGTH[candidate.source] >= 3);
	if (strong.length === 1) {
		const winner = strong[0]!;
		const losers = unique.filter((candidate) => candidate !== winner);
		return {
			kind: "adjudicated",
			winner,
			losers,
			reason: `同义槽位有 ${unique.length} 个不同的值，已按〈${FIELD_VALUE_SOURCE_LABEL[winner.source]}〉来源取「${winner.value}」；其余写法（${losers.map((l) => `「${l.value}」`).join("、")}）来自较低档位来源，仅供核对。`,
		};
	}

	const strength = (candidate: FieldValueCandidate) => SOURCE_STRENGTH[candidate.source];
	const maxStrength = Math.max(...unique.map(strength));
	const topTier = unique.filter((candidate) => strength(candidate) === maxStrength);
	const tierLabel = FIELD_VALUE_SOURCE_LABEL[topTier[0]!.source];
	return {
		kind: "unresolved",
		candidates: topTier,
		reason: topTier.length === unique.length && maxStrength === SOURCE_STRENGTH[unique[0]!.source]
			? `同义槽位有 ${unique.length} 个互相矛盾的值，来源档位相同（${tierLabel}），无法判断哪个是本意。软件不替作者瞎猜，请核对后手动改掉错误的一边。`
			: `同义槽位有 ${unique.length} 个互相矛盾的值，其中 ${topTier.length} 个同处最高来源档位（${tierLabel}），无法判断哪个是本意。软件不替作者瞎猜，请核对后手动改掉错误的一边。`,
	};
}

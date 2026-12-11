/**
 * 11 类零 AI 连续性检查器。
 *
 * 每条检查都是确定性纯规则：毫秒级跑完，同一份数据每次算出同样结果，完全不调 LLM。
 * 设计上刻意「宁可漏报不可胡说」：证据不足的形态一律不报或降级为 warning，
 * 误报率高的检查注定被作者整体关掉，等于没有这条检查。
 *
 * 11 类清单（与交付约定一一对应）：
 *  1. dead-return            退场/死亡角色无解释再登场
 *  2. premature-familiar     未登场先熟识 / 提前引用
 *  3. bilocation             同章异地分身
 *  4. realm-continuity       实力/境界倒退或无解释跨阶跳变
 *  5. item-ownership         关键物品归属冲突
 *  6. relation-contradiction 人物核心关系矛盾
 *  7. knowledge-leak         知情边界泄密
 *  8. foreshadow-dormant     超期沉睡伏笔（埋下后超阈值章零提及）
 *  9. foreshadow-overdue     临期/逾期未兑现伏笔
 * 10. completed-unresolved   完结书未回收伏笔 / 未闭合核心悬念（一律 error）
 * 11. synonym-slot-conflict  同义属性槽位值冲突
 */
import { continuityFingerprint } from "./fingerprint.js";
import {
	ACQUIRE_WORDS,
	DEATH_VALUE_WORDS,
	DESTROY_WORDS,
	excerptSentence,
	keyOf,
	LOSE_WORDS,
	parseRealmLevel,
	POWER_SHIFT_EXPLAIN_WORDS,
	relationTone,
	REVIVE_VALUE_WORDS,
	sameEntity,
	timelineOf,
	TRAVEL_WORDS,
	type RelationTone,
} from "./checks-shared.js";
import {
	adjudicateFieldConflicts,
	normalizeStateFieldKey,
	STATE_FIELD_LABEL,
	type FieldValueCandidate,
} from "./state-fields.js";
import type {
	ContinuityInput,
	ContinuityIssue,
	ContinuityIssueKind,
	ContinuityQuote,
	ContinuityRelationRecord,
	ContinuitySeverity,
	ContinuityStateRecord,
} from "./types.js";

/** 实体×章号的复合键分隔符（不可见字符，避免与名字/数字粘连撞键）。 */
const SEP = "";

interface Draft {
	readonly kind: ContinuityIssueKind;
	readonly severity: ContinuitySeverity;
	readonly title: string;
	readonly detail: string;
	readonly entity?: string;
	readonly entityId?: string;
	readonly chapter?: number;
	readonly evidence?: string;
	readonly priorQuote?: ContinuityQuote | undefined;
	readonly currentQuote?: ContinuityQuote | undefined;
	readonly fingerprintParts: ReadonlyArray<string | number | undefined>;
	readonly explanation: {
		readonly whatHappened: string;
		readonly whyItMatters: string;
		readonly suggestedAction: string;
	};
}

function toIssue(draft: Draft): ContinuityIssue {
	return {
		kind: draft.kind,
		severity: draft.severity,
		title: draft.title,
		detail: draft.detail,
		...(draft.entity !== undefined ? { entity: draft.entity } : {}),
		...(draft.entityId !== undefined ? { entityId: draft.entityId } : {}),
		...(draft.chapter !== undefined ? { chapter: draft.chapter } : {}),
		...(draft.evidence !== undefined ? { evidence: draft.evidence } : {}),
		...(draft.priorQuote ? { priorQuote: draft.priorQuote } : {}),
		...(draft.currentQuote ? { currentQuote: draft.currentQuote } : {}),
		fingerprint: continuityFingerprint(draft.kind, ...draft.fingerprintParts),
		explanation: draft.explanation,
	};
}

function evidenceQuote(
	record: { chapter: number; evidence?: string; quote?: ContinuityQuote | null },
	keywords: readonly string[],
): ContinuityQuote | undefined {
	if (record.quote !== undefined) return record.quote ?? undefined;
	const text = record.evidence && excerptSentence(record.evidence, keywords);
	return text ? { chapter: record.chapter, text } : undefined;
}

function displayName(input: ContinuityInput, entityKey: string): string {
	const record = input.stateRecords.find((candidate) => keyOf(input, candidate) === entityKey);
	if (record) return record.subject;
	for (const entity of input.entityFields) {
		if ((entity.entityId || entity.entityName).trim().toLowerCase() === entityKey) return entity.entityName;
	}
	return entityKey;
}

function entityIdOf(input: ContinuityInput, entityKey: string): string | undefined {
	return input.stateRecords.find((candidate) => keyOf(input, candidate) === entityKey)?.subjectEntityId;
}

// ─── 1. dead-return：退场/死亡角色无解释再登场 ────────────────────────────────

/**
 * 判定口径（与 scene-check 的生死语义一致）：
 * - 截至某章之前的最后一条生死记录取值含死亡词 → 该角色当前视为死亡；
 * - 只有「复活 / 复生 / 还魂」类取值解除死亡——死后又被记成「存活」本身恰恰是这个矛盾的表现，
 *   不解除死亡（否则正文让死人重新登场、模型照实记一条「存活」，矛盾就被自己洗掉了）；
 * - 死亡章之后作为行动方出现（acting mention / 非丧葬追忆类事件的 agent）且本章无复活记录 → error；
 * - 死亡章本身或之前的行动不报（那一章多半就是写他死亡与余波）。
 */
export function checkDeadReturn(input: ContinuityInput): ContinuityIssue[] {
	const issues: ContinuityIssue[] = [];
	const timelines = new Map<string, readonly ContinuityStateRecord[]>();
	for (const record of input.stateRecords) {
		if (normalizeStateFieldKey(record.rawKey) !== "vitalStatus") continue;
		const key = keyOf(input, record);
		timelines.set(key, timelineOf([...(timelines.get(key) ?? []), record]));
	}

	for (const [entityKey, timeline] of timelines) {
		const name = displayName(input, entityKey);

		// 逐章推演生死：死亡置位（记下死亡章），复活解除；存活不解除（见口径说明）。
		const deadByChapter = new Map<number, boolean>();
		let dead = false;
		let deathChapter = 0;
		let deathQuote: ContinuityQuote | undefined;
		const lastChapter = Math.max(input.currentChapter, ...timeline.map((record) => record.chapter));
		const byChapter = new Map<number, ContinuityStateRecord[]>();
		for (const record of timeline) {
			byChapter.set(record.chapter, [...(byChapter.get(record.chapter) ?? []), record]);
		}
		for (let chapter = 1; chapter <= lastChapter; chapter += 1) {
			for (const record of byChapter.get(chapter) ?? []) {
				if (REVIVE_VALUE_WORDS.test(record.value)) dead = false;
				else if (DEATH_VALUE_WORDS.test(record.value)) {
					dead = true;
					deathChapter = chapter;
					deathQuote = record.quote;
				}
			}
			deadByChapter.set(chapter, dead);
		}
		if (!dead) continue; // 当前不处于死亡态的实体没有「再登场」问题。

		const revivedChapters = new Set(
			timeline.filter((record) => REVIVE_VALUE_WORDS.test(record.value)).map((record) => record.chapter),
		);

		// 收集「作为活人行动」的章与证据：acting mention 或事件 agent（丧葬追忆类谓词除外）。
		const acting = new Map<number, string>();
		const actingQuotes = new Map<number, ContinuityQuote>();
		for (const mention of input.mentions) {
			if (mention.acting !== true) continue;
			if ((mention.entityId ?? mention.name).trim().toLowerCase() !== entityKey) continue;
			if (!acting.has(mention.chapter)) acting.set(mention.chapter, mention.evidence ?? "");
			const quote = evidenceQuote(mention, [mention.name]);
			if (quote && !actingQuotes.has(mention.chapter)) actingQuotes.set(mention.chapter, quote);
		}
		for (const event of input.events) {
			if ((event.agentEntityId ?? event.agent).trim().toLowerCase() !== entityKey) continue;
			if (/死|亡|尸|葬|祭|悼|怀念|回忆|梦|生前|遗/iu.test(event.predicate)) continue;
			if (!acting.has(event.chapter)) {
				acting.set(event.chapter, event.evidence ?? "");
			}
			const quote = evidenceQuote(event, [event.agent]);
			if (quote && !actingQuotes.has(event.chapter)) actingQuotes.set(event.chapter, quote);
		}

		for (const [chapter, evidence] of [...acting.entries()].sort((a, b) => a[0] - b[0])) {
			if (chapter <= deathChapter) continue;
			if (deadByChapter.get(chapter) !== true) continue;
			if (revivedChapters.has(chapter)) continue;
			const excerpt = evidence.trim().slice(0, 60);
			const id = entityIdOf(input, entityKey);
			issues.push(toIssue({
				kind: "dead-return",
				severity: "error",
				title: `${name} 第 ${deathChapter} 章已死亡，第 ${chapter} 章又作为活人行动`,
				detail: `生死记录在册：${name} 于第 ${deathChapter} 章死亡且之后没有复活交代；第 ${chapter} 章他却作为行动的一方登场。`,
				entity: name,
				...(id ? { entityId: id } : {}),
				chapter,
				...(excerpt ? { evidence: excerpt } : {}),
				priorQuote: deathQuote && deathQuote.chapter < chapter ? deathQuote : undefined,
				currentQuote: actingQuotes.get(chapter),
				fingerprintParts: [entityKey, deathChapter, chapter],
				explanation: {
					whatHappened: `第 ${deathChapter} 章记下 ${name} 死亡，之后没有任何「复活」记录；第 ${chapter} 章「${excerpt || "正文"}」里 ${name} 却作为活人行动或说话。`,
					whyItMatters: `读者记得 ${name} 已经死了。没有交代就让人重新出手，会被当成作者忘了前文；续写也会在「人还在不在」上越写越乱。`,
					suggestedAction: `核对第 ${chapter} 章：若是回忆、梦境、假死布局或他人冒名，在正文里写清楚，然后给这条告警点豁免并写明原因（如「假死伏笔，第 80 章揭晓」）；若真的复活了，补一句交代并重新结算；若死亡记录本身是抽错的，去叙事记忆纠正它。`,
				},
			}));
		}
	}
	return issues;
}

// ─── 2. premature-familiar：未登场先熟识 / 提前引用 ───────────────────────────

/**
 * 判定口径：
 * - 实体的「首次出场章」= 出场名单 / 场景人物里最早的章号。
 *   事件参与刻意不算出场：作为他人互动的 object 恰恰可能是「提前熟识」那条记录本身，
 *   用它当首次出场等于自我循环豁免，检查会永远失效；
 * - 首次出场章之前，若别的角色已经与他发生「熟识级互动」（关系/对话/协作类事件），报 error——
 *   读者还没见过这个人，角色们不该已经跟他很熟；
 * - 谓词含「初识 / 初见 / 相遇 / 结识」的不报：那场就是初遇本身（多半是数据把首登场记晚了）。
 */
export function checkPrematureFamiliar(input: ContinuityInput): ContinuityIssue[] {
	const issues: ContinuityIssue[] = [];
	const firstAppearance = new Map<string, number>();
	const note = (key: string, chapter: number) => {
		if (!key) return;
		const current = firstAppearance.get(key);
		if (current === undefined || chapter < current) firstAppearance.set(key, chapter);
	};
	for (const mention of input.mentions) {
		// 只有「作为活人出场」的提及才算在场证据；被他人谈及（非 acting）可能只是回忆或提前引用本身。
		if (mention.acting !== true) continue;
		note((mention.entityId ?? mention.name).trim().toLowerCase(), mention.chapter);
	}
	for (const scene of input.scenes) {
		for (const character of scene.characters) note(character.trim().toLowerCase(), scene.chapter);
	}
	// 注意：input.events 与非 acting 提及不参与首登场计算，见上。

	const INTRODUCE_WORDS = /初识|初见|初遇|相遇|结识|相识|第一次见|引见|介绍/iu;
	const FAMILIAR_KINDS = /relationship|relation|dialogue|cooperation|互动|关系/iu;

	for (const event of input.events) {
		if (!FAMILIAR_KINDS.test(event.kind)) continue;
		if (INTRODUCE_WORDS.test(event.predicate)) continue;
		const objectKey = (event.objectEntityId ?? event.object).trim().toLowerCase();
		const agentKey = (event.agentEntityId ?? event.agent).trim().toLowerCase();
		if (!objectKey || objectKey === agentKey) continue;
		const first = firstAppearance.get(objectKey);
		if (first === undefined || first <= 1 || event.chapter >= first) continue;
		const objectName = event.object || objectKey;
		const agentName = event.agent || agentKey;
		issues.push(toIssue({
			kind: "premature-familiar",
			severity: "error",
			title: `${objectName} 第 ${first} 章才首次登场，第 ${event.chapter} 章已被${agentName}当作熟人互动`,
			detail: `事件「${event.predicate}」发生在第 ${event.chapter} 章，但 ${objectName} 的首次出场记录在第 ${first} 章。读者此刻还没见过这个人，角色却好像已经认识他。`,
			entity: objectName,
			...(event.objectEntityId ? { entityId: event.objectEntityId } : {}),
			chapter: event.chapter,
			...(event.evidence ? { evidence: event.evidence.slice(0, 60) } : {}),
			currentQuote: evidenceQuote(event, [agentName, objectName]),
			fingerprintParts: [objectKey, first, event.chapter],
			explanation: {
				whatHappened: `${objectName} 按记录要到第 ${first} 章才第一次出场，但第 ${event.chapter} 章已经记下${agentName}与他「${event.predicate}」的互动。`,
				whyItMatters: "人物在登场之前就被当作熟人，读者会觉得漏看了情节；通常意味着首次出场章记错、章节顺序错位，或这段互动本该写在初遇之后。",
				suggestedAction: `核对 ${objectName} 的首次登场章：若他其实更早出场，修正出场记录；若这段互动的章号记错了，改到初遇之后；若是有意的铺垫（如幕后人物先被提及），点豁免并写明原因。`,
			},
		}));
	}
	return issues;
}

// ─── 3. bilocation：同章异地分身 ──────────────────────────────────────────────

/**
 * 同一角色同一章出现两个互不相连的所在地记录：
 * - 「上一处 → 下一处」交接链（previousValue 接上）或有移动事件 / 赶路词解释 → 正常移动，不报；
 * - 两条记录分别说「他这章在 X / 在 Y」且无交接 → warning（同章分身嫌疑）。
 * 跨章瞬移与地图可达性由 spatial / scene-location-jump 检查组负责，这里只管同章。
 */
export function checkBilocation(input: ContinuityInput): ContinuityIssue[] {
	const issues: ContinuityIssue[] = [];
	const byEntityChapter = new Map<string, ContinuityStateRecord[]>();
	for (const record of input.stateRecords) {
		if (normalizeStateFieldKey(record.rawKey) !== "location") continue;
		const key = `${keyOf(input, record)}${SEP}${record.chapter}`;
		byEntityChapter.set(key, [...(byEntityChapter.get(key) ?? []), record]);
	}

	const movementAgents = new Set<string>();
	for (const event of input.events) {
		if (!/location|move|travel|移动|行程/iu.test(event.kind) && !TRAVEL_WORDS.test(event.predicate)) continue;
		movementAgents.add(`${(event.agentEntityId ?? event.agent).trim().toLowerCase()}${SEP}${event.chapter}`);
	}

	for (const [compoundKey, records] of byEntityChapter) {
		const distinctValues = [...new Set(records.map((record) => record.value.trim()).filter(Boolean))];
		if (distinctValues.length < 2) continue;
		// 交接链：后一个值都有 previousValue 指回前一个值 → 正常移动链，不报。
		const chained = distinctValues.every((value, index) => {
			if (index === 0) return true;
			return records.some((record) => record.value.trim() === value && record.previousValue?.trim() === distinctValues[index - 1]);
		});
		if (chained) continue;
		if (movementAgents.has(compoundKey)) continue;
		const [entityKey, chapterText] = compoundKey.split(SEP);
		const chapter = Number(chapterText);
		const name = displayName(input, entityKey);
		issues.push(toIssue({
			kind: "bilocation",
			severity: "warning",
			title: `${name} 第 ${chapter} 章同时身处两地：${distinctValues.join(" / ")}`,
			detail: `这一章的位置记录里，${name} 既在「${distinctValues[0]}」又在「${distinctValues[1]}」，两处之间没有移动交接或赶路交代。`,
			entity: name,
			chapter,
			priorQuote: records.find((record) => record.value.trim() === distinctValues[0])?.quote,
			currentQuote: records.find((record) => record.value.trim() === distinctValues[1])?.quote,
			fingerprintParts: [entityKey, chapter, ...distinctValues],
			explanation: {
				whatHappened: `第 ${chapter} 章的位置记录同时写着 ${name} 在「${distinctValues.join("」和「")}」，记录之间没有「从哪到哪」的交接，正文里也没有移动交代。`,
				whyItMatters: "同一章里人物不出声地换了地方，读者会感到瞬移穿帮；多半是其中一条位置记错，或漏写了中间移动。",
				suggestedAction: `核对第 ${chapter} 章：若他确实从一地去了另一地，把先后的位置记录补上交接（或在正文补一句赶路）；若其中一条记错了，去叙事记忆纠正；若是分身、化身类设定，点豁免并写明原因。`,
			},
		}));
	}
	return issues;
}

// ─── 4. realm-continuity：实力倒退 / 无解释跨阶跳变 ──────────────────────────

/**
 * 数值可比的境界/修为/等级序列：
 * - 倒退（新值 < 旧值）且无原因、同章也无跌境/封印/重伤类解释 → error；
 * - 一次跳升 ≥2 级且无原因、同章无突破/传承/顿悟类解释 → warning；
 * - 解析不出数值的境界名（「金丹」「元婴」）不猜顺序，不报。
 */
export function checkRealmContinuity(input: ContinuityInput): ContinuityIssue[] {
	const issues: ContinuityIssue[] = [];
	const byEntity = new Map<string, ContinuityStateRecord[]>();
	for (const record of input.stateRecords) {
		if (normalizeStateFieldKey(record.rawKey) !== "realm") continue;
		const key = keyOf(input, record);
		byEntity.set(key, [...(byEntity.get(key) ?? []), record]);
	}

	const explainedChapters = new Set<string>();
	for (const event of input.events) {
		if (POWER_SHIFT_EXPLAIN_WORDS.test(event.predicate) || POWER_SHIFT_EXPLAIN_WORDS.test(event.evidence ?? "")) {
			explainedChapters.add(`${(event.agentEntityId ?? event.agent).trim().toLowerCase()}${SEP}${event.chapter}`);
		}
	}

	for (const [entityKey, records] of byEntity) {
		const name = displayName(input, entityKey);
		let previous: { value: number; raw: string; chapter: number; quote: ContinuityQuote | undefined } | undefined;
		for (const record of timelineOf(records)) {
			const level = parseRealmLevel(record.value);
			if (level !== undefined && previous !== undefined && record.chapter >= previous.chapter) {
				const compound = `${entityKey}${SEP}${record.chapter}`;
				const hasReason = Boolean(record.reason?.trim()) || explainedChapters.has(compound);
				if (level < previous.value && !hasReason) {
					issues.push(toIssue({
						kind: "realm-continuity",
						severity: "error",
						title: `${name} 实力倒退：第 ${previous.chapter} 章「${previous.raw}」→ 第 ${record.chapter} 章「${record.value}」`,
						detail: `${name} 的${STATE_FIELD_LABEL.realm}从「${previous.raw}」（第 ${previous.chapter} 章）降到「${record.value}」（第 ${record.chapter} 章），没有跌境、重伤或封印之类的交代。`,
						entity: name,
						chapter: record.chapter,
						priorQuote: previous.quote,
						currentQuote: record.quote,
						fingerprintParts: [entityKey, previous.chapter, record.chapter, previous.raw, record.value],
						explanation: {
							whatHappened: `${name} 第 ${previous.chapter} 章记为「${previous.raw}」，第 ${record.chapter} 章记为「${record.value}」，数值倒退了，记录里和本章事件里都找不到跌境、重伤、封印这类解释。`,
							whyItMatters: "实力无端倒退是读者最敏感的崩设定之一；多半是新一章记错了境界，或漏写了受损情节。",
							suggestedAction: `核对第 ${record.chapter} 章：若正文写了受损 / 跌境，给这条状态记录补上原因（或让结算吃到那段情节）；若数值记错了，去叙事记忆纠正。`,
						},
					}));
				} else if (level - previous.value >= 2 && !hasReason) {
					issues.push(toIssue({
						kind: "realm-continuity",
						severity: "warning",
						title: `${name} 实力跨阶跳变：第 ${previous.chapter} 章「${previous.raw}」→ 第 ${record.chapter} 章「${record.value}」`,
						detail: `${name} 的${STATE_FIELD_LABEL.realm}一次跳升超过一阶，没有突破、传承或顿悟之类的交代。`,
						entity: name,
						chapter: record.chapter,
						priorQuote: previous.quote,
						currentQuote: record.quote,
						fingerprintParts: [entityKey, previous.chapter, record.chapter, previous.raw, record.value],
						explanation: {
							whatHappened: `${name} 从「${previous.raw}」（第 ${previous.chapter} 章）直接跳到「${record.value}」（第 ${record.chapter} 章），中间至少跨过一整阶，但找不到突破类交代。`,
							whyItMatters: "跨阶提升没有过程，读者会觉得开挂过猛；多半是中间漏写了一阶，或突破情节没被记进账本。",
							suggestedAction: "若正文确实写了突破，检查结算为什么没记上；若确实跳级（如大机缘），点豁免并写明原因；若是笔误，纠正数值。",
						},
					}));
				}
			}
			if (level !== undefined) previous = { value: level, raw: record.value, chapter: record.chapter, quote: record.quote };
		}
	}
	return issues;
}

// ─── 5. item-ownership：关键物品归属冲突 ─────────────────────────────────────

/**
 * 按物品重建归属时间线（获得 acquire / 失去 lose / 损毁 destroy），报三类：
 * - 「失去/转交后仍在原主手里」：状态流水上 lose(t1) 之后又出现原主的持有现状记录 acquire(t2)，
 *   且区间 (t1, t2) 内没有任何「夺回/取回」类交接事件 → error
 *   （现状记录只是「他这章还拿着它」的陈述，不算夺回路径；事件型 acquire 才算交接）；
 * - 损毁与持有同章并存 → error（跨章的「重铸/修复」属于常见剧情，不报）；
 * - 同一时间窗（同章）一件物品同时挂在两个不同持有人名下 → error。
 */
export function checkItemOwnership(input: ContinuityInput): ContinuityIssue[] {
	const issues: ContinuityIssue[] = [];
	interface PossessionBeat {
		readonly chapter: number;
		readonly owner: string;
		readonly ownerKey: string;
		readonly kind: "acquire" | "lose" | "destroy";
		/** event = 正文交接事件（可作夺回路径）；record = 状态流水的现状陈述（只是证据，不算交接）。 */
		readonly via: "event" | "record";
		readonly quote: ContinuityQuote | undefined;
	}
	const beats = new Map<string, PossessionBeat[]>();
	const pushBeat = (item: string, beat: PossessionBeat) => {
		const key = item.trim().toLowerCase();
		if (!key) return;
		beats.set(key, [...(beats.get(key) ?? []), beat]);
	};

	// 来源一：持有类状态记录——「X 持有某物」记一笔现状陈述（record）。
	for (const record of input.stateRecords) {
		if (normalizeStateFieldKey(record.rawKey) !== "possession") continue;
		pushBeat(record.value, {
			chapter: record.chapter,
			owner: record.subject,
			ownerKey: keyOf(input, record),
			kind: "acquire",
			via: "record",
			quote: record.quote,
		});
	}
	// 来源二：物品类事件里的获得/失去/损毁谓词（event）。
	for (const event of input.events) {
		if (!/possession|item|object|物品|持有/iu.test(event.kind)) continue;
		const item = event.object.trim();
		if (!item) continue;
		const base = {
			chapter: event.chapter,
			owner: event.agent,
			ownerKey: (event.agentEntityId ?? event.agent).trim().toLowerCase(),
			via: "event" as const,
			quote: evidenceQuote(event, [event.agent, item]),
		};
		if (DESTROY_WORDS.test(event.predicate)) pushBeat(item, { ...base, kind: "destroy" });
		else if (LOSE_WORDS.test(event.predicate)) pushBeat(item, { ...base, kind: "lose" });
		else if (ACQUIRE_WORDS.test(event.predicate)) pushBeat(item, { ...base, kind: "acquire" });
	}

	for (const [itemKey, list] of beats) {
		const timeline = [...list].sort((a, b) => a.chapter - b.chapter);

		// 铁案判定：lose(t1 by A) 之后出现 A 的现状持有 acquire(t2 by A)，
		// 且区间 (t1, t2) 内该物品没有任何「事件型 acquire」（交接/夺回路径）→ error。
		// 事件型 acquire 本身是交接叙事，不构成矛盾；现状记录（record）才是「还在手里」的证据。
		const reportedPairs = new Set<string>();
		for (const loseBeat of timeline.filter((beat) => beat.kind === "lose")) {
			for (const acquireBeat of timeline) {
				if (acquireBeat.kind !== "acquire" || acquireBeat.via !== "record") continue;
				if (acquireBeat.ownerKey !== loseBeat.ownerKey) continue;
				if (acquireBeat.chapter <= loseBeat.chapter) continue;
				const anyInterimTransfer = timeline.some((mid) =>
					mid.kind === "acquire" && mid.via === "event"
					&& mid.chapter > loseBeat.chapter && mid.chapter < acquireBeat.chapter,
				);
				if (anyInterimTransfer) continue;
				const pairKey = `${loseBeat.chapter}-${acquireBeat.chapter}-${loseBeat.ownerKey}`;
				if (reportedPairs.has(pairKey)) continue;
				reportedPairs.add(pairKey);
				const itemName = itemKey;
				issues.push(toIssue({
					kind: "item-ownership",
					severity: "error",
					title: `「${itemName}」第 ${loseBeat.chapter} 章已从${loseBeat.owner}手里失去，第 ${acquireBeat.chapter} 章又在其手中`,
					detail: `「${itemName}」第 ${loseBeat.chapter} 章记录失去/转交，第 ${acquireBeat.chapter} 章却又记为${acquireBeat.owner}持有，中间没有任何夺回或取回的交代。`,
					entity: itemName,
					chapter: acquireBeat.chapter,
					priorQuote: loseBeat.quote,
					currentQuote: acquireBeat.quote,
					fingerprintParts: [itemKey, loseBeat.chapter, acquireBeat.chapter, loseBeat.ownerKey],
					explanation: {
						whatHappened: `「${itemName}」在第 ${loseBeat.chapter} 章从${loseBeat.owner}手里失去（转交/被夺/遗失），第 ${acquireBeat.chapter} 章的记录却显示它又在${acquireBeat.owner}手里，中间找不到它怎么回来的。`,
						whyItMatters: "唯一物品的去向是读者盯得最紧的线索之一；已经送出去的东西还在原主手里用，是硬穿帮。",
						suggestedAction: "核对这两条记录：若中间有夺回/取回情节，补上对应记录；若其中一条记错了对象或章号，纠正它；若是有意布局（如仿品/双生器），点豁免写明原因。",
					},
				}));
			}
		}

		// 损毁后同章并存：destroy 与 acquire 同章 → error。
		for (const destroyBeat of timeline.filter((beat) => beat.kind === "destroy")) {
			for (const acquireBeat of timeline) {
				if (acquireBeat.kind !== "acquire") continue;
				if (acquireBeat.chapter !== destroyBeat.chapter) continue;
				issues.push(toIssue({
					kind: "item-ownership",
					severity: "error",
					title: `「${itemKey}」第 ${destroyBeat.chapter} 章同章内既被损毁又被持有`,
					detail: `第 ${destroyBeat.chapter} 章同时记录了「${itemKey}」被损毁与${acquireBeat.owner}持有/获得它，两个说法直接打架。`,
					entity: itemKey,
					chapter: destroyBeat.chapter,
					priorQuote: destroyBeat.quote,
					currentQuote: acquireBeat.quote,
					fingerprintParts: [itemKey, destroyBeat.chapter, "destroy-acquire"],
					explanation: {
						whatHappened: `第 ${destroyBeat.chapter} 章的记录里，「${itemKey}」一边被记成损毁/消耗，一边又被记成在${acquireBeat.owner}手里。`,
						whyItMatters: "物品毁了又完好地在人手里，是硬穿帮；多半是其中一条记错了章号或对象。",
						suggestedAction: "核对这两条记录：毁掉的是不是别的东西，或获得发生在更早/更晚的章节；若是有意的重铸情节，把它写清在后一章或点豁免说明。",
					},
				}));
			}
		}

		// 同章多人同时持有：同一章内两个不同 owner 都有 acquire → error。
		const byChapter = new Map<number, Set<string>>();
		for (const beat of timeline) {
			if (beat.kind !== "acquire") continue;
			byChapter.set(beat.chapter, new Set([...(byChapter.get(beat.chapter) ?? []), beat.ownerKey]));
		}
		for (const [chapter, owners] of byChapter) {
			if (owners.size < 2) continue;
			const holders = timeline.filter((beat) => beat.chapter === chapter && beat.kind === "acquire");
			const names = holders.map((beat) => beat.owner);
			const firstHolder = holders.find((beat) => beat.quote);
			const secondHolder = firstHolder && holders.find((beat) => beat.ownerKey !== firstHolder.ownerKey && beat.quote);
			issues.push(toIssue({
				kind: "item-ownership",
				severity: "error",
				title: `「${itemKey}」第 ${chapter} 章同时挂在多人手里：${[...new Set(names)].join("、")}`,
				detail: `同一章内「${itemKey}」被记为同时在 ${[...new Set(names)].join("、")} 手里；唯一物品同一时刻只能有一个持有人。`,
				entity: itemKey,
				chapter,
				priorQuote: secondHolder ? firstHolder?.quote : undefined,
				currentQuote: secondHolder?.quote ?? firstHolder?.quote,
				fingerprintParts: [itemKey, chapter, ...[...owners].sort()],
				explanation: {
					whatHappened: `第 ${chapter} 章的记录里，「${itemKey}」同时记在 ${[...new Set(names)].join("、")} 多个人手里。`,
					whyItMatters: "一件唯一物品不可能同时在两个人手里；多半是交接的章号记串了，或其中一条持有者记错。",
					suggestedAction: "核对这一章的交接：把转出/转入的章号理顺；若该物品设定上就是共有/可分化，点豁免写明原因。",
				},
			}));
		}
	}
	return issues;
}

// ─── 6. relation-contradiction：人物核心关系矛盾 ─────────────────────────────

/**
 * 两类：
 * - 同一时间窗（同章）一对人物同时挂着互斥关系（敌 vs 友/亲）→ error；
 * - 关系基调在敌/友之间无解释地来回翻转（A→B→A 三连）→ warning。
 */
export function checkRelationContradiction(input: ContinuityInput): ContinuityIssue[] {
	const issues: ContinuityIssue[] = [];
	const keyOfPair = (a: string, b: string) => [a, b].map((x) => x.trim().toLowerCase()).sort().join(SEP);
	const pairs = new Map<string, { a: string; b: string; rows: (ContinuityRelationRecord & { tone: RelationTone })[] }>();
	for (const relation of input.relations) {
		const key = keyOfPair(relation.a, relation.b);
		const entry = pairs.get(key) ?? { a: relation.a, b: relation.b, rows: [] };
		entry.rows.push({ ...relation, tone: relationTone(relation.label) });
		pairs.set(key, entry);
	}

	for (const [, pair] of pairs) {
		// 同章互斥
		const byChapter = new Map<number, Map<RelationTone, Set<string>>>();
		for (const row of pair.rows) {
			if (row.tone === "neutral") continue;
			const tones = byChapter.get(row.chapter) ?? new Map<RelationTone, Set<string>>();
			const labels = tones.get(row.tone) ?? new Set<string>();
			labels.add(row.label);
			tones.set(row.tone, labels);
			byChapter.set(row.chapter, tones);
		}
		for (const [chapter, tones] of byChapter) {
			const hostile = tones.get("hostile");
			const allies = [...(tones.get("friendly") ?? []), ...(tones.get("kin") ?? [])];
			if (hostile && allies.length > 0) {
				const hostileLabel = [...hostile][0]!;
				const allyLabel = allies[0]!;
				issues.push(toIssue({
					kind: "relation-contradiction",
					severity: "error",
					title: `${pair.a} 与 ${pair.b} 第 ${chapter} 章关系互斥：「${hostileLabel}」与「${allyLabel}」并存`,
					detail: `同一章里这对人物既被记成「${hostileLabel}」又被记成「${allyLabel}」，两种说法不能同时成立。`,
					entity: `${pair.a} / ${pair.b}`,
					chapter,
					priorQuote: pair.rows.find((row) => row.chapter === chapter && row.label === hostileLabel && row.quote)?.quote,
					currentQuote: pair.rows.find((row) => row.chapter === chapter && row.label === allyLabel && row.quote)?.quote,
					fingerprintParts: [keyOfPair(pair.a, pair.b), chapter, hostileLabel, allyLabel],
					explanation: {
						whatHappened: `第 ${chapter} 章的关系记录里，${pair.a} 与 ${pair.b} 同时挂着「${hostileLabel}」和「${allyLabel}」。`,
						whyItMatters: "人物关系是续写时最重要的约束之一；同章互斥说明至少一边记错了，继续下去恩怨线会写串。",
						suggestedAction: "核对这两条关系记录哪条是对的，改掉或作废另一边；若是有意的「表面为敌实为同盟」类布局，点豁免写明原因。",
					},
				}));
			}
		}

		// 敌/友三连翻转
		const toneTimeline = pair.rows
			.filter((row) => row.tone === "hostile" || row.tone === "friendly")
			.sort((a, b) => a.chapter - b.chapter);
		for (let index = 0; index + 2 < toneTimeline.length; index += 1) {
			const first = toneTimeline[index]!;
			const second = toneTimeline[index + 1]!;
			const third = toneTimeline[index + 2]!;
			if (first.tone !== second.tone && second.tone !== third.tone && first.tone === third.tone) {
				const label = first.tone === "hostile" ? "敌对 → 友好 → 敌对" : "友好 → 敌对 → 友好";
				issues.push(toIssue({
					kind: "relation-contradiction",
					severity: "warning",
					title: `${pair.a} 与 ${pair.b} 关系走了「${label}」`,
					detail: `这段关系到第 ${third.chapter} 章为止完成了「${label}」的三连翻转，请确认每次翻转都有足够铺垫。`,
					entity: `${pair.a} / ${pair.b}`,
					chapter: third.chapter,
					priorQuote: second.quote,
					currentQuote: third.quote,
					fingerprintParts: [keyOfPair(pair.a, pair.b), first.chapter, second.chapter, third.chapter, label],
					explanation: {
						whatHappened: `${pair.a} 与 ${pair.b} 的关系记录依次是「${first.label}」（第 ${first.chapter} 章）→「${second.label}」（第 ${second.chapter} 章）→「${third.label}」（第 ${third.chapter} 章）。`,
						whyItMatters: "敌友关系快速来回翻，没有铺垫读者会觉得儿戏；有铺垫则是好戏，这条只是提醒你复核。",
						suggestedAction: "确认每次翻转在正文里都有触发事件；若铺垫充分，点豁免写明原因即可。",
					},
				}));
				break; // 同一对只报一次，长线拉锯不刷屏。
			}
		}
	}
	return issues;
}

// ─── 7. knowledge-leak：知情边界泄密 ─────────────────────────────────────────

/**
 * 知情账本语义：knowledge 键的状态记录「X 在第 N 章知道了 Y」。
 * 泄密判定：在第 N 章之前，X 的事件材料 / 参演场景摘要里已经在使用 Y（字面命中）。
 * 证据是启发式的（字面命中无法区分「使用」与「旁人提及」），全部报 warning，由作者裁决。
 */
export function checkKnowledgeLeak(input: ContinuityInput): ContinuityIssue[] {
	const issues: ContinuityIssue[] = [];
	for (const record of input.stateRecords) {
		if (normalizeStateFieldKey(record.rawKey) !== "knowledge") continue;
		const secret = record.value.trim();
		if (secret.length < 2) continue;
		const entityKey = keyOf(input, record);
		const name = record.subject;

		const leakChapters = new Set<number>();
		const leakQuotes = new Map<number, ContinuityQuote>();
		for (const event of input.events) {
			if ((event.agentEntityId ?? event.agent).trim().toLowerCase() !== entityKey) continue;
			if (event.chapter >= record.chapter) continue;
			const text = `${event.predicate} ${event.object} ${event.evidence ?? ""}`;
			if (!text.includes(secret)) continue;
			leakChapters.add(event.chapter);
			const quote = evidenceQuote(event, [secret]);
			if (quote?.text.includes(secret) && !leakQuotes.has(event.chapter)) leakQuotes.set(event.chapter, quote);
		}
		for (const scene of input.scenes) {
			if (scene.chapter >= record.chapter) continue;
			const inScene = scene.characters.some((character) => character.trim().toLowerCase() === entityKey)
				|| scene.pov?.trim().toLowerCase() === entityKey;
			if (!inScene) continue;
			const text = `${scene.title} ${scene.summary ?? ""} ${scene.outcome ?? ""}`;
			if (!text.includes(secret)) continue;
			leakChapters.add(scene.chapter);
		}

		for (const chapter of [...leakChapters].sort((a, b) => a - b)) {
			issues.push(toIssue({
				kind: "knowledge-leak",
				severity: "warning",
				title: `${name} 第 ${record.chapter} 章才知道「${secret}」，第 ${chapter} 章疑似已在用`,
				detail: `知情账本记下${name}在第 ${record.chapter} 章才获知「${secret}」，但第 ${chapter} 章的材料里已经出现了这条信息。`,
				entity: name,
				chapter,
				currentQuote: leakQuotes.get(chapter),
			fingerprintParts: [entityKey, secret, record.chapter, chapter],
				explanation: {
					whatHappened: `按知情账本，${name} 到第 ${record.chapter} 章才知道「${secret}」；但第 ${chapter} 章的文字里他已经把这条信息用上了。`,
					whyItMatters: "人物说出自己还不该知道的秘密，是侦探读者最爱抓的穿帮；多半是获知章记晚了，或前文那段真的写漏了。",
					suggestedAction: `核对两边：若 ${name} 其实更早就知道（比如另有渠道），把知情账本的获知章改对；若前文确实写漏了，改掉那段台词/叙述；确认没问题可点豁免。`,
				},
			}));
		}
	}
	return issues;
}

// ─── 8/9/10. 伏笔三类 ─────────────────────────────────────────────────────────

const CLOSED_FORESHADOW_STATUSES = new Set(["resolved", "abandoned", "closed", "payoff", "recycled"]);

function isOpenForeshadow(status: string): boolean {
	const normalized = status.trim().toLowerCase();
	if (CLOSED_FORESHADOW_STATUSES.has(normalized)) return false;
	return true; // planted / progressed / 空 / 未认识的状态都按未回收对待：宁可是开放也不漏判。
}

/** 8. 超期沉睡伏笔：埋下后超过节奏阈值章数仍零提及。 */
export function checkForeshadowDormant(input: ContinuityInput): ContinuityIssue[] {
	if (input.completed) return []; // 完结书里由第 10 类统一升级为 error，不重复报。
	const issues: ContinuityIssue[] = [];
	for (const foreshadow of input.foreshadows) {
		if (!isOpenForeshadow(foreshadow.status)) continue;
		const planted = foreshadow.plantedChapter;
		if (!planted || planted < 1) continue;
		const lastTouched = foreshadow.lastTouchedChapter ?? 0;
		// 「零提及」：最后触碰不超过埋设章本身（埋下设那章不算提及）。
		if (lastTouched > planted) continue;
		const silent = input.currentChapter - planted;
		if (silent < input.dormantChaptersThreshold) continue;
		issues.push(toIssue({
			kind: "foreshadow-dormant",
			severity: "warning",
			title: `伏笔「${foreshadow.title}」埋于第 ${planted} 章，${silent} 章零提及`,
			detail: `这条伏笔自埋下后再也没有被推进或提及，已经沉睡 ${silent} 章（阈值 ${input.dormantChaptersThreshold} 章）。`,
			entity: foreshadow.title,
			chapter: planted,
			fingerprintParts: [foreshadow.id, "dormant"],
			explanation: {
				whatHappened: `伏笔「${foreshadow.title}」在第 ${planted} 章埋下，此后整整 ${silent} 章没有任何一次推进或提及。`,
				whyItMatters: "伏笔埋了不碰，读者对它的记忆会消散，回收时没有「原来如此」的快感，反而像临时补设定。",
				suggestedAction: "在接下来几章安排一次轻推进（一个眼神、一句旁证都算）；若已决定不要这条伏笔，把状态改为已废弃，别让它一直占着读者的注意力。",
			},
		}));
	}
	return issues;
}

/** 9. 临期/逾期未兑现伏笔：越过 expectedPayoffChapter 仍处于 planted/progressed。 */
export function checkForeshadowOverdue(input: ContinuityInput): ContinuityIssue[] {
	if (input.completed) return [];
	const issues: ContinuityIssue[] = [];
	for (const foreshadow of input.foreshadows) {
		if (!isOpenForeshadow(foreshadow.status)) continue;
		const expected = foreshadow.expectedPayoffChapter;
		if (!expected || expected < 1) continue;
		if (input.currentChapter <= expected) continue;
		const overdueBy = input.currentChapter - expected;
		issues.push(toIssue({
			kind: "foreshadow-overdue",
			severity: "warning",
			title: `伏笔「${foreshadow.title}」已过预定回收章 ${overdueBy} 章仍未兑现`,
			detail: `作者预定第 ${expected} 章回收这条伏笔，现已写到第 ${input.currentChapter} 章，它仍处于「${foreshadow.status}」状态。`,
			entity: foreshadow.title,
			chapter: expected,
			fingerprintParts: [foreshadow.id, "overdue"],
			explanation: {
				whatHappened: `伏笔「${foreshadow.title}」你自己定的回收点是第 ${expected} 章，现在已经超过 ${overdueBy} 章，它还没兑现。`,
				whyItMatters: "预定回收期是作者对读者的隐性承诺；拖得越久，回收时的冲击力越弱，读者越容易觉得「忘了圆」。",
				suggestedAction: "要么尽快安排回收，要么把预定回收章改到新的计划位置（改动本身会留下痕迹，别无声地拖）。若已有新的回收计划，点豁免写明。",
			},
		}));
	}
	return issues;
}

/** 10. 完结书硬校验：completed=true 时，所有未回收伏笔与未闭合核心悬念一律 error。 */
export function checkCompletedUnresolved(input: ContinuityInput): ContinuityIssue[] {
	if (!input.completed) return [];
	const issues: ContinuityIssue[] = [];
	for (const foreshadow of input.foreshadows) {
		if (!isOpenForeshadow(foreshadow.status)) continue;
		const core = foreshadow.core === true;
		const plantedText = foreshadow.plantedChapter ? `第 ${foreshadow.plantedChapter} 章埋下` : "已登记";
		issues.push(toIssue({
			kind: "completed-unresolved",
			severity: "error",
			title: core
				? `全书已完结，核心悬念「${foreshadow.title}」仍未闭合`
				: `全书已完结，伏笔「${foreshadow.title}」始终未回收`,
			detail: `本书已标记完结，但「${foreshadow.title}」（${plantedText}）仍处于「${foreshadow.status}」状态，读者等不到答案。`,
			entity: foreshadow.title,
			...(foreshadow.plantedChapter !== undefined ? { chapter: foreshadow.plantedChapter } : {}),
			fingerprintParts: [foreshadow.id, "completed"],
			explanation: {
				whatHappened: `全书已经标记完结，「${foreshadow.title}」却从${plantedText}起一直没有回收${core ? "，且它被标记为核心悬念" : ""}。`,
				whyItMatters: "连载中未回收只是风险，完结后就是硬伤：读者合上书的最后一刻仍在等一个永远不来的答案，这是烂尾评价的第一来源。",
				suggestedAction: "完结前必须处置每一条：要么在结尾章节回收，要么明确把状态改为已废弃（读者视角的「这条不写了」）；确有续作计划的，点豁免并写明（如「第二季揭晓」）。",
			},
		}));
	}
	return issues;
}

// ─── 11. synonym-slot-conflict：同义属性槽位值冲突 ────────────────────────────

/**
 * 两个输入面：
 * a) 设定条目 fields：同一实体的两个不同写法键归一到同一语义键，值却不同
 *    （「境界: 筑基」+「修为: 金丹」）→ 同级冲突亮明为 error；有更高档位来源时按裁决降级 warning；
 * b) 状态流水：同一实体同一章同语义键出现多个不同的值 → warning。
 */
export function checkSynonymSlotConflicts(input: ContinuityInput): ContinuityIssue[] {
	const issues: ContinuityIssue[] = [];

	// a) 条目 fields
	for (const entity of input.entityFields) {
		const slots = new Map<import("./state-fields.js").StateFieldKey, { key: string; value: string }[]>();
		for (const [rawKey, value] of Object.entries(entity.fields)) {
			const canonical = normalizeStateFieldKey(rawKey);
			if (!canonical) continue;
			const text = String(value ?? "").trim();
			if (!text) continue;
			const list = slots.get(canonical) ?? [];
			if (!list.some((item) => item.key === rawKey)) list.push({ key: rawKey, value: text });
			slots.set(canonical, list);
		}
		for (const [canonical, entries] of slots) {
			const distinctKeys = new Set(entries.map((entry) => entry.key));
			const distinctValues = [...new Set(entries.map((entry) => entry.value))];
			if (distinctValues.length < 2) continue;
			// 同义槽位冲突要求至少两个不同写法；同一个键内部的多值是普通编辑冲突，不归这里管。
			if (distinctKeys.size < 2) continue;
			const candidates: FieldValueCandidate[] = entries.map((entry) => ({
				value: entry.value,
				source: entity.fieldSources?.[entry.key] ?? "unknown",
				displayKey: entry.key,
			}));
			const verdict = adjudicateFieldConflicts(candidates);
			const pairs = entries.map((entry) => `${entry.key}: ${entry.value}`).join("；");
			const label = STATE_FIELD_LABEL[canonical];
			const unresolved = verdict?.kind !== "adjudicated";
			issues.push(toIssue({
				kind: "synonym-slot-conflict",
				severity: unresolved ? "error" : "warning",
				title: `${entity.entityName} 的${label}同义槽位冲突：${pairs}`,
				detail: `「${entries.map((entry) => entry.key).join("」和「")}」都归一到〈${label}〉，值却分别是 ${distinctValues.map((value) => `「${value}」`).join("、")}。${verdict?.reason ?? ""}`,
				entity: entity.entityName,
				entityId: entity.entityId,
				fingerprintParts: [entity.entityId, canonical, ...distinctValues],
				explanation: {
					whatHappened: `${entity.entityName} 的设定里，「${entries.map((entry) => `${entry.key} = ${entry.value}`).join("」，「")}」——这些字段是同义词，同一个属性被填了两个互相矛盾的值。`,
					whyItMatters: "AI 和作者自己会按不同写法读到不同答案，人物设定在书里忽此忽彼；同义字段必须裁决成一个。",
					suggestedAction: unresolved
						? "核对哪个值是本意：把错误的字段删掉或改成一致。软件不替你猜——同级来源的冲突必须作者亲自裁决。"
						: `软件已按来源档位以「${verdict.kind === "adjudicated" ? verdict.winner.value : ""}」为准参与检查，但矛盾字段仍在条目里，建议核对后删掉多余的写法。`,
				},
			}));
		}
	}

	// b) 状态流水同章同键多值
	const slots = new Map<string, ContinuityStateRecord[]>();
	for (const record of input.stateRecords) {
		const canonical = normalizeStateFieldKey(record.rawKey);
		if (!canonical) continue;
		const compound = `${keyOf(input, record)}${SEP}${canonical}${SEP}${record.chapter}`;
		slots.set(compound, [...(slots.get(compound) ?? []), record]);
	}
	for (const [compound, records] of slots) {
		const distinctValues = [...new Set(records.map((record) => record.value.trim()).filter(Boolean))];
		if (distinctValues.length < 2) continue;
		const [entityKey, canonical, chapterText] = compound.split(SEP);
		const name = displayName(input, entityKey);
		const label = STATE_FIELD_LABEL[canonical as keyof typeof STATE_FIELD_LABEL] ?? canonical;
		const chapter = Number(chapterText);
		const keysText = [...new Set(records.map((record) => record.rawKey))].join(" / ");
		issues.push(toIssue({
			kind: "synonym-slot-conflict",
			severity: "warning",
			title: `${name} 第 ${chapter} 章${label}同章多值：${distinctValues.join(" / ")}`,
			detail: `同一章里 ${name} 的${label}（写法：${keysText}）被记了 ${distinctValues.length} 个不同的值。`,
			entity: name,
			chapter,
			fingerprintParts: [entityKey, canonical, chapter, ...distinctValues],
			explanation: {
				whatHappened: `第 ${chapter} 章的记录里，${name} 的${label}同时出现 ${distinctValues.map((value) => `「${value}」`).join("和")}（字段写法：${keysText}）。`,
				whyItMatters: "同章多值多半是抽取重复或其中一条记错；如果不处置，续写会随机取到其中一边。",
				suggestedAction: "核对哪条记录是对的，作废另一边；若属于章内真实变化（如先重伤后痊愈），确保记录带前后交接，或点豁免说明。",
			},
		}));
	}
	return issues;
}

/** 全部 11 类检查器（编排器按序调用）。 */
export const CONTINUITY_CHECKERS = {
	checkDeadReturn,
	checkPrematureFamiliar,
	checkBilocation,
	checkRealmContinuity,
	checkItemOwnership,
	checkRelationContradiction,
	checkKnowledgeLeak,
	checkForeshadowDormant,
	checkForeshadowOverdue,
	checkCompletedUnresolved,
	checkSynonymSlotConflicts,
} as const;

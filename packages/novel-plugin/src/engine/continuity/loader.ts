/**
 * 从本仓库数据底座装配 ContinuityInput：叙事记忆事实/事件/场景 + 经纬条目 + 伏笔字段 + 书籍配置。
 *
 * 取舍：装配层做「诚实的映射」——底座里有的数据如实投影，没有的维度（如逐字出场名单）
 * 以空集合进入检查而不是瞎凑；缺数据时对应检查自然静默，绝不误报。
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { listChapterFiles } from "../writing-resource/chapter-layout.js";
import { DEATH_VALUE_WORDS, excerptSentence } from "./checks-shared.js";
import { normalizeStateFieldKey } from "./state-fields.js";
import { loadForeshadowDebtThresholds } from "../narrative-taxonomy/foreshadow-debts-load.js";
import { ORDINARY_MEMORY_SQL } from "../narrative-memory/event-scope.js";
import { queryNarrativeFacts } from "../narrative-memory/storage.js";
import type { NarrativeFact } from "../narrative-memory/types.js";
import { listScenes } from "../narrative-memory/scene-store.js";
import { parseForeshadowLedgerFields } from "../narrative-memory/foreshadow-ledger.js";
import type {
	ContinuityEntityFieldRecord,
	ContinuityEventRecord,
	ContinuityInput,
	ContinuityMentionRecord,
	ContinuityQuote,
	ContinuityRelationRecord,
	ContinuitySceneRecord,
	ContinuityStateRecord,
} from "./types.js";

interface JingweiEntryLike {
	readonly id: string;
	readonly category: string;
	readonly title: string;
	readonly status: string;
	readonly lifecycle: string;
	readonly fields: Record<string, unknown>;
}

interface JingweiRepositoryLike {
	listByBook(bookId: string): Promise<readonly JingweiEntryLike[]>;
}

function factToStateRecord(fact: NarrativeFact, quote: ContinuityQuote | undefined): ContinuityStateRecord | null {
	const chapter = fact.validFromChapter ?? fact.sourceChapter;
	if (!chapter || chapter < 1) return null;
	const source = fact.sourceType === "manual" ? "author"
		: fact.sourceType === "jingwei" ? "explicit-text"
			: fact.sourceType === "import" ? "explicit-text"
				: "ai-inferred";
	return {
		id: fact.id,
		subject: fact.subject,
		...(fact.subjectEntryId ? { subjectEntityId: fact.subjectEntryId } : {}),
		rawKey: fact.predicate,
		value: fact.object,
		chapter,
		source,
		...(quote ? { quote } : {}),
	};
}

async function loadQuoteSources(bookRoot: string | undefined, chapters: ReadonlySet<number>): Promise<Map<number, string>> {
	const result = new Map<number, string>();
	if (!bookRoot || chapters.size === 0) return result;
	const listed = (await listChapterFiles(bookRoot).catch(() => [])).filter((file) => chapters.has(file.number));
	const counts = new Map<number, number>();
	for (const file of listed) counts.set(file.number, (counts.get(file.number) ?? 0) + 1);
	const files = listed.filter((file) => counts.get(file.number) === 1);
	for (let offset = 0; offset < files.length; offset += 16) {
		await Promise.all(files.slice(offset, offset + 16).map(async (file) => {
			const text = await readFile(join(bookRoot, file.relativePath), "utf8").catch(() => undefined);
			if (text !== undefined) result.set(file.number, text);
		}));
	}
	return result;
}

function locateQuote(
	sources: ReadonlyMap<number, string>, chapter: number | undefined, evidence: string | null | undefined,
	anchors: readonly (string | RegExp)[], fallback: readonly (string | RegExp)[],
): ContinuityQuote | undefined {
	if (!chapter || chapter < 1) return undefined;
	const manuscript = sources.get(chapter);
	// 抽取器的 evidenceText 也可能是概述，正文对不上时不把它冒充为原句。
	if (manuscript === undefined) return undefined;
	const evidenceLine = evidence ? excerptSentence(evidence, anchors) : undefined;
	const text = (evidenceLine ? excerptSentence(manuscript, [evidenceLine]) : undefined)
		?? excerptSentence(manuscript, fallback);
	return text ? { chapter, text } : undefined;
}

/**
 * 装配连续性检查输入。
 * @param storage SQLite 存储。
 * @param jingweiRepo 经纬条目仓库（注入以避免本模块反向依赖具体实现）。
 * @param options.completed 全书是否完结（由路由层从书籍配置读入）。
 * @param options.currentChapter 当前最大章号；缺省时取数据里出现的最大章号。
 */
export async function loadContinuityInput(
	storage: StorageDatabase,
	jingweiRepo: JingweiRepositoryLike,
	options: {
		readonly bookId: string;
		readonly bookRoot?: string;
		readonly completed?: boolean;
		readonly currentChapter?: number;
		readonly limit?: number;
	},
): Promise<ContinuityInput> {
	const bookId = options.bookId;
	const facts = queryNarrativeFacts(storage, { bookId, limit: 0 });
	// 事件：直接读全表（applied + pending 都是正文证据）。
	const eventRows = storage.sqlite.prepare(`
		SELECT id, book_id, chapter_number, event_type, subject, predicate, object,
			evidence_text, confidence, source, status, risk_level,
			subject_entry_id, object_entry_id, caused_by_json, tier, story_decision,
			created_at, applied_at
		FROM narrative_event WHERE book_id = ? AND ${ORDINARY_MEMORY_SQL}
	`).all(bookId) as unknown as {
		id: string; chapter_number: number; event_type: string; subject: string; predicate: string; object: string;
		evidence_text: string | null; subject_entry_id: string | null; object_entry_id: string | null;
	}[];
	const quoteSources = await loadQuoteSources(options.bookRoot, new Set([
		...facts.map((fact) => fact.sourceChapter ?? fact.validFromChapter ?? 0),
		...eventRows.map((row) => row.chapter_number),
	]));
	const factQuotes = new Map<string, ContinuityQuote>();
	const stateRecords = facts.flatMap((fact) => {
		const value = normalizeStateFieldKey(fact.predicate) === "vitalStatus" && DEATH_VALUE_WORDS.test(fact.object)
			? DEATH_VALUE_WORDS : fact.object;
		const fallback = fact.category === "relationship"
			? [fact.subject, fact.object, fact.predicate] : [fact.subject, value];
		const quote = locateQuote(quoteSources, fact.sourceChapter ?? fact.validFromChapter, fact.evidenceText, [fact.subject], fallback);
		if (quote) factQuotes.set(fact.id, quote);
		const record = factToStateRecord(fact, quote);
		return record ? [record] : [];
	});
	const events: ContinuityEventRecord[] = eventRows.map((row) => ({
		quote: locateQuote(quoteSources, row.chapter_number, row.evidence_text, [row.subject], [row.subject, row.predicate, row.object]) ?? null,
		id: row.id,
		chapter: row.chapter_number,
		kind: row.event_type,
		agent: row.subject,
		...(row.subject_entry_id ? { agentEntityId: row.subject_entry_id } : {}),
		predicate: row.predicate,
		object: row.object,
		...(row.object_entry_id ? { objectEntityId: row.object_entry_id } : {}),
		...(row.evidence_text ? { evidence: row.evidence_text } : {}),
	}));

	// 场景：人物名单 + 地点 + pov 供提前熟识 / 泄密 / 分身判定。
	const sceneRecords: ContinuitySceneRecord[] = listScenes(storage, bookId).map((scene) => ({
		id: scene.id,
		chapter: scene.chapterNumber,
		ordinal: scene.ordinal,
		title: scene.title,
		characters: scene.characters,
		...(scene.locationEntityId ? { location: scene.locationEntityId } : {}),
		...(scene.povEntityId ? { pov: scene.povEntityId } : {}),
		summary: scene.summary,
		outcome: scene.outcome,
	}));

	// 出场名单：事件的 subject/object 与场景人物的最小合集（acting 证据只标事件 agent）。
	const mentions = new Map<string, ContinuityMentionRecord>();
	const pushMention = (mention: ContinuityMentionRecord) => {
		const key = `${(mention.entityId ?? mention.name).trim().toLowerCase()}${mention.chapter}${mention.acting === true}`;
		if (!mentions.has(key)) mentions.set(key, mention);
	};
	for (const event of events) {
		pushMention({
			chapter: event.chapter, name: event.agent,
			...(event.agentEntityId ? { entityId: event.agentEntityId } : {}),
			...(event.evidence ? { evidence: event.evidence } : {}), quote: event.quote ?? null, acting: true,
		});
		if (event.object) {
			pushMention({
				chapter: event.chapter, name: event.object,
				...(event.objectEntityId ? { entityId: event.objectEntityId } : {}),
			});
		}
	}

	// 经纬条目：fields 投影（同义槽位冲突）+ 伏笔投影 + 关系投影。
	const entries = await jingweiRepo.listByBook(bookId).catch(() => [] as readonly JingweiEntryLike[]);
	const entityFields: ContinuityEntityFieldRecord[] = [];
	const foreshadows: ContinuityInput["foreshadows"][number][] = [];
	const relations: ContinuityRelationRecord[] = [];
	for (const entry of entries) {
		if (entry.lifecycle !== "active") continue;
		const kind = entry.category === "characters" ? "character"
			: entry.category === "locations" ? "location" : "other";
		if (entry.category === "characters" || entry.category === "locations" || entry.category === "items") {
			const fields: Record<string, string> = {};
			for (const [key, value] of Object.entries(entry.fields ?? {})) {
				if (typeof value === "string" && value.trim()) fields[key] = value;
			}
			entityFields.push({
				entityId: entry.id,
				entityName: entry.title,
				entityKind: kind,
				fields,
			});
		}
		if (entry.category === "foreshadowing") {
			const ledger = parseForeshadowLedgerFields(entry.fields);
			const plantedRaw = typeof entry.fields.planted_chapter === "number" ? entry.fields.planted_chapter
				: typeof entry.fields.plantedChapter === "number" ? entry.fields.plantedChapter
					: undefined;
			const status = typeof entry.fields.status === "string" ? entry.fields.status : entry.status;
			const expected = ledger.targetRange?.to;
			const lastTouched = ledger.remindedChapters && ledger.remindedChapters.length > 0
				? Math.max(...ledger.remindedChapters)
				: undefined;
			const importance = typeof entry.fields.importance === "string" ? entry.fields.importance : "";
			foreshadows.push({
				id: entry.id,
				title: entry.title,
				status,
				...(plantedRaw ? { plantedChapter: plantedRaw } : {}),
				...(lastTouched ? { lastTouchedChapter: lastTouched } : {}),
				...(expected ? { expectedPayoffChapter: expected } : {}),
				core: /high|核心|主线/iu.test(importance) || ledger.importance === "high",
			});
		}
	}

	// 关系投影：category=relationship 的事实（subject 与 object 之间 predicate 的关系）。
	for (const fact of facts) {
		if (fact.category !== "relationship") continue;
		const chapter = fact.validFromChapter ?? fact.sourceChapter;
		if (!chapter || chapter < 1) continue;
		if (!fact.subject.trim() || !fact.object.trim()) continue;
		relations.push({
			id: fact.id,
			a: fact.subject,
			b: fact.object,
			label: fact.predicate,
			chapter,
			...(factQuotes.has(fact.id) ? { quote: factQuotes.get(fact.id)! } : {}),
		});
	}

	const currentChapter = options.currentChapter
		?? Math.max(
			0,
			...stateRecords.map((record) => record.chapter),
			...events.map((event) => event.chapter),
			...sceneRecords.map((scene) => scene.chapter),
		);

	const thresholds = options.bookRoot
		? await loadForeshadowDebtThresholds(bookId, options.bookRoot, storage, { currentChapter }).catch(() => undefined)
		: undefined;

	return {
		bookId,
		completed: options.completed === true,
		currentChapter,
		dormantChaptersThreshold: thresholds?.watchChapters ?? 15,
		stateRecords,
		events,
		scenes: sceneRecords,
		mentions: [...mentions.values()],
		foreshadows,
		relations,
		entityFields,
	};
}

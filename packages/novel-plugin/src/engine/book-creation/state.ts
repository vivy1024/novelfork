/**
 * bookCreationState：立书五步的上游改动标脏与确认清除。
 *
 * ── 解决什么问题 ──
 * 立书五步是链条：故事核 → 主角 → 关系网 → 卷纲 → 章纲。上游改了，下游就该跟着动——
 * 故事核从「复仇」改成「寻亲」，主角的伤口、卷纲的翻转、章纲的场景全都可能不再成立。
 * 但下游稿件是作者的手稿，软件绝不能自作主张调 AI 覆写。
 * 所以这里只做两件事：
 * 1. 上游实质修改时，把下游步骤标成 stale，附上差异摘要（谁改了、什么时候、改了什么）；
 * 2. 作者核对/调整完后，一键「标记已对齐」清除 stale。
 * 温和提醒，绝不越权。
 *
 * ── 存储 ──
 * 存进 book.json 的 `bookCreationState` 键，读写全部走 book-config-lock 的按书串行锁：
 * 零迁移、随书走、备份即带走。
 */

import { readBookConfigFile, updateBookConfig, withBookConfigLock } from "../book-config/book-config-lock.js";
import type { CapsuleStage } from "../storycraft-capsules/types.js";

/** 立书五步的步骤名（CapsuleStage 的子集）。 */
export type BookCreationStep = "story-core" | "protagonist" | "relationship-web" | "volume-beats" | "chapter-scenes";

/** 立书五步的顺序（依赖按此单向传递：只许上游影响下游）。 */
export const BOOK_CREATION_STEP_ORDER: readonly BookCreationStep[] = [
	"story-core",
	"protagonist",
	"relationship-web",
	"volume-beats",
	"chapter-scenes",
];

export const BOOK_CREATION_STEP_LABEL: Readonly<Record<BookCreationStep, string>> = {
	"story-core": "故事核与卖点",
	protagonist: "主角",
	"relationship-web": "人物关系网",
	"volume-beats": "卷纲节拍",
	"chapter-scenes": "章纲场景",
};

/** 依赖边：上游步骤 → 它直接影响的所有下游步骤。 */
const DOWNSTREAM: Readonly<Record<BookCreationStep, readonly BookCreationStep[]>> = {
	"story-core": ["protagonist", "relationship-web", "volume-beats", "chapter-scenes"],
	protagonist: ["relationship-web", "volume-beats", "chapter-scenes"],
	"relationship-web": ["volume-beats", "chapter-scenes"],
	"volume-beats": ["chapter-scenes"],
	"chapter-scenes": [],
};

export function downstreamStepsOf(step: BookCreationStep): readonly BookCreationStep[] {
	return DOWNSTREAM[step] ?? [];
}

export function isBookCreationStep(value: string): value is BookCreationStep {
	return (BOOK_CREATION_STEP_ORDER as readonly string[]).includes(value);
}

/** 单步状态。 */
export interface BookCreationStepState {
	/** empty 未写 / drafted 有草稿 / confirmed 作者已确认。 */
	readonly status: "empty" | "drafted" | "confirmed";
	/** 最近一次实质修改的毫秒时间戳。 */
	readonly updatedAt: number;
	/** 最近一次实质修改的作者向摘要（改了什么）。 */
	readonly changeNote?: string;
	/** stale 标记：上游实质修改后，本步需要作者重新核对。 */
	readonly stale?: {
		/** 触发标脏的上游步骤。 */
		readonly upstreamSteps: readonly BookCreationStep[];
		/** 最近一次标脏时间。 */
		readonly markedAt: number;
		/** 差异摘要（人话：哪步改了什么）。 */
		readonly summary: string;
	};
}

export interface BookCreationState {
	readonly version: 1;
	readonly steps: Readonly<Record<BookCreationStep, BookCreationStepState>>;
}

const EMPTY_STEP: BookCreationStepState = { status: "empty", updatedAt: 0 };

export function emptyBookCreationState(): BookCreationState {
	const steps = {} as Record<BookCreationStep, BookCreationStepState>;
	for (const step of BOOK_CREATION_STEP_ORDER) steps[step] = EMPTY_STEP;
	return { version: 1, steps };
}

function cleanStepState(raw: unknown): BookCreationStepState {
	if (!raw || typeof raw !== "object") return EMPTY_STEP;
	const record = raw as Record<string, unknown>;
	const status = record.status === "drafted" || record.status === "confirmed" ? record.status : "empty";
	const updatedAt = typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt) ? record.updatedAt : 0;
	const base: BookCreationStepState = {
		status,
		updatedAt,
		...(typeof record.changeNote === "string" && record.changeNote.trim() ? { changeNote: record.changeNote.trim() } : {}),
	};
	const staleRaw = record.stale;
	if (staleRaw && typeof staleRaw === "object") {
		const stale = staleRaw as Record<string, unknown>;
		const upstreamSteps = Array.isArray(stale.upstreamSteps)
			? stale.upstreamSteps.filter((step): step is BookCreationStep => typeof step === "string" && isBookCreationStep(step))
			: [];
		return {
			...base,
			stale: {
				upstreamSteps,
				markedAt: typeof stale.markedAt === "number" ? stale.markedAt : 0,
				summary: typeof stale.summary === "string" ? stale.summary : "",
			},
		};
	}
	return base;
}

/** 从 book.json 对象里解析状态（没有/损坏按全空）。 */
export function parseBookCreationState(bookConfig: Record<string, unknown> | null): BookCreationState {
	const empty = emptyBookCreationState();
	const raw = bookConfig?.bookCreationState;
	if (!raw || typeof raw !== "object") return empty;
	const rawSteps = (raw as Record<string, unknown>).steps;
	if (!rawSteps || typeof rawSteps !== "object") return empty;
	const steps = { ...empty.steps };
	for (const step of BOOK_CREATION_STEP_ORDER) {
		steps[step] = cleanStepState((rawSteps as Record<string, unknown>)[step]);
	}
	return { version: 1, steps };
}

/** 读当前状态（锁内）。 */
export async function readBookCreationState(bookRoot: string): Promise<BookCreationState> {
	return withBookConfigLock(bookRoot, async () => {
		const config = await readBookConfigFile(bookRoot);
		return parseBookCreationState(config);
	});
}

function serialize(state: BookCreationState): Record<string, unknown> {
	return JSON.parse(JSON.stringify(state)) as Record<string, unknown>;
}

/**
 * 记录某步的实质修改：更新本步元信息，并把全部下游标为 stale（附差异摘要）。
 * 下游已经 stale 的，把本次上游并入 upstreamSteps（去重），摘要以最新一次为准。
 *
 * 注意：只标脏 + 差异摘要，绝不触碰下游内容本身——下游是作者手稿。
 */
export async function recordBookCreationStepEdit(
	bookRoot: string,
	step: BookCreationStep,
	change: { readonly note?: string; readonly at?: number } = {},
): Promise<BookCreationState> {
	const at = change.at ?? Date.now();
	const note = change.note?.trim();
	return updateBookConfig(bookRoot, (current) => {
		const state = parseBookCreationState(current);
		const steps: Record<BookCreationStep, BookCreationStepState> = { ...state.steps };
		const own = steps[step];
		steps[step] = {
			status: own.status === "empty" ? "drafted" : own.status,
			updatedAt: at,
			...(note ? { changeNote: note } : own.changeNote ? { changeNote: own.changeNote } : {}),
			// 保存不等于核对完毕；只有显式确认或「标记已对齐」才清掉本步提醒。
			...(own.stale ? { stale: own.stale } : {}),
		};
		const stepLabel = BOOK_CREATION_STEP_LABEL[step];
		for (const downstream of downstreamStepsOf(step)) {
			const target = steps[downstream];
			// 空步骤不标脏：还没写就无所谓对齐。
			if (target.status === "empty") continue;
			const upstreamSteps = [...new Set([...(target.stale?.upstreamSteps ?? []), step])];
			steps[downstream] = {
				...target,
				stale: {
					upstreamSteps,
					markedAt: at,
					summary: `上游「${stepLabel}」有新改动${note ? `：${note}` : ""}，本步内容可能需要跟着核对。`,
				},
			};
		}
		const next = { ...(current ?? {}) };
		next.bookCreationState = serialize({ version: 1, steps });
		return next;
	}).then((config) => parseBookCreationState(config));
}

export interface SavedBookCreationEdit {
	readonly step: BookCreationStep;
	readonly note: string;
}

export type SavedBookCreationEditResult = { readonly ok: true } | {
	readonly ok: false;
	readonly explanation: string;
};

/** 内容已提交；辅助提醒更新失败不能改写原保存结果。一个保存请求内同一步只记录一次。 */
export async function recordSavedBookCreationEdits(
	bookId: string,
	resolveBookRoot: () => string | undefined,
	edits: readonly SavedBookCreationEdit[],
): Promise<SavedBookCreationEditResult | undefined> {
	if (edits.length === 0) return undefined;
	const changes = new Map(edits.map(({ step, note }) => [step, note]));
	try {
		const root = resolveBookRoot();
		if (!root?.trim()) throw new Error("缺少可信书根");
		for (const [step, note] of changes) await recordBookCreationStepEdit(root, step, { note });
		return { ok: true };
	} catch (error) {
		console.warn("[book-creation] 内容已保存，但更新五步提醒失败", { bookId, steps: [...changes.keys()], error });
		return {
			ok: false,
			explanation: "内容已保存，但立书五步的待核对提醒未能更新。后续稿件未被改动，请先检查本书 book.json 是否可读写，再到立书五步核对。",
		};
	}
}

/** 作者把某步内容定稿确认（顺带清掉本步 stale——他自己刚定的稿，不存在未对齐）。 */
export async function confirmBookCreationStep(
	bookRoot: string,
	step: BookCreationStep,
	at: number = Date.now(),
): Promise<BookCreationState> {
	return updateBookConfig(bookRoot, (current) => {
		const state = parseBookCreationState(current);
		const steps: Record<BookCreationStep, BookCreationStepState> = { ...state.steps };
		steps[step] = { status: "confirmed", updatedAt: at, ...(steps[step].changeNote ? { changeNote: steps[step].changeNote! } : {}) };
		const next = { ...(current ?? {}) };
		next.bookCreationState = serialize({ version: 1, steps });
		return next;
	}).then((config) => parseBookCreationState(config));
}

/** 一键「标记已对齐」：作者已核对本步与上游的一致性，清除 stale。 */
export async function markBookCreationAligned(
	bookRoot: string,
	step: BookCreationStep,
): Promise<BookCreationState> {
	return updateBookConfig(bookRoot, (current) => {
		const state = parseBookCreationState(current);
		const steps: Record<BookCreationStep, BookCreationStepState> = { ...state.steps };
		const target = steps[step];
		const cleaned: BookCreationStepState = {
			status: target.status,
			updatedAt: target.updatedAt,
			...(target.changeNote ? { changeNote: target.changeNote } : {}),
		};
		steps[step] = cleaned;
		const next = { ...(current ?? {}) };
		next.bookCreationState = serialize({ version: 1, steps });
		return next;
	}).then((config) => parseBookCreationState(config));
}

/** 对齐提醒单：全部 stale 步骤的温和提醒（界面/叙述者直接转述，不自动调 AI 覆写）。 */
export interface BookCreationReminder {
	readonly step: BookCreationStep;
	readonly stepLabel: string;
	readonly summary: string;
	readonly upstreamSteps: readonly BookCreationStep[];
	readonly markedAt: number;
}

export function bookCreationReminders(state: BookCreationState): readonly BookCreationReminder[] {
	const reminders: BookCreationReminder[] = [];
	for (const step of BOOK_CREATION_STEP_ORDER) {
		const stepState = state.steps[step];
		if (!stepState.stale) continue;
		reminders.push({
			step,
			stepLabel: BOOK_CREATION_STEP_LABEL[step],
			summary: stepState.stale.summary,
			upstreamSteps: stepState.stale.upstreamSteps,
			markedAt: stepState.stale.markedAt,
		});
	}
	return reminders;
}

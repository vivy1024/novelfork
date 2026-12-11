/**
 * 画布焦点轻量状态与 Prompt 扩展段（T2.4）。
 *
 * 独立 extensionId（"novelfork.workbench-focus"），随每趟 resolveContribution 注入，
 * 不污染小说核心提示缓存；作者暂停跟随或切换书籍时清空。
 */

export const WORKBENCH_FOCUS_EXTENSION_ID = "novelfork.workbench-focus";

export type WorkbenchFocusKind =
	| "zone"
	| "map"
	| "character"
	| "chapter-prep"
	| "chapter"
	| "selection"
	| "node";

export interface WorkbenchActiveFocusRecord {
	readonly zone: string;
	readonly zoneLabel: string;
	readonly kind: WorkbenchFocusKind;
	readonly label: string;
	readonly targetId?: string;
	readonly chapterNumber?: number;
	readonly selectedExcerpt?: string;
	readonly updatedAt?: string;
}

const KIND_LABELS: Readonly<Record<WorkbenchFocusKind, string>> = {
	zone: "工作区",
	map: "子地图",
	character: "人物卡",
	"chapter-prep": "章节筹备",
	chapter: "章节正文",
	selection: "正文选段",
	node: "设定节点",
};

const focusByBookId = new Map<string, WorkbenchActiveFocusRecord>();

export function setWorkbenchFocus(
	bookId: string,
	focus: WorkbenchActiveFocusRecord | null,
): WorkbenchActiveFocusRecord | null {
	const key = bookId.trim();
	if (!key) return null;
	if (!focus) {
		focusByBookId.delete(key);
		return null;
	}
	const normalized: WorkbenchActiveFocusRecord = {
		zone: focus.zone.trim(),
		zoneLabel: focus.zoneLabel.trim(),
		kind: focus.kind,
		label: focus.label.trim(),
		...(focus.targetId?.trim() ? { targetId: focus.targetId.trim() } : {}),
		...(typeof focus.chapterNumber === "number" && Number.isFinite(focus.chapterNumber)
			? { chapterNumber: Math.trunc(focus.chapterNumber) }
			: {}),
		...(focus.selectedExcerpt?.trim()
			? { selectedExcerpt: focus.selectedExcerpt.trim().slice(0, 300) }
			: {}),
		updatedAt: focus.updatedAt?.trim() || new Date().toISOString(),
	};
	focusByBookId.set(key, normalized);
	return normalized;
}

export function getWorkbenchFocus(bookId: string | undefined): WorkbenchActiveFocusRecord | null {
	if (!bookId?.trim()) return null;
	return focusByBookId.get(bookId.trim()) ?? null;
}

export function clearWorkbenchFocus(bookId?: string): void {
	if (!bookId) {
		focusByBookId.clear();
		return;
	}
	focusByBookId.delete(bookId.trim());
}

export function workbenchFocusExtension(
	bookId: string | undefined,
): { readonly id: string; readonly content: string } | null {
	const focus = getWorkbenchFocus(bookId);
	if (!focus) return null;

	const header =
		focus.label && focus.label !== focus.zoneLabel
			? `${focus.zoneLabel} · ${focus.label}`
			: focus.zoneLabel || focus.label;
	const lines: string[] = [
		"【当前画布焦点】",
		`作者当前停留在：${header}（${KIND_LABELS[focus.kind] ?? focus.kind}）`,
	];
	if (focus.targetId) {
		lines.push(`目标标识：${focus.targetId}`);
	}
	if (typeof focus.chapterNumber === "number") {
		lines.push(`相关章节：第 ${focus.chapterNumber} 章`);
	}
	if (focus.selectedExcerpt) {
		lines.push(`当前选中正文摘录：「${focus.selectedExcerpt}」`);
	}
	lines.push("若作者使用“这里/刚才/这张图/这个人/这段”等指代词，优先指向此焦点，无需反复追问。");

	return {
		id: WORKBENCH_FOCUS_EXTENSION_ID,
		content: lines.join("\n"),
	};
}

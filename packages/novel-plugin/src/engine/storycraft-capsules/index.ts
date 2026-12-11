export * from "./types.js";
export * from "./heuristics.js";
export * from "./book-steps.js";
export * from "./quiet-chapter.js";

import { BOOK_STEP_CAPSULES } from "./book-steps.js";
import { OUTLINE_HEURISTIC_CAPSULES } from "./heuristics.js";
import { QUIET_CHAPTER_CAPSULE } from "./quiet-chapter.js";
import type { CraftCapsule } from "./types.js";

/**
 * 全量胶囊库：14 条跨题材大纲铁律 + 立书五步胶囊 + quiet-chapter 反套路保护。
 * 手写 checked-in，运行时绝不重新蒸馏；加载是常数时间、零 AI。
 */
export const ALL_CRAFT_CAPSULES: readonly CraftCapsule[] = [
	...OUTLINE_HEURISTIC_CAPSULES,
	...BOOK_STEP_CAPSULES,
	QUIET_CHAPTER_CAPSULE,
];

/** 胶囊库统计（健康检查与界面展示用）。 */
export function capsuleStats(): { total: number; byStage: Readonly<Record<string, number>> } {
	const byStage: Record<string, number> = {};
	for (const capsule of ALL_CRAFT_CAPSULES) {
		byStage[capsule.stage] = (byStage[capsule.stage] ?? 0) + 1;
	}
	return { total: ALL_CRAFT_CAPSULES.length, byStage };
}

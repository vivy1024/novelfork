/**
 * 连续性检查编排器：跑全部 11 类检查器，按指纹套用豁免，汇总排序。
 * 纯内存操作（除豁免列表由调用方传入），毫秒级。
 */
import { CONTINUITY_CHECKERS } from "./checks.js";
import type { ContinuityExemptionRecord, ContinuityInput, ContinuityIssue, ContinuityIssueKind, ContinuityReport } from "./types.js";

const SEVERITY_RANK: Readonly<Record<string, number>> = { error: 0, warning: 1, info: 2 };

function sortIssues(issues: readonly ContinuityIssue[]): readonly ContinuityIssue[] {
	return [...issues].sort((a, b) =>
		(SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9)
		|| (a.chapter ?? 0) - (b.chapter ?? 0)
		|| a.fingerprint.localeCompare(b.fingerprint),
	);
}

/**
 * 跑全部 11 类检查并套用豁免。
 * - 命中豁免的检出进 `exempted`（已豁免列表可据此取消豁免）；
 * - 同一指纹重复检出时去重（同一成因只报一次）。
 */
export function runContinuityChecks(
	input: ContinuityInput,
	exemptions: readonly ContinuityExemptionRecord[] = [],
): ContinuityReport {
	const exemptedFingerprints = new Set(exemptions.map((record) => record.fingerprint));
	const all: ContinuityIssue[] = [];
	for (const checker of Object.values(CONTINUITY_CHECKERS)) {
		all.push(...checker(input));
	}

	const seen = new Set<string>();
	const issues: ContinuityIssue[] = [];
	const exempted: ContinuityIssue[] = [];
	for (const issue of all) {
		if (seen.has(issue.fingerprint)) continue;
		seen.add(issue.fingerprint);
		if (exemptedFingerprints.has(issue.fingerprint)) exempted.push(issue);
		else issues.push(issue);
	}

	const stats = {} as Record<ContinuityIssueKind, number>;
	for (const issue of issues) {
		stats[issue.kind] = (stats[issue.kind] ?? 0) + 1;
	}
	const errors = issues.filter((issue) => issue.severity === "error").length;
	const warnings = issues.filter((issue) => issue.severity === "warning").length;
	const parts: string[] = [];
	if (errors > 0) parts.push(`${errors} 条硬冲突`);
	if (warnings > 0) parts.push(`${warnings} 条需要人工核对`);
	if (exempted.length > 0) parts.push(`${exempted.length} 条已豁免`);
	const summary = issues.length === 0 && exempted.length === 0
		? "11 类连续性检查全部通过，未发现冲突。"
		: `连续性检查检出 ${parts.join("、") || "0 条"}。`;

	return {
		bookId: input.bookId,
		checkedAt: Date.now(),
		issues: sortIssues(issues),
		exempted: sortIssues(exempted),
		summary,
		stats,
	};
}

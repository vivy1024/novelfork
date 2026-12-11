/**
 * 单条知情豁免的持久化：`<bookRoot>/story/continuity-exemptions.json`。
 *
 * 设计取舍：
 * - 零迁移轻量方案：不动 SQLite 表结构，与 world-map 同目录同法（原子写 + 坏文件不炸库）；
 * - 按稳定 fingerprint 单条豁免，豁免必须带原因——「这条为什么是假阳性」本身就是
 *   半年后的自己最需要的信息（「假死伏笔，第 80 章揭晓」）；
 * - 保留「已豁免列表」可取消：list 全量返回，remove 按 fingerprint 精确删除；
 * - 书籍目录读写与 book-config / world-map 共用同一把按书串行锁（book-config-lock 的
 *   lockBookConfig），避免多写入方交错；
 * - 与叙事记忆既有 narrative_consistency_ignore（场景级检测的忽略）并存：
 *   那套管章级 detectors，这套管全书级 11 类检查，两边都在路由层聚合暴露。
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { writeFileAtomic } from "../writing-resource/atomic-write.js";
import { withBookConfigLock } from "../book-config/book-config-lock.js";
import type { ContinuityExemptionRecord, ContinuityIssueKind } from "./types.js";

export const CONTINUITY_EXEMPTIONS_RELATIVE_PATH = join("story", "continuity-exemptions.json");

interface ExemptionFileShape {
	readonly version?: number;
	readonly exemptions?: unknown;
}

function cleanKind(value: unknown): ContinuityIssueKind | null {
	return typeof value === "string" && value.trim() ? (value.trim() as ContinuityIssueKind) : null;
}

function cleanRecord(raw: unknown): ContinuityExemptionRecord | null {
	if (!raw || typeof raw !== "object") return null;
	const record = raw as Record<string, unknown>;
	const fingerprint = typeof record.fingerprint === "string" ? record.fingerprint.trim() : "";
	const kind = cleanKind(record.kind);
	const reason = typeof record.reason === "string" ? record.reason.trim() : "";
	if (!fingerprint || !kind || !reason) return null;
	return {
		fingerprint,
		kind,
		reason,
		createdAt: typeof record.createdAt === "number" && Number.isFinite(record.createdAt) ? record.createdAt : 0,
		...(typeof record.titleSnapshot === "string" && record.titleSnapshot.trim()
			? { titleSnapshot: record.titleSnapshot.trim() }
			: {}),
	};
}

async function readAll(bookRoot: string): Promise<readonly ContinuityExemptionRecord[]> {
	const path = join(bookRoot, CONTINUITY_EXEMPTIONS_RELATIVE_PATH);
	const raw = await readFile(path, "utf8").catch(() => null);
	if (!raw) return [];
	let parsed: ExemptionFileShape;
	try {
		parsed = JSON.parse(raw) as ExemptionFileShape;
	} catch {
		return [];
	}
	if (!Array.isArray(parsed.exemptions)) return [];
	return parsed.exemptions.map(cleanRecord).filter((record): record is ContinuityExemptionRecord => record !== null);
}

async function writeAll(bookRoot: string, exemptions: readonly ContinuityExemptionRecord[]): Promise<void> {
	const path = join(bookRoot, CONTINUITY_EXEMPTIONS_RELATIVE_PATH);
	await writeFileAtomic(path, `${JSON.stringify({ version: 1, exemptions }, null, 2)}\n`);
}

/** 读取全部豁免。文件不存在 / 损坏按空列表处理（豁免是便利不是权威，丢了重加即可）。 */
export async function listContinuityExemptions(bookRoot: string): Promise<readonly ContinuityExemptionRecord[]> {
	return withBookConfigLock(bookRoot, () => readAll(bookRoot));
}

/**
 * 新增一条豁免（同指纹幂等更新原因）。reason 必填——没有理由的豁免等于关灯。
 */
export async function addContinuityExemption(
	bookRoot: string,
	input: {
		readonly fingerprint: string;
		readonly kind: ContinuityIssueKind;
		readonly reason: string;
		readonly titleSnapshot?: string;
	},
	now: number = Date.now(),
): Promise<ContinuityExemptionRecord> {
	const fingerprint = input.fingerprint.trim();
	const reason = input.reason.trim();
	if (!fingerprint) throw new Error("豁免缺少告警指纹 fingerprint。");
	if (!reason) throw new Error("豁免必须写明原因（如「假死伏笔，第 80 章揭晓」）——没有理由的豁免等于把告警灯关掉。");
	const record: ContinuityExemptionRecord = {
		fingerprint,
		kind: input.kind,
		reason,
		createdAt: now,
		...(input.titleSnapshot?.trim() ? { titleSnapshot: input.titleSnapshot.trim() } : {}),
	};
	await withBookConfigLock(bookRoot, async () => {
		const existing = await readAll(bookRoot);
		const rest = existing.filter((item) => item.fingerprint !== fingerprint);
		await writeAll(bookRoot, [...rest, record]);
	});
	return record;
}

/** 取消一条豁免。返回是否真的删掉了（指纹不存在时为 false）。 */
export async function removeContinuityExemption(bookRoot: string, fingerprint: string): Promise<boolean> {
	const key = fingerprint.trim();
	if (!key) return false;
	return withBookConfigLock(bookRoot, async () => {
		const existing = await readAll(bookRoot);
		const rest = existing.filter((item) => item.fingerprint !== key);
		if (rest.length === existing.length) return false;
		await writeAll(bookRoot, rest);
		return true;
	});
}

/**
 * 旧版写作层文件（story/current_focus.md、story/book_rules.md）向经纬的迁移，
 * 从浏览路径挪到启动时整批执行。
 *
 * 历史上 ensureLayerAuthorityMigrated 在每次读取写作层（GET /writing-layers 等）之前惰性跑一次：
 * 第一次读就给书根写迁移记账文件（story/.layer-authority-migration.json），可能给经纬写条目——
 * 浏览产生隐式写。现在读取路径只读迁移记账；迁移本体改在这里按绑定逐书执行一次。
 *
 * 幂等：迁移按文件内容 revision 记账，跑过的书只读文件不重写。
 * 兜底：启动后新建/外挂的书若带着旧文件，写管线（write-preflight / pipeline-write-service）
 * 与「从文件导入设定」POST 里的显式迁移仍会兜住，不需要读路径再写。
 */
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { logger } from "@vivy1024/narrafork-runtime-bridge";

import { ensureLayerAuthorityMigrated } from "../../../novel-plugin/src/engine/writing-layers/layer-authority";
import { type BookRuntimeBindingRecord, resolveTrustedBookRoot } from "./book-binding";

export interface LayerAuthorityMigrationReconciliation {
	/** 这次跑了迁移的书数（含「文件不存在、记为空」的记账）。 */
	readonly migrated: number;
	/** 书根解析不出或迁移失败而跳过的书数。 */
	readonly skipped: number;
}

/**
 * 启动时对每本绑定的书跑一次写作层迁移。单本失败只告警并跳过，
 * 不影响其余书与启动本身；下次启动或首次写作会再试。
 */
export async function reconcileLayerAuthorityMigration(
	bindings: readonly BookRuntimeBindingRecord[],
	booksRoot: string,
	storage: StorageDatabase,
): Promise<LayerAuthorityMigrationReconciliation> {
	let migrated = 0;
	let skipped = 0;
	for (const binding of bindings) {
		// 与读写书时同一可信判定：受控根下的书，或带外部标记的作者目录。
		const root = await resolveTrustedBookRoot(binding, booksRoot, true);
		if (!root) {
			skipped += 1;
			continue;
		}
		try {
			await ensureLayerAuthorityMigrated({ storage, bookId: binding.bookId, bookRoot: root });
			migrated += 1;
		} catch (error) {
			skipped += 1;
			logger.warn("Writing-layer authority migration failed for a book", {
				bookId: binding.bookId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	if (migrated > 0) {
		logger.info("Reconciled writing-layer authority migrations", { migrated, skipped });
	}
	return { migrated, skipped };
}

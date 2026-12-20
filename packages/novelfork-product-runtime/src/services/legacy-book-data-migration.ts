/**
 * 书目录里的旧数据一次性迁移：产品启动时对所有绑定的书跑一遍，新建 / 导入 / 外挂绑定时对这一本再跑一遍。
 *
 * - book.json 旧伏笔阈值 `foreshadowDebtThresholds`（按章）折进 `pacingOverrides`（按字）；
 *   规则见 novel-plugin pacing-profile/legacy-foreshadow-migration.ts。
 * - 旧文风指纹 `story/style_profile.json` 升级为 `story/style_preset.json`（已有预设不动，旧文件保留）。
 * - 旧写作层 `story/current_focus.md`、`story/book_rules.md` 迁进经纬（按文件 revision 记账）；
 *   规则见 novel-plugin writing-layers/layer-authority.ts。
 *
 * 迁移后所有读写路径只认新字段 / 新文件 / 经纬，不再按请求迁移。幂等：没有旧数据的书不写盘。
 * 单项失败只告警，不影响启动或建书，下次启动再试。
 */
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { logger } from "@vivy1024/narrafork-runtime-bridge";

import { updateBookConfig } from "../../../novel-plugin/src/engine/book-config/book-config-lock";
import { foldLegacyForeshadowThresholdsIntoPacing } from "../../../novel-plugin/src/engine/pacing-profile/legacy-foreshadow-migration";
import { runLayerAuthorityMigration } from "../../../novel-plugin/src/engine/writing-layers/layer-authority";
import { migrateLegacyStyleProfile } from "../../../novel-plugin/src/engine/writing-layers/style-preset-store";
import { type BookRuntimeBindingRecord, resolveTrustedBookRoot } from "./book-binding";

export interface LegacyBookDataMigrationResult {
	readonly foreshadowThresholds: boolean;
	readonly styleProfile: boolean;
}

/**
 * 对一本书跑全部旧数据迁移；返回这次实际改写了哪些书目录文件。单项失败只告警。
 * 给了 storage 时同时把旧写作层迁进经纬（需要 bookId）。
 */
export async function migrateLegacyBookData(
	bookRoot: string,
	bookId?: string,
	storage?: StorageDatabase,
): Promise<LegacyBookDataMigrationResult> {
	let foreshadowThresholds = false;
	let styleProfile = false;
	try {
		const written = await updateBookConfig(bookRoot, (current) =>
			current ? foldLegacyForeshadowThresholdsIntoPacing(current) : null,
		);
		foreshadowThresholds = written !== null;
	} catch (error) {
		logger.warn("Legacy foreshadow threshold migration failed for a book", { bookId, error: String(error) });
	}
	try {
		styleProfile = (await migrateLegacyStyleProfile(bookRoot)) === "migrated";
	} catch (error) {
		logger.warn("Legacy style profile migration failed for a book", { bookId, error: String(error) });
	}
	if (storage && bookId) {
		try {
			const { complete } = await runLayerAuthorityMigration({ storage, bookId, bookRoot });
			if (!complete) logger.warn("Writing-layer authority migration incomplete for a book", { bookId });
		} catch (error) {
			logger.warn("Writing-layer authority migration failed for a book", { bookId, error: String(error) });
		}
	}
	return { foreshadowThresholds, styleProfile };
}

export interface LegacyBookDataReconciliation {
	/** 这次至少改写了一项书目录文件的书数。 */
	readonly migrated: number;
	/** 书根解析不出而跳过的书数。 */
	readonly skipped: number;
}

export async function reconcileLegacyBookData(
	bindings: readonly BookRuntimeBindingRecord[],
	booksRoot: string,
	storage?: StorageDatabase,
): Promise<LegacyBookDataReconciliation> {
	let migrated = 0;
	let skipped = 0;
	for (const binding of bindings) {
		// 与读写书时同一可信判定：受控根下的书，或带外部标记的作者目录。
		const root = await resolveTrustedBookRoot(binding, booksRoot, true);
		if (!root) {
			skipped += 1;
			continue;
		}
		const result = await migrateLegacyBookData(root, binding.bookId, storage);
		if (result.foreshadowThresholds || result.styleProfile) migrated += 1;
	}
	if (migrated > 0) logger.info("Migrated legacy book data", { migrated, skipped });
	return { migrated, skipped };
}

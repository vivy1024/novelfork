/**
 * 服务端按书加载伏笔债务阈值：读 book.json + 写作法锚点（经 loadPacingProfile），
 * 取值优先级与节奏档案一致（作者覆写 > 写作法锚点 > 规则默认）。
 *
 * 单独成文件：foreshadow-debts.ts 是前端也引用的纯函数模块，不能静态引入读文件的 resolve.ts。
 */
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { readBookConfigFile } from "../book-config/book-config-lock.js";
import { loadPacingProfile } from "../pacing-profile/resolve.js";
import {
  foreshadowDebtThresholdsForBook,
  foreshadowDebtThresholdsFromProfile,
  sanitizeLegacyForeshadowThresholds,
  type ForeshadowDebtThresholds,
} from "./foreshadow-debts.js";

export interface LoadForeshadowDebtThresholdsOptions {
  /** 调用方已读好的 book.json（省一次读盘）；缺省时从 bookRoot 读。 */
  readonly bookConfig?: object | null;
  readonly currentChapter?: number;
}

/**
 * 本书伏笔债务阈值（含写作法锚点层）。旧字段 foreshadowDebtThresholds 不合法时整组忽略；
 * 读档案失败时退回同步口径（只看 book.json），再失败按规则默认，不阻断调用方。
 */
export async function loadForeshadowDebtThresholds(
  bookId: string,
  bookRoot: string,
  storage?: StorageDatabase,
  options: LoadForeshadowDebtThresholdsOptions = {},
): Promise<ForeshadowDebtThresholds> {
  let bookConfig: object | null = options.bookConfig ?? null;
  try {
    if (options.bookConfig === undefined) bookConfig = await readBookConfigFile(bookRoot);
    const profile = await loadPacingProfile({
      bookId,
      bookRoot,
      bookConfig: sanitizeLegacyForeshadowThresholds(bookConfig),
      ...(storage ? { storage } : {}),
      ...(options.currentChapter !== undefined ? { currentChapter: options.currentChapter } : {}),
    });
    return foreshadowDebtThresholdsFromProfile(profile);
  } catch {
    return foreshadowDebtThresholdsForBook(bookConfig);
  }
}

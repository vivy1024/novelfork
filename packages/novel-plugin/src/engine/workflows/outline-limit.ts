/**
 * 大纲候选单次最多推演的章数：按本书节奏档案 outlineBatchMaxChapters（作者覆写 > 写作法锚点 > 规则默认）。
 * 服务端驱动（server-driver）与叙述者工具（workflow-run-tools 的 readOutlineMaxChapters）同口径。
 */
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { pacingChapters } from "../pacing-profile/profile.js";
import { loadPacingProfile } from "../pacing-profile/resolve.js";

/** 读不到书目录或档案时返回 undefined，由 submitWorkflowStepOutput 回落到规则默认。 */
export async function loadOutlineMaxChapters(input: {
  readonly bookId: string;
  readonly resolveBookRoot: (bookId: string) => string;
  readonly storage?: StorageDatabase;
}): Promise<number | undefined> {
  try {
    const profile = await loadPacingProfile({
      bookId: input.bookId,
      bookRoot: input.resolveBookRoot(input.bookId),
      ...(input.storage ? { storage: input.storage } : {}),
    });
    const value = pacingChapters(profile, "outlineBatchMaxChapters");
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

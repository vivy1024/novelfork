import { createHash } from "node:crypto";
import { lstat, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { z } from "zod";

import { getMediaAssetRecord, MEDIA_ASSETS_BLOBS_REL, MEDIA_ASSETS_INDEX_REL, MEDIA_ASSETS_ROOT_REL } from "../media-assets/store.js";
import { canIllustrateLocation } from "./rehearsal-contract.js";
import type { WorldLocationNode } from "./types.js";
import { readChapterFileSummaries } from "../narrative-memory/settlement-freshness.js";
import { readSettlementVersions } from "../narrative-memory/settlement-idempotency.js";
import { writeFileAtomic } from "../writing-resource/atomic-write.js";
import { CHAPTER_INDEX_FILE, CHAPTERS_DIRECTORY, listChapterFiles } from "../writing-resource/chapter-layout.js";
import { WORLD_MAP_RELATIVE_PATH, WorldMapError } from "./store.js";
import { WORLD_BELIEF_PREDICATE } from "./world-beliefs.js";

/** 仅此类错误可直接向玩家展示。其他错误（包括地图解析错误）可能带有路径或作者信息。 */
export class RehearsalError extends WorldMapError {
  constructor(what: string, why: string, next: string, code: WorldMapError["code"] = "WORLD_MAP_INVALID_INPUT") {
    super(`${what}${next}`, code, { what, why, next });
  }
}

export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** 仅取截止章以内的版本。未结算、尚未登记及连续改写的旧章也要能使试演失效。 */
export async function manuscriptRevision(storage: StorageDatabase, bookId: string, bookRoot: string, cutoff: number) {
  const files = (await listChapterFiles(bookRoot)).filter((file) => file.number <= cutoff);
  const summaries = await readChapterFileSummaries(bookRoot, files);
  const chapters = files.map((file) => {
    const summary = summaries.get(file.relativePath);
    if (!summary) throw new RehearsalError("未能核对原稿。", "无法确认选择是否仍然有效。", "请检查章节后重新进入试演。");
    return [file.number, summary.settlementFingerprint];
  });
  const ledger = [...readSettlementVersions(storage, bookId).values()]
    .filter((row) => row.chapterNumber <= cutoff).sort((a, b) => a.chapterNumber - b.chapterNumber);
  // 手工认知事件是追加账，修正和撤回也生成新事件。只指纹化修订，不提前读取客观说法或证据。
  const { sqlite } = storage;
  const beliefs = sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'narrative_event'").get()
    ? sqlite.prepare(`SELECT id, created_at FROM narrative_event
        WHERE book_id = ? AND chapter_number BETWEEN 1 AND ? AND predicate = ? AND status = 'applied'
        ORDER BY chapter_number, created_at, rowid`).all(bookId, cutoff, WORLD_BELIEF_PREDICATE)
    : [];
  return digest([chapters, ledger, beliefs]);
}

export const fingerprint = z.string().regex(/^[a-f0-9]{64}$/u);
export const MAX_STEPS = 512;
const trail = z.array(z.object({
  id: fingerprint,
  result: z.enum(["arrived", "blocked", "observed"]),
}).strict()).max(MAX_STEPS);
const branchSchema = z.object({
  schemaVersion: z.literal(1),
  baseRevision: fingerprint,
  version: z.number().int().nonnegative(),
  choices: trail,
  saved: trail.nullable(),
}).strict();
export type RehearsalBranch = z.infer<typeof branchSchema>;

export function invalidBranch(): never {
  throw new RehearsalError("无法安全读取本次试演。", "分支记录异常，不能据此续演。", "请检查分支或切换另一分支。", "WORLD_MAP_CORRUPTED");
}

async function inspect(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** 不根据地点名猜图。素材丢失、换版、索引损坏或指向别书时，继续纯文字试演。 */
export async function readRehearsalImage(bookRoot: string, bookId: string, location: WorldLocationNode | undefined,
  characterId: string, chapterNumber: number) {
  const grants = location?.rehearsalImages?.filter((g) => g.characterId === characterId && g.chapterNumber === chapterNumber);
  if (!location || grants?.length !== 1) return;
  const { assetId, revision } = grants[0];
  try {
    for (const path of [MEDIA_ASSETS_ROOT_REL, MEDIA_ASSETS_INDEX_REL, MEDIA_ASSETS_BLOBS_REL]) {
      const entry = await inspect(join(bookRoot, path));
      if (!entry || entry.isSymbolicLink() || (path === MEDIA_ASSETS_INDEX_REL && entry.nlink !== 1)) return;
    }
    const asset = await getMediaAssetRecord(bookRoot, assetId);
    if (!asset?.fileName || asset.revision !== revision || !canIllustrateLocation(asset, bookId, location.id)) return;
    const file = await inspect(join(bookRoot, MEDIA_ASSETS_BLOBS_REL, asset.fileName));
    if (!file?.isFile() || file.nlink !== 1 || file.size !== asset.byteSize) return;
    return { assetId, revision };
  } catch {
    return;
  }
}

/** 根目录由宿主绑定，根下的书籍文件不能再借联接或符号链接转向别书。 */
export async function verifyRehearsalSources(bookRoot: string) {
  for (const relative of ["book.json", "story", WORLD_MAP_RELATIVE_PATH, CHAPTERS_DIRECTORY, join(CHAPTERS_DIRECTORY, CHAPTER_INDEX_FILE)]) {
    const entry = await inspect(join(bookRoot, relative));
    if (entry?.isSymbolicLink()) {
      throw new RehearsalError("无法核对本书的原稿。", "试演不能读取链接指向的内容。", "请检查本书文件后重试。");
    }
  }
}

/** 与正史及其历史快照隔离。目录固定、文件名只用服务端摘要，拒绝链接或异常文件。 */
async function branchFile(bookRoot: string, key: string, writing: boolean) {
  const directory = join(bookRoot, ".world-rehearsal");
  if (!fingerprint.safeParse(key).success) invalidBranch();
  if (writing && !(await inspect(directory))) await mkdir(directory);
  const parent = await inspect(directory);
  if (parent && (!parent.isDirectory() || parent.isSymbolicLink())) invalidBranch();
  const path = join(directory, `${key}.json`);
  const file = await inspect(path);
  if (file && (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1 || file.size > 128 * 1024)) invalidBranch();
  return { path, exists: Boolean(file) };
}

export async function readRehearsalBranch(bookRoot: string, key: string): Promise<RehearsalBranch | undefined> {
  const { path, exists } = await branchFile(bookRoot, key, false);
  if (!exists) return undefined;
  const raw = await readFile(path, "utf8");
  try {
    return branchSchema.parse(JSON.parse(raw));
  } catch {
    invalidBranch();
  }
}

export async function writeRehearsalBranch(bookRoot: string, key: string, branch: RehearsalBranch) {
  const { path } = await branchFile(bookRoot, key, true);
  await writeFileAtomic(path, `${JSON.stringify(branchSchema.parse(branch))}\n`);
}

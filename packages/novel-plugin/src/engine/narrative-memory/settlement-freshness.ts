/**
 * 章节结算新鲜度（T4.2 正文接纳）。
 *
 * 任何入口都可能在章节对账前改写正文。按磁盘文件计算 chapterContentFingerprint，
 * 与台账记录的结算指纹比较，不依赖索引中的旧指纹，也不作为保存时的原文哈希。
 *
 * 状态是现算的派生视图，不落盘：过期的章，其事实、事件与经纬章摘要都视为可能过期，
 * 直到重新结算。
 */

import type { LengthCountingMode, StorageDatabase } from "@vivy1024/novelfork-core";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { chapterTitleFromContent, chapterWordCount, isDiskRegistrationOnly, listChapterFiles, readChapterIndex, type ChapterFileEntry } from "../writing-resource/chapter-layout.js";
import { chapterContentFingerprint, readSettlementVersions } from "./settlement-idempotency.js";

export type ChapterSettlementFreshnessStatus = "fresh" | "stale" | "unsettled" | "uncommitted" | "unknown";

export interface ChapterSettlementFreshness {
  readonly chapterNumber: number;
  readonly title: string;
  readonly status: ChapterSettlementFreshnessStatus;
  readonly settledAt?: string;
  /** 章节索引最后一次记录的修改时间。 */
  readonly updatedAt?: string;
}

export interface BookSettlementFreshness {
  readonly chapters: readonly ChapterSettlementFreshness[];
  readonly staleChapters: readonly number[];
  /** 台账尚在，但正文或索引缺失；与已证实改稿的 stale 分开显示，召回时同样不能采信。 */
  readonly unverifiableChapters?: readonly number[];
  readonly unsettledChapters: readonly number[];
  /** 正文在磁盘上但未正式入库，包括目录扫描补登记的草稿。 */
  readonly uncommittedChapters: readonly number[];
}

// ─── 按文件的指纹缓存 ──────────────────────────────────────────────────────
//
// 每写一章都要判断全书已结算章是否过期；逐章重读正文会让开销随书长线性增长（1000 章就是每章读 1000 个文件）。
// 指纹只取决于文件内容，所以按文件的「身份戳」缓存：大小、修改时间、状态变更时间、文件号全都没变才复用。
// - 修改时间与状态变更时间都取纳秒（Windows NTFS 精度 100ns，ext4/APFS 为纳秒），不取整，同一秒内的两次写入也分得开；
// - 回退工具若把修改时间改回旧值，状态变更时间（ctime）仍会前进，照样判为变化；
// - 换文件（原子写入 rename、回退重建）文件号一般会变，也判为变化。
// 剩余风险：在同一 100ns 时间片内写入等长的不同内容且 ctime 也落在同一时间片——正常编辑不会发生。
// 新鲜度检查兜底重读最近 RECENT_ALWAYS_REREAD 个章号；写章摘要按戳复用，单章写前校验始终重读目标章。
// 缓存放在进程内，按书分区，最多保留 MAX_CACHED_BOOKS 本书（LRU），单本书最多 MAX_CACHED_FILES 个文件。

const RECENT_ALWAYS_REREAD = 3;
const MAX_CACHED_BOOKS = 8;
const MAX_CACHED_FILES = 20_000;

interface FileStamp {
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly ino: bigint;
}

interface ChapterFileSummary {
  readonly title: string;
  readonly wordCount: number;
  readonly countingMode: LengthCountingMode;
  readonly modifiedAt: string;
  /** 换行与首尾空白归一化后的结算指纹，不可当作保存时的正文版本。 */
  readonly settlementFingerprint: string;
}

type FileCache = Map<string, { stamp: FileStamp; summary: ChapterFileSummary }>;
const fingerprintCache = new Map<string, FileCache>();

function bookCache(bookRoot: string): FileCache {
  let cache = fingerprintCache.get(bookRoot);
  if (cache) {
    fingerprintCache.delete(bookRoot);
  } else {
    cache = new Map();
  }
  fingerprintCache.set(bookRoot, cache);
  while (fingerprintCache.size > MAX_CACHED_BOOKS) fingerprintCache.delete(fingerprintCache.keys().next().value!);
  return cache;
}

function sameStamp(left: FileStamp, right: FileStamp): boolean {
  return left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs && left.ino === right.ino;
}

/** 测试用：清空进程内指纹缓存。 */
export function clearSettlementFreshnessCache(): void {
  fingerprintCache.clear();
}

async function readFileSummary(
  cache: FileCache, path: string, file: ChapterFileEntry, mode: LengthCountingMode | undefined, forceRead: boolean,
): Promise<ChapterFileSummary | null> {
  const info = await stat(path, { bigint: true }).catch(() => null);
  if (!info?.isFile()) {
    cache.delete(path);
    return null;
  }
  const cached = cache.get(path);
  // 新鲜度视图只消费指纹，不因计数口径不同驱逐写章摘要。
  const countingMode = mode ?? cached?.summary.countingMode ?? "zh_chars";
  if (!forceRead && cached && cached.summary.countingMode === countingMode && sameStamp(cached.stamp, info)) {
    return cached.summary;
  }

  const content = await readFile(path, "utf8").catch(() => null);
  if (content === null) {
    cache.delete(path);
    return null;
  }
  const summary = {
    title: chapterTitleFromContent(file, content),
    wordCount: chapterWordCount(content, countingMode),
    countingMode,
    modifiedAt: info.mtime.toISOString(),
    settlementFingerprint: chapterContentFingerprint(content),
  };
  // 读的过程中文件又被改了：这次结果按读到的内容算，但不缓存，下次重新读。
  const after = await stat(path, { bigint: true }).catch(() => null);
  cache.delete(path);
  if (after && sameStamp(info, after)) {
    const { size, mtimeNs, ctimeNs, ino } = info;
    if (cache.size >= MAX_CACHED_FILES) cache.delete(cache.keys().next().value!);
    cache.set(path, { stamp: { size, mtimeNs, ctimeNs, ino }, summary });
  }
  return summary;
}

/** 按相对路径保留同号文件各自的摘要；冷启动限制并发，避免打开上千个文件句柄。 */
export async function readChapterFileSummaries(
  bookRoot: string, files: readonly ChapterFileEntry[],
  options: { countingMode?: LengthCountingMode; forceReadNumbers?: ReadonlySet<number> } = {},
): Promise<ReadonlyMap<string, ChapterFileSummary>> {
  const cache = bookCache(bookRoot);
  const summaries = new Map<string, ChapterFileSummary>();
  const pending = files.values();
  async function worker() {
    for (const file of pending) {
      const summary = await readFileSummary(cache, join(bookRoot, file.relativePath), file,
        options.countingMode, options.forceReadNumbers?.has(file.number) ?? false);
      if (summary) summaries.set(file.relativePath, summary);
    }
  }
  await Promise.all(Array.from({ length: Math.min(files.length, 32) }, worker));
  return summaries;
}

export async function readBookSettlementFreshness(
  storage: StorageDatabase,
  bookId: string,
  bookRoot: string,
): Promise<BookSettlementFreshness> {
  const [index, files] = await Promise.all([readChapterIndex(bookRoot, { readOnly: true }), listChapterFiles(bookRoot)]);
  const settledByChapter = readSettlementVersions(storage, bookId);

  // 回退可能改名、移动文件，索引里的 contentHash/fileName 未必已同步；同号多份时取排序后的第一份。
  const diskFileByNumber = new Map<number, ChapterFileEntry>();
  for (const file of files) {
    if (!diskFileByNumber.has(file.number)) diskFileByNumber.set(file.number, file);
  }
  const indexedNumbers = new Set(index.map((entry) => entry.number));
  const sorted = [...index].sort((a, b) => a.number - b.number);
  const recentNumbers = new Set(sorted.slice(-RECENT_ALWAYS_REREAD).map((entry) => entry.number));
  const settledFiles = [...diskFileByNumber.values()].filter((file) => indexedNumbers.has(file.number) && settledByChapter.has(file.number));
  const summaries = await readChapterFileSummaries(bookRoot, settledFiles, { forceReadNumbers: recentNumbers });

  const indexedChapters = sorted.map((entry): ChapterSettlementFreshness => {
    const settled = settledByChapter.get(entry.number);
    const base = {
      chapterNumber: entry.number,
      title: entry.title,
      ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
    };
    // 目录扫描也会生成索引记录，不能仅凭索引存在就判定已入库。
    if (!settled) return { ...base, status: isDiskRegistrationOnly(entry) ? "uncommitted" : "unsettled" };
    const file = diskFileByNumber.get(entry.number);
    const summary = file && summaries.get(file.relativePath);
    // 正文读不到（缺失或损坏）：如实标「未知」，不冒充新鲜或过期。
    if (!summary) return { ...base, status: "unknown", settledAt: settled.settledAt };
    return {
      ...base,
      status: summary.settlementFingerprint === settled.contentFingerprint ? "fresh" : "stale",
      settledAt: settled.settledAt,
    };
  });

  // 磁盘已由原生 Write 写出但尚未 chapter.commit 登记进 index.json 的章节：如实标为 uncommitted（未入库）。
  const uncommittedEntries: ChapterSettlementFreshness[] = [];
  for (const [chapterNumber, file] of diskFileByNumber) {
    if (indexedNumbers.has(chapterNumber)) continue;
    uncommittedEntries.push({
      chapterNumber,
      title: file.title || `第${chapterNumber}章`,
      status: "uncommitted",
    });
  }

  const chapters = [...indexedChapters, ...uncommittedEntries].sort((a, b) => a.chapterNumber - b.chapterNumber);

  const unverifiableChapters = [
    ...indexedChapters.filter((chapter) => chapter.status === "unknown").map((chapter) => chapter.chapterNumber),
    ...[...settledByChapter.keys()].filter((number) => !indexedNumbers.has(number)),
  ];
  return {
    chapters,
    ...(unverifiableChapters.length ? { unverifiableChapters } : {}),
    staleChapters: chapters.filter((chapter) => chapter.status === "stale").map((chapter) => chapter.chapterNumber),
    unsettledChapters: chapters.filter((chapter) => chapter.status === "unsettled").map((chapter) => chapter.chapterNumber),
    uncommittedChapters: chapters.filter((chapter) => chapter.status === "uncommitted").map((chapter) => chapter.chapterNumber),
  };
}

/** 写作与地图共享证据边界。没有台账的手工记录不因本章尚未结算而失效。 */
export async function readInvalidSettlementChapters(
  storage: StorageDatabase, bookId: string, bookRoot: string,
): Promise<readonly number[]> {
  const result = await readBookSettlementFreshness(storage, bookId, bookRoot);
  return [...result.staleChapters, ...(result.unverifiableChapters ?? [])].sort((a, b) => a - b);
}

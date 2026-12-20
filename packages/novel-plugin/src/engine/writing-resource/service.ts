import { randomUUID } from "node:crypto";

import type { LengthCountingMode, StorageDatabase } from "@vivy1024/novelfork-core";
import { createWritingResourceFileStore, type WritingResourceFileStore } from "./file-store.js";
import { applyChapterContentChange } from "./chapter-change-effects.js";
import { withChapterIndexLock } from "./chapter-index-lock.js";
import { ChapterStoreError, volumeDirectoryName, type ChapterVolumeDirectoryResolver } from "./chapter-layout.js";
import { reconcileChapterFiles, type ReconciledChapterFile } from "./chapter-reconcile.js";
import { createWritingResourceRepository, type WritingResourceRepository } from "./repository.js";
import type {
  CreateWritingResourceInput,
  ListWritingResourcesFilter,
  UpdateWritingResourceInput,
  WritingResource,
  WritingResourceStatus,
} from "./types.js";
import { persistNarrativeEvents } from "../narrative-memory/events.js";
import { applyNarrativeEvents, type ApplyNarrativeEventsResult } from "../narrative-memory/reducer.js";
import { NarrativeEventSchema } from "../narrative-memory/types.js";

export type WritingResourceService = {
  readonly list: (bookId: string, filter?: ListWritingResourcesFilter) => Promise<WritingResource[]>;
  readonly getById: (bookId: string, id: string) => Promise<WritingResource | null>;
  readonly create: (bookId: string, input: CreateServiceInput) => Promise<WritingResource>;
  readonly update: (bookId: string, id: string, input: UpdateWritingResourceInput) => Promise<WritingResource>;
  readonly softDelete: (bookId: string, id: string) => Promise<WritingResource>;
  readonly getHistory: (bookId: string, id: string) => Promise<WritingResource[]>;
  readonly findAcceptedChapter: (bookId: string, chapterNumber: number) => Promise<WritingResource | null>;
  /** 章节文件对账：补做绕过产品层的写入（通用写工具、Runtime 编辑器、外部编辑器）漏掉的附带动作。 */
  readonly reconcileChapters: (bookId: string) => Promise<ReconciledChapterFile[]>;
};

export type CreateServiceInput = Omit<CreateWritingResourceInput, "id" | "bookId" | "createdAt" | "updatedAt"> & {
  readonly id?: string;
  readonly createdAt?: number;
  readonly updatedAt?: number;
};

/**
 * Hybrid resource service used by the Runtime domain adapter.
 *
 * - Existing writing_resource rows remain readable and writable in place.
 * - Books that already use v3 chapter files continue to use those files.
 * - Lists merge both stores without migrating, resetting, or fabricating data.
 * - 候选稿/草稿状态机已下线，因此没有 transition 流程：章节要么直接写入，要么不写。
 */
export function createWritingResourceService(input: {
  readonly storage: StorageDatabase;
  readonly now?: () => number;
  readonly resolveBookDir?: (bookId: string) => string;
  readonly resolveChapterVolumeDirectory?: ChapterVolumeDirectoryResolver;
  readonly repository?: WritingResourceRepository;
  /** 书籍计数方式；缺省按中文字符计。 */
  readonly countingMode?: LengthCountingMode;
}): WritingResourceService {
  const now = input.now ?? (() => Date.now());
  const repository = input.repository ?? createWritingResourceRepository(input.storage);
  const fileStore = input.resolveBookDir
    ? createWritingResourceFileStore(input.resolveBookDir, {
        resolveChapterVolumeDirectory: input.resolveChapterVolumeDirectory,
        countingMode: input.countingMode,
      })
    : undefined;

  async function recordAcceptedChapterDelta(
    bookId: string,
    previous: WritingResource | null,
    current: WritingResource,
  ): Promise<void> {
    if (current.type !== "chapter" || current.status !== "accepted" || !current.chapterNumber) return;
    await applyChapterContentChange(input.storage, bookId, {
      chapterNumber: current.chapterNumber,
      previousWordCount: previous?.wordCount ?? 0,
      wordCount: current.wordCount,
      content: current.content,
      changedAt: new Date(current.updatedAt).toISOString(),
    });
  }

  async function reconcileChapters(bookId: string): Promise<ReconciledChapterFile[]> {
    if (!input.resolveBookDir) return [];
    const changes = await reconcileChapterFiles({
      bookId,
      bookRoot: input.resolveBookDir(bookId),
      countingMode: input.countingMode ?? "zh_chars",
      resolveVolumeDirectory: input.resolveChapterVolumeDirectory ?? (() => volumeDirectoryName(1)),
    });
    for (const change of changes) await applyChapterContentChange(input.storage, bookId, change);
    return changes;
  }

  // 读取遗留行和首次物化不能跨过回收事务，否则排队期间已退役的快照仍会被写回。
  function locked<T>(bookId: string, task: () => Promise<T>): Promise<T> {
    return input.resolveBookDir ? withChapterIndexLock(input.resolveBookDir(bookId), task) : task();
  }

  async function filterRecycled(bookId: string, rows: WritingResource[]): Promise<WritingResource[]> {
    if (!input.resolveBookDir || !rows.some(isLiveChapter)) return rows;
    // 旧版本只移动文件，升级后先读回收记录排除，不能在列表读取时回填数据库。
    const { listTrashedChapters } = await import("../chapter-trash/trash-store.js");
    const numbers = new Set((await listTrashedChapters(input.resolveBookDir(bookId))).map((entry) => entry.chapterNumber));
    return rows.filter((row) => !isLiveChapter(row) || !numbers.has(row.chapterNumber));
  }

  async function activeById(bookId: string, id: string): Promise<WritingResource | null> {
    const row = repository.getById(bookId, id);
    if (!row || row.deletedAt !== null) return null;
    return (await filterRecycled(bookId, [row]))[0] ?? null;
  }

  function list(bookId: string, filter: ListWritingResourcesFilter = {}): Promise<WritingResource[]> {
    return locked(bookId, async () => {
      const databaseResources = await filterRecycled(bookId, repository.list(bookId, filter));
      if (!fileStore) return mergeResources(databaseResources, [], filter);
      // 先读磁盘，避免为每个旧副本重新扫描整书；只有尚未物化的章号才走首次写入。
      const fileResources = await fileStore.list(bookId, filter).catch(rethrowChapterStoreError<WritingResource[]>(() => []));
      const onDisk = new Set(fileResources.map((row) => row.chapterNumber));
      const pending = new Map<number, WritingResource>();
      for (const row of databaseResources) {
        if (!isLiveChapter(row) || onDisk.has(row.chapterNumber)) continue;
        const prior = pending.get(row.chapterNumber);
        if (!prior || prior.version < row.version) pending.set(row.chapterNumber, row);
      }
      for (const row of pending.values()) fileResources.push(await materializeAcceptedChapter(bookId, row));
      return mergeResources(databaseResources.filter((row) => !isLiveChapter(row)), fileResources, filter);
    });
  }

  async function materializeAcceptedChapter(
    bookId: string,
    resource: WritingResource,
  ): Promise<WritingResource> {
    if (!fileStore || resource.type !== "chapter" || resource.status !== "accepted" || !resource.chapterNumber) {
      return resource;
    }
    const existing = await fileStore.findAcceptedChapter(bookId, resource.chapterNumber).catch(rethrowChapterStoreError(() => null));
    if (existing) return existing;
    return fileStore.create(bookId, {
      ...resource,
      id: `chapter:${resource.chapterNumber}`,
      chapterNumber: resource.chapterNumber,
      status: "accepted",
      type: "chapter",
    });
  }

  function getById(bookId: string, id: string): Promise<WritingResource | null> {
    return locked(bookId, async () => {
      const databaseResource = await activeById(bookId, id);
      if (databaseResource) return materializeAcceptedChapter(bookId, databaseResource);
      return fileStore ? fileStore.getById(bookId, id) : null;
    });
  }

  function findAcceptedChapter(bookId: string, chapterNumber: number): Promise<WritingResource | null> {
    return locked(bookId, async () => {
      const fileResource = fileStore
        ? await fileStore.findAcceptedChapter(bookId, chapterNumber).catch(rethrowChapterStoreError(() => null))
        : null;
      if (fileResource) return fileResource;
      const row = repository.findAcceptedChapter(bookId, chapterNumber);
      if (!row || !(await filterRecycled(bookId, [row])).length) return null;
      return materializeAcceptedChapter(bookId, row);
    });
  }

  return {
    list,
    getById,
    findAcceptedChapter,
    reconcileChapters,

    async create(bookId, resource) {
      const chapterNumber = resource.chapterNumber ?? await nextChapterNumber(list, bookId);
      // 正式章节文件是唯一权威源；SQLite writing_resource 只保留草稿/历史资源。
      const useDatabase = !fileStore
        || resource.type !== "chapter"
        || resource.status !== "accepted";
      const timestamp = resource.updatedAt ?? now();
      const requestedId = resource.id?.trim();
      const id = useDatabase
        ? requestedId && !repository.hasId(requestedId) ? requestedId : `wr-${randomUUID()}`
        : requestedId || `chapter:${chapterNumber}`;
      const prepared: CreateWritingResourceInput = {
        ...resource,
        id,
        bookId,
        chapterNumber,
        createdAt: resource.createdAt ?? timestamp,
        updatedAt: timestamp,
        acceptedAt: resource.acceptedAt ?? (resource.status === "accepted" ? timestamp : null),
      };
      const previous = prepared.type === "chapter" && prepared.status === "accepted" && prepared.chapterNumber
        ? await findAcceptedChapter(bookId, prepared.chapterNumber)
        : null;
      const created = useDatabase
        ? repository.create(prepared)
        : await fileStore!.create(bookId, prepared);
      await recordAcceptedChapterDelta(bookId, previous, created);
      return created;
    },

    update: (bookId, id, patch) => locked(bookId, async () => {
      const databaseResource = await activeById(bookId, id);
      if (databaseResource?.type === "chapter" && databaseResource.status === "accepted" && fileStore) {
        const formal = await materializeAcceptedChapter(bookId, databaseResource);
        const updated = await fileStore.update(bookId, formal.id, { ...patch, updatedAt: patch.updatedAt ?? now() });
        if (updated) {
          await recordAcceptedChapterDelta(bookId, formal, updated);
          return updated;
        }
        throw new Error(`Formal chapter file not found: ${formal.id}`);
      }
      if (databaseResource) {
        const updated = repository.update(bookId, id, { ...patch, updatedAt: patch.updatedAt ?? now() });
        if (!updated) throw new Error(`Writing resource not found: ${id}`);
        await recordAcceptedChapterDelta(bookId, databaseResource, updated);
        return updated;
      }
      if (fileStore) {
        const previous = await fileStore.getById(bookId, id);
        const updated = await fileStore.update(bookId, id, { ...patch, updatedAt: patch.updatedAt ?? now() });
        if (updated) {
          await recordAcceptedChapterDelta(bookId, previous, updated);
          return updated;
        }
      }
      throw new Error(`Writing resource not found: ${id}`);
    }),

    softDelete: (bookId, id) => locked(bookId, async () => {
      if (await activeById(bookId, id)) {
        const deleted = repository.softDelete(bookId, id, now());
        if (deleted) return deleted;
      } else if (fileStore) {
        const deleted = await fileStore.softDelete(bookId, id);
        if (deleted) return deleted;
      }
      throw new Error(`Writing resource not found: ${id}`);
    }),

    async getHistory(bookId, id) {
      if (repository.getById(bookId, id)) return repository.getHistory(bookId, id);
      return fileStore ? fileStore.getHistory(bookId, id) : [];
    },
  };
}

function isLiveChapter(row: WritingResource): row is WritingResource & { chapterNumber: number } {
  return row.type === "chapter" && row.status === "accepted" && row.deletedAt === null && row.chapterNumber !== null && row.chapterNumber > 0;
}

/** 其它读错误维持原来的兜底；章节索引不可读 / 损坏的错误原样抛出，由 HTTP 层带 explanation 返回。 */
function rethrowChapterStoreError<T>(fallback: () => T): (error: unknown) => T {
  return (error) => {
    if (error instanceof ChapterStoreError) throw error;
    return fallback();
  };
}

async function nextChapterNumber(
  list: (bookId: string, filter?: ListWritingResourcesFilter) => Promise<WritingResource[]>,
  bookId: string,
): Promise<number> {
  const existing = await list(bookId, { type: "chapter" });
  return existing.reduce((max, entry) => Math.max(max, entry.chapterNumber ?? 0), 0) + 1;
}

function mergeResources(
  databaseResources: readonly WritingResource[],
  fileResources: readonly WritingResource[],
  filter: ListWritingResourcesFilter,
): WritingResource[] {
  const merged = new Map<string, WritingResource>();
  for (const resource of [...databaseResources, ...fileResources]) {
    const key = resource.status === "accepted" && resource.type === "chapter" && resource.deletedAt === null && resource.chapterNumber
      ? `accepted-chapter:${resource.chapterNumber}`
      : `resource:${resource.id}`;
    const existing = merged.get(key);
    if (!existing || resource.updatedAt > existing.updatedAt) merged.set(key, resource);
  }
  return Array.from(merged.values())
    .filter((resource) => filter.includeDeleted || resource.deletedAt === null)
    .filter((resource) => !filter.type || resource.type === filter.type)
    .filter((resource) => !filter.status || resource.status === filter.status)
    .filter((resource) => typeof filter.chapterNumber !== "number" || resource.chapterNumber === filter.chapterNumber)
    .sort((left, right) => (left.chapterNumber ?? 999999) - (right.chapterNumber ?? 999999) || right.updatedAt - left.updatedAt);
}

export async function applyNarrativeEventsForChapterResult(
  storage: StorageDatabase,
  bookId: string,
  metadata: Record<string, unknown> | undefined,
): Promise<ApplyNarrativeEventsResult | undefined> {
  const rawEvents = metadata?.narrativeEvents;
  if (!Array.isArray(rawEvents)) return undefined;
  const parsed = NarrativeEventSchema.array().safeParse(rawEvents);
  if (!parsed.success || parsed.data.length === 0) return undefined;
  // Event persistence is the durable boundary. Never reduce an event that was
  // not written successfully: doing so leaves facts without an auditable event
  // and makes a later retry impossible to reason about.
  const persisted = persistNarrativeEvents(storage, parsed.data);
  return applyNarrativeEvents(storage, bookId, persisted);
}

/**
 * A3 统一搜索服务端请求、可信绑定过滤与分组归一化纯逻辑
 */
import { ApiRequestError, fetchJson } from "@/hooks/use-api";
import type {
  AuthorizedJsonFetcher,
  BookSearchItem,
  BookSearchItemKind,
  BookSearchResponse,
  RuntimeKnowledgeSearchItem,
  RuntimeSearchSectionPage,
  RuntimeSearchSectionsResponse,
  RuntimeSessionSearchItem,
  SearchBookSummary,
  SearchResultGroupKey,
  SearchResultScopeKind,
  TrustedBookNarrator,
  UnifiedSearchResultItem,
} from "./types";

export const DEFAULT_BOOK_SEARCH_LIMIT = 30;
export const DEFAULT_RUNTIME_SEARCH_LIMIT = 15;

const VALID_BOOK_ITEM_KINDS = new Set<BookSearchItemKind>([
  "chapter",
  "entry",
  "memory",
  "map",
  "media",
]);

const ENTRY_CATEGORY_LABELS: Readonly<Record<string, string>> = {
  character: "角色",
  characters: "角色",
  location: "地点",
  locations: "地点",
  place: "地点",
  world: "世界设定",
  lore: "设定",
  setting: "设定",
  settings: "设定",
  outline: "大纲",
  "volume-outline": "卷纲",
  foreshadowing: "伏笔",
  foreshadow: "伏笔",
  "chapter-summaries": "章摘要",
  "chapter-summary": "章摘要",
  faction: "势力",
  factions: "势力",
  organization: "势力",
  item: "器物",
  items: "器物",
  power: "体系",
  magic: "体系",
  relationship: "关系",
  relationships: "关系",
  timeline: "时间线",
  rule: "规则",
  rules: "规则",
};

const UNAVAILABLE_SOURCE_LABELS: Readonly<Record<string, string>> = {
  chapter: "章节与正文",
  chapters: "章节与正文",
  entry: "角色与设定",
  entries: "角色与设定",
  jingwei: "角色与设定",
  lore: "角色与设定",
  memory: "有效记忆",
  "narrative-memory": "有效记忆",
  map: "世界地图",
  "world-map": "世界地图",
  media: "媒体资产",
  "media-assets": "媒体资产",
  sessions: "本书对话记录",
  narrators: "本书会话绑定",
  knowledge: "全局知识库",
  book: "作品检索",
};

export interface GroupMeta {
  key: SearchResultGroupKey;
  label: string;
  defaultScopeKind: SearchResultScopeKind;
  scopeDescription: string;
}

export const SEARCH_GROUP_ORDER: readonly GroupMeta[] = [
  {
    key: "chapter",
    label: "章节与正文",
    defaultScopeKind: "current-book",
    scopeDescription: "章号、标题与原文片段",
  },
  {
    key: "entry",
    label: "角色与设定",
    defaultScopeKind: "current-book",
    scopeDescription: "角色别名、地点、设定、大纲与伏笔",
  },
  {
    key: "memory",
    label: "有效记忆",
    defaultScopeKind: "current-book",
    scopeDescription: "已生效的章后事实与事件流",
  },
  {
    key: "map",
    label: "世界地图",
    defaultScopeKind: "current-book",
    scopeDescription: "地图地点、区域与图层标记",
  },
  {
    key: "media",
    label: "媒体资产",
    defaultScopeKind: "current-book",
    scopeDescription: "封面、立绘与参考图资产",
  },
  {
    key: "sessions",
    label: "本书对话记录",
    defaultScopeKind: "book-session",
    scopeDescription: "仅限本书已绑定叙述者会话",
  },
  {
    key: "knowledge",
    label: "全局知识库",
    defaultScopeKind: "global-knowledge",
    scopeDescription: "Runtime 跨作品共享知识库（独立范围）",
  },
];

export function formatEntryCategoryLabel(category?: string): string | null {
  if (!category) return null;
  const trimmed = category.trim();
  if (!trimmed) return null;
  const mapped = ENTRY_CATEGORY_LABELS[trimmed.toLowerCase()];
  return mapped ?? trimmed;
}

export function formatUnavailableSourceLabel(source: string): string {
  const normalized = source.trim().toLowerCase();
  return UNAVAILABLE_SOURCE_LABELS[normalized] ?? (source.trim() || "未知来源");
}

export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  return name === "AbortError";
}

export function formatErrorReason(error: unknown): string {
  if (error instanceof ApiRequestError) {
    if (error.status === 401) return "登录状态已失效，请重新验证身份";
    if (error.status === 403 || error.status === 404) return "无访问权限或作品不存在";
    return error.message || "请求失败";
  }
  if (error instanceof Error) {
    const status = (error as { status?: unknown }).status;
    if (status === 401) return "登录状态已失效，请重新验证身份";
    if (status === 403 || status === 404) return "无访问权限或作品不存在";
    return error.message || "请求失败";
  }
  return "暂不可用";
}

/**
 * 构建统一鉴权 JSON 请求器：
 * - 若调用方传入 `requestJson`（如 `IdeWorkbench.runtimeFetch`），优先走宿主通道；
 * - 否则复用 Studio 现有 `fetchJson`（自动附带 `narrafork_token` Bearer 鉴权与 401 处理）。
 */
export function createAuthorizedJsonFetcher(options?: {
  requestJson?: AuthorizedJsonFetcher;
  fetchImpl?: typeof fetch;
}): AuthorizedJsonFetcher {
  if (options?.requestJson) {
    return options.requestJson;
  }
  return <T = unknown>(url: string, init?: RequestInit): Promise<T> =>
    fetchJson<T>(url, init, options?.fetchImpl ? { fetchImpl: options.fetchImpl } : undefined);
}

/**
 * 调用 `GET /api/books/:bookId/search?q=...&offset=...&limit=...`
 */
export async function fetchBookSearchPage(
  fetcher: AuthorizedJsonFetcher,
  params: {
    bookId: string;
    query: string;
    offset?: number;
    limit?: number;
    signal?: AbortSignal;
  },
): Promise<BookSearchResponse> {
  const offset = Math.max(0, Math.trunc(params.offset ?? 0));
  const limit = Math.max(1, Math.trunc(params.limit ?? DEFAULT_BOOK_SEARCH_LIMIT));
  const searchParams = new URLSearchParams({
    q: params.query.trim(),
    offset: String(offset),
    limit: String(limit),
  });
  const url = `/api/books/${encodeURIComponent(params.bookId)}/search?${searchParams.toString()}`;
  const raw = await fetcher<Partial<BookSearchResponse> | null>(
    url,
    params.signal ? { signal: params.signal } : undefined,
  );

  const items: BookSearchItem[] = [];
  if (Array.isArray(raw?.items)) {
    for (const candidate of raw.items) {
      if (
        candidate &&
        typeof candidate === "object" &&
        VALID_BOOK_ITEM_KINDS.has(candidate.kind as BookSearchItemKind) &&
        typeof candidate.id === "string" &&
        candidate.id.trim().length > 0
      ) {
        items.push({
          kind: candidate.kind,
          id: candidate.id,
          title: typeof candidate.title === "string" && candidate.title.trim() ? candidate.title : candidate.id,
          snippet: typeof candidate.snippet === "string" ? candidate.snippet : "",
          ...(typeof candidate.chapterNumber === "number" && Number.isFinite(candidate.chapterNumber)
            ? { chapterNumber: candidate.chapterNumber }
            : {}),
          ...(typeof candidate.offset === "number" && Number.isFinite(candidate.offset)
            ? { offset: candidate.offset }
            : {}),
          ...(typeof candidate.category === "string" && candidate.category.trim()
            ? { category: candidate.category }
            : {}),
        });
      }
    }
  }

  const nextOffset =
    typeof raw?.nextOffset === "number" && Number.isFinite(raw.nextOffset) && raw.nextOffset > offset
      ? raw.nextOffset
      : null;

  const unavailable = Array.isArray(raw?.unavailable)
    ? raw.unavailable.filter((u): u is string => typeof u === "string" && u.trim().length > 0)
    : [];

  return { items, nextOffset, unavailable };
}

export interface BoundNarratorRecord {
  narratorId: string;
  bookId: string;
  bookTitle?: string;
  narratorTitle?: string;
}

/**
 * 调用真实 `GET /api/books/:bookId/narrators` 读取可信叙述者绑定。
 * 绝不自行构造绑定或按标题猜测归属。
 */
export async function fetchBookNarratorBindings(
  fetcher: AuthorizedJsonFetcher,
  params: {
    bookId: string;
    bookTitle?: string;
    signal?: AbortSignal;
  },
): Promise<Map<string, BoundNarratorRecord>> {
  const url = `/api/books/${encodeURIComponent(params.bookId)}/narrators`;
  const payload = await fetcher<{ narrators?: TrustedBookNarrator[] } | TrustedBookNarrator[]>(
    url,
    params.signal ? { signal: params.signal } : undefined,
  );

  const rows: TrustedBookNarrator[] = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.narrators)
      ? payload.narrators
      : [];

  const map = new Map<string, BoundNarratorRecord>();
  for (const row of rows) {
    if (!row || typeof row.id !== "string" || !row.id.trim()) continue;
    // 若服务端返回了显式 bookId，必须与请求的 bookId 一致
    if (typeof row.bookId === "string" && row.bookId.trim() && row.bookId !== params.bookId) {
      continue;
    }
    map.set(row.id, {
      narratorId: row.id,
      bookId: params.bookId,
      bookTitle: params.bookTitle,
      narratorTitle: typeof row.title === "string" && row.title.trim() ? row.title : undefined,
    });
  }
  return map;
}

/**
 * 调用原生 Runtime `GET /api/search?sections=...`
 * - 首次查询可传 `sections: ["sessions", "knowledge"]`
 * - 单分区游标翻页必须只传单个 section（契合 Runtime search.ts 单分区 cursor 约束）
 * - 绝不拼接伪造的 `projectId`
 */
export async function fetchRuntimeSearchSections(
  fetcher: AuthorizedJsonFetcher,
  params: {
    query: string;
    sections: readonly ("sessions" | "knowledge")[];
    limit?: number;
    cursor?: string | null;
    signal?: AbortSignal;
  },
): Promise<RuntimeSearchSectionsResponse> {
  const searchParams = new URLSearchParams({
    sections: params.sections.join(","),
    q: params.query.trim(),
    limit: String(Math.max(1, Math.trunc(params.limit ?? DEFAULT_RUNTIME_SEARCH_LIMIT))),
  });
  if (params.cursor && params.sections.length === 1) {
    searchParams.set("cursor", params.cursor);
  }
  const url = `/api/search?${searchParams.toString()}`;
  const raw = await fetcher<RuntimeSearchSectionsResponse | null>(
    url,
    params.signal ? { signal: params.signal } : undefined,
  );
  return {
    sections: {
      sessions: normalizeRuntimePage<RuntimeSessionSearchItem>(raw?.sections?.sessions),
      knowledge: normalizeRuntimePage<RuntimeKnowledgeSearchItem>(raw?.sections?.knowledge),
    },
  };
}

function normalizeRuntimePage<T>(
  page: Partial<RuntimeSearchSectionPage<T>> | undefined,
): RuntimeSearchSectionPage<T> | undefined {
  if (!page || !Array.isArray(page.items)) return undefined;
  return {
    items: page.items,
    total: typeof page.total === "number" ? page.total : page.items.length,
    totalIsLowerBound: Boolean(page.totalIsLowerBound),
    nextCursor: typeof page.nextCursor === "string" && page.nextCursor.trim() ? page.nextCursor : null,
    ...(typeof page.recentDays === "number" ? { recentDays: page.recentDays } : {}),
  };
}

/**
 * 按需获取当前用户已授权的可检索作品列表（用于显式跨作品检索模式）
 */
export async function fetchAuthorizedBooksList(
  fetcher: AuthorizedJsonFetcher,
  signal?: AbortSignal,
): Promise<SearchBookSummary[]> {
  const payload = await fetcher<{
    books?: Array<{ bookId?: string; id?: string; title?: string; name?: string }>;
  }>("/api/novelfork/books", signal ? { signal } : undefined);

  const rawBooks = Array.isArray(payload?.books) ? payload.books : [];
  const result: SearchBookSummary[] = [];
  const seen = new Set<string>();
  for (const item of rawBooks) {
    const id = (typeof item?.bookId === "string" && item.bookId.trim())
      || (typeof item?.id === "string" && item.id.trim())
      || "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const title =
      (typeof item?.title === "string" && item.title.trim()) ||
      (typeof item?.name === "string" && item.name.trim()) ||
      id;
    result.push({ id, title });
  }
  return result;
}

/**
 * 将服务端单条书籍检索结果映射为面板统一渲染项与精确跳转目标
 */
export function mapBookSearchItemToResult(
  item: BookSearchItem,
  context: {
    bookId: string;
    bookTitle?: string;
    isCurrentBook: boolean;
    query: string;
  },
): UnifiedSearchResultItem {
  const { bookId, bookTitle, isCurrentBook, query } = context;
  const scopeKind: SearchResultScopeKind = isCurrentBook ? "current-book" : "cross-book";
  const scopeBadge = isCurrentBook
    ? bookTitle
      ? `本书 · 《${bookTitle}》`
      : "本书"
    : bookTitle
      ? `跨作品 · 《${bookTitle}》`
      : `跨作品 · ${bookId}`;

  const badges: string[] = [];
  if (typeof item.chapterNumber === "number" && item.chapterNumber > 0) {
    badges.push(`第 ${item.chapterNumber} 章`);
  }
  const categoryLabel = formatEntryCategoryLabel(item.category);
  if (categoryLabel) {
    badges.push(categoryLabel);
  }
  if (item.kind === "chapter" && typeof item.offset === "number" && item.offset >= 0) {
    badges.push(`字符 #${item.offset}`);
  }

  const uid = `book:${bookId}:${item.kind}:${item.id}:${item.chapterNumber ?? ""}:${item.offset ?? ""}`;

  switch (item.kind) {
    case "chapter":
      return {
        uid,
        groupKey: "chapter",
        scopeKind,
        scopeBadge,
        bookId,
        bookTitle,
        title: item.title,
        snippet: item.snippet,
        badges,
        target: {
          kind: "chapter",
          bookId,
          bookTitle,
          chapterId: item.id,
          title: item.title,
          chapterNumber: item.chapterNumber,
          offset: item.offset,
          snippet: item.snippet,
          query,
        },
      };
    case "entry":
      return {
        uid,
        groupKey: "entry",
        scopeKind,
        scopeBadge,
        bookId,
        bookTitle,
        title: item.title,
        snippet: item.snippet,
        badges,
        target: {
          kind: "entry",
          bookId,
          bookTitle,
          entryId: item.id,
          title: item.title,
          category: item.category,
          snippet: item.snippet,
          query,
        },
      };
    case "memory":
      return {
        uid,
        groupKey: "memory",
        scopeKind,
        scopeBadge,
        bookId,
        bookTitle,
        title: item.title,
        snippet: item.snippet,
        badges,
        target: {
          kind: "memory",
          bookId,
          bookTitle,
          memoryId: item.id,
          title: item.title,
          chapterNumber: item.chapterNumber,
          category: item.category,
          snippet: item.snippet,
          query,
        },
      };
    case "map":
      return {
        uid,
        groupKey: "map",
        scopeKind,
        scopeBadge,
        bookId,
        bookTitle,
        title: item.title,
        snippet: item.snippet,
        badges,
        target: {
          kind: "map",
          bookId,
          bookTitle,
          mapId: item.id,
          title: item.title,
          category: item.category,
          snippet: item.snippet,
          query,
        },
      };
    case "media":
      return {
        uid,
        groupKey: "media",
        scopeKind,
        scopeBadge,
        bookId,
        bookTitle,
        title: item.title,
        snippet: item.snippet,
        badges,
        target: {
          kind: "media",
          bookId,
          bookTitle,
          mediaId: item.id,
          title: item.title,
          category: item.category,
          snippet: item.snippet,
          query,
        },
      };
  }
}

/**
 * 严格按 `/api/books/:bookId/narrators` 返回的可信绑定过滤 Runtime 会话命中。
 * 任何无法在 `trustedBindings` 中找到归属证明的会话一律丢弃，绝不混入本书。
 */
export function filterAndMapRuntimeSessions(
  sessions: readonly RuntimeSessionSearchItem[],
  trustedBindings: ReadonlyMap<string, BoundNarratorRecord>,
  context: {
    currentBookId?: string | null;
    query: string;
  },
): UnifiedSearchResultItem[] {
  const results: UnifiedSearchResultItem[] = [];
  for (const session of sessions) {
    if (!session || typeof session.id !== "string") continue;
    const binding = trustedBindings.get(session.id);
    if (!binding) continue;

    const isCurrentBook = Boolean(context.currentBookId && binding.bookId === context.currentBookId);
    const scopeBadge = isCurrentBook
      ? "本书会话"
      : binding.bookTitle
        ? `《${binding.bookTitle}》会话`
        : `跨书会话 · ${binding.bookId}`;

    const hits = Array.isArray(session.hits) ? session.hits : [];
    const primaryHit = hits[0];
    const hitTotal = typeof session.hitCount === "number" ? session.hitCount : hits.length;
    const badges: string[] = [];
    if (hitTotal > 0) {
      badges.push(`${hitTotal} 处对话命中`);
    } else if (session.titleMatch) {
      badges.push("会话标题匹配");
    }
    if (primaryHit?.toolName) {
      badges.push(`工具: ${primaryHit.toolName}`);
    }

    const displayTitle =
      (typeof session.title === "string" && session.title.trim()) ||
      binding.narratorTitle ||
      session.id;

    const snippet = primaryHit?.snippet?.trim() || "匹配该叙述者会话标题";

    results.push({
      uid: `session:${binding.bookId}:${session.id}:${primaryHit?.id ?? "title"}`,
      groupKey: "sessions",
      scopeKind: "book-session",
      scopeBadge,
      bookId: binding.bookId,
      bookTitle: binding.bookTitle,
      title: displayTitle,
      snippet,
      badges,
      target: {
        kind: "session",
        bookId: binding.bookId,
        bookTitle: binding.bookTitle,
        narratorId: session.id,
        title: displayTitle,
        hitId: primaryHit?.id,
        blockId: primaryHit?.blockId,
        toolUseId: primaryHit?.toolUseId,
        snippet: primaryHit?.snippet,
        query: context.query,
      },
    });
  }
  return results;
}

/**
 * 映射 Runtime 全局知识库结果，显式标记为独立的「全局知识库」范围。
 */
export function mapRuntimeKnowledgeItems(
  items: readonly RuntimeKnowledgeSearchItem[],
  query: string,
): UnifiedSearchResultItem[] {
  const results: UnifiedSearchResultItem[] = [];
  for (const entry of items) {
    if (!entry || typeof entry.id !== "string" || !entry.id.trim()) continue;
    const badges: string[] = [];
    if (entry.collectionName?.trim()) {
      badges.push(entry.collectionName.trim());
    }
    if (entry.projectName?.trim()) {
      badges.push(entry.projectName.trim());
    }
    if (Array.isArray(entry.tags)) {
      for (const tag of entry.tags.slice(0, 2)) {
        if (typeof tag === "string" && tag.trim()) badges.push(`#${tag.trim()}`);
      }
    }
    const title = (typeof entry.title === "string" && entry.title.trim()) || entry.id;
    results.push({
      uid: `knowledge:${entry.id}`,
      groupKey: "knowledge",
      scopeKind: "global-knowledge",
      scopeBadge: "全局知识库",
      title,
      snippet: typeof entry.snippet === "string" ? entry.snippet : "",
      badges,
      target: {
        kind: "knowledge",
        entryId: entry.id,
        title,
        collectionName: entry.collectionName,
        projectName: entry.projectName,
        snippet: entry.snippet,
        query,
      },
    });
  }
  return results;
}

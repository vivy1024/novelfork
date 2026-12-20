/**
 * A3 统一搜索状态编排 Hook
 *
 * 负责：
 * - 搜索词防抖、AbortController 过时请求取消与单调序列号竞态拦截
 * - 默认仅搜当前作品（`GET /api/books/:bookId/search` + `/api/books/:bookId/narrators`）
 * - 显式切换跨作品时，按需读取已授权书单并逐书独立请求与鉴权隔离
 * - 原生 `GET /api/search?sections=sessions,knowledge` 接入：
 *   - 会话严格按真实 `/api/books/:bookId/narrators` 列表白名单过滤（Fail-closed，绝不猜测或构造绑定）
 *   - 知识库独立标注「全局知识库」范围
 * - 书籍 `nextOffset` 分页、会话 `nextCursor` 分页、知识库 `nextCursor` 分页
 * - 来源不可用（`unavailable` / HTTP 错误）与「零结果」严格区分
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type BoundNarratorRecord,
  createAuthorizedJsonFetcher,
  DEFAULT_BOOK_SEARCH_LIMIT,
  DEFAULT_RUNTIME_SEARCH_LIMIT,
  fetchAuthorizedBooksList,
  fetchBookNarratorBindings,
  fetchBookSearchPage,
  fetchRuntimeSearchSections,
  filterAndMapRuntimeSessions,
  formatErrorReason,
  formatUnavailableSourceLabel,
  isAbortError,
  mapBookSearchItemToResult,
  mapRuntimeKnowledgeItems,
  SEARCH_GROUP_ORDER,
} from "./search-client";
import type {
  AuthorizedJsonFetcher,
  SearchBookSummary,
  SearchResultGroupKey,
  SearchScopeMode,
  SearchUnavailableNotice,
  UnifiedSearchMode,
  UnifiedSearchResultGroup,
  UnifiedSearchResultItem,
} from "./types";

export interface UseUnifiedSearchOptions {
  open: boolean;
  bookId?: string | null;
  bookTitle?: string;
  initialMode?: UnifiedSearchMode;
  initialQuery?: string;
  availableBooks?: readonly SearchBookSummary[];
  requestJson?: AuthorizedJsonFetcher;
  fetchImpl?: typeof fetch;
  debounceMs?: number;
  pageSize?: number;
}

export interface UseUnifiedSearchReturn {
  mode: UnifiedSearchMode;
  setMode: (mode: UnifiedSearchMode) => void;
  query: string;
  setQuery: (query: string) => void;
  scopeMode: SearchScopeMode;
  setScopeMode: (scope: SearchScopeMode) => void;
  includeKnowledge: boolean;
  setIncludeKnowledge: (include: boolean) => void;
  crossBooks: readonly SearchBookSummary[];
  loadingCrossBooks: boolean;
  selectedCrossBookIds: readonly string[];
  toggleCrossBook: (bookId: string) => void;
  selectAllCrossBooks: () => void;
  loading: boolean;
  hasSearched: boolean;
  groups: readonly UnifiedSearchResultGroup[];
  flatItems: readonly UnifiedSearchResultItem[];
  unavailableNotices: readonly SearchUnavailableNotice[];
  hasMoreBookResults: boolean;
  loadingMoreBooks: boolean;
  loadMoreBookResults: () => Promise<void>;
  hasMoreSessions: boolean;
  loadingMoreSessions: boolean;
  loadMoreSessions: () => Promise<void>;
  hasMoreKnowledge: boolean;
  loadingMoreKnowledge: boolean;
  loadMoreKnowledge: () => Promise<void>;
  refresh: () => void;
}

function dedupeByUid(items: readonly UnifiedSearchResultItem[]): UnifiedSearchResultItem[] {
  const seen = new Set<string>();
  const out: UnifiedSearchResultItem[] = [];
  for (const item of items) {
    if (seen.has(item.uid)) continue;
    seen.add(item.uid);
    out.push(item);
  }
  return out;
}

function mergeNotices(
  existing: readonly SearchUnavailableNotice[],
  incoming: readonly SearchUnavailableNotice[],
): SearchUnavailableNotice[] {
  const seen = new Set<string>();
  const out: SearchUnavailableNotice[] = [];
  for (const notice of [...existing, ...incoming]) {
    if (seen.has(notice.id)) continue;
    seen.add(notice.id);
    out.push(notice);
  }
  return out;
}

export function useUnifiedSearch(options: UseUnifiedSearchOptions): UseUnifiedSearchReturn {
  const {
    open,
    bookId = null,
    bookTitle,
    initialMode = "search",
    initialQuery = "",
    availableBooks,
    requestJson,
    fetchImpl,
    debounceMs = 180,
    pageSize = DEFAULT_BOOK_SEARCH_LIMIT,
  } = options;

  const fetcher = useMemo(
    () => createAuthorizedJsonFetcher({ requestJson, fetchImpl }),
    [requestJson, fetchImpl],
  );

  const [mode, setModeState] = useState<UnifiedSearchMode>(initialMode);
  const [query, setQuery] = useState<string>(initialQuery);
  const [scopeMode, setScopeModeState] = useState<SearchScopeMode>("current-book");
  const [includeKnowledge, setIncludeKnowledge] = useState<boolean>(true);

  const [fetchedBooks, setFetchedBooks] = useState<SearchBookSummary[]>([]);
  const [loadingCrossBooks, setLoadingCrossBooks] = useState(false);
  const [selectedCrossBookIds, setSelectedCrossBookIds] = useState<string[]>(
    bookId ? [bookId] : [],
  );

  const [loading, setLoading] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [bookItems, setBookItems] = useState<UnifiedSearchResultItem[]>([]);
  const [sessionItems, setSessionItems] = useState<UnifiedSearchResultItem[]>([]);
  const [knowledgeItems, setKnowledgeItems] = useState<UnifiedSearchResultItem[]>([]);
  const [unavailableNotices, setUnavailableNotices] = useState<SearchUnavailableNotice[]>([]);

  const [bookNextOffsets, setBookNextOffsets] = useState<Record<string, number | null>>({});
  const [sessionsNextCursor, setSessionsNextCursor] = useState<string | null>(null);
  const [knowledgeNextCursor, setKnowledgeNextCursor] = useState<string | null>(null);

  const [loadingMoreBooks, setLoadingMoreBooks] = useState(false);
  const [loadingMoreSessions, setLoadingMoreSessions] = useState(false);
  const [loadingMoreKnowledge, setLoadingMoreKnowledge] = useState(false);

  const [refreshNonce, setRefreshNonce] = useState(0);

  const abortControllerRef = useRef<AbortController | null>(null);
  const crossBooksAbortRef = useRef<AbortController | null>(null);
  const searchSeqRef = useRef(0);
  const trustedBindingsRef = useRef<Map<string, BoundNarratorRecord>>(new Map());
  const prevBookIdRef = useRef<string | null>(bookId);
  const prevOpenRef = useRef<boolean>(false);

  const cancelInFlightSearch = useCallback(() => {
    searchSeqRef.current += 1;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    setLoading(false);
    setLoadingMoreBooks(false);
    setLoadingMoreSessions(false);
    setLoadingMoreKnowledge(false);
  }, []);

  const clearSearchResults = useCallback(() => {
    setHasSearched(false);
    setBookItems([]);
    setSessionItems([]);
    setKnowledgeItems([]);
    setUnavailableNotices([]);
    setBookNextOffsets({});
    setSessionsNextCursor(null);
    setKnowledgeNextCursor(null);
    trustedBindingsRef.current = new Map();
  }, []);

  // 面板打开/关闭生命周期同步
  useEffect(() => {
    if (open && !prevOpenRef.current) {
      setModeState(initialMode);
      setQuery(initialQuery);
    } else if (!open && prevOpenRef.current) {
      cancelInFlightSearch();
      crossBooksAbortRef.current?.abort();
      crossBooksAbortRef.current = null;
    }
    prevOpenRef.current = open;
  }, [open, initialMode, initialQuery, cancelInFlightSearch]);

  // 切换当前作品时：强制退出跨书状态，避免把上一本书的跨书勾选延续到新书
  useEffect(() => {
    if (prevBookIdRef.current !== bookId) {
      prevBookIdRef.current = bookId;
      cancelInFlightSearch();
      clearSearchResults();
      setScopeModeState("current-book");
      setSelectedCrossBookIds(bookId ? [bookId] : []);
    }
  }, [bookId, cancelInFlightSearch, clearSearchResults]);

  // 组件卸载时清理所有未完成请求
  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
      crossBooksAbortRef.current?.abort();
    };
  }, []);

  // 合并可用作品列表（确保当前书始终在首位）
  const crossBooks = useMemo<SearchBookSummary[]>(() => {
    const base = availableBooks ? [...availableBooks] : fetchedBooks;
    const map = new Map<string, SearchBookSummary>();
    if (bookId) {
      map.set(bookId, { id: bookId, title: bookTitle || bookId });
    }
    for (const item of base) {
      if (!item.id) continue;
      const existing = map.get(item.id);
      if (!existing || (existing.title === existing.id && item.title !== item.id)) {
        map.set(item.id, item);
      }
    }
    return Array.from(map.values());
  }, [availableBooks, fetchedBooks, bookId, bookTitle]);

  const bookTitleLookup = useMemo(() => {
    const map = new Map<string, string>();
    if (bookId && bookTitle) map.set(bookId, bookTitle);
    for (const b of crossBooks) {
      map.set(b.id, b.title);
    }
    return map;
  }, [bookId, bookTitle, crossBooks]);

  // 显式切换到跨作品检索时，若宿主未传书单则按需拉取已授权书单
  useEffect(() => {
    if (!open || mode !== "search" || scopeMode !== "cross-book") return;
    if (availableBooks && availableBooks.length > 0) {
      setSelectedCrossBookIds((prev) => {
        if (prev.length > 1 || (prev.length === 1 && prev[0] !== bookId)) return prev;
        return availableBooks.map((b) => b.id);
      });
      return;
    }

    const controller = new AbortController();
    crossBooksAbortRef.current?.abort();
    crossBooksAbortRef.current = controller;
    setLoadingCrossBooks(true);

    void fetchAuthorizedBooksList(fetcher, controller.signal)
      .then((books) => {
        if (controller.signal.aborted) return;
        setFetchedBooks(books);
        setSelectedCrossBookIds((prev) => {
          const allIds = Array.from(
            new Set([...(bookId ? [bookId] : []), ...books.map((b) => b.id)]),
          );
          // 首次切入跨书时默认勾选全部已授权作品，作者可随时取消任意书
          if (prev.length <= 1 && allIds.length > 0) {
            return allIds;
          }
          return prev.filter((id) => allIds.includes(id));
        });
      })
      .catch((err) => {
        if (isAbortError(err, controller.signal)) return;
        setUnavailableNotices((prev) =>
          mergeNotices(prev, [
            {
              id: "cross-books-list",
              source: "books",
              label: "已授权作品列表",
              reason: formatErrorReason(err),
            },
          ]),
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoadingCrossBooks(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [open, mode, scopeMode, availableBooks, bookId, fetcher]);

  const setMode = useCallback(
    (nextMode: UnifiedSearchMode) => {
      if (nextMode !== "search") {
        cancelInFlightSearch();
      }
      setModeState(nextMode);
    },
    [cancelInFlightSearch],
  );

  const setScopeMode = useCallback(
    (nextScope: SearchScopeMode) => {
      setScopeModeState(nextScope);
      if (nextScope === "current-book") {
        setSelectedCrossBookIds(bookId ? [bookId] : []);
      } else if (availableBooks && availableBooks.length > 0) {
        setSelectedCrossBookIds(
          Array.from(new Set([...(bookId ? [bookId] : []), ...availableBooks.map((b) => b.id)])),
        );
      }
    },
    [bookId, availableBooks],
  );

  const toggleCrossBook = useCallback((targetId: string) => {
    setSelectedCrossBookIds((prev) =>
      prev.includes(targetId) ? prev.filter((id) => id !== targetId) : [...prev, targetId],
    );
  }, []);

  const selectAllCrossBooks = useCallback(() => {
    setSelectedCrossBookIds(crossBooks.map((b) => b.id));
  }, [crossBooks]);

  const refresh = useCallback(() => {
    setRefreshNonce((n) => n + 1);
  }, []);

  // 计算本轮应当检索的目标书籍 ID 列表
  const targetBookIds = useMemo<string[]>(() => {
    if (scopeMode === "current-book") {
      return bookId ? [bookId] : [];
    }
    return selectedCrossBookIds;
  }, [scopeMode, bookId, selectedCrossBookIds]);

  // 主检索 Effect（带防抖与过时取消）
  useEffect(() => {
    if (!open || mode !== "search") {
      return;
    }

    const trimmedQuery = query.trim();
    if (!trimmedQuery) {
      cancelInFlightSearch();
      clearSearchResults();
      return;
    }

    // 立即中止上一轮过时请求，防止旧响应在防抖等待期间落地
    cancelInFlightSearch();
    setLoading(true);

    const runSearch = async () => {
      const controller = new AbortController();
      abortControllerRef.current = controller;
      const seq = ++searchSeqRef.current;
      const { signal } = controller;

      const notices: SearchUnavailableNotice[] = [];
      const nextOffsets: Record<string, number | null> = {};
      const collectedBookItems: UnifiedSearchResultItem[] = [];
      const bindingsMap = new Map<string, BoundNarratorRecord>();

      // 1. 逐书并发请求 `/api/books/:id/search` 与 `/api/books/:id/narrators`（服务端逐书鉴权）
      const perBookTasks = targetBookIds.map(async (targetId) => {
        const resolvedTitle = bookTitleLookup.get(targetId);
        const isCurrentBook = Boolean(bookId && targetId === bookId);
        const prefix =
          scopeMode === "cross-book"
            ? resolvedTitle
              ? `《${resolvedTitle}》`
              : targetId
            : "";

        const [searchOutcome, narratorsOutcome] = await Promise.allSettled([
          fetchBookSearchPage(fetcher, {
            bookId: targetId,
            query: trimmedQuery,
            offset: 0,
            limit: pageSize,
            signal,
          }),
          fetchBookNarratorBindings(fetcher, {
            bookId: targetId,
            bookTitle: resolvedTitle,
            signal,
          }),
        ]);

        if (signal.aborted || seq !== searchSeqRef.current) return;

        if (searchOutcome.status === "fulfilled") {
          const page = searchOutcome.value;
          nextOffsets[targetId] = page.nextOffset;
          for (const rawItem of page.items) {
            collectedBookItems.push(
              mapBookSearchItemToResult(rawItem, {
                bookId: targetId,
                bookTitle: resolvedTitle,
                isCurrentBook,
                query: trimmedQuery,
              }),
            );
          }
          for (const src of page.unavailable) {
            const label = formatUnavailableSourceLabel(src);
            notices.push({
              id: `unavailable:${targetId}:${src}`,
              source: src,
              label: prefix ? `${prefix} · ${label}` : label,
              reason: "该检索来源当前不可用",
              bookId: targetId,
              bookTitle: resolvedTitle,
            });
          }
        } else if (!isAbortError(searchOutcome.reason, signal)) {
          nextOffsets[targetId] = null;
          notices.push({
            id: `book-search-error:${targetId}`,
            source: "book",
            label: prefix ? `${prefix} · 作品全文与设定` : "当前作品检索",
            reason: formatErrorReason(searchOutcome.reason),
            bookId: targetId,
            bookTitle: resolvedTitle,
          });
        }

        if (narratorsOutcome.status === "fulfilled") {
          for (const [narratorId, record] of narratorsOutcome.value.entries()) {
            bindingsMap.set(narratorId, record);
          }
        } else if (!isAbortError(narratorsOutcome.reason, signal)) {
          // 若整本书已因 403/404 报过错，避免重复刷两条相同的无权限告警
          const bookAlreadyFailed = searchOutcome.status === "rejected";
          if (!bookAlreadyFailed) {
            notices.push({
              id: `book-narrators-error:${targetId}`,
              source: "narrators",
              label: prefix ? `${prefix} · 本书会话绑定` : "本书会话绑定",
              reason: formatErrorReason(narratorsOutcome.reason),
              bookId: targetId,
              bookTitle: resolvedTitle,
            });
          }
        }
      });

      // 2. 原生 Runtime 搜索请求（`sessions` 与可选 `knowledge`）
      const runtimeSections: Array<"sessions" | "knowledge"> = [];
      if (targetBookIds.length > 0) runtimeSections.push("sessions");
      if (includeKnowledge) runtimeSections.push("knowledge");

      const runtimeTask =
        runtimeSections.length > 0
          ? fetchRuntimeSearchSections(fetcher, {
              query: trimmedQuery,
              sections: runtimeSections,
              limit: DEFAULT_RUNTIME_SEARCH_LIMIT,
              signal,
            })
          : Promise.resolve(null);

      const [, runtimeOutcome] = await Promise.allSettled([
        Promise.all(perBookTasks),
        runtimeTask,
      ]);

      if (signal.aborted || seq !== searchSeqRef.current) {
        return;
      }

      trustedBindingsRef.current = bindingsMap;

      let nextSessionItems: UnifiedSearchResultItem[] = [];
      let nextSessionsCursor: string | null = null;
      let nextKnowledgeItems: UnifiedSearchResultItem[] = [];
      let nextKnowledgeCursor: string | null = null;

      if (runtimeOutcome.status === "fulfilled" && runtimeOutcome.value !== null) {
        const sections = runtimeOutcome.value.sections;
        if (runtimeSections.includes("sessions") && sections.sessions) {
          // Fail-closed：只有成功拿到绑定列表的书籍会话才会通过白名单
          nextSessionItems = filterAndMapRuntimeSessions(
            sections.sessions.items,
            bindingsMap,
            { currentBookId: bookId, query: trimmedQuery },
          );
          nextSessionsCursor = bindingsMap.size > 0 ? sections.sessions.nextCursor : null;
        }
        if (runtimeSections.includes("knowledge") && sections.knowledge) {
          nextKnowledgeItems = mapRuntimeKnowledgeItems(sections.knowledge.items, trimmedQuery);
          nextKnowledgeCursor = sections.knowledge.nextCursor;
        }
      } else if (
        runtimeOutcome.status === "rejected" &&
        !isAbortError(runtimeOutcome.reason, signal)
      ) {
        const reason = formatErrorReason(runtimeOutcome.reason);
        for (const sec of runtimeSections) {
          notices.push({
            id: `runtime-search-error:${sec}`,
            source: sec,
            label: formatUnavailableSourceLabel(sec),
            reason,
          });
        }
      }

      setBookItems(dedupeByUid(collectedBookItems));
      setBookNextOffsets(nextOffsets);
      setSessionItems(dedupeByUid(nextSessionItems));
      setSessionsNextCursor(nextSessionsCursor);
      setKnowledgeItems(dedupeByUid(nextKnowledgeItems));
      setKnowledgeNextCursor(nextKnowledgeCursor);
      setUnavailableNotices(mergeNotices([], notices));
      setHasSearched(true);
      setLoading(false);
    };

    if (debounceMs <= 0) {
      void runSearch();
      return;
    }

    const timer = globalThis.setTimeout(() => {
      void runSearch();
    }, debounceMs);

    return () => {
      globalThis.clearTimeout(timer);
    };
  }, [
    open,
    mode,
    query,
    scopeMode,
    targetBookIds,
    includeKnowledge,
    bookId,
    bookTitleLookup,
    fetcher,
    pageSize,
    debounceMs,
    refreshNonce,
    cancelInFlightSearch,
    clearSearchResults,
  ]);

  const hasMoreBookResults = useMemo(
    () => Object.values(bookNextOffsets).some((offset) => typeof offset === "number" && offset > 0),
    [bookNextOffsets],
  );

  // 加载更多书籍结果（支持单书与跨书按各自 nextOffset 增量拉取）
  const loadMoreBookResults = useCallback(async () => {
    const trimmedQuery = query.trim();
    if (!trimmedQuery || loadingMoreBooks || !hasMoreBookResults) return;
    const seq = searchSeqRef.current;
    const controller = abortControllerRef.current;
    if (!controller || controller.signal.aborted) return;
    const { signal } = controller;

    const booksWithMore = Object.entries(bookNextOffsets).filter(
      (entry): entry is [string, number] => typeof entry[1] === "number" && entry[1] > 0,
    );
    if (booksWithMore.length === 0) return;

    setLoadingMoreBooks(true);
    const updatedOffsets: Record<string, number | null> = { ...bookNextOffsets };
    const appendedItems: UnifiedSearchResultItem[] = [];
    const appendedNotices: SearchUnavailableNotice[] = [];

    await Promise.all(
      booksWithMore.map(async ([targetId, nextOffset]) => {
        const resolvedTitle = bookTitleLookup.get(targetId);
        const isCurrentBook = Boolean(bookId && targetId === bookId);
        try {
          const page = await fetchBookSearchPage(fetcher, {
            bookId: targetId,
            query: trimmedQuery,
            offset: nextOffset,
            limit: pageSize,
            signal,
          });
          if (signal.aborted || seq !== searchSeqRef.current) return;
          updatedOffsets[targetId] = page.nextOffset;
          for (const rawItem of page.items) {
            appendedItems.push(
              mapBookSearchItemToResult(rawItem, {
                bookId: targetId,
                bookTitle: resolvedTitle,
                isCurrentBook,
                query: trimmedQuery,
              }),
            );
          }
          for (const src of page.unavailable) {
            const label = formatUnavailableSourceLabel(src);
            appendedNotices.push({
              id: `unavailable:${targetId}:${src}`,
              source: src,
              label:
                scopeMode === "cross-book" && resolvedTitle
                  ? `《${resolvedTitle}》 · ${label}`
                  : label,
              reason: "该检索来源当前不可用",
              bookId: targetId,
              bookTitle: resolvedTitle,
            });
          }
        } catch (err) {
          if (isAbortError(err, signal) || seq !== searchSeqRef.current) return;
          updatedOffsets[targetId] = null;
          appendedNotices.push({
            id: `book-page-error:${targetId}`,
            source: "book",
            label: resolvedTitle ? `《${resolvedTitle}》翻页` : "作品检索翻页",
            reason: formatErrorReason(err),
            bookId: targetId,
            bookTitle: resolvedTitle,
          });
        }
      }),
    );

    if (signal.aborted || seq !== searchSeqRef.current) return;

    setBookItems((prev) => dedupeByUid([...prev, ...appendedItems]));
    setBookNextOffsets(updatedOffsets);
    if (appendedNotices.length > 0) {
      setUnavailableNotices((prev) => mergeNotices(prev, appendedNotices));
    }
    setLoadingMoreBooks(false);
  }, [
    query,
    loadingMoreBooks,
    hasMoreBookResults,
    bookNextOffsets,
    bookTitleLookup,
    bookId,
    fetcher,
    pageSize,
    scopeMode,
  ]);

  // 加载更多本书会话（单 section 游标翻页）
  const loadMoreSessions = useCallback(async () => {
    const trimmedQuery = query.trim();
    if (!trimmedQuery || !sessionsNextCursor || loadingMoreSessions) return;
    const seq = searchSeqRef.current;
    const controller = abortControllerRef.current;
    if (!controller || controller.signal.aborted) return;
    const { signal } = controller;

    setLoadingMoreSessions(true);
    try {
      const response = await fetchRuntimeSearchSections(fetcher, {
        query: trimmedQuery,
        sections: ["sessions"],
        limit: DEFAULT_RUNTIME_SEARCH_LIMIT,
        cursor: sessionsNextCursor,
        signal,
      });
      if (signal.aborted || seq !== searchSeqRef.current) return;
      const page = response.sections.sessions;
      if (page) {
        const mapped = filterAndMapRuntimeSessions(page.items, trustedBindingsRef.current, {
          currentBookId: bookId,
          query: trimmedQuery,
        });
        setSessionItems((prev) => dedupeByUid([...prev, ...mapped]));
        setSessionsNextCursor(page.nextCursor);
      } else {
        setSessionsNextCursor(null);
      }
    } catch (err) {
      if (!isAbortError(err, signal) && seq === searchSeqRef.current) {
        setSessionsNextCursor(null);
        setUnavailableNotices((prev) =>
          mergeNotices(prev, [
            {
              id: "runtime-sessions-page-error",
              source: "sessions",
              label: "本书对话记录翻页",
              reason: formatErrorReason(err),
            },
          ]),
        );
      }
    } finally {
      if (!signal.aborted && seq === searchSeqRef.current) {
        setLoadingMoreSessions(false);
      }
    }
  }, [query, sessionsNextCursor, loadingMoreSessions, fetcher, bookId]);

  // 加载更多知识库条目（单 section 游标翻页）
  const loadMoreKnowledge = useCallback(async () => {
    const trimmedQuery = query.trim();
    if (!trimmedQuery || !knowledgeNextCursor || loadingMoreKnowledge) return;
    const seq = searchSeqRef.current;
    const controller = abortControllerRef.current;
    if (!controller || controller.signal.aborted) return;
    const { signal } = controller;

    setLoadingMoreKnowledge(true);
    try {
      const response = await fetchRuntimeSearchSections(fetcher, {
        query: trimmedQuery,
        sections: ["knowledge"],
        limit: DEFAULT_RUNTIME_SEARCH_LIMIT,
        cursor: knowledgeNextCursor,
        signal,
      });
      if (signal.aborted || seq !== searchSeqRef.current) return;
      const page = response.sections.knowledge;
      if (page) {
        const mapped = mapRuntimeKnowledgeItems(page.items, trimmedQuery);
        setKnowledgeItems((prev) => dedupeByUid([...prev, ...mapped]));
        setKnowledgeNextCursor(page.nextCursor);
      } else {
        setKnowledgeNextCursor(null);
      }
    } catch (err) {
      if (!isAbortError(err, signal) && seq === searchSeqRef.current) {
        setKnowledgeNextCursor(null);
        setUnavailableNotices((prev) =>
          mergeNotices(prev, [
            {
              id: "runtime-knowledge-page-error",
              source: "knowledge",
              label: "全局知识库翻页",
              reason: formatErrorReason(err),
            },
          ]),
        );
      }
    } finally {
      if (!signal.aborted && seq === searchSeqRef.current) {
        setLoadingMoreKnowledge(false);
      }
    }
  }, [query, knowledgeNextCursor, loadingMoreKnowledge, fetcher]);

  // 组装有序结果分组
  const groups = useMemo<UnifiedSearchResultGroup[]>(() => {
    const byGroup = new Map<SearchResultGroupKey, UnifiedSearchResultItem[]>();
    for (const meta of SEARCH_GROUP_ORDER) {
      byGroup.set(meta.key, []);
    }
    for (const item of bookItems) {
      byGroup.get(item.groupKey)?.push(item);
    }
    byGroup.get("sessions")?.push(...sessionItems);
    if (includeKnowledge) {
      byGroup.get("knowledge")?.push(...knowledgeItems);
    }

    // 找出最后一个非空书籍分组，用来承载统一的「加载更多作品命中」入口
    const bookGroupKeys: SearchResultGroupKey[] = ["chapter", "entry", "memory", "map", "media"];
    let lastNonEmptyBookGroupKey: SearchResultGroupKey | null = null;
    for (const key of bookGroupKeys) {
      if ((byGroup.get(key)?.length ?? 0) > 0) {
        lastNonEmptyBookGroupKey = key;
      }
    }

    const resultGroups: UnifiedSearchResultGroup[] = [];
    for (const meta of SEARCH_GROUP_ORDER) {
      if (meta.key === "knowledge" && !includeKnowledge) continue;

      const items = byGroup.get(meta.key) ?? [];
      if (meta.key === "sessions") {
        const hasMore = sessionsNextCursor !== null;
        if (items.length === 0 && !hasMore) continue;
        resultGroups.push({
          key: "sessions",
          label: scopeMode === "cross-book" ? "已选作品对话记录" : meta.label,
          scopeKind: "book-session",
          scopeDescription:
            scopeMode === "cross-book"
              ? "按各作品真实绑定叙述者列表过滤"
              : meta.scopeDescription,
          items,
          hasMore,
          loadingMore: loadingMoreSessions,
          loadMore: hasMore ? () => void loadMoreSessions() : undefined,
        });
        continue;
      }

      if (meta.key === "knowledge") {
        const hasMore = knowledgeNextCursor !== null;
        if (items.length === 0 && !hasMore) continue;
        resultGroups.push({
          key: "knowledge",
          label: meta.label,
          scopeKind: "global-knowledge",
          scopeDescription: meta.scopeDescription,
          items,
          hasMore,
          loadingMore: loadingMoreKnowledge,
          loadMore: hasMore ? () => void loadMoreKnowledge() : undefined,
        });
        continue;
      }

      // 书籍域分组（chapter / entry / memory / map / media）
      const attachBookPagination =
        hasMoreBookResults &&
        (meta.key === lastNonEmptyBookGroupKey ||
          (lastNonEmptyBookGroupKey === null && meta.key === "chapter"));

      if (items.length === 0 && !attachBookPagination) continue;

      resultGroups.push({
        key: meta.key,
        label: meta.label,
        scopeKind: scopeMode === "cross-book" ? "cross-book" : "current-book",
        scopeDescription: meta.scopeDescription,
        items,
        hasMore: attachBookPagination,
        loadingMore: attachBookPagination ? loadingMoreBooks : false,
        loadMore: attachBookPagination ? () => void loadMoreBookResults() : undefined,
      });
    }

    return resultGroups;
  }, [
    bookItems,
    sessionItems,
    knowledgeItems,
    includeKnowledge,
    sessionsNextCursor,
    knowledgeNextCursor,
    loadingMoreSessions,
    loadingMoreKnowledge,
    hasMoreBookResults,
    loadingMoreBooks,
    scopeMode,
    loadMoreSessions,
    loadMoreKnowledge,
    loadMoreBookResults,
  ]);

  const flatItems = useMemo<UnifiedSearchResultItem[]>(
    () => groups.flatMap((g) => g.items),
    [groups],
  );

  return {
    mode,
    setMode,
    query,
    setQuery,
    scopeMode,
    setScopeMode,
    includeKnowledge,
    setIncludeKnowledge,
    crossBooks,
    loadingCrossBooks,
    selectedCrossBookIds,
    toggleCrossBook,
    selectAllCrossBooks,
    loading,
    hasSearched,
    groups,
    flatItems,
    unavailableNotices,
    hasMoreBookResults,
    loadingMoreBooks,
    loadMoreBookResults,
    hasMoreSessions: sessionsNextCursor !== null,
    loadingMoreSessions,
    loadMoreSessions,
    hasMoreKnowledge: includeKnowledge && knowledgeNextCursor !== null,
    loadingMoreKnowledge,
    loadMoreKnowledge,
    refresh,
  };
}

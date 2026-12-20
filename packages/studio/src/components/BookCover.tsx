import { useEffect, useRef, useState } from "react";

import { getRuntimeToken, RUNTIME_TOKEN_STORAGE_KEY, subscribeRuntimeAuthInvalidation } from "@/app-next/runtime/auth";
import { fetchJson } from "@/lib/api-client";
import { cn } from "@/lib/utils";

/** 竖排题签放得下的字数；更长的书名在题签上截断，完整书名由调用方另行显示。 */
const COVER_TITLE_LENGTH = 6;

export function coverTitle(title: string): string {
  const trimmed = title.trim().replace(/^《(.*)》$/u, "$1");
  return [...trimmed].slice(0, COVER_TITLE_LENGTH).join("");
}

export interface BookCoverCurrent {
  readonly thumbnail: string;
  readonly showText: boolean;
  readonly author: string;
}

export interface BookCoverProgress {
  readonly chapterNumber?: number;
  readonly wordCount?: number;
  readonly updatedAt?: string;
  readonly volume?: string;
  readonly chapterTitle?: string;
}

export interface BookCoverResponse {
  readonly current: BookCoverCurrent | null;
  readonly progress?: BookCoverProgress;
}

// 只共享在途请求。结果留在当前视图，重新进入书架时重新授权并读回最新写作进度。
type CoverListener = (summary: BookCoverResponse | null) => void;
const inflightRequests = new Map<string, Promise<unknown>>();
const listeners = new Map<string, Set<CoverListener>>();

function publish(bookId: string, summary: BookCoverResponse | null) {
  listeners.get(bookId)?.forEach((notify) => notify(summary));
}

function clearCoverSession() {
  inflightRequests.clear();
  for (const id of listeners.keys()) publish(id, null);
}

function onStorageChange(event: StorageEvent) {
  if (event.key === null || event.key === RUNTIME_TOKEN_STORAGE_KEY) clearCoverSession();
}

let unsubscribeAuth: (() => void) | undefined;
function subscribeBookCover(bookId: string, listener: CoverListener): () => void {
  if (!listeners.size) {
    unsubscribeAuth = subscribeRuntimeAuthInvalidation(clearCoverSession);
    window.addEventListener("storage", onStorageChange);
  }
  const set = listeners.get(bookId) ?? new Set<CoverListener>();
  listeners.set(bookId, set);
  set.add(listener);
  fetchBookCoverSummary(bookId);
  return () => {
    set.delete(listener);
    if (!set.size) {
      listeners.delete(bookId);
      inflightRequests.delete(bookId);
    }
    if (!listeners.size) {
      unsubscribeAuth?.();
      window.removeEventListener("storage", onStorageChange);
    }
  };
}

function parseBookCoverResponse(raw: unknown): BookCoverResponse | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  let current: BookCoverCurrent | null = null;
  if (record.current && typeof record.current === "object") {
    const cur = record.current as Record<string, unknown>;
    if (typeof cur.thumbnail === "string" && cur.thumbnail.trim().length > 0) {
      current = {
        thumbnail: cur.thumbnail,
        showText: Boolean(cur.showText),
        author: typeof cur.author === "string" ? cur.author : "",
      };
    }
  }
  let progress: BookCoverProgress | undefined;
  if (record.progress && typeof record.progress === "object") {
    const prog = record.progress as Record<string, unknown>;
    progress = {
      ...(typeof prog.chapterNumber === "number" ? { chapterNumber: prog.chapterNumber } : {}),
      ...(typeof prog.wordCount === "number" ? { wordCount: prog.wordCount } : {}),
      ...(typeof prog.updatedAt === "string" ? { updatedAt: prog.updatedAt } : {}),
      ...(typeof prog.volume === "string" ? { volume: prog.volume } : {}),
      ...(typeof prog.chapterTitle === "string" ? { chapterTitle: prog.chapterTitle } : {}),
    };
  }
  return { current, ...(progress ? { progress } : {}) };
}

function fetchBookCoverSummary(bookId: string): void {
  if (inflightRequests.has(bookId)) return;
  const session = getRuntimeToken();
  const request = fetchJson<unknown>(`/books/${encodeURIComponent(bookId)}/cover`);
  inflightRequests.set(bookId, request);
  void request.then(parseBookCoverResponse).catch(() => null).then((summary) => {
    // 应用新封面、注销或卸载后，旧请求即使迟到也不能覆盖新会话或新封面。
    if (inflightRequests.get(bookId) !== request) return;
    inflightRequests.delete(bookId);
    publish(bookId, session === getRuntimeToken() ? summary : null);
  });
}

/** 应用封面后，立即刷新全部已显示的同书视图，未进入可视区的书仍按需加载。 */
export function invalidateBookCoverCache(bookId?: string): void {
  for (const id of listeners.keys()) {
    if (bookId !== undefined && bookId !== id) continue;
    inflightRequests.delete(id);
    fetchBookCoverSummary(id);
  }
}

/**
 * 在元素进入可视范围时按需拉取 `/books/:bookId/cover`（不带 ?history=1）。
 * 同书多个调用点共享在途请求，失败不缓存。
 */
export function useBookCoverSummary(
  bookId: string | undefined,
  options?: { readonly enabled?: boolean },
): {
  readonly ref: React.RefObject<HTMLElement | null>;
  readonly summary: BookCoverResponse | null;
} {
  const enabled = options?.enabled ?? true;
  const ref = useRef<HTMLElement | null>(null);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
  const [snapshot, setSnapshot] = useState<{ bookId: string; summary: BookCoverResponse } | null>(null);

  useEffect(() => {
    if (!bookId || !enabled) return;
    if (visible) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const element = ref.current;
    if (!element) {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "120px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [bookId, enabled, visible]);

  useEffect(() => {
    setSnapshot(null);
    if (!bookId || !enabled || !visible) return;
    return subscribeBookCover(bookId, (summary) => setSnapshot(summary ? { bookId, summary } : null));
  }, [bookId, enabled, visible]);

  return { ref, summary: enabled && snapshot && snapshot.bookId === bookId ? snapshot.summary : null };
}

export interface BookCoverProps {
  readonly title: string;
  /** 可选书籍 ID：传入后在可视范围按需加载真实封面缩略图，无图或加载失败时回退到主题题签。 */
  readonly bookId?: string;
  /** md：书架；lg：最近创作主卡；xs：侧栏书目前的小图标（只留轮廓与题签条）。 */
  readonly size?: "xs" | "md" | "lg";
  /** 由外层已获取的封面数据直接传入时，不再重复订阅。 */
  readonly cover?: BookCoverCurrent | null;
  readonly className?: string;
}

/**
 * 书封：有真实缩略图时展示裁切小图（showText=true 时独立叠排书名与作者名），
 * 无图或图片失效时按当前书房主题呈现（格纸、藏青函套加题签、暖纸烛光、朱砂印谱、天青汝窑）。
 * 纯装饰，不承载可读信息。
 */
export function BookCover({ title, bookId, size = "md", cover, className }: BookCoverProps) {
  const shouldFetch = Boolean(bookId) && cover === undefined;
  const { ref, summary } = useBookCoverSummary(bookId, { enabled: shouldFetch });
  const effectiveCover = cover !== undefined ? cover : (summary?.current ?? null);
  const thumbnail = effectiveCover?.thumbnail ?? null;

  const [imgError, setImgError] = useState(false);

  useEffect(() => {
    setImgError(false);
  }, [thumbnail]);

  const showImage = Boolean(thumbnail) && !imgError;

  if (showImage && thumbnail && effectiveCover) {
    return (
      <span
        ref={ref as React.RefObject<HTMLSpanElement | null>}
        aria-hidden="true"
        className={cn("nf-book-cover nf-book-cover--image", className)}
        data-size={size}
        data-has-cover="true"
        data-show-text={effectiveCover.showText ? "true" : "false"}
        data-testid="book-cover"
      >
        <img
          src={thumbnail}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => setImgError(true)}
          className="absolute inset-0 size-full object-cover"
        />
        {effectiveCover.showText && size !== "xs" ? (
          <span
            className="nf-book-cover__overlay"
            data-testid="book-cover-overlay"
          >
            <span className="nf-book-cover__overlay-title">{title.trim()}</span>
            {effectiveCover.author.trim() ? (
              <span className="nf-book-cover__overlay-author">{effectiveCover.author.trim()}</span>
            ) : null}
          </span>
        ) : null}
      </span>
    );
  }

  return (
    <span
      ref={ref as React.RefObject<HTMLSpanElement | null>}
      aria-hidden="true"
      className={cn("nf-book-cover", className)}
      data-size={size}
      data-has-cover="false"
      data-testid="book-cover"
    >
      {/* 题签文字由 CSS 从 data-title 画出，不进入页面文本，免得书名在朗读、查找里重复出现。 */}
      <span className="nf-book-cover__slip" data-title={size === "xs" ? "" : coverTitle(title)} />
    </span>
  );
}

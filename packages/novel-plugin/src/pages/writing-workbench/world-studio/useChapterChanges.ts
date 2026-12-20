/**
 * 「本章变化」数据 Hook：并发读取第 N−1 章与第 N 章的世界投影并比较。
 *
 * - 第 1 章与空图比较（截至本章已存在的地点、路线、角色都算新增 / 入场）；
 * - 视角参数与控制器 `refreshProjection` 同口径（reader → observer=reader，pov → pov=角色）；
 * - 竞态：每次发起请求递增序号并中止上一轮，旧请求晚到的结果一律丢弃；
 * - 高亮只是 UI 状态，绝不写回地图文档。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { fetchJson } from "@/hooks/use-api";

import {
  compareChapterProjections,
  summarizeChapterChanges,
  type ChapterChanges,
  type ChapterChangesSummary,
  type ChapterProjectionLike,
} from "../../../engine/world-map/chapter-changes";
import type { CanvasHighlightKind } from "../canvas-kit/highlight";
import type { WorldMapApiProjectionResponse } from "./world-map-client-types";

export type ChapterChangesPerspective =
  | { readonly mode: "author" }
  | { readonly mode: "reader" }
  | { readonly mode: "pov"; readonly povCharacter: string };

export type ChapterChangesStatus = "idle" | "loading" | "ready" | "error";

export interface UseChapterChangesInput {
  readonly bookId: string;
  /** 当前时间轴章号；null / undefined（全书规划）时不比较。 */
  readonly asOfChapter: number | null | undefined;
  readonly perspective: ChapterChangesPerspective;
  /** 开关关闭时不发请求，并清空结果。 */
  readonly enabled: boolean;
}

export interface UseChapterChangesResult {
  readonly status: ChapterChangesStatus;
  readonly changes: ChapterChanges | null;
  readonly summary: ChapterChangesSummary | null;
  /**
   * 画布高亮：地点与路线按 created / changed / removed 着色；
   * 角色走位的目的地点若本身没有变化，标为 changed（「有人到此」）。
   */
  readonly highlights: ReadonlyMap<string, Exclude<CanvasHighlightKind, "focus">>;
  /** 角色走位目的地点 id（单独给出，便于画布区分「地点移动」与「有人到此」）。 */
  readonly characterDestinationIds: ReadonlySet<string>;
  readonly error: string | null;
  /** 手动重取（例如保存地图后）。 */
  readonly reload: () => void;
}

const EMPTY_HIGHLIGHTS: ReadonlyMap<string, Exclude<CanvasHighlightKind, "focus">> = new Map();
const EMPTY_IDS: ReadonlySet<string> = new Set();

export function buildChapterChangeHighlights(changes: ChapterChanges): Map<string, Exclude<CanvasHighlightKind, "focus">> {
  const map = new Map<string, Exclude<CanvasHighlightKind, "focus">>();
  for (const set of [changes.locations, changes.routes]) {
    for (const id of set.created) map.set(id, "created");
    for (const id of set.changed) map.set(id, "changed");
    for (const id of set.removed) map.set(id, "removed");
  }
  for (const move of changes.characterMoves) {
    if (!map.has(move.toLocationId)) map.set(move.toLocationId, "changed");
  }
  return map;
}

export function buildProjectionUrl(bookId: string, chapter: number, perspective: ChapterChangesPerspective): string {
  const params = new URLSearchParams({ asOfChapter: String(chapter) });
  if (perspective.mode === "pov") params.set("pov", perspective.povCharacter.trim());
  if (perspective.mode === "reader") params.set("observer", "reader");
  return `/api/books/${encodeURIComponent(bookId)}/world-map/projection?${params}`;
}

function describeError(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return `读取章节投影失败：${error.message}`;
  return "读取章节投影失败，请稍后重试。";
}

function isAbort(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { name?: unknown }).name === "AbortError");
}

export function useChapterChanges({ bookId, asOfChapter, perspective, enabled }: UseChapterChangesInput): UseChapterChangesResult {
  const [state, setState] = useState<{ status: ChapterChangesStatus; changes: ChapterChanges | null; error: string | null }>({
    status: "idle", changes: null, error: null,
  });
  const [reloadToken, setReloadToken] = useState(0);
  const seqRef = useRef(0);

  const mode = perspective.mode;
  const povCharacter = perspective.mode === "pov" ? perspective.povCharacter.trim() : "";

  useEffect(() => {
    const seq = ++seqRef.current;
    const chapter = typeof asOfChapter === "number" && Number.isSafeInteger(asOfChapter) && asOfChapter >= 1 ? asOfChapter : null;
    if (!enabled || chapter === null || !bookId || (mode === "pov" && !povCharacter)) {
      setState({ status: "idle", changes: null, error: null });
      return;
    }
    const view: ChapterChangesPerspective = mode === "pov" ? { mode, povCharacter } : { mode };
    const controller = new AbortController();
    // 换章期间不沿用上一章的高亮，避免把旧变化误当成本章变化。
    setState({ status: "loading", changes: null, error: null });

    const load = async (n: number): Promise<ChapterProjectionLike> => {
      const res = await fetchJson<WorldMapApiProjectionResponse>(buildProjectionUrl(bookId, n, view), { signal: controller.signal });
      // 空图（作者视角且没有任何地点）按空投影处理，不算错误。
      return res.projection ?? { asOfChapter: n, map: { locations: [], edges: [] }, characterPositions: [], characterTracks: {} };
    };

    Promise.all([chapter > 1 ? load(chapter - 1) : Promise.resolve(null), load(chapter)])
      .then(([prev, next]) => {
        if (seq !== seqRef.current) return;
        setState({ status: "ready", changes: compareChapterProjections(prev, next), error: null });
      })
      .catch((error: unknown) => {
        if (seq !== seqRef.current || isAbort(error)) return;
        setState({ status: "error", changes: null, error: describeError(error) });
      });

    return () => controller.abort();
  }, [asOfChapter, bookId, enabled, mode, povCharacter, reloadToken]);

  const reload = useCallback(() => setReloadToken((n) => n + 1), []);

  return useMemo(() => {
    const { changes } = state;
    return {
      status: state.status,
      changes,
      summary: changes ? summarizeChapterChanges(changes) : null,
      highlights: changes ? buildChapterChangeHighlights(changes) : EMPTY_HIGHLIGHTS,
      characterDestinationIds: changes ? new Set(changes.characterMoves.map((move) => move.toLocationId)) : EMPTY_IDS,
      error: state.error,
      reload,
    };
  }, [reload, state]);
}

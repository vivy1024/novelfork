/**
 * 作者选区：面板防抖上报，服务端只在内存里保留最近一次，过期（5 分钟）即视为不可得。
 *
 * 选区只是提示，不参与并发判定；删除元素时必须同步移除，免得叙述者指着一个已不存在的地点说话。
 */

import { CANVAS_SELECTION_TTL_MS, type CanvasSelection } from "./types.js";

export function createSelection(ids: readonly string[], at: number = Date.now()): CanvasSelection {
  return { ids: [...new Set(ids.map((id) => id.trim()).filter(Boolean))], at };
}

/** 过一遍 TTL；过期或为空直接返回 undefined。 */
export function freshSelection(
  selection: CanvasSelection | undefined,
  now: number = Date.now(),
  ttlMs: number = CANVAS_SELECTION_TTL_MS,
): CanvasSelection | undefined {
  if (!selection || selection.ids.length === 0) return undefined;
  if (now - selection.at > ttlMs) return undefined;
  return { ids: [...selection.ids], at: selection.at };
}

/** 只保留仍然存在的元素；全部失效时返回 undefined。 */
export function pruneSelection(
  selection: CanvasSelection | undefined,
  exists: (id: string) => boolean,
): CanvasSelection | undefined {
  if (!selection) return undefined;
  const ids = selection.ids.filter(exists);
  if (ids.length === 0) return undefined;
  return ids.length === selection.ids.length ? selection : { ids, at: selection.at };
}

/** 进程内选区表：键通常是「书 + 画布」，例如 `book-1:world-map`。 */
export interface CanvasSelectionStore {
  set(key: string, ids: readonly string[], now?: number): CanvasSelection | undefined;
  get(key: string, now?: number): CanvasSelection | undefined;
  /** 元素被删除后调用：从选区里摘掉这些 id。 */
  removeIds(key: string, ids: readonly string[]): void;
  clear(key: string): void;
}

export function createCanvasSelectionStore(ttlMs: number = CANVAS_SELECTION_TTL_MS): CanvasSelectionStore {
  const entries = new Map<string, CanvasSelection>();
  const prune = (now: number) => {
    for (const [key, entry] of entries) {
      if (now - entry.at > ttlMs) entries.delete(key);
    }
  };
  return {
    set(key, ids, now = Date.now()) {
      prune(now);
      const selection = createSelection(ids, now);
      if (selection.ids.length === 0) {
        entries.delete(key);
        return undefined;
      }
      entries.set(key, selection);
      return selection;
    },
    get(key, now = Date.now()) {
      const fresh = freshSelection(entries.get(key), now, ttlMs);
      if (!fresh) entries.delete(key);
      return fresh;
    },
    removeIds(key, ids) {
      const current = entries.get(key);
      if (!current) return;
      const drop = new Set(ids);
      const next = pruneSelection(current, (id) => !drop.has(id));
      if (next) entries.set(key, next);
      else entries.delete(key);
    },
    clear(key) {
      entries.delete(key);
    },
  };
}

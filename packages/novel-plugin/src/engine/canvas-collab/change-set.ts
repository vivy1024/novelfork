/**
 * 增删改计算：按 id 比较前后两份集合，得出 created / changed / removed 三组。
 */

import { CANVAS_MAX_CHANGED_IDS, type CanvasChangeSet } from "./types.js";

export const EMPTY_CHANGE_SET: CanvasChangeSet = Object.freeze({ created: [], changed: [], removed: [] });

/** 键序无关的稳定序列化，用于判断元素是否被改动。 */
export function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * 比较前后两组带 id 的元素。
 * @param equal 自定义相等判断（例如忽略纯展示字段）；缺省按稳定序列化比较。
 */
export function diffById<T>(
  before: readonly T[],
  after: readonly T[],
  idOf: (item: T) => string,
  equal: (a: T, b: T) => boolean = (a, b) => stableStringify(a) === stableStringify(b),
): CanvasChangeSet {
  const prev = new Map(before.map((item) => [idOf(item), item]));
  const next = new Map(after.map((item) => [idOf(item), item]));
  const created: string[] = [];
  const changed: string[] = [];
  const removed: string[] = [];
  for (const [id, item] of next) {
    const old = prev.get(id);
    if (old === undefined) created.push(id);
    else if (!equal(old, item)) changed.push(id);
  }
  for (const id of prev.keys()) {
    if (!next.has(id)) removed.push(id);
  }
  return { created, changed, removed };
}

/** 合并多组改动：同一 id 先建后改仍算新建；先建后删相互抵消；先删后建算修改。 */
export function mergeChangeSets(...sets: readonly CanvasChangeSet[]): CanvasChangeSet {
  const state = new Map<string, "created" | "changed" | "removed">();
  for (const set of sets) {
    for (const id of set.created) {
      state.set(id, state.get(id) === "removed" ? "changed" : "created");
    }
    for (const id of set.changed) {
      const current = state.get(id);
      if (current !== "created") state.set(id, "changed");
    }
    for (const id of set.removed) {
      if (state.get(id) === "created") state.delete(id);
      else state.set(id, "removed");
    }
  }
  const created: string[] = [];
  const changed: string[] = [];
  const removed: string[] = [];
  for (const [id, kind] of state) {
    (kind === "created" ? created : kind === "changed" ? changed : removed).push(id);
  }
  return { created, changed, removed };
}

export function changeSetSize(set: CanvasChangeSet): number {
  return set.created.length + set.changed.length + set.removed.length;
}

export function isEmptyChangeSet(set: CanvasChangeSet): boolean {
  return changeSetSize(set) === 0;
}

/** 版本摘要用的计数（对齐上游 added / updated / removed）。 */
export function countChangeSet(set: CanvasChangeSet): { added: number; updated: number; removed: number } {
  return { added: set.created.length, updated: set.changed.length, removed: set.removed.length };
}

/**
 * 回传给前端或模型前限制 id 数量（避免消息过大）；计数另行用 countChangeSet 从完整集合算。
 * 按 created → changed → removed 的顺序保留前 max 个。
 */
export function capChangeSet(
  set: CanvasChangeSet,
  max: number = CANVAS_MAX_CHANGED_IDS,
): { readonly changes: CanvasChangeSet; readonly truncated: boolean } {
  if (changeSetSize(set) <= max) return { changes: set, truncated: false };
  let budget = max;
  const take = (ids: readonly string[]) => {
    const slice = ids.slice(0, Math.max(0, budget));
    budget -= slice.length;
    return slice;
  };
  return { changes: { created: take(set.created), changed: take(set.changed), removed: take(set.removed) }, truncated: true };
}

/** 改动里涉及的全部 id（用于高亮）。 */
export function changeSetIds(set: CanvasChangeSet): string[] {
  return [...set.created, ...set.changed, ...set.removed];
}

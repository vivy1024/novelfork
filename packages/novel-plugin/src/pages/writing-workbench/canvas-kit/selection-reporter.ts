/**
 * 作者选区上报：画布选中变化防抖 300ms 后告诉服务端「作者当前选中了哪些元素」，
 * 叙述者读取画布时会附带它。删除元素时立即同步摘掉，不等防抖。
 *
 * 只是提示（best-effort）：上报失败不打扰作者，也不影响画布本身。
 */

import { useEffect, useMemo, useRef } from "react";

import { fetchJson } from "@/hooks/use-api";

export const SELECTION_REPORT_DEBOUNCE_MS = 300;

export interface SelectionReporterOptions {
  readonly delayMs?: number;
  readonly send: (ids: readonly string[]) => void | Promise<void>;
}

export interface SelectionReporter {
  /** 选中变化：防抖后上报。 */
  update(ids: readonly string[]): void;
  /** 元素被删除：若在选区内立即摘掉并上报。 */
  removeIds(ids: readonly string[]): void;
  /** 立即发出挂起的上报。 */
  flush(): void;
  /** 卸载：丢弃挂起的上报。 */
  dispose(): void;
  /** 当前（可能尚未发出的）选区。 */
  current(): readonly string[];
}

function normalize(ids: readonly string[]): string[] {
  return [...new Set(ids.map((id) => id.trim()).filter(Boolean))].sort();
}

export function createSelectionReporter(options: SelectionReporterOptions): SelectionReporter {
  const delayMs = options.delayMs ?? SELECTION_REPORT_DEBOUNCE_MS;
  let current: string[] = [];
  let lastSent: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const sendNow = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (disposed) return;
    const key = current.join("\u0000");
    if (key === lastSent) return;
    lastSent = key;
    try {
      const pending = options.send([...current]);
      if (pending && typeof (pending as Promise<void>).catch === "function") {
        (pending as Promise<void>).catch(() => {
          // 上报失败下次变化时重发
          lastSent = null;
        });
      }
    } catch {
      lastSent = null;
    }
  };

  return {
    update(ids) {
      if (disposed) return;
      current = normalize(ids);
      if (timer) clearTimeout(timer);
      timer = setTimeout(sendNow, delayMs);
    },
    removeIds(ids) {
      if (disposed || ids.length === 0) return;
      const drop = new Set(ids);
      if (!current.some((id) => drop.has(id))) return;
      current = current.filter((id) => !drop.has(id));
      sendNow();
    },
    flush: sendNow,
    dispose() {
      disposed = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
    current: () => current,
  };
}

export interface CanvasSelectionReporterInput {
  /** 上报地址；为空时不上报（例如只读视角）。 */
  readonly endpoint: string | null | undefined;
  /** 当前选中的元素 id。 */
  readonly selectedIds: readonly string[];
  /** 画布上仍然存在的元素 id；选区里有不在其中的 id 视为已删除，立即摘掉。 */
  readonly existingIds?: ReadonlySet<string>;
  readonly send?: (endpoint: string, ids: readonly string[]) => Promise<unknown>;
  readonly delayMs?: number;
}

function defaultSend(endpoint: string, ids: readonly string[]): Promise<unknown> {
  return fetchJson(endpoint, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids }),
  });
}

/** React 接入：选中变化防抖上报，元素删除时立即摘掉。 */
export function useCanvasSelectionReporter({
  endpoint,
  selectedIds,
  existingIds,
  send = defaultSend,
  delayMs,
}: CanvasSelectionReporterInput): void {
  const sendRef = useRef(send);
  sendRef.current = send;
  const reporter = useMemo(() => {
    if (!endpoint) return null;
    return createSelectionReporter({
      ...(delayMs !== undefined ? { delayMs } : {}),
      send: (ids) => sendRef.current(endpoint, ids).then(() => undefined),
    });
  }, [delayMs, endpoint]);

  useEffect(() => () => reporter?.dispose(), [reporter]);

  const selectedKey = normalize(selectedIds).join("\u0000");
  useEffect(() => {
    reporter?.update(selectedKey ? selectedKey.split("\u0000") : []);
  }, [reporter, selectedKey]);

  useEffect(() => {
    if (!reporter || !existingIds) return;
    const missing = reporter.current().filter((id) => !existingIds.has(id));
    if (missing.length > 0) reporter.removeIds(missing);
  }, [existingIds, reporter]);
}

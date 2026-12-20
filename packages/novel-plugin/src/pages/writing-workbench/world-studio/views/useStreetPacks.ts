import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchJson } from "@/lib/api-client";
import type { StreetAction, StreetStatus } from "../../../../engine/world-map/street-contract";

/** 默认只查本地清单；离开视图停止轮询，但安装在服务端继续。 */
export function useStreetPacks(bookId?: string) {
  const path = bookId ? `/api/books/${encodeURIComponent(bookId)}/world-map/streets` : undefined;
  const [status, setStatus] = useState<StreetStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const active = useRef<AbortController | null>(null);
  const refresh = useCallback(async (action?: StreetAction) => {
    if (!path || (!action && active.current && !active.current.signal.aborted)) return;
    active.current?.abort();
    const controller = active.current = new AbortController();
    setBusy(!!action);
    try {
      const next = await fetchJson<StreetStatus>(path, {
        signal: controller.signal, cache: "no-store",
        ...(action ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(action) } : {}),
      });
      if (controller.signal.aborted) return;
      setStatus((old) => {
        // 进度轮询不应触发 MapLibre 重建数据源。
        const same = old && next.installed.length === old.installed.length
          && next.installed.every((f, i) => f.id === old.installed[i].id && f.sha256 === old.installed[i].sha256
            && f.invalid === old.installed[i].invalid && f.build.key === old.installed[i].build.key);
        return same ? { ...next, installed: old.installed } : next;
      });
      setError(undefined);
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "无法读取地图包，请刷新后重试。");
    } finally {
      if (active.current === controller) active.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }, [path]);
  useEffect(() => {
    void refresh();
    return () => active.current?.abort();
  }, [refresh]);
  const phase = status?.job?.phase;
  useEffect(() => {
    if (!phase || busy || phase === "failed" || phase === "paused") return;
    const timer = window.setInterval(() => void refresh(), 1500);
    return () => window.clearInterval(timer);
  }, [phase, busy, refresh]);
  const files = useMemo(() => status?.installed.filter((file) => !file.invalid) ?? [], [status?.installed]);
  return { path, files, status, busy, error, onAction: refresh };
}

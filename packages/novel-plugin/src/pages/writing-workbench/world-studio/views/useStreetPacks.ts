import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchJson } from "@/lib/api-client";
import type { CbdbStatus } from "../../../../engine/world-map/cbdb-library.js";
import type { StreetAction, StreetStatus } from "../../../../engine/world-map/street-contract";

/** 每种资源独立请求；显式操作优先于轮询，关闭视图只终止客户端请求。 */
function usePackRequest<Status, Action>(path?: string, merge?: (old: Status | undefined, next: Status) => Status) {
  const [status, setStatus] = useState<Status>();
  const [pending, setPending] = useState<"action" | "import">();
  const [error, setError] = useState<string>();
  const active = useRef<AbortController | null>(null);
  const refresh = useCallback(async (action?: Action) => {
    if (!path || (!action && active.current && !active.current.signal.aborted)) return;
    active.current?.abort();
    const controller = active.current = new AbortController();
    const zip = action instanceof File ? action : undefined;
    setPending(zip ? "import" : action ? "action" : undefined);
    try {
      const next = await fetchJson<Status>(zip ? `${path}/import` : path, {
        signal: controller.signal, cache: "no-store",
        ...(action ? {
          method: "POST", headers: { "Content-Type": zip ? "application/zip" : "application/json" },
          body: zip ?? JSON.stringify(action),
        } : {}),
      });
      if (controller.signal.aborted) return;
      setStatus((old) => merge ? merge(old, next) : next);
      setError(undefined);
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "无法读取地图包，请刷新后重试。");
    } finally {
      if (active.current === controller) active.current = null;
      if (!controller.signal.aborted) setPending(undefined);
    }
  }, [path, merge]);
  useEffect(() => {
    setStatus(undefined);
    setError(undefined);
    void refresh();
    return () => active.current?.abort();
  }, [refresh]);
  return { status, busy: !!pending, pending, error, refresh };
}

/** 叙述者也可启动安装，因此面板打开时即使尚未安装，也要查询本地状态。 */
export function useCbdbPack(path: string) {
  const { status, pending, error, refresh } = usePackRequest<{ cbdb: CbdbStatus }, { action: "install" } | File>(path);
  useEffect(() => {
    const timer = window.setInterval(() => void refresh(), 1500);
    return () => window.clearInterval(timer);
  }, [refresh]);
  return { cbdb: status?.cbdb, pending, error, refresh };
}

function mergeStreetFiles(old: StreetStatus | undefined, next: StreetStatus) {
  // 进度轮询不应触发 MapLibre 重建数据源。
  const same = old && next.installed.length === old.installed.length
    && next.installed.every((f, i) => f.id === old.installed[i].id && f.sha256 === old.installed[i].sha256
      && f.invalid === old.installed[i].invalid && f.build.key === old.installed[i].build.key);
  return same ? { ...next, installed: old.installed } : next;
}

/** 默认只查本地清单；离开视图停止轮询，但安装在服务端继续。 */
export function useStreetPacks(bookId?: string) {
  const path = bookId ? `/api/books/${encodeURIComponent(bookId)}/world-map/streets` : undefined;
  const { status, busy, error, refresh } = usePackRequest<StreetStatus, StreetAction>(path, mergeStreetFiles);
  const phase = status?.job?.phase;
  useEffect(() => {
    if (!phase || busy || phase === "failed" || phase === "paused") return;
    const timer = window.setInterval(() => void refresh(), 1500);
    return () => window.clearInterval(timer);
  }, [phase, busy, refresh]);
  const files = useMemo(() => status?.installed.filter((file) => !file.invalid) ?? [], [status?.installed]);
  return { path, files, status, busy, error, onAction: refresh };
}

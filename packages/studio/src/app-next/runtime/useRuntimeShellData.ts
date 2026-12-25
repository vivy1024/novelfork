import { useCallback, useEffect, useRef, useState } from "react";

import { createRuntimeProductClient } from "./product-contract";
import { createRuntimeNarratorClient } from "./runtime-narrator-client";
import {
  loadRuntimeShellData,
  type RuntimeShellData,
  type RuntimeShellDataClient,
  type RuntimeShellNarratorClient,
} from "./shell-data";

export interface UseRuntimeShellDataResult extends Omit<RuntimeShellData, "error"> {
  readonly loading: boolean;
  readonly error: Error | null;
  readonly reload: () => Promise<void>;
}

const EMPTY_DATA: RuntimeShellData = {
  books: [],
  sessions: [],
  recentTabs: [],
  providerSummary: null,
  providerStatus: { hasUsableModel: false, label: "正在连接 Runtime" },
  storageIntegrity: null,
  error: null,
};

function shellDataFingerprint(data: RuntimeShellData): string {
  try {
    return JSON.stringify({
      books: data.books,
      sessions: data.sessions,
      recentTabs: data.recentTabs,
      providerSummary: data.providerSummary,
      providerStatus: data.providerStatus,
      storageIntegrity: data.storageIntegrity,
    });
  } catch {
    return String(Date.now());
  }
}

const FOCUS_REFRESH_THROTTLE_MS = 5_000;

/** Runtime-backed shell loader with focus and lightweight status refresh. */
export function useRuntimeShellData(
  client: RuntimeShellDataClient = createRuntimeProductClient(),
  narratorClient?: RuntimeShellNarratorClient,
  activeNarratorId?: string,
): UseRuntimeShellDataResult {
  const defaultNarratorClientRef = useRef<RuntimeShellNarratorClient | null>(null);
  if (!defaultNarratorClientRef.current) defaultNarratorClientRef.current = createRuntimeNarratorClient();
  const effectiveNarratorClient = narratorClient ?? defaultNarratorClientRef.current;
  const clientRef = useRef(client);
  const narratorClientRef = useRef(effectiveNarratorClient);
  const activeNarratorIdRef = useRef(activeNarratorId);
  clientRef.current = client;
  narratorClientRef.current = effectiveNarratorClient;
  activeNarratorIdRef.current = activeNarratorId;
  const [data, setData] = useState<RuntimeShellData>(EMPTY_DATA);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const fingerprintRef = useRef<string>(shellDataFingerprint(EMPTY_DATA));
  const lastRefreshAtRef = useRef<number>(0);

  const refresh = useCallback(async (showLoading: boolean) => {
    lastRefreshAtRef.current = Date.now();
    if (showLoading) setLoading(true);
    try {
      const next = await loadRuntimeShellData(
        clientRef.current,
        narratorClientRef.current,
        activeNarratorIdRef.current,
      );
      const nextFp = shellDataFingerprint(next);
      if (showLoading || nextFp !== fingerprintRef.current) {
        fingerprintRef.current = nextFp;
        setData(next);
      }
      setError((prev) => (prev === null ? prev : null));
    } catch (cause) {
      if (showLoading) {
        fingerprintRef.current = shellDataFingerprint(EMPTY_DATA);
        setData(EMPTY_DATA);
      }
      setError(cause instanceof Error ? cause : new Error(String(cause)));
    } finally {
      if (showLoading) setLoading(false);
    }
  }, []);

  const reload = useCallback(() => refresh(true), [refresh]);

  useEffect(() => {
    void reload();
  }, [activeNarratorId, reload]);

  useEffect(() => {
    const refreshInterval = () => {
      if (document.visibilityState === "visible") void refresh(false);
    };
    const refreshOnFocus = () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - lastRefreshAtRef.current < FOCUS_REFRESH_THROTTLE_MS) return;
      void refresh(false);
    };
    const interval = window.setInterval(refreshInterval, 15_000);
    window.addEventListener("focus", refreshOnFocus);
    document.addEventListener("visibilitychange", refreshOnFocus);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", refreshOnFocus);
      document.removeEventListener("visibilitychange", refreshOnFocus);
    };
  }, [refresh]);

  return { ...data, loading, error, reload };
}

/**
 * 搜索跳转后的「回到原位置」快照栈与工作台回跳横幅组件
 *
 * 设计考量：
 * - 作者从搜索面板跳到另一章、某条角色卡、地图或另一本书后，常需核对完一句话立即回到刚才动笔的位置；
 * - 维护有界 LIFO 快照栈（默认最多保留 10 步），记录原书、原视图、原章节、原光标选区与滚动偏移；
 * - 既可在 `UnifiedSearchDialog` 面板头部直接点「回到原位置」（或按 `Alt+Left`），
 *   也可由宿主在编辑区顶栏挂载独立的 `<SearchReturnBanner />` 提供无遮挡一键回跳。
 */
import React, { useCallback, useRef, useState } from "react";
import { CornerUpLeft, X } from "lucide-react";
import type {
  UseSearchReturnHistoryReturn,
  WorkbenchOriginSnapshot,
} from "./types";

const MAX_ORIGIN_HISTORY = 10;

let snapshotCounter = 0;

export function useSearchReturnHistory(
  maxEntries: number = MAX_ORIGIN_HISTORY,
): UseSearchReturnHistoryReturn {
  const [stack, setStack] = useState<WorkbenchOriginSnapshot[]>([]);
  const stackRef = useRef<WorkbenchOriginSnapshot[]>([]);

  const pushOrigin = useCallback(
    (input: Omit<WorkbenchOriginSnapshot, "id" | "capturedAt">): WorkbenchOriginSnapshot => {
      snapshotCounter += 1;
      const entry: WorkbenchOriginSnapshot = {
        ...input,
        id: `search-origin-${Date.now()}-${snapshotCounter}`,
        capturedAt: Date.now(),
      };
      const prev = stackRef.current;
      const top = prev[0];
      const next =
        top &&
        top.bookId === entry.bookId &&
        top.activeTabId === entry.activeTabId &&
        top.chapterNumber === entry.chapterNumber &&
        top.activeView === entry.activeView &&
        top.centerOverlay === entry.centerOverlay &&
        top.selection?.from === entry.selection?.from &&
        top.selection?.to === entry.selection?.to
          ? [entry, ...prev.slice(1)]
          : [entry, ...prev].slice(0, Math.max(1, maxEntries));
      stackRef.current = next;
      setStack(next);
      return entry;
    },
    [maxEntries],
  );

  const popOrigin = useCallback((): WorkbenchOriginSnapshot | null => {
    const prev = stackRef.current;
    if (prev.length === 0) return null;
    const popped = prev[0]!;
    const next = prev.slice(1);
    stackRef.current = next;
    setStack(next);
    return popped;
  }, []);

  const dismissLatest = useCallback(() => {
    const prev = stackRef.current;
    if (prev.length === 0) return;
    const next = prev.slice(1);
    stackRef.current = next;
    setStack(next);
  }, []);

  const clear = useCallback(() => {
    stackRef.current = [];
    setStack([]);
  }, []);

  const latestOrigin = stack[0] ?? null;

  return {
    stack,
    latestOrigin,
    canReturn: latestOrigin !== null,
    pushOrigin,
    popOrigin,
    dismissLatest,
    clear,
  };
}

export interface SearchReturnBannerProps {
  history: UseSearchReturnHistoryReturn;
  onRestore: (snapshot: WorkbenchOriginSnapshot) => void | Promise<void>;
  className?: string;
}

/**
 * 可选挂载在工作台顶栏或稿纸上方的轻量回跳提示条（热区 ≥ 32px）
 */
export function SearchReturnBanner({
  history,
  onRestore,
  className = "",
}: SearchReturnBannerProps) {
  const latest = history.latestOrigin;
  if (!latest) return null;

  const handleReturn = () => {
    const snapshot = history.popOrigin();
    if (snapshot) {
      void onRestore(snapshot);
    }
  };

  return (
    <div
      role="region"
      aria-label="搜索跳转回退"
      data-testid="search-return-banner"
      className={`flex items-center justify-between gap-2 border-b border-border bg-muted/50 px-3 py-1 text-xs text-foreground ${className}`}
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className=" truncate text-muted-foreground">
          已从 <strong className="font-medium text-foreground">{latest.label}</strong> 跳转至此
        </span>
        {history.stack.length > 1 && (
          <span className="shrink-0 tabular-nums text-2xs text-muted-foreground">
            （共 {history.stack.length} 步可回退）
          </span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          onClick={handleReturn}
          data-testid="search-return-trigger"
          className="inline-flex min-h-8 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium text-primary transition-colors duration-150 ease-out hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
          title="回到搜索跳转前的位置 (Alt+←)"
        >
          <CornerUpLeft className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>回到原位置</span>
          <kbd className="ml-0.5 rounded border border-border bg-background px-1 py-0.5 font-mono text-2xs text-muted-foreground">
            Alt+←
          </kbd>
        </button>
        <button
          type="button"
          onClick={history.dismissLatest}
          aria-label="关闭回跳提示"
          data-testid="search-return-dismiss"
          className="inline-flex min-h-8 min-w-8 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 ease-out hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

/**
 * 本书设置 › 本书节奏：三个有名字的档位单选，选中即保存。
 *
 * - 档位定义（名字、一句话说明、对应的内置数值）只在 engine/pacing-profile/presets.ts；这里只显示名字和说明，
 *   不显示任何章数 / 字数阈值。
 * - 读取 GET /api/books/:bookId/pacing-profile 的 pacingPreset；保存 PUT /api/books/:bookId/pacing-preset。
 * - 自定义生效或有停用设置可恢复时显示「自定义（保持原样）」。
 * - 叙述者也能经 writing.method pace 改档位：收到本书的写作进度事件（settings 范围）就重读。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, Loader2 } from "lucide-react";
import { fetchJson } from "@/hooks/use-api";

import {
  CUSTOM_PACING_PRESET_DESCRIPTION,
  CUSTOM_PACING_PRESET_LABEL,
  PACING_PRESETS,
  PACING_PRESET_IDS,
  RESTORE_CUSTOM_PACING_DESCRIPTION,
  isPacingPresetSelection,
  type PacingPresetSelection,
} from "../../../engine/pacing-profile/presets";
import {
  WRITING_PROGRESS_EVENT,
  dispatchWritingProgress,
  writingProgressBookId,
  writingProgressMatchesScope,
} from "../writing-progress-event";

const SAVED_NOTICE_MS = 2_500;

type PacingSettings = { readonly selection: PacingPresetSelection; readonly hasInactiveCustomPacing: boolean };

function readSettings(payload: unknown, fallback: PacingPresetSelection): PacingSettings {
  const config = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  return {
    selection: isPacingPresetSelection(config.pacingPreset) ? config.pacingPreset : fallback,
    hasInactiveCustomPacing: config.hasInactiveCustomPacing === true,
  };
}

type SaveState =
  | { readonly state: "idle" | "saving" | "saved" }
  | { readonly state: "error"; readonly message: string };

export interface BookPacingSectionProps {
  readonly bookId: string;
}

export function BookPacingSection({ bookId }: BookPacingSectionProps) {
  const [settings, setSettings] = useState<PacingSettings | null>(null);
  const selection = settings?.selection;
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [save, setSave] = useState<SaveState>({ state: "idle" });
  const [reloadToken, setReloadToken] = useState(0);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => { if (savedTimerRef.current) clearTimeout(savedTimerRef.current); }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    fetchJson<unknown>(`/api/books/${encodeURIComponent(bookId)}/pacing-profile`)
      .then((payload) => {
        if (cancelled) return;
        setSettings(readSettings(payload, "standard"));
        setLoadError(null);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setLoadError(cause instanceof Error ? cause.message : "读取失败");
        setLoading(false);
      });
    return () => { cancelled = true; };
  }, [bookId, reloadToken]);

  // 叙述者改了档位（writing.method pace）或别处改了本书设置时重读。
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handler = (event: Event) => {
      const eventBookId = writingProgressBookId(event);
      if (eventBookId && eventBookId !== bookId) return;
      if (!writingProgressMatchesScope(event, ["settings"])) return;
      if ((event as CustomEvent<{ reason?: string }>).detail?.reason === "book-pacing") return;
      setReloadToken((token) => token + 1);
    };
    window.addEventListener(WRITING_PROGRESS_EVENT, handler);
    return () => window.removeEventListener(WRITING_PROGRESS_EVENT, handler);
  }, [bookId]);

  const choose = useCallback(async (preset: PacingPresetSelection) => {
    if (preset === selection || loading || save.state === "saving") return;
    setSave({ state: "saving" });
    if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    try {
      const payload = await fetchJson<unknown>(`/api/books/${encodeURIComponent(bookId)}/pacing-preset`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ preset }),
      });
      setSettings(readSettings(payload, preset));
      setLoadError(null);
      setSave({ state: "saved" });
      savedTimerRef.current = setTimeout(() => setSave({ state: "idle" }), SAVED_NOTICE_MS);
      // 伏笔提醒、断档、高潮间隔都按档位换算：通知已打开的看板、伏笔中心与写作视图重读。
      dispatchWritingProgress({ reason: "book-pacing", bookId, scopes: ["settings", "hooks", "outline"] });
    } catch (cause) {
      setSave({ state: "error", message: cause instanceof Error ? cause.message : "未知错误" });
    }
  }, [bookId, loading, save.state, selection]);

  const disabled = loading || save.state === "saving";
  const options: readonly PacingPresetSelection[] = selection === "custom" || settings?.hasInactiveCustomPacing
    ? [...PACING_PRESET_IDS, "custom"]
    : PACING_PRESET_IDS;

  return (
    <div className="flex flex-col gap-3" data-testid="book-pacing">
      <div className="flex items-center justify-between gap-2">
        <h2 id="book-pacing-label" className="text-sm font-semibold text-foreground">本书节奏</h2>
        <span role="status" aria-live="polite" data-testid="book-pacing-status" className="text-2xs">
          {save.state === "saving" ? <span className="text-muted-foreground">保存中…</span> : null}
          {save.state === "saved" ? <span className="text-success">已保存</span> : null}
        </span>
      </div>
      <p id="book-pacing-hint" className="-mt-2 text-xs text-muted-foreground">
        档位决定伏笔、剧情断档和高潮间隔的提醒早晚，不会改动正文。也可以让叙述者帮你选。
      </p>
      {loading && !settings ? (
        <div className="flex justify-center py-3"><Loader2 className="size-4 animate-spin text-muted-foreground motion-reduce:animate-none" aria-label="正在读取本书节奏" /></div>
      ) : (
        <div className="grid gap-2" role="radiogroup" aria-labelledby="book-pacing-label" aria-describedby="book-pacing-hint" aria-busy={disabled}>
          {options.map((id) => {
            const checked = selection === id;
            const { label, description } = id === "custom"
              ? { label: CUSTOM_PACING_PRESET_LABEL, description: checked ? CUSTOM_PACING_PRESET_DESCRIPTION : RESTORE_CUSTOM_PACING_DESCRIPTION }
              : PACING_PRESETS[id];
            return (
              <label
                key={id}
                data-testid={`book-pacing-option-${id}`}
                data-checked={checked || undefined}
                className={`flex min-h-8 cursor-pointer items-start gap-2 rounded-lg border px-3 py-2 transition-colors duration-150 ease-out has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring motion-reduce:transition-none ${
                  checked ? "border-primary bg-primary/5" : "border-border hover:bg-muted/40"
                } ${disabled ? "cursor-wait" : ""}`}
              >
                <input
                  type="radio"
                  name={`book-pacing-${bookId}`}
                  value={id}
                  checked={checked}
                  disabled={disabled}
                  onChange={() => void choose(id)}
                  className="mt-0.5 size-3.5 shrink-0 accent-primary"
                />
                <span className="flex flex-col gap-0.5">
                  <span className="text-sm text-foreground">{label}</span>
                  <span className="text-xs text-muted-foreground">{description}</span>
                </span>
              </label>
            );
          })}
        </div>
      )}
      {loadError ? (
        <p role="alert" className="flex items-start gap-1 text-xs text-destructive">
          <AlertCircle className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
          <span>本书节奏读取失败：{loadError}</span>
        </p>
      ) : null}
      {save.state === "error" ? (
        <p role="alert" data-testid="book-pacing-error" className="flex items-start gap-1 text-xs text-destructive">
          <AlertCircle className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
          <span>本书节奏没有保存：{save.message}</span>
        </p>
      ) : null}
    </div>
  );
}

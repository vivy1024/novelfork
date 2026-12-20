import { useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { fetchJson } from "@/hooks/use-api";
import { computeParagraphDiffHunks, applyParagraphDiffHunks } from "./resource-viewers/paragraph-diff";
import type { ChapterSnapshot } from "./use-resource-autosave";

interface Props {
  bookId?: string;
  chapterNumber?: number;
  path?: string | null;
  manuscriptId?: string | null;
  content: string;
  notice: string | null;
  recovered: boolean;
  disabled: boolean;
  onEdit: (text: string) => void;
  onResolve: (snapshot: ChapterSnapshot, discard: boolean) => void;
}

/** 直接在原稿纸上改，不建第二个可编辑副本。核对期间暂停自动保存。 */
export function ChapterConflict({ bookId, chapterNumber, path, manuscriptId, content, notice, recovered, disabled, onEdit, onResolve }: Props) {
  const [latest, setLatest] = useState<ChapterSnapshot>();
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");
  const [discarding, setDiscarding] = useState<string | null>(null);
  const [showCopy, setShowCopy] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const hunks = useMemo(() => latest ? computeParagraphDiffHunks(content, latest.content) : [], [latest, content]);
  const load = async () => {
    if (!bookId || reading) return;
    setReading(true);
    setDiscarding(null);
    setError("");
    setLatest(undefined);
    try {
      const endpoint = path ? `files/read?path=${encodeURIComponent(path)}` : `chapters/${chapterNumber}`;
      const result = await fetchJson<ChapterSnapshot>(`/api/books/${encodeURIComponent(bookId)}/${endpoint}`);
      if (typeof result?.content !== "string" || !result.chapterContentHash) throw new Error("未读到完整正文或版本，请重试。");
      setLatest(result);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setReading(false);
    }
  };
  const busy = disabled || reading;
  const replaced = latest?.manuscriptId !== undefined && manuscriptId !== undefined && latest.manuscriptId !== manuscriptId;
  return (
    <section data-slot="chapter-conflict" aria-label="核对正文" className="max-h-[45%] shrink-0 overflow-y-auto bg-warning/10 px-3 py-2 text-xs text-foreground [&_button]:min-h-8">
      <p role="alert">{recovered ? "已找回此窗口的临时稿。" : notice} 未保存的正文仍在稿纸中。核对前不会自动保存。</p>
      <div className="flex flex-wrap items-center gap-1">
        {bookId && (path || chapterNumber) ? (
          <Button type="button" size="sm" variant="ghost" ref={trigger} disabled={busy} onClick={() => void load()}>
            {reading ? "读取中…" : latest ? "重新读取" : "对比最新正文"}
          </Button>
        ) : null}
        <Button type="button" size="sm" variant="ghost" aria-expanded={showCopy} onClick={() => setShowCopy(!showCopy)}>复制本地稿</Button>
        {latest && (discarding === content ? <>
          <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={() => onResolve(latest, true)}>确认放弃本地稿</Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setDiscarding(null)}>取消</Button>
        </> : <>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setDiscarding(content)}>改用磁盘稿</Button>
          {!replaced && <Button type="button" size="sm" disabled={busy} onClick={() => onResolve(latest, false)}>保存核对稿</Button>}
        </>)}
      </div>
      {showCopy && <textarea readOnly aria-label="本地稿原文" value={content} className="min-h-24 w-full bg-background p-2" onFocus={event => event.currentTarget.select()} />}
      {error && <p role="alert">{error} 本地稿未变，可重试或复制留存。</p>}
      {replaced ? <p role="status">同一章号已换稿。为避免覆盖新稿，请先复制要保留的文字，再改用磁盘稿。</p> : latest && (
        <p role="status" className="tabular-nums text-muted-foreground">{hunks.length ? `共 ${hunks.length} 处不同。可逐处采用磁盘段落，或直接在下方稿纸改写。保存核对稿将替换磁盘正文。` : "两稿段落一致，可结束核对。"}</p>
      )}
      {hunks.map(hunk => (
        <div key={hunk.id} className="mt-2 flex flex-wrap gap-2 bg-background/80 p-2">
          <div className="min-w-0 flex-[1_1_12rem]">
            <span className="font-medium tabular-nums">本地稿 · 第 {hunk.originalStart + 1} 行</span>
            <p className="whitespace-pre-wrap break-words leading-relaxed">{hunk.originalLines.join("\n") || "（空）"}</p>
          </div>
          <div className="min-w-0 flex-[1_1_12rem]">
            <span className="font-medium">磁盘稿</span>
            <p className="whitespace-pre-wrap break-words leading-relaxed">{hunk.revisedLines.join("\n") || "（空）"}</p>
            {!replaced && <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => {
              onEdit(applyParagraphDiffHunks(content, hunks, id => id === hunk.id));
              trigger.current?.focus();
            }}>采用此处磁盘稿</Button>}
          </div>
        </div>
      ))}
    </section>
  );
}

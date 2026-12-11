import { useState } from "react";

import type { ChapterRippleBlueprint } from "../continuity-check-client";

export interface ChapterRippleNoticeProps {
  readonly bookId: string;
  readonly editedChapter: number;
  readonly affectedBlueprints: readonly ChapterRippleBlueprint[];
  readonly onAskNarratorCheckBlueprints: (prompt: string) => Promise<void> | void;
  readonly onDismiss: () => void;
}

export function ChapterRippleNotice({
  bookId,
  editedChapter,
  affectedBlueprints,
  onAskNarratorCheckBlueprints,
  onDismiss,
}: ChapterRippleNoticeProps) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  if (affectedBlueprints.length === 0) return null;

  async function requestCheck() {
    setPending(true);
    setError(false);
    try {
      const chapters = affectedBlueprints.map(({ chapterNumber, title, blueprintSummary, sharedEntities }) =>
        `- 第 ${chapterNumber} 章 ${title}｜共用人物或线索：${sharedEntities.join("、")}${blueprintSummary ? `｜章纲摘录：${blueprintSummary}` : ""}`);
      await onAskNarratorCheckBlueprints([
        `第 ${editedChapter} 章修改后，请只检查下列后续未写章纲是否仍然成立。`,
        "逐章列出受影响的人物或线索和建议；只给检查结果，不要写入或修改任何文件、章纲或已写正文。",
        ...chapters,
      ].join("\n"));
    } catch {
      setError(true);
    } finally {
      setPending(false);
    }
  }

  return (
    <aside aria-label="后续章纲检查" data-book-id={bookId} className="flex flex-wrap items-center justify-between gap-x-3 rounded-md bg-muted/50 px-3 py-1">
      <p role="status" className="text-xs leading-5 tabular-nums text-foreground/90">
        第 {editedChapter} 章已修改，后续有 {affectedBlueprints.length} 章未写章纲涉及相同人物/线索。
      </p>
      <div className="flex flex-wrap items-center">
        <button type="button" onClick={() => void requestCheck()} disabled={pending} className="min-h-8 rounded px-2 text-xs font-medium text-primary hover:bg-primary/10 disabled:opacity-60">
          让 AI 检查后续章纲（不改已写正文）
        </button>
        <button type="button" onClick={onDismiss} className="min-h-8 rounded px-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground">
          忽略
        </button>
      </div>
      {error ? <p role="alert" className="w-full pb-1 text-xs text-destructive">未能发送检查请求，请重试。</p> : null}
    </aside>
  );
}

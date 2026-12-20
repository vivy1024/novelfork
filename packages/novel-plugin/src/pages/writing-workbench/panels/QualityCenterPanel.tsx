/** 历史 quality 链接仍可打开事实核对，不再加载评分或趋势。 */
import { LiteHealthAndFactsPanel } from "../LiteHealthAndFactsPanel";
import { NarrativeConsistencyPanel } from "../NarrativeConsistencyPanel";

export interface QualityCenterPanelProps {
  readonly bookId: string;
  /** 只体检到这一章为止（透传一致性体检）。 */
  readonly currentChapter?: number;
  /** 当前章正文（供章后事实与连续性定位联动）。 */
  readonly chapterContent?: string;
  /** 一致性体检 findings 点击跳章。 */
  readonly onJumpToChapter?: (chapterNumber: number, quote?: string) => void;
  /** 一致性体检条目点击跳经纬卡。 */
  readonly onOpenJingweiEntry?: (entryId: string) => boolean;
  /** 发送针对性修复指令到右侧叙述者。 */
  readonly onSendToNarrator?: (prompt: string) => void | Promise<void>;
}

export function QualityCenterPanel({
  bookId,
  currentChapter,
  chapterContent,
  onJumpToChapter,
  onOpenJingweiEntry,
  onSendToNarrator,
}: QualityCenterPanelProps) {
  return (
    <section aria-label="事实核对" className="flex h-full min-h-0 flex-col gap-4 overflow-y-auto p-3" data-testid="quality-center-panel">
      <LiteHealthAndFactsPanel
        bookId={bookId}
        {...(currentChapter !== undefined ? { currentChapter } : {})}
        {...(chapterContent !== undefined ? { content: chapterContent } : {})}
        {...(onJumpToChapter ? { onOpenChapter: onJumpToChapter } : {})}
        {...(onSendToNarrator ? { onSendToNarrator } : {})}
      />
      <NarrativeConsistencyPanel
        bookId={bookId}
        currentChapter={currentChapter}
        onJumpToChapter={onJumpToChapter}
        onOpenJingweiEntry={onOpenJingweiEntry}
      />
    </section>
  );
}

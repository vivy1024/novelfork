export type ChapterStageStatus = "uncommitted" | "unsettled" | "stale" | "fresh" | "unknown";

export interface ChapterStageDisplay {
  readonly pillLabel: string | null;
  readonly pillClassName: string | null;
  readonly badgeLabel: string | null;
  readonly badgeClassName: string | null;
  readonly overviewLabel: string;
}

const STAGE_DISPLAY_MAP: Record<Exclude<ChapterStageStatus, "unknown">, ChapterStageDisplay> = {
  uncommitted: {
    pillLabel: "草稿未入库",
    pillClassName: "bg-warning/15 text-warning",
    badgeLabel: "阶段：草稿未入库 · 未更新记忆",
    badgeClassName: "border-warning/40 bg-warning/10 text-warning",
    overviewLabel: "草稿未入库（已保存正文，尚未入库与更新记忆）",
  },
  unsettled: {
    pillLabel: "未结算",
    pillClassName: "bg-info/15 text-info",
    badgeLabel: "阶段：已入库 · 待更新记忆",
    badgeClassName: "border-info/40 bg-info/10 text-info",
    overviewLabel: "已入库（正文已保存，待更新记忆）",
  },
  stale: {
    pillLabel: "记忆过期",
    pillClassName: "bg-warning/15 text-warning",
    badgeLabel: "阶段：已改稿 · 记忆待更新",
    badgeClassName: "border-warning/40 bg-warning/10 text-warning",
    overviewLabel: "已改稿（正文已保存，记忆需更新）",
  },
  fresh: {
    pillLabel: null,
    pillClassName: null,
    badgeLabel: "阶段：已入库并更新记忆",
    badgeClassName: "border-primary/30 bg-primary/10 text-primary",
    overviewLabel: "已入库并更新记忆",
  },
};

const UNKNOWN_STAGE_DISPLAY: ChapterStageDisplay = {
  pillLabel: null,
  pillClassName: null,
  badgeLabel: "阶段：未获取到状态",
  badgeClassName: "border-border bg-muted/40 text-muted-foreground",
  overviewLabel: "未获取到状态",
};

export function isKnownChapterStageStatus(value: unknown): value is Exclude<ChapterStageStatus, "unknown"> {
  return value === "uncommitted" || value === "unsettled" || value === "stale" || value === "fresh";
}

export function getChapterStageDisplay(stage?: ChapterStageStatus | string | null): ChapterStageDisplay | null {
  if (!stage) return null;
  if (isKnownChapterStageStatus(stage)) {
    return STAGE_DISPLAY_MAP[stage];
  }
  if (stage === "unknown") {
    return UNKNOWN_STAGE_DISPLAY;
  }
  return null;
}

export function resolveOverviewChapterStatus(
  item: { readonly chapterNumber?: number; readonly sourceChapter?: number; readonly status?: string },
  chapterStageSummary?: Readonly<Record<number, ChapterStageStatus>>,
): string {
  const chapter = item.chapterNumber ?? item.sourceChapter;
  const stageFromSummary = chapter === undefined ? undefined : chapterStageSummary?.[chapter];
  if (isKnownChapterStageStatus(stageFromSummary)) {
    return STAGE_DISPLAY_MAP[stageFromSummary].overviewLabel;
  }

  const rawStatus = typeof item.status === "string" ? item.status.trim() : "";
  if (isKnownChapterStageStatus(rawStatus)) {
    return STAGE_DISPLAY_MAP[rawStatus].overviewLabel;
  }
  if (rawStatus && rawStatus.toLowerCase() !== "unknown") {
    return rawStatus;
  }
  return UNKNOWN_STAGE_DISPLAY.overviewLabel;
}

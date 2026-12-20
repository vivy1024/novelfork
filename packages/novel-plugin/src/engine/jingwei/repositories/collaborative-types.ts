export type EntrySource = "user" | "agent-write" | "auto-settle" | "system-init" | "ai-enrich";
export type ConflictStatus = "none" | "pending" | "resolved";

/** @deprecated 仅用于读取旧 revision_history JSON；新历史以 jingwei_revision 为权威。 */
export interface EntryRevision {
  timestamp: string;
  source: EntrySource;
  changedFields: string[];
  previousSnapshot?: string;
}

export interface JingweiRevisionSnapshot {
  /** 写入前版本。旧快照仍可人工恢复，但不作自动撤销凭据。 */
  version?: number;
  title: string;
  contentMd: string;
  summaryMd: string | null;
  category: string;
  layer: "canon" | "dynamic" | "reference";
  status: "draft" | "confirmed" | "needs-review";
  fields: Record<string, unknown>;
  tags: string[];
  aliases: string[];
  /** 条目稳定唯一标识；旧 snapshot 可能缺失此字段 */
  entryKey?: string | null;
  /** 条目出处引用；旧 snapshot 可能缺失此字段 */
  sourceRefs?: Array<{ chapterNumber: number; excerpt: string }>;
  relatedChapterNumbers: number[];
  relatedEntryIds: string[];
  visibilityRule: {
    type: "tracked" | "global" | "nested";
    visibleAfterChapter?: number;
    visibleUntilChapter?: number;
    keywords?: string[];
    parentEntryIds?: string[];
  };
  participatesInAi: boolean;
  tokenBudget: number | null;
  priorityTier: "core" | "relevant" | "reference" | "auto";
  importance: number;
  summaryL0: string | null;
  sectionId: string;
  parentId: string | null;
  sortOrder: number;
  lifecycle: string;
}

export interface JingweiRevisionRecord {
  id: string;
  entryId: string;
  bookId: string;
  contentMd: string;
  category: string | null;
  layer: string | null;
  snapshot: JingweiRevisionSnapshot | null;
  reason: string | null;
  changedBy: string;
  createdAt: Date;
}

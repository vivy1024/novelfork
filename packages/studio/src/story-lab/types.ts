export type FactStatus = "occurred" | "planned" | "no_evidence";

export type LabTabId = "b2" | "b3" | "b4" | "b5";

export type StoryLabThemeId = "gaozhi" | "shuhan" | "yegeng" | "zhusha" | "ruyao";

export interface EvidenceRef {
  /** 1-based chapter number (1-3 for occurred text, 4 for planned outline) */
  chapterNumber: number;
  /** Exact verbatim substring in the chapter or outline */
  quote: string;
  /** Short label shown on the citation chip */
  label: string;
  /** Distinguishes occurred text from planned blueprint or missing evidence */
  status: FactStatus;
}

export interface SampleChapter {
  number: number;
  title: string;
  status: "occurred" | "planned";
  content: string;
  paragraphs: string[];
  goal: string;
  conflict: string;
  outcome: string;
  hook: string;
  scenes?: string[];
  continuityNote?: string;
}

export interface SampleBookSnapshot {
  id: string;
  title: string;
  premise: string;
  genre: string;
  tone: string;
  volumeTitle: string;
  chapters: readonly SampleChapter[];
  rules: readonly { id: string; title: string; summary: string }[];
}

/**
 * B5（文学审读实验）插槽契约。
 * `./ReadingExperiment.tsx` 由主代理独占实现；默认导出或具名导出 `ReadingExperiment` 均可被宿主识别。
 */
export interface ReadingExperimentProps {
  /** 隔离样书《雾港巡夜人》的同一组原文与元数据快照（只读） */
  book: SampleBookSnapshot;
  /** 当前全局主题与明暗模式 */
  theme: StoryLabThemeId;
  isDark: boolean;
  /** 跳转到全局原文证据抽屉并高亮指定引用 */
  onOpenEvidence: (evidence: EvidenceRef) => void;
}

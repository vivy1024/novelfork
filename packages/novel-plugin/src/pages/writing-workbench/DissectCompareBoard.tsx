/**
 * 多书横评工作台（DissectCompareBoard）：
 * - 全链路使用「书种 + 书名」（kind + slug）联合身份，支持同名小说与同名知识书同时参与横评（保持 2–3 本点选顺序）；
 * - 支持三种对照透镜：「报告横评（不传 chapterOrdinal）」「同章/同节原文对照（传 1-based chapterOrdinal）」「扫描指标速览（明确标注非 AI 结论）」；
 * - 支持四种分析维度（opening 开篇切入 / pacing 推进与节奏 / dialogue 对白与叙述 / hooks 悬念与钩子）；
 * - 知识书按维度匹配《本书精华》与《方法论清单》，诚实区分「专项报告」「知识书方法论专项」「通用节选，未匹配专项条目」与「同章/同节原文」；
 * - 知识书严格使用「节」，小说严格使用「章」，回跳原书与章节携带明确 bookKind，不误跳同名异种书。
 */

import { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  BarChart3,
  BookOpenText,
  ChevronLeft,
  ChevronRight,
  Columns2,
  ExternalLink,
  FileText,
  Loader2,
  PenLine,
  Quote,
  Scale,
  Settings,
  Sparkles,
  Square,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { DissectChapterSummaryMetric, DissectMeta, DissectNode } from "../../engine/dissect-library/dissect-library";
import { DissectMarkdown } from "./dissect-reader/DissectMarkdown";
import type { ReadingBookInfo, ReadingDocEntry } from "./dissect-reader/reading-model";

export type StudyFocusDimension = "opening" | "pacing" | "dialogue" | "hooks";
export type CompareLens = "report" | "chapter" | "metrics";
export type DissectBookKind = "novel" | "knowledge";

export interface DissectBookIdentity {
  readonly slug: string;
  readonly kind: DissectBookKind;
}

export const COMPARE_DIMENSION_META: Readonly<
  Record<StudyFocusDimension, { readonly label: string; readonly reportTitle: string }>
> = {
  opening: { label: "开篇设计", reportTitle: "开篇分析" },
  pacing: { label: "节奏控制", reportTitle: "骨架与节奏" },
  dialogue: { label: "对白设计", reportTitle: "节奏" },
  hooks: { label: "悬念与钩子", reportTitle: "情绪与钩子" },
};

export interface StudyComparisonSample {
  readonly slug: string;
  readonly kind: DissectBookKind;
  readonly title: string;
  readonly metrics?: {
    readonly words: number;
    readonly dialogueRatio?: number;
    readonly rhythmScore?: number;
    readonly hookCount?: number;
  };
}

export interface StudyComparisonData {
  readonly slugs: readonly string[];
  readonly focusDimension?: StudyFocusDimension;
  readonly chapterOrdinal?: number;
  readonly samples: readonly StudyComparisonSample[];
}

export interface StudyComparisonOutcome {
  readonly reply: string;
  readonly notePath?: string;
  readonly comparison?: StudyComparisonData;
}

export interface CompareSelectionSnapshot {
  readonly slugs: readonly string[];
  readonly bookKinds: readonly DissectBookKind[];
  readonly lens: CompareLens;
  readonly chapterOrdinal?: number;
  readonly focusDimension: StudyFocusDimension;
}

export interface CompareRunState {
  readonly status: "idle" | "running" | "stopping" | "stopped" | "error" | "done";
  readonly error?: string;
  readonly errorCode?: string;
  readonly outcome?: StudyComparisonOutcome | null;
}

export interface CompareBookEntry {
  readonly node: DissectNode;
  readonly info: ReadingBookInfo;
}

/** 与后端 validateChat 完全一致的联合去重键：bookKind + NFC 小写书名。 */
export function dissectIdentityKey(kind: DissectBookKind, slug: string): string {
  return `${kind}\0${slug.normalize().toLowerCase()}`;
}

/** 精确区分同名异种书的稳定键（用于 React key、缓存键与 sessionStorage 记忆）。 */
export function dissectEntryKey(entry: Pick<ReadingBookInfo, "slug" | "kind">): string {
  return `${entry.kind}:${entry.slug.normalize()}`;
}

export function unitLabelForKind(kind: DissectBookKind): "章" | "节" {
  return kind === "knowledge" ? "节" : "章";
}

/** 根据后端返回的真实 sample.title 与 chapterOrdinal 分类取材性质，绝不猜测或包装通用节选为专项。 */
export function classifyComparisonSample(
  sample: StudyComparisonSample,
  chapterOrdinal?: number,
): {
  readonly label: string;
  readonly tone: "chapter" | "knowledge-focused" | "generic-fallback" | "novel-report";
} {
  if (typeof chapterOrdinal === "number" && chapterOrdinal >= 1) {
    const unit = unitLabelForKind(sample.kind);
    return { label: `第 ${chapterOrdinal} ${unit}原文对照`, tone: "chapter" };
  }
  if (sample.title.includes("通用节选，未匹配专项条目")) {
    return { label: "通用节选 · 未匹配专项条目", tone: "generic-fallback" };
  }
  if (sample.kind === "knowledge") {
    const hasDimensionTag = sample.title.includes(" · ") || sample.title.includes("方法论清单");
    return {
      label: hasDimensionTag ? "知识书方法论专项" : "知识书精华报告",
      tone: "knowledge-focused",
    };
  }
  return { label: "专项报告取材", tone: "novel-report" };
}

interface BookCompareSnapshot {
  readonly key: string;
  readonly slug: string;
  readonly kind: DissectBookKind;
  readonly loading: boolean;
  readonly error: string | null;
  readonly meta: DissectMeta | null;
  readonly chapters: readonly DissectChapterSummaryMetric[];
  readonly reportContent: string | null;
  readonly reportTitle: string;
  readonly chapterText: string | null;
  readonly chapterAnalysis: string | null;
  readonly chapterTitle: string | null;
}

interface PersistedComparePrefs {
  readonly selectedKeys?: readonly string[];
  readonly lens?: CompareLens;
  readonly focusDimension?: StudyFocusDimension;
  readonly chapterOrdinal?: number;
}

function compareStorageKey(scopeKey: string): string {
  return `novelfork:dissect-compare-prefs:${scopeKey}`;
}

function readComparePrefs(base: string): PersistedComparePrefs | null {
  try {
    const raw = window.sessionStorage.getItem(compareStorageKey(base));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PersistedComparePrefs;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function writeComparePrefs(base: string, prefs: PersistedComparePrefs): void {
  try {
    window.sessionStorage.setItem(compareStorageKey(base), JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}

/** 从目录树节点回退构建章节/小节概要，避免同名异种书被未带 kind 的 /workspace 覆盖。 */
function deriveChaptersFromTree(entry: CompareBookEntry): readonly DissectChapterSummaryMetric[] {
  const groupName = entry.info.kind === "knowledge" ? "学习分析" : "逐章拆解";
  const group = entry.info.docGroups.find((g) => g.group === groupName);
  if (!group) return [];
  const rows: DissectChapterSummaryMetric[] = [];
  for (const doc of group.docs) {
    const m = /^第(\d+)[章节]/u.exec(doc.title.trim());
    const num = m ? Number(m[1]) : NaN;
    if (!Number.isSafeInteger(num) || num < 1) continue;
    rows.push({
      number: num,
      title: doc.title,
      words: doc.wordCount,
      dialogueRatio: 0,
      tension: 0,
      conflictDensity: 0,
      hookCount: 0,
      rhythmScore: 0,
      avgSentenceLength: 0,
      head: "",
      tail: "",
      hooks: [],
      refined: false,
    });
  }
  return rows.sort((a, b) => a.number - b.number);
}

export interface DissectCompareBoardProps {
  readonly base: string;
  readonly scopeKey?: string;
  readonly personal?: boolean;
  readonly books: readonly CompareBookEntry[];
  readonly compareNotes: readonly ReadingDocEntry[];
  readonly fetchJson: (path: string, init?: RequestInit) => Promise<unknown>;
  readonly initialFocusBook?: DissectBookIdentity | null;
  readonly initialChapterOrdinal?: number | null;
  readonly compareRunState?: CompareRunState;
  readonly onSelectionChange?: (selection: CompareSelectionSnapshot) => void;
  readonly onRunAiCompare?: (selection: CompareSelectionSnapshot) => void;
  readonly onCancelAiCompare?: () => void;
  readonly onOpenDoc: (path: string, title: string, slug?: string | null, kind?: DissectBookKind | null) => void;
  readonly onOpenBookHome?: (slug: string, kind: DissectBookKind) => void;
  readonly onOpenBookChapter: (slug: string, ordinal: number, kind: DissectBookKind) => void;
  readonly onPracticeBook?: (slug: string, techniqueHint?: string, kind?: DissectBookKind) => void;
  readonly onOpenSettings?: () => void;
  readonly onQuoteText?: (label: string, body: string) => void;
  readonly onOpenImport: () => void;
}

function deduplicateBookKeys(keys: readonly string[], books: readonly CompareBookEntry[]): string[] {
  const byKey = new Map(books.map((b) => [dissectEntryKey(b.info), b]));
  const seenIdentities = new Set<string>();
  const out: string[] = [];
  for (const key of keys) {
    const found = byKey.get(key);
    if (!found) continue;
    const idKey = dissectIdentityKey(found.info.kind, found.info.slug);
    if (seenIdentities.has(idKey)) continue;
    seenIdentities.add(idKey);
    out.push(key);
    if (out.length >= 3) break;
  }
  return out;
}

export function DissectCompareBoard({
  base,
  scopeKey,
  personal = false,
  books,
  compareNotes,
  fetchJson,
  initialFocusBook,
  initialChapterOrdinal,
  compareRunState,
  onSelectionChange,
  onRunAiCompare,
  onCancelAiCompare,
  onOpenDoc,
  onOpenBookHome,
  onOpenBookChapter,
  onPracticeBook,
  onOpenSettings,
  onQuoteText,
  onOpenImport,
}: DissectCompareBoardProps) {
  const storageId = scopeKey ?? base;
  const savedPrefs = useMemo(() => readComparePrefs(storageId), [storageId]);

  const [selectedKeys, setSelectedKeys] = useState<readonly string[]>(() => {
    if (initialFocusBook) {
      const first = books.find(
        (b) => b.info.slug === initialFocusBook.slug && b.info.kind === initialFocusBook.kind,
      );
      if (first) {
        const seed = [dissectEntryKey(first.info), ...(savedPrefs?.selectedKeys ?? []), ...books.map((b) => dissectEntryKey(b.info))];
        return deduplicateBookKeys(seed, books).slice(0, 2);
      }
    }
    if (savedPrefs?.selectedKeys?.length) {
      const restored = deduplicateBookKeys(savedPrefs.selectedKeys, books);
      if (restored.length >= Math.min(2, books.length) && restored.length > 0) return restored;
    }
    return deduplicateBookKeys(books.map((b) => dissectEntryKey(b.info)), books).slice(0, 2);
  });

  const [lens, setLens] = useState<CompareLens>(() => {
    if (typeof initialChapterOrdinal === "number" && initialChapterOrdinal >= 1) return "chapter";
    if (savedPrefs?.lens === "report" || savedPrefs?.lens === "chapter" || savedPrefs?.lens === "metrics") {
      return savedPrefs.lens;
    }
    return "report";
  });

  const [focusDimension, setFocusDimension] = useState<StudyFocusDimension>(() => {
    const saved = savedPrefs?.focusDimension;
    return saved === "opening" || saved === "pacing" || saved === "dialogue" || saved === "hooks"
      ? saved
      : "opening";
  });

  const [chapterOrdinal, setChapterOrdinal] = useState<number>(() => {
    if (typeof initialChapterOrdinal === "number" && initialChapterOrdinal >= 1) {
      return Math.trunc(initialChapterOrdinal);
    }
    if (typeof savedPrefs?.chapterOrdinal === "number" && savedPrefs.chapterOrdinal >= 1) {
      return Math.trunc(savedPrefs.chapterOrdinal);
    }
    return 1;
  });

  const [chapterInput, setChapterInput] = useState<string>(() => String(chapterOrdinal));
  const [snapshots, setSnapshots] = useState<Readonly<Record<string, BookCompareSnapshot>>>({});
  const [outcomeCollapsed, setOutcomeCollapsed] = useState(false);

  // 检测库内是否存在同名异种书（用于显著标记书种）
  const duplicateSlugs = useMemo(() => {
    const counts = new Map<string, number>();
    for (const b of books) {
      const norm = b.info.slug.normalize().toLowerCase();
      counts.set(norm, (counts.get(norm) ?? 0) + 1);
    }
    const dups = new Set<string>();
    for (const [norm, count] of counts) {
      if (count > 1) dups.add(norm);
    }
    return dups;
  }, [books]);

  // 响应外部带着明确（slug + kind）进入横评
  useEffect(() => {
    if (!initialFocusBook) return;
    const target = books.find(
      (b) => b.info.slug === initialFocusBook.slug && b.info.kind === initialFocusBook.kind,
    );
    if (!target) return;
    const targetKey = dissectEntryKey(target.info);
    setSelectedKeys((prev) => {
      if (prev[0] === targetKey) return prev;
      const merged = deduplicateBookKeys(
        [targetKey, ...prev, ...books.map((b) => dissectEntryKey(b.info))],
        books,
      );
      return merged.slice(0, Math.max(2, Math.min(3, prev.length || 2)));
    });
  }, [initialFocusBook, books]);

  useEffect(() => {
    if (typeof initialChapterOrdinal === "number" && initialChapterOrdinal >= 1) {
      const ord = Math.trunc(initialChapterOrdinal);
      setLens("chapter");
      setChapterOrdinal(ord);
      setChapterInput(String(ord));
    }
  }, [initialChapterOrdinal]);

  // 书架异步加载完成或增删后：按「kind + slug」联合去重恢复，绝不误删同名异种书
  useEffect(() => {
    if (books.length === 0) return;
    setSelectedKeys((prev) => {
      const valid = deduplicateBookKeys(prev, books);
      if (valid.length >= Math.min(2, books.length) && valid.length > 0) return valid;
      const fromPrefs = savedPrefs?.selectedKeys?.length
        ? deduplicateBookKeys([...valid, ...savedPrefs.selectedKeys], books)
        : valid;
      if (fromPrefs.length >= Math.min(2, books.length) && fromPrefs.length > 0) return fromPrefs;
      return deduplicateBookKeys(
        [...fromPrefs, ...books.map((b) => dissectEntryKey(b.info))],
        books,
      ).slice(0, Math.min(2, books.length));
    });
  }, [books, savedPrefs]);

  // 保存当前横评控件选择状态到 sessionStorage（刷新/重进页面完整保留选择顺序）
  useEffect(() => {
    if (selectedKeys.length === 0) return;
    writeComparePrefs(storageId, {
      selectedKeys,
      lens,
      focusDimension,
      chapterOrdinal,
    });
  }, [storageId, selectedKeys, lens, focusDimension, chapterOrdinal]);

  useEffect(() => {
    if (compareRunState?.status === "done" || compareRunState?.status === "error") {
      setOutcomeCollapsed(false);
    }
  }, [compareRunState?.status, compareRunState?.outcome, compareRunState?.error]);

  const selectedEntries = useMemo(() => {
    const byKey = new Map(books.map((b) => [dissectEntryKey(b.info), b]));
    return selectedKeys.map((k) => byKey.get(k)).filter((b): b is CompareBookEntry => Boolean(b));
  }, [books, selectedKeys]);

  const selectionSnapshot = useMemo<CompareSelectionSnapshot>(() => ({
    slugs: selectedEntries.map((e) => e.info.slug),
    bookKinds: selectedEntries.map((e) => e.info.kind),
    lens,
    focusDimension,
    ...(lens === "chapter" ? { chapterOrdinal } : {}),
  }), [selectedEntries, lens, focusDimension, chapterOrdinal]);

  useEffect(() => {
    onSelectionChange?.(selectionSnapshot);
  }, [onSelectionChange, selectionSnapshot]);

  const toggleEntry = (entry: CompareBookEntry) => {
    const key = dissectEntryKey(entry.info);
    const targetIdKey = dissectIdentityKey(entry.info.kind, entry.info.slug);
    setSelectedKeys((prev) => {
      if (prev.includes(key)) {
        return prev.length > 1 ? prev.filter((k) => k !== key) : prev;
      }
      // 仅阻止同名且同类型重复；同名不同类型（novel vs knowledge）完全允许并排选择
      const withoutExactSameIdentity = prev.filter((k) => {
        const existing = books.find((b) => dissectEntryKey(b.info) === k);
        return existing ? dissectIdentityKey(existing.info.kind, existing.info.slug) !== targetIdKey : false;
      });
      if (withoutExactSameIdentity.length >= 3) {
        return [...withoutExactSameIdentity.slice(1), key];
      }
      return [...withoutExactSameIdentity, key];
    });
  };

  const { maxComparedChapter, commonMaxChapter } = useMemo(() => {
    let max = 1;
    let common = Number.MAX_SAFE_INTEGER;
    for (const entry of selectedEntries) {
      const total = entry.info.meta?.totalChapters ?? 1;
      if (total > max) max = total;
      if (total < common) common = total;
    }
    return {
      maxComparedChapter: max,
      commonMaxChapter: common === Number.MAX_SAFE_INTEGER ? 1 : Math.max(1, common),
    };
  }, [selectedEntries]);

  const commitChapterInput = (raw: string) => {
    const parsed = Number.parseInt(raw.trim(), 10);
    if (Number.isSafeInteger(parsed) && parsed >= 1) {
      const clamped = Math.min(parsed, Math.max(maxComparedChapter, parsed));
      setChapterOrdinal(clamped);
      setChapterInput(String(clamped));
    } else {
      setChapterInput(String(chapterOrdinal));
    }
  };

  // 按（kind + slug）联合键分别拉取每本书的报告或指定章/节原文
  useEffect(() => {
    if (selectedEntries.length === 0) return;
    let cancelled = false;

    for (const bookEntry of selectedEntries) {
      const { slug, kind } = bookEntry.info;
      const key = dissectEntryKey(bookEntry.info);
      const dimMeta = COMPARE_DIMENSION_META[focusDimension];
      const expectedReportTitle = kind === "knowledge" ? "本书精华 / 方法论清单" : dimMeta.reportTitle;
      const reportGroup = bookEntry.info.docGroups.find((g) => g.group === "报告");

      setSnapshots((prev) => ({
        ...prev,
        [key]: {
          key,
          slug,
          kind,
          loading: true,
          error: null,
          meta: prev[key]?.meta ?? bookEntry.info.meta,
          chapters: prev[key]?.chapters ?? deriveChaptersFromTree(bookEntry),
          reportContent: null,
          reportTitle: expectedReportTitle,
          chapterText: null,
          chapterAnalysis: null,
          chapterTitle: null,
        },
      }));

      void (async () => {
        try {
          const readDocSafe = async (docPath: string) => {
            const res = (await fetchJson(`${base}/doc?path=${encodeURIComponent(docPath)}`).catch(() => null)) as {
              content?: string;
            } | null;
            return res?.content?.trim() ? res.content.trim() : null;
          };

          const reportPromise = (async (): Promise<{ title: string; content: string | null }> => {
            if (lens !== "report") return { title: expectedReportTitle, content: null };
            if (kind === "knowledge") {
              const essencePath =
                reportGroup?.docs.find((d) => d.title === "本书精华")?.path
                ?? `${bookEntry.node.path}/报告/本书精华.md`;
              const catalogPath =
                reportGroup?.docs.find((d) => d.title === "方法论清单")?.path
                ?? `${bookEntry.node.path}/报告/方法论清单.md`;
              const [essence, catalog] = await Promise.all([readDocSafe(essencePath), readDocSafe(catalogPath)]);
              if (essence && catalog) {
                return {
                  title: "本书精华 · 方法论清单",
                  content: `${essence}\n\n---\n\n${catalog}`,
                };
              }
              if (essence) return { title: "本书精华", content: essence };
              if (catalog) return { title: "方法论清单", content: catalog };
              return { title: "本书精华、方法论清单", content: null };
            }
            const novelPath =
              reportGroup?.docs.find((d) => d.title === dimMeta.reportTitle)?.path
              ?? `${bookEntry.node.path}/报告/${dimMeta.reportTitle}.md`;
            return { title: dimMeta.reportTitle, content: await readDocSafe(novelPath) };
          })();

          const [wsRes, reportRes, chRes] = await Promise.all([
            fetchJson(`${base}/books/${encodeURIComponent(slug)}/workspace?kind=${encodeURIComponent(kind)}`).catch(
              () => null,
            ) as Promise<{
              bookKind?: string;
              meta?: DissectMeta;
              chapters?: readonly DissectChapterSummaryMetric[];
            } | null>,
            reportPromise,
            lens === "chapter"
              ? (fetchJson(
                  `${base}/books/${encodeURIComponent(slug)}/chapters/${chapterOrdinal}?kind=${encodeURIComponent(kind)}`,
                ).catch((err: unknown) => ({
                  __error: err instanceof Error ? err.message : "未能读取该章节原文",
                })) as Promise<{
                  title?: string;
                  sourceText?: string;
                  analysisContent?: string;
                  __error?: string;
                } | null>)
              : Promise.resolve(null),
          ]);

          if (cancelled) return;
          // 防护：若后端 /workspace 未识别 kind 返回了同名另一书种的数据，绝不污染当前书种列
          const wsMatchesKind = wsRes && (!wsRes.bookKind || wsRes.bookKind === kind);

          setSnapshots((prev) => ({
            ...prev,
            [key]: {
              key,
              slug,
              kind,
              loading: false,
              error: lens === "chapter" && chRes?.__error ? chRes.__error : null,
              meta: wsMatchesKind && wsRes?.meta ? wsRes.meta : bookEntry.info.meta,
              chapters:
                wsMatchesKind && wsRes?.chapters?.length
                  ? wsRes.chapters
                  : deriveChaptersFromTree(bookEntry),
              reportContent: reportRes.content,
              reportTitle: reportRes.title,
              chapterText: chRes && !chRes.__error ? (chRes.sourceText ?? null) : null,
              chapterAnalysis: chRes && !chRes.__error ? (chRes.analysisContent ?? null) : null,
              chapterTitle: chRes && !chRes.__error ? (chRes.title ?? null) : null,
            },
          }));
        } catch (cause) {
          if (cancelled) return;
          setSnapshots((prev) => ({
            ...prev,
            [key]: {
              key,
              slug,
              kind,
              meta: bookEntry.info.meta,
              chapters: deriveChaptersFromTree(bookEntry),
              reportContent: null,
              reportTitle: expectedReportTitle,
              chapterText: null,
              chapterAnalysis: null,
              chapterTitle: null,
              loading: false,
              error: cause instanceof Error ? cause.message : "读取对比资料失败",
            },
          }));
        }
      })();
    }

    return () => {
      cancelled = true;
    };
  }, [base, selectedEntries, lens, focusDimension, chapterOrdinal, fetchJson]);

  if (books.length === 0) {
    return (
      <div className="flex h-full flex-1 flex-col items-center justify-center gap-4 p-8 text-center" data-testid="dissect-compare-board" data-empty="true">
        <div className="flex size-12 items-center justify-center rounded-xl bg-primary/10 text-primary">
          <Scale className="size-6" strokeWidth={1.5} />
        </div>
        <div className="max-w-md space-y-1.5">
          <h3 className="nf-display text-lg font-semibold text-foreground">导入两本以上参考书即可开启多书横评</h3>
          <p className="text-xs leading-relaxed text-muted-foreground">
            多书横评支持任意 2–3 本参考书（含同名小说与同名知识书）按点选顺序并排比较开篇、节奏、对白与钩子。
          </p>
        </div>
        <Button size="sm" onClick={onOpenImport}>导入第一本参考书</Button>
      </div>
    );
  }

  const isRunning = compareRunState?.status === "running";
  const isStopping = compareRunState?.status === "stopping";
  const canTriggerCompare = selectedEntries.length >= 2 && selectedEntries.length <= 3 && !isRunning && !isStopping;
  const hasMixedKinds =
    selectedEntries.some((e) => e.info.kind === "novel") && selectedEntries.some((e) => e.info.kind === "knowledge");
  const sharedUnitLabel = hasMixedKinds
    ? "章/节"
    : selectedEntries[0]?.info.kind === "knowledge"
      ? "节"
      : "章";

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-card" data-testid="dissect-compare-board">
      {/* 顶部横评控制带：按（kind + slug）联合身份选书 + 对照模式 + 分析维度 + 章/节序 + AI 横评 */}
      <div className="flex shrink-0 flex-col gap-2 border-b border-[var(--nf-hairline)] bg-muted/15 px-4 py-2.5 sm:px-5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="选择参与横评的参考书">
            <span className="mr-0.5 text-xs font-medium text-muted-foreground">对照书目（选 2–3 本，保持点选顺序）：</span>
            {books.map((entry) => {
              const key = dissectEntryKey(entry.info);
              const orderIndex = selectedKeys.indexOf(key);
              const checked = orderIndex !== -1;
              const isDupSlug = duplicateSlugs.has(entry.info.slug.normalize().toLowerCase());
              const kindBadgeText = entry.info.kind === "knowledge" ? "知识书" : "小说";
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={checked}
                  data-testid={isDupSlug ? `compare-pick-${entry.info.kind}-${entry.info.slug}` : `compare-pick-${entry.info.slug}`}
                  data-compare-identity={key}
                  onClick={() => toggleEntry(entry)}
                  className={`inline-flex min-h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs transition-colors motion-reduce:transition-none ${
                    checked
                      ? "border-primary bg-primary/12 font-medium text-primary"
                      : "border-border bg-background text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                  }`}
                >
                  {checked ? (
                    <span
                      className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-primary text-2xs font-semibold text-primary-foreground tabular-nums"
                      data-testid={`compare-order-${entry.info.kind}-${entry.info.slug}`}
                    >
                      {orderIndex + 1}
                    </span>
                  ) : null}
                  <span>《{entry.info.slug}》</span>
                  <span
                    className={`rounded px-1 py-0.2 text-2xs ${
                      entry.info.kind === "knowledge"
                        ? "bg-secondary text-secondary-foreground"
                        : "bg-muted text-muted-foreground"
                    }`}
                  >
                    {kindBadgeText}
                  </span>
                  {entry.info.meta?.category && !isDupSlug ? (
                    <span className="text-2xs opacity-75">· {entry.info.meta.category}</span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--nf-hairline)] pt-2">
          <div className="flex flex-wrap items-center gap-2">
            <div role="tablist" aria-label="横评对照视角" className="inline-flex items-center gap-0.5 rounded-lg bg-muted/60 p-0.5">
              {(
                [
                  ["report", "报告横评", FileText],
                  ["chapter", "同章原文对照", Columns2],
                  ["metrics", "扫描指标速览", BarChart3],
                ] as const
              ).map(([key, label, Icon]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={lens === key}
                  data-testid={`compare-lens-${key}`}
                  onClick={() => setLens(key)}
                  className={`inline-flex min-h-8 items-center gap-1 rounded px-2.5 text-xs transition-colors motion-reduce:transition-none ${
                    lens === key
                      ? "bg-primary/15 font-medium text-primary"
                      : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                  }`}
                >
                  <Icon className="size-3.5 shrink-0" />
                  <span>{label}</span>
                </button>
              ))}
            </div>

            <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <span>分析维度</span>
              <select
                aria-label="横评分析维度"
                data-testid="compare-dimension-select"
                value={focusDimension}
                onChange={(e) => {
                  const val = e.currentTarget.value;
                  if (val === "opening" || val === "pacing" || val === "dialogue" || val === "hooks") {
                    setFocusDimension(val);
                  }
                }}
                className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
              >
                {(Object.keys(COMPARE_DIMENSION_META) as StudyFocusDimension[]).map((dim) => (
                  <option key={dim} value={dim}>
                    {COMPARE_DIMENSION_META[dim].label}
                  </option>
                ))}
              </select>
            </label>

            {lens === "chapter" ? (
              <div className="inline-flex flex-wrap items-center gap-1.5 text-xs">
                <span className="text-muted-foreground">对照序次</span>
                <div className="inline-flex items-center rounded-md border border-input bg-background">
                  <button
                    type="button"
                    aria-label="上一对照序次"
                    disabled={chapterOrdinal <= 1}
                    onClick={() => {
                      const next = Math.max(1, chapterOrdinal - 1);
                      setChapterOrdinal(next);
                      setChapterInput(String(next));
                    }}
                    className="inline-flex size-8 items-center justify-center text-muted-foreground hover:text-foreground disabled:opacity-40"
                  >
                    <ChevronLeft className="size-3.5" />
                  </button>
                  <Input
                    aria-label="横评对照章序"
                    data-testid="compare-chapter-input"
                    inputMode="numeric"
                    value={chapterInput}
                    onChange={(e) => {
                      const raw = e.currentTarget.value.replace(/[^\d]/gu, "");
                      setChapterInput(raw);
                      const parsed = Number.parseInt(raw, 10);
                      if (Number.isSafeInteger(parsed) && parsed >= 1) {
                        setChapterOrdinal(parsed);
                      }
                    }}
                    onBlur={(e) => commitChapterInput(e.currentTarget.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        commitChapterInput(e.currentTarget.value);
                      }
                    }}
                    className="h-8 w-16 border-0 px-1 text-center text-xs tabular-nums shadow-none focus-visible:ring-0"
                  />
                  <button
                    type="button"
                    aria-label="下一对照序次"
                    onClick={() => {
                      const next = chapterOrdinal + 1;
                      setChapterOrdinal(next);
                      setChapterInput(String(next));
                    }}
                    className="inline-flex size-8 items-center justify-center text-muted-foreground hover:text-foreground"
                  >
                    <ChevronRight className="size-3.5" />
                  </button>
                </div>
                <span className="text-2xs text-muted-foreground tabular-nums">
                  （共同可用 1–{commonMaxChapter} {sharedUnitLabel}）
                </span>
                {chapterOrdinal > commonMaxChapter ? (
                  <button
                    type="button"
                    data-testid="compare-fix-common-chapter"
                    onClick={() => {
                      setChapterOrdinal(commonMaxChapter);
                      setChapterInput(String(commonMaxChapter));
                    }}
                    className="rounded bg-warning/15 px-2 py-0.5 text-2xs font-medium text-warning hover:bg-warning/25"
                  >
                    切回共同第 {commonMaxChapter} {sharedUnitLabel}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="flex items-center gap-2">
            {(isRunning || isStopping) && onCancelAiCompare ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={isStopping}
                onClick={onCancelAiCompare}
                data-testid="compare-cancel-ai-btn"
                className="h-8 gap-1.5 text-xs"
              >
                {isStopping ? <Loader2 className="size-3.5 animate-spin" /> : <Square className="size-3" />}
                <span>{isStopping ? "正在停止…" : "停止横评"}</span>
              </Button>
            ) : null}
            {onRunAiCompare ? (
              <Button
                type="button"
                size="sm"
                disabled={!canTriggerCompare}
                title={selectedEntries.length < 2 ? "至少需要勾选两本参考书才能生成 AI 横评" : undefined}
                onClick={() => onRunAiCompare(selectionSnapshot)}
                data-testid="compare-run-ai-btn"
                className="h-8 gap-1.5 text-xs"
              >
                {isRunning ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
                <span>
                  {isRunning
                    ? "正在分析所选书目…"
                    : lens === "chapter"
                      ? `AI 横评第 ${chapterOrdinal} ${sharedUnitLabel} · ${COMPARE_DIMENSION_META[focusDimension].label}`
                      : `AI 横评 · ${COMPARE_DIMENSION_META[focusDimension].label}`}
                </span>
              </Button>
            ) : null}
          </div>
        </div>

        {compareNotes.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2 text-2xs">
            <span className="font-medium text-muted-foreground">已保存的横评笔记（{compareNotes.length}）：</span>
            {compareNotes.slice(0, 6).map((doc) => (
              <button
                key={doc.path}
                type="button"
                onClick={() => onOpenDoc(doc.path, doc.title, null, null)}
                className="inline-flex min-h-7 items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-2xs text-foreground transition-colors hover:border-primary/50 hover:text-primary"
              >
                <Scale className="size-3 text-primary" />
                <span className="max-w-52 truncate">{doc.title}</span>
              </button>
            ))}
          </div>
        ) : personal && books.length < 2 ? (
          <p className="text-2xs text-muted-foreground">
            当前书架仅有 1 本参考书；再导入 1 本参考书（支持同名小说与知识书），即可并排比对并生成横评报告。
          </p>
        ) : null}
      </div>

      {/* AI 横评运行状态、错误恢复条或本次分析成果卡 */}
      {compareRunState && compareRunState.status !== "idle" ? (
        <div className="shrink-0 border-b border-border bg-card/90 px-4 py-3 sm:px-5" data-testid="compare-ai-feedback">
          {compareRunState.status === "stopped" ? (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground" role="status">
              <span>本次横评已确认停止，服务端未写入会话或研究笔记。你可以调整书目、序次或维度后重新分析。</span>
              {onRunAiCompare ? (
                <Button size="xs" variant="outline" className="h-8 text-xs" onClick={() => onRunAiCompare(selectionSnapshot)}>
                  重新发起横评
                </Button>
              ) : null}
            </div>
          ) : compareRunState.status === "error" ? (
            <div className="flex flex-wrap items-center justify-between gap-2.5 text-xs text-destructive" role="alert" data-testid="compare-ai-error">
              <div className="flex items-start gap-2">
                <AlertCircle className="mt-0.5 size-4 shrink-0" />
                <span>{compareRunState.error || "横评请求失败，请检查所选书目后重试。"}</span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {lens === "chapter" && chapterOrdinal > commonMaxChapter ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className="h-8 text-xs"
                    onClick={() => {
                      setChapterOrdinal(commonMaxChapter);
                      setChapterInput(String(commonMaxChapter));
                    }}
                  >
                    切回共同最大序次（第 {commonMaxChapter} {sharedUnitLabel}）
                  </Button>
                ) : null}
                {lens === "report" && /报告/.test(compareRunState.error ?? "") ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className="h-8 text-xs"
                    onClick={() => setLens("chapter")}
                  >
                    切换为同章原文对照
                  </Button>
                ) : null}
                {(compareRunState.errorCode === "MODEL_NOT_CONFIGURED" || /模型|设置/.test(compareRunState.error ?? "")) && onOpenSettings ? (
                  <Button type="button" size="xs" variant="outline" className="h-8 gap-1 text-xs" onClick={onOpenSettings}>
                    <Settings className="size-3.5" />
                    前往设置配置模型
                  </Button>
                ) : null}
                {onRunAiCompare ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className="h-8 text-xs"
                    onClick={() => onRunAiCompare(selectionSnapshot)}
                  >
                    重试
                  </Button>
                ) : null}
              </div>
            </div>
          ) : compareRunState.status === "done" && compareRunState.outcome ? (
            <div className="space-y-3" data-testid="compare-ai-outcome">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <Badge variant="secondary" className="text-2xs">AI 横评结果</Badge>
                  {compareRunState.outcome.comparison ? (
                    <span className="font-medium text-foreground">
                      {compareRunState.outcome.comparison.samples
                        .map((s) => `《${s.slug}》（${s.kind === "knowledge" ? "知识书" : "小说"}）`)
                        .join(" vs ")}
                      {compareRunState.outcome.comparison.chapterOrdinal
                        ? ` · 对照序次 ${compareRunState.outcome.comparison.chapterOrdinal}`
                        : " · 报告横评"}
                      {compareRunState.outcome.comparison.focusDimension
                        ? ` · ${COMPARE_DIMENSION_META[compareRunState.outcome.comparison.focusDimension].label}`
                        : ""}
                    </span>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {compareRunState.outcome.notePath ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      data-testid="compare-open-saved-note"
                      className="h-8 gap-1 text-xs"
                      onClick={() => onOpenDoc(compareRunState.outcome!.notePath!, "本次横评研究笔记", null, null)}
                    >
                      <FileText className="size-3.5 text-primary" />
                      打开研究笔记
                    </Button>
                  ) : null}
                  {onPracticeBook && compareRunState.outcome.comparison?.samples[0] ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      data-testid="compare-to-practice-btn"
                      className="h-8 gap-1 text-xs"
                      onClick={() => {
                        const firstSample = compareRunState.outcome!.comparison!.samples[0]!;
                        onPracticeBook(
                          firstSample.slug,
                          compareRunState.outcome!.comparison!.focusDimension
                            ? COMPARE_DIMENSION_META[compareRunState.outcome!.comparison!.focusDimension].label
                            : undefined,
                          firstSample.kind,
                        );
                      }}
                    >
                      <PenLine className="size-3.5 text-primary" />
                      去定向练笔
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="h-8 text-xs"
                    onClick={() => setOutcomeCollapsed((v) => !v)}
                  >
                    {outcomeCollapsed ? "展开横评结论" : "收起结论"}
                  </Button>
                </div>
              </div>

              {!outcomeCollapsed ? (
                <div className="flex max-h-[min(36dvh,24rem)] flex-col gap-3 overflow-y-auto pr-1">
                  {compareRunState.outcome.comparison?.samples.length ? (
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3" data-testid="compare-outcome-samples">
                      {compareRunState.outcome.comparison.samples.map((sample, idx) => {
                        const ord = compareRunState.outcome?.comparison?.chapterOrdinal;
                        const sampleUnit = unitLabelForKind(sample.kind);
                        const sourceBadge = classifyComparisonSample(sample, ord);
                        const badgeCls =
                          sourceBadge.tone === "generic-fallback"
                            ? "border-warning/40 bg-warning/10 text-warning"
                            : sourceBadge.tone === "knowledge-focused"
                              ? "border-primary/35 bg-primary/10 text-primary"
                              : "border-border bg-muted/60 text-muted-foreground";
                        return (
                          <div
                            key={`${idx}:${sample.kind}:${sample.slug}`}
                            data-testid={`compare-sample-card-${idx}`}
                            data-sample-kind={sample.kind}
                            data-sample-slug={sample.slug}
                            className="flex flex-col justify-between gap-2 rounded-lg border border-border bg-background p-2.5 text-xs"
                          >
                            <div>
                              <div className="flex flex-wrap items-center justify-between gap-1">
                                <span className="font-semibold text-foreground">
                                  {idx + 1}. 《{sample.slug}》
                                </span>
                                <div className="flex items-center gap-1">
                                  <Badge variant="outline" className="text-2xs font-normal">
                                    {sample.kind === "knowledge" ? "知识书" : "小说"}
                                  </Badge>
                                  <span className={`rounded border px-1.5 py-0.5 text-2xs ${badgeCls}`}>
                                    {sourceBadge.label}
                                  </span>
                                </div>
                              </div>
                              <p className="mt-1 break-words text-2xs text-muted-foreground" title={sample.title}>
                                取材：{sample.title}
                              </p>
                              {sample.metrics ? (
                                <p className="mt-1 text-2xs text-muted-foreground tabular-nums">
                                  本地扫描：{sample.metrics.words} 字
                                  {typeof sample.metrics.dialogueRatio === "number"
                                    ? ` · 对白 ${Math.round(sample.metrics.dialogueRatio * 100)}%`
                                    : ""}
                                  {typeof sample.metrics.rhythmScore === "number"
                                    ? ` · 节奏 ${sample.metrics.rhythmScore}`
                                    : ""}
                                  {typeof sample.metrics.hookCount === "number"
                                    ? ` · 钩子 ${sample.metrics.hookCount}`
                                    : ""}
                                </p>
                              ) : null}
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              {onOpenBookHome ? (
                                <button
                                  type="button"
                                  data-testid={`compare-sample-open-book-${sample.kind}-${sample.slug}`}
                                  onClick={() => onOpenBookHome(sample.slug, sample.kind)}
                                  className="inline-flex min-h-7 items-center gap-1 rounded border border-border bg-card px-2 text-2xs text-foreground hover:border-primary/40 hover:text-primary"
                                >
                                  <ExternalLink className="size-3" />
                                  回到{sample.kind === "knowledge" ? "知识书" : "小说"}
                                </button>
                              ) : null}
                              {ord ? (
                                <button
                                  type="button"
                                  data-testid={`compare-sample-open-chapter-${sample.kind}-${sample.slug}`}
                                  onClick={() => onOpenBookChapter(sample.slug, ord, sample.kind)}
                                  className="inline-flex min-h-7 items-center gap-1 rounded border border-border bg-card px-2 text-2xs text-foreground hover:border-primary/40 hover:text-primary"
                                >
                                  <BookOpenText className="size-3" />
                                  打开第 {ord} {sampleUnit}
                                </button>
                              ) : null}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : null}

                  <div className="order-first shrink-0 rounded-lg border border-border bg-background p-3.5">
                    <DissectMarkdown content={compareRunState.outcome.reply} />
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* 并排对比主舞台（严格按用户点选顺序 + 书种独立渲染） */}
      <div
        className={`grid min-h-0 flex-1 grid-cols-1 divide-y divide-[var(--nf-hairline)] overflow-y-auto lg:divide-x lg:divide-y-0 ${
          selectedEntries.length >= 3 ? "lg:grid-cols-3" : "lg:grid-cols-2"
        }`}
        data-testid="compare-columns-grid"
      >
        {selectedEntries.map((entry, idx) => {
          const { slug, kind } = entry.info;
          const key = dissectEntryKey(entry.info);
          const snap = snapshots[key];
          const totalCh = snap?.meta?.totalChapters ?? entry.info.meta?.totalChapters ?? 0;
          const totalWords = snap?.meta?.totalWords ?? entry.info.meta?.totalWords ?? 0;
          const avgWords = totalCh > 0 && totalWords > 0 ? Math.round(totalWords / totalCh) : 0;
          const avgDialogue =
            kind === "novel" && snap?.chapters.length
              ? Math.round(
                  (snap.chapters.reduce((sum, c) => sum + (c.dialogueRatio ?? 0), 0) / snap.chapters.length) * 100,
                )
              : null;
          const avgHooks =
            kind === "novel" && snap?.chapters.length
              ? (snap.chapters.reduce((sum, c) => sum + (c.hookCount ?? 0), 0) / snap.chapters.length).toFixed(1)
              : null;
          const unitLabel = unitLabelForKind(kind);

          return (
            <section
              key={key}
              className="flex min-h-0 min-w-0 flex-col bg-card"
              data-testid={`compare-col-${kind}-${slug}`}
              data-compare-slug={slug}
              data-compare-kind={kind}
            >
              <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--nf-hairline)] bg-card px-4 py-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/12 text-2xs font-semibold text-primary tabular-nums">
                      {idx + 1}
                    </span>
                    <h3 className="truncate font-serif text-base font-semibold text-foreground">《{slug}》</h3>
                    <Badge variant={kind === "knowledge" ? "secondary" : "outline"} className="text-2xs font-normal">
                      {kind === "knowledge" ? "知识书" : "小说"}
                    </Badge>
                    {entry.info.meta?.category ? (
                      <span className="text-2xs text-muted-foreground">· {entry.info.meta.category}</span>
                    ) : null}
                  </div>
                  <p className="mt-0.5 text-2xs text-muted-foreground tabular-nums">
                    {entry.info.meta?.author ? `${entry.info.meta.author} · ` : ""}
                    {totalCh} {unitLabel} · {totalWords.toLocaleString("zh-CN")} 字
                    {avgWords > 0 ? `（均${unitLabel} ${avgWords.toLocaleString("zh-CN")} 字）` : ""}
                  </p>
                </div>
                <div className="flex items-center gap-1.5">
                  {onOpenBookHome ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className="h-8 text-2xs"
                      onClick={() => onOpenBookHome(slug, kind)}
                    >
                      书房
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className="h-8 gap-1 text-2xs"
                    onClick={() =>
                      onOpenBookChapter(slug, lens === "chapter" && chapterOrdinal <= Math.max(1, totalCh) ? chapterOrdinal : 1, kind)
                    }
                  >
                    <BookOpenText className="size-3.5" />
                    <span>单书精读</span>
                  </Button>
                </div>
              </header>

              <div className="min-h-0 flex-1 overflow-y-auto p-4">
                {snap?.loading ? (
                  <div className="flex items-center gap-2 py-8 text-xs text-muted-foreground">
                    <Loader2 className="size-4 animate-spin" />
                    <span>正在加载《{slug}》（{kind === "knowledge" ? "知识书" : "小说"}）对照资料…</span>
                  </div>
                ) : lens === "metrics" ? (
                  <div className="space-y-4 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <Badge variant="outline" className="text-2xs font-normal text-muted-foreground">
                        本地规则扫描指标（非 AI 生成结论）
                      </Badge>
                    </div>
                    <div className="grid grid-cols-3 gap-2.5 tabular-nums">
                      <div className="rounded-lg border border-border bg-card p-3">
                        <div className="text-2xs text-muted-foreground">均{unitLabel}字数</div>
                        <div className="mt-1 text-base font-semibold text-foreground">{avgWords || "—"}</div>
                      </div>
                      <div className="rounded-lg border border-border bg-card p-3">
                        <div className="text-2xs text-muted-foreground">平均对话占比</div>
                        <div className="mt-1 text-base font-semibold text-foreground">
                          {avgDialogue !== null ? `${avgDialogue}%` : "—"}
                        </div>
                      </div>
                      <div className="rounded-lg border border-border bg-card p-3">
                        <div className="text-2xs text-muted-foreground">{unitLabel}均钩子数</div>
                        <div className="mt-1 text-base font-semibold text-foreground">{avgHooks ?? "—"}</div>
                      </div>
                    </div>

                    {snap?.chapters.length ? (
                      <div className="space-y-1.5">
                        <div className="text-2xs font-medium text-muted-foreground">前 12 {unitLabel}本地扫描目录</div>
                        <ul className="divide-y divide-border/60 rounded-lg border border-border bg-card">
                          {snap.chapters.slice(0, 12).map((ch) => (
                            <li key={ch.number} className="flex items-center justify-between gap-2 px-3 py-2 text-2xs tabular-nums">
                              <button
                                type="button"
                                onClick={() => onOpenBookChapter(slug, ch.number, kind)}
                                className="min-w-0 flex-1 truncate text-left font-medium text-foreground hover:text-primary"
                              >
                                第 {ch.number} {unitLabel} · {ch.title}
                              </button>
                              <span className="shrink-0 text-muted-foreground">
                                {ch.words} 字
                                {kind === "novel"
                                  ? ` · 对话 ${Math.round((ch.dialogueRatio ?? 0) * 100)}% · 钩子 ${ch.hookCount ?? 0}`
                                  : ""}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : (
                      <p className="text-xs text-muted-foreground">暂无逐{unitLabel}本地扫描明细。</p>
                    )}
                  </div>
                ) : lens === "chapter" ? (
                  <div className="space-y-4">
                    <div className="flex items-center justify-between gap-2">
                      <h4 className="font-serif text-sm font-semibold text-foreground">
                        第 {chapterOrdinal} {unitLabel}
                        {snap?.chapterTitle ? ` · ${snap.chapterTitle}` : ""}
                      </h4>
                      {onQuoteText && snap?.chapterText ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          className="h-8 gap-1 text-2xs"
                          onClick={() => {
                            const text = snap.chapterText ?? "";
                            onQuoteText(
                              `${slug}（${kind === "knowledge" ? "知识书" : "小说"}）第${chapterOrdinal}${unitLabel}节选`,
                              `${snap.chapterAnalysis ? `${snap.chapterAnalysis}\n\n` : ""}原文节选：\n${text.slice(0, 1800)}`,
                            );
                          }}
                        >
                          <Quote className="size-3" />
                          <span>引用此{unitLabel}</span>
                        </Button>
                      ) : null}
                    </div>
                    {chapterOrdinal > totalCh && totalCh > 0 ? (
                      <div className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs">
                        <p className="text-foreground">
                          《{slug}》（{kind === "knowledge" ? "知识书" : "小说"}）共 {totalCh} {unitLabel}，没有第 {chapterOrdinal} {unitLabel}。
                        </p>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          className="h-8 text-xs"
                          onClick={() => {
                            setChapterOrdinal(commonMaxChapter);
                            setChapterInput(String(commonMaxChapter));
                          }}
                        >
                          切回共同最大序次（第 {commonMaxChapter} {sharedUnitLabel}）
                        </Button>
                      </div>
                    ) : snap?.error ? (
                      <div role="alert" className="space-y-2 rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive">
                        <p>{snap.error}</p>
                        {onOpenBookHome ? (
                          <Button type="button" size="xs" variant="outline" className="h-8 text-xs" onClick={() => onOpenBookHome(slug, kind)}>
                            回到《{slug}》核对原文来源
                          </Button>
                        ) : null}
                      </div>
                    ) : (
                      <>
                        {snap?.chapterAnalysis ? (
                          <div className="rounded-lg border border-border bg-muted/25 p-3">
                            <div className="mb-1.5 text-2xs font-semibold text-muted-foreground">本{unitLabel}本地扫描底稿（非 AI 横评）</div>
                            <DissectMarkdown content={snap.chapterAnalysis} />
                          </div>
                        ) : null}
                        {snap?.chapterText ? (
                          <div className="space-y-3 rounded-lg border border-border bg-card p-4 font-serif text-sm leading-loose text-foreground/95">
                            {snap.chapterText
                              .split(/\n+/)
                              .filter((p) => p.trim())
                              .slice(0, 25)
                              .map((para, pIdx) => (
                                <p key={pIdx} className={kind === "knowledge" ? "" : "indent-7"}>{para}</p>
                              ))}
                          </div>
                        ) : (
                          <div className="space-y-2 rounded-lg border border-dashed border-border p-4 text-xs text-muted-foreground">
                            <p>《{slug}》缺少第 {chapterOrdinal} {unitLabel}原文快照，请核对建库来源。</p>
                            {onOpenBookHome ? (
                              <Button type="button" size="xs" variant="outline" className="h-8 text-xs" onClick={() => onOpenBookHome(slug, kind)}>
                                打开《{slug}》检查建库文件
                              </Button>
                            ) : null}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                ) : (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-muted-foreground">
                        本地报告：{snap?.reportTitle ?? "开篇分析"}
                        {kind === "knowledge" ? "（AI 横评时按所选维度匹配专项条目）" : "（非 AI 横评）"}
                      </span>
                      {onQuoteText && snap?.reportContent ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          className="h-8 gap-1 text-2xs"
                          onClick={() => onQuoteText(`${slug} · ${snap.reportTitle}`, snap.reportContent!)}
                        >
                          <Quote className="size-3" />
                          <span>引用报告</span>
                        </Button>
                      ) : null}
                    </div>
                    {snap?.reportContent ? (
                      <div className="rounded-lg border border-border bg-card">
                        <DissectMarkdown content={snap.reportContent} />
                      </div>
                    ) : (
                      <div className="space-y-2.5 rounded-lg border border-dashed border-border p-4 text-xs text-muted-foreground">
                        <p>
                          《{slug}》（{kind === "knowledge" ? "知识书" : "小说"}）缺少「{snap?.reportTitle ?? COMPARE_DIMENSION_META[focusDimension].reportTitle}」报告。可切换为同章原文对照，或回到该书重新生成扫描报告。
                        </p>
                        <div className="flex flex-wrap items-center gap-2">
                          <Button type="button" size="xs" variant="outline" className="h-8 text-xs" onClick={() => setLens("chapter")}>
                            切换为同章原文对照
                          </Button>
                          {onOpenBookHome ? (
                            <Button type="button" size="xs" variant="ghost" className="h-8 text-xs" onClick={() => onOpenBookHome(slug, kind)}>
                              打开《{slug}》书房
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}

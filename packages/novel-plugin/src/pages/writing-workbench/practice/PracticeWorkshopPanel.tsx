/**
 * 刻意练笔工坊面板（双视角看稿）：
 *
 * 产品纪律：
 * - 正文永远作者写。单书交给叙述者看稿，个人练笔可单独交稿或向研究助手请求看稿。
 * - 「下一稿只改这一件事」是全场最醒目的元素——一次改一件，其余都是噪音。
 *
 * 布局：左侧练笔历史 + 出一道题；中间题目卡 + 写稿区（localStorage 自动保存草稿）；
 * 看稿回填后两栏并排（网文责编视角 / 原作者视角）+ 底部那一件事 + 前后稿对照。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  BookOpen,
  BookOpenText,
  ClipboardList,
  Columns2,
  Dices,
  Download,
  Eye,
  Feather,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  PenLine,
  RefreshCw,
  Send,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { useBookPracticeReview } from "./use-book-practice-review";
import { Button } from "@/components/ui/button";
import { fetchJson as defaultFetch } from "@/hooks/use-api";
import { getSafeWebStorage } from "../b4-study-model";
import { useWritingProgressRefresh } from "../use-writing-progress-refresh";

// ─── 数据模型（与路由返回对齐） ─────────────────────────────────────────────

export type PracticeBookKind = "novel" | "knowledge";

export interface PracticePromptPayload {
  id: string;
  prompt: string;
  technique: string;
  constraints: string;
  source?: string;
  ordinal?: number;
  referenceCard?: string;
  referenceBookTitle?: string;
  /** 旧记录没有书种，前端不得猜测归属。 */
  referenceBookKind?: PracticeBookKind;
}

export interface PracticeReviewSection {
  verdict: string;
  points: string[];
  followUp: string;
}

export interface PracticeReviewPayload {
  editorView: PracticeReviewSection;
  authorView: PracticeReviewSection;
  oneThingToChange: string;
}

export interface PracticeSessionSummaryItem {
  id: string;
  createdAt: string;
  updatedAt: string;
  technique: string;
  prompt: string;
  hasDraft1: boolean;
  hasReview: boolean;
  hasDraft2: boolean;
  referenceBookTitle?: string;
  /** 旧记录没有书种，前端不得猜测归属。 */
  referenceBookKind?: PracticeBookKind;
}

export interface PracticeSessionDetail {
  id: string;
  createdAt: string;
  updatedAt: string;
  prompt: PracticePromptPayload;
  draft1?: string;
  draft2?: string;
  review?: PracticeReviewPayload;
  reviewRound?: 1 | 2;
  reviewJargon?: string[];
  drafts?: { draft1: string | null; draft2: string | null; oneThingToChange: string | null };
}

export interface PracticeWorkshopPanelProps {
  bookId: string;
  /** 仅作个人练笔实例与浏览器缓存隔离；服务端从登录态确定身份。 */
  personalScopeId?: string;
  /** 从拆书阅读、技法分析或横评进入练笔时携带的当前参考书、书种与技法意图。 */
  initialReferenceBookTitle?: string | null;
  initialReferenceBookKind?: PracticeBookKind | null;
  initialTechniqueHint?: string | null;
  onOpenReferenceBookInDissect?: (bookTitle: string, bookKind?: PracticeBookKind) => void;
  fetchJson?: (path: string, init?: RequestInit) => Promise<unknown>;
  /** 把「交给 AI 看稿」的请求交给对话侧的叙述者（与 DissectLibraryPanel 同款回调）。 */
  onSendToNarrator?: (message: string) => Promise<void> | void;
  /** 嵌入单书三栏工作台时默认收起练笔历史栏，保持总栏数 <= 3。 */
  defaultSidebarCollapsed?: boolean;
}

// ─── 纯函数（可测） ─────────────────────────────────────────────────────────

/** 严格按「书名 + 书种」匹配练笔记录；旧记录缺失 referenceBookKind 时绝不猜测归属。 */
export function matchesReferenceBookStrict(
  record: { readonly referenceBookTitle?: string; readonly referenceBookKind?: PracticeBookKind } | null | undefined,
  targetTitle: string,
  targetKind: PracticeBookKind,
): boolean {
  if (!record || (record.referenceBookKind !== "novel" && record.referenceBookKind !== "knowledge")) {
    return false;
  }
  return record.referenceBookTitle === targetTitle && record.referenceBookKind === targetKind;
}

export function encodeRefBookOption(title: string, kind?: PracticeBookKind | null): string {
  const trimmed = title.trim();
  if (!trimmed) return "";
  return kind === "novel" || kind === "knowledge" ? `${kind}:${trimmed}` : `:${trimmed}`;
}

export function decodeRefBookOption(raw: string): { readonly title: string; readonly kind?: PracticeBookKind } | null {
  if (!raw) return null;
  if (raw.startsWith("novel:")) {
    const title = raw.slice("novel:".length).trim();
    return title ? { title, kind: "novel" } : null;
  }
  if (raw.startsWith("knowledge:")) {
    const title = raw.slice("knowledge:".length).trim();
    return title ? { title, kind: "knowledge" } : null;
  }
  if (raw.startsWith(":")) {
    const title = raw.slice(1).trim();
    return title ? { title } : null;
  }
  const title = raw.trim();
  return title ? { title } : null;
}

function workshopActiveSessionKey(bookId: string, personalScopeId?: string): string {
  return personalScopeId
    ? `novelfork:workshop-active-session:${encodeURIComponent(personalScopeId)}`
    : `novelfork:workshop-active-session:book:${bookId}`;
}

function workshopHistoryFilterKey(bookId: string, personalScopeId?: string): string {
  return personalScopeId
    ? `novelfork:workshop-history-filter:${encodeURIComponent(personalScopeId)}`
    : `novelfork:workshop-history-filter:book:${bookId}`;
}

/** 个人与单书练笔使用不同命名空间，沿用旧书的草稿键。 */
export function practiceDraftStorageKey(bookId: string, sessionId: string, personalScopeId?: string): string {
  if (personalScopeId) return `novelfork-study-practice-draft:${encodeURIComponent(personalScopeId)}:${sessionId}`;
  return `novelfork-practice-draft:${bookId}:${sessionId}`;
}

/** 练笔阶段徽标文案。 */
export function practiceStageLabel(summary: { hasDraft1: boolean; hasReview: boolean; hasDraft2: boolean }): string {
  if (summary.hasDraft2) return "已交第二稿";
  if (summary.hasReview) return "等第二稿";
  if (summary.hasDraft1) return "等看稿";
  return "等初稿";
}

/** 「交给 AI 看稿」发给叙述者的话：明说会话编号与动作，叙述者按它调 practice_draft。 */
export function buildReviewRequestMessage(practiceSessionId: string, draft: string, saved = false): string {
  return [
    "请帮我看这篇练笔稿（严格按双视角看稿协议，不要替我改写）：",
    saved
      ? `1. 稿件已经入库，不要重复交稿。用 book.import 的 practice_session 读取题目和最新稿，practiceSessionId 是 ${practiceSessionId}；`
      : `1. 用 book.import 的 practice_draft 交稿，practiceSessionId 是 ${practiceSessionId}，draft 全文如下；`,
    saved ? "2. 按双视角看稿协议点评已存的最新稿，两视角各带一个追问，下一稿只改一件事；" : "2. 按返回的看稿协议看稿；",
    `3. 用 book.import 的 practice_review 交回看稿结果，结构化看稿写入 practiceReview（同一个 practiceSessionId ${practiceSessionId}），不合格按打回修正到合格为止；`,
    "4. 最后用三两句话把「责编怎么说、作者视角怎么说、下一稿只改哪一件事」讲给我听。",
    "",
    "—— 练笔稿全文 ——",
    draft,
  ].join("\n");
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getMonth() + 1}/${date.getDate()} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function charCount(text: string): number {
  return Array.from(text).length;
}

// ─── 组件 ───────────────────────────────────────────────────────────────────

export function PracticeWorkshopPanel(props: PracticeWorkshopPanelProps) {
  // 身份切换同步重置会话与编辑器，旧请求即便返回也不能回填新实例。
  const key = props.personalScopeId ? `study:${props.personalScopeId}` : `book:${props.bookId}`;
  return (
    <div className="flex h-full w-full min-h-0 min-w-0 flex-1 flex-col [container-type:inline-size]" data-testid="practice-workshop">
      <PracticeWorkshop key={key} {...props} />
    </div>
  );
}

interface PracticeSeedItem {
  readonly id?: string;
  readonly technique: string;
  readonly prompt?: string;
  readonly constraints?: string;
}

export interface BookDerivedSeedItem {
  readonly id: string;
  readonly referenceBookTitle: string;
  readonly referenceBookKind?: PracticeBookKind;
  readonly technique: string;
  readonly prompt: string;
  readonly constraints: string;
  readonly source: string;
  readonly ordinal?: number;
}

interface DissectShelfBookLite {
  readonly title: string;
  readonly kind: "novel" | "knowledge";
  readonly category?: string;
}

function extractShelfBooks(treeRaw: unknown): DissectShelfBookLite[] {
  const tree = (treeRaw as { tree?: { children?: Array<{ title?: string; children?: Array<{ title?: string; kind?: string; meta?: { category?: string } }> }> } })?.tree;
  if (!tree || !Array.isArray(tree.children)) return [];
  const list: DissectShelfBookLite[] = [];
  for (const dir of tree.children) {
    const kind = dir.title === "知识书" ? "knowledge" : dir.title === "小说" ? "novel" : null;
    if (!kind || !Array.isArray(dir.children)) continue;
    for (const bookNode of dir.children) {
      if (bookNode.kind === "directory" && typeof bookNode.title === "string" && bookNode.title.trim()) {
        list.push({
          title: bookNode.title.trim(),
          kind,
          ...(bookNode.meta?.category ? { category: bookNode.meta.category } : {}),
        });
      }
    }
  }
  return list;
}

function PracticeWorkshop({
  bookId,
  personalScopeId,
  initialReferenceBookTitle,
  initialReferenceBookKind,
  initialTechniqueHint,
  onOpenReferenceBookInDissect,
  fetchJson = defaultFetch,
  onSendToNarrator,
  defaultSidebarCollapsed = false,
}: PracticeWorkshopPanelProps) {
  const personal = Boolean(personalScopeId);
  const base = personal ? "/api/novelfork/study" : `/api/books/${encodeURIComponent(bookId)}`;
  const [sessions, setSessions] = useState<PracticeSessionSummaryItem[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [historyFilter, setHistoryFilter] = useState<string>(() => {
    try {
      return getSafeWebStorage()?.getItem(workshopHistoryFilterKey(bookId, personalScopeId)) ?? "all";
    } catch {
      return "all";
    }
  });
  const [loadedDetail, setDetail] = useState<PracticeSessionDetail | null>(null);
  const detail = loadedDetail?.id === activeId ? loadedDetail : null;
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [imeFormat, setImeFormat] = useState<"sogou" | "rime">("sogou");
  const [imeBusy, setImeBusy] = useState(false);
  const [showCompare, setShowCompare] = useState(false);
  const [draftPersisted, setDraftPersisted] = useState(false);
  const [submitting, setSubmitting] = useState<"drafts" | "feedback" | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(defaultSidebarCollapsed);
  const [customOpen, setCustomOpen] = useState(() => Boolean(initialReferenceBookTitle));
  const [seeds, setSeeds] = useState<readonly PracticeSeedItem[] | null>(null);
  const [selectedTechnique, setSelectedTechnique] = useState(() => initialTechniqueHint ?? "");
  const [customTopic, setCustomTopic] = useState("");

  // 个人拆书库参考书（编码为 kind:title，未指定书种的入口保持 :title 绝不猜测书种）与派生题源
  const [seedSourceMode, setSeedSourceMode] = useState<"book" | "generic">(() =>
    personal && initialReferenceBookTitle ? "book" : "generic",
  );
  const [shelfBooks, setShelfBooks] = useState<readonly DissectShelfBookLite[]>([]);
  const [shelfLoaded, setShelfLoaded] = useState(false);
  const [selectedRefOption, setSelectedRefOption] = useState<string>(() =>
    initialReferenceBookTitle?.trim()
      ? encodeRefBookOption(initialReferenceBookTitle.trim(), initialReferenceBookKind)
      : "",
  );
  const selectedRefParsed = useMemo(() => decodeRefBookOption(selectedRefOption), [selectedRefOption]);
  const [bookSeeds, setBookSeeds] = useState<readonly BookDerivedSeedItem[]>([]);
  const [bookSeedsLoading, setBookSeedsLoading] = useState(false);
  const [bookSeedsError, setBookSeedsError] = useState<string | null>(null);
  const bookSeedReqSeq = useRef(0);
  const sessionsHydratedRef = useRef(false);

  const personalPending = personal && submitting !== null;
  const detailRequest = useRef(0);

  const round = detail?.review ? 2 : 1;
  const storageKey = useMemo(() => activeId
    ? `${practiceDraftStorageKey(bookId, activeId, personalScopeId)}${round === 2 ? ":draft2" : ""}`
    : null, [bookId, personalScopeId, activeId, round]);

  const loadSessions = useCallback(async () => {
    try {
      const data = (await fetchJson(`${base}/practice/sessions`)) as { sessions?: PracticeSessionSummaryItem[] };
      const list = Array.isArray(data?.sessions) ? data.sessions : [];
      setSessions(list);
      return list;
    } catch {
      return [] as PracticeSessionSummaryItem[];
    }
  }, [base, fetchJson]);

  const loadDetail = useCallback(async (id: string) => {
    const seq = ++detailRequest.current;
    const data = (await fetchJson(`${base}/practice/sessions/${encodeURIComponent(id)}`)) as { session?: PracticeSessionDetail };
    if (detailRequest.current === seq && data?.session?.id === id) setDetail(data.session);
  }, [base, fetchJson]);

  // 首次加载练笔历史并按保存的活动会话 ID 精确恢复（当外部显式带入新参考书选题时不覆盖）
  useEffect(() => {
    let cancelled = false;
    sessionsHydratedRef.current = false;
    let rememberedId: string | null = null;
    try {
      rememberedId = getSafeWebStorage()?.getItem(workshopActiveSessionKey(bookId, personalScopeId)) ?? null;
    } catch {
      rememberedId = null;
    }
    void loadSessions().then((list) => {
      if (cancelled) return;
      if (!initialReferenceBookTitle?.trim() && rememberedId && rememberedId !== "__none__") {
        if (list.some((s) => s.id === rememberedId)) {
          setActiveId(rememberedId);
        }
      }
      sessionsHydratedRef.current = true;
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadSessions, bookId, personalScopeId]);

  useEffect(() => {
    if (!sessionsHydratedRef.current) return;
    try {
      getSafeWebStorage()?.setItem(
        workshopActiveSessionKey(bookId, personalScopeId),
        activeId ?? "__none__",
      );
    } catch {
      // ignore
    }
  }, [activeId, bookId, personalScopeId]);

  useEffect(() => {
    try {
      getSafeWebStorage()?.setItem(workshopHistoryFilterKey(bookId, personalScopeId), historyFilter);
    } catch {
      // ignore
    }
  }, [historyFilter, bookId, personalScopeId]);

  // 响应从拆书阅读/横评带入的参考书、书种与训练意图
  useEffect(() => {
    if (!personal) return;
    if (initialReferenceBookTitle?.trim()) {
      setSelectedRefOption(
        encodeRefBookOption(initialReferenceBookTitle.trim(), initialReferenceBookKind),
      );
      setSeedSourceMode("book");
      setCustomOpen(true);
      setActiveId(null);
    }
    if (initialTechniqueHint?.trim()) {
      setSelectedTechnique(initialTechniqueHint.trim());
    }
  }, [personal, initialReferenceBookTitle, initialReferenceBookKind, initialTechniqueHint]);

  // 个人练笔：仅在用户切换到「参考书派生题」或外部带入参考书时按需拉取个人拆书库书单
  // 若调用方未传书种（:title），绝不用书架猜测书种（以保留同名异种时的 409 歧义保护；若仅唯一匹配则等用户显式选择或由后端无歧义解析）
  useEffect(() => {
    if (!personal || shelfLoaded || (seedSourceMode !== "book" && !initialReferenceBookTitle?.trim())) return;
    let cancelled = false;
    void fetchJson(`${base}/dissect-library/tree`)
      .then((res) => {
        if (cancelled) return;
        setShelfLoaded(true);
        const list = extractShelfBooks(res);
        setShelfBooks(list);
        setSelectedRefOption((prev) => {
          if (prev) return prev;
          const first = list[0];
          return first ? encodeRefBookOption(first.title, first.kind) : "";
        });
      })
      .catch(() => {
        if (!cancelled) setShelfLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [personal, shelfLoaded, seedSourceMode, base, fetchJson, initialReferenceBookTitle]);

  // 选定参考书后，从 GET /api/novelfork/study/practice/prompts?referenceBookTitle=...(&referenceBookKind=...) 拉取真实派生题源
  const loadBookDerivedSeeds = useCallback(
    async (refTitle: string, refKind?: PracticeBookKind) => {
      const trimmed = refTitle.trim();
      if (!personal || !trimmed) {
        setBookSeeds([]);
        setBookSeedsError(null);
        setBookSeedsLoading(false);
        return;
      }
      const seq = ++bookSeedReqSeq.current;
      setBookSeedsLoading(true);
      setBookSeedsError(null);
      try {
        const params = new URLSearchParams({ referenceBookTitle: trimmed });
        if (refKind === "novel" || refKind === "knowledge") {
          params.set("referenceBookKind", refKind);
        }
        const res = (await fetchJson(
          `${base}/practice/prompts?${params.toString()}`,
        )) as {
          seeds?: readonly PracticeSeedItem[];
          bookDerivedSeeds?: readonly BookDerivedSeedItem[];
        };
        if (seq !== bookSeedReqSeq.current) return;
        if (Array.isArray(res?.seeds) && seeds === null) {
          setSeeds(res.seeds);
        }
        const derived = Array.isArray(res?.bookDerivedSeeds) ? res.bookDerivedSeeds : [];
        const hint = initialTechniqueHint?.trim();
        const ordered = hint
          ? [...derived].sort((a, b) => Number(b.technique.includes(hint)) - Number(a.technique.includes(hint)))
          : derived;
        setBookSeeds(ordered);
      } catch (e) {
        if (seq !== bookSeedReqSeq.current) return;
        setBookSeeds([]);
        setBookSeedsError(e instanceof Error ? e.message : "读取参考书派生题源失败，请稍后重试。");
      } finally {
        if (seq === bookSeedReqSeq.current) {
          setBookSeedsLoading(false);
        }
      }
    },
    [personal, base, fetchJson, initialTechniqueHint, seeds],
  );

  useEffect(() => {
    if (!personal || seedSourceMode !== "book") return;
    if (!selectedRefParsed?.title) {
      setBookSeeds([]);
      setBookSeedsError(null);
      return;
    }
    void loadBookDerivedSeeds(selectedRefParsed.title, selectedRefParsed.kind);
  }, [personal, seedSourceMode, selectedRefParsed, loadBookDerivedSeeds]);

  // 选中会话：拉详情 + 恢复 localStorage 草稿（已落盘的稿子以服务端为准）。
  useEffect(() => {
    if (!activeId) return;
    setShowCompare(false);
    void loadDetail(activeId).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, [activeId, loadDetail]);

  const firstDraft = detail?.draft1 ?? "";
  const secondDraft = detail?.draft2 ?? "";
  const draftLocked = !!secondDraft.trim() || (!!firstDraft.trim() && round === 1);
  const hasDetail = !!detail;
  // 在新会话或稿次第一次绘制前恢复内容，避免短暂显示或提交上一次的草稿。
  useLayoutEffect(() => {
    if (!hasDetail) return;
    const fallback = secondDraft || firstDraft;
    let cached: string | null = null;
    if (!draftLocked && storageKey) {
      try { cached = getSafeWebStorage()?.getItem(storageKey) ?? null; } catch { /* 缓存不可用时仍可写。 */ }
    }
    setDraft(cached ?? fallback);
    setDraftPersisted(cached !== null);
  }, [hasDetail, firstDraft, secondDraft, storageKey, draftLocked]);

  function changeDraft(value: string) {
    setDraft(value);
    if (!storageKey || draftLocked) return;
    const storage = getSafeWebStorage();
    if (!storage) {
      setDraftPersisted(false);
      return;
    }
    try {
      storage.setItem(storageKey, value);
      setDraftPersisted(true);
    } catch {
      setDraftPersisted(false);
    }
  }

  /** 出一道题：支持通用题（techniqueHint / topic）或参考书指定派生题（referenceBookTitle + referenceBookKind + seedId）。 */
  async function openPrompt(options?: {
    techniqueHint?: string;
    topic?: string;
    referenceBookTitle?: string;
    referenceBookKind?: PracticeBookKind;
    seedId?: string;
  }) {
    setBusy(true);
    setError(null);
    try {
      const payload: Record<string, string> = {};
      if (options?.referenceBookTitle?.trim()) {
        if (!options.seedId?.trim()) {
          throw new Error("请从该参考书的派生题目中点选具体一道题开练，不使用随机通用题冒充参考书练习。");
        }
        payload.referenceBookTitle = options.referenceBookTitle.trim();
        if (options.referenceBookKind === "novel" || options.referenceBookKind === "knowledge") {
          payload.referenceBookKind = options.referenceBookKind;
        }
        payload.seedId = options.seedId.trim();
      } else {
        if (options?.seedId?.trim()) payload.seedId = options.seedId.trim();
        if (options?.techniqueHint?.trim()) payload.techniqueHint = options.techniqueHint.trim();
        if (options?.topic?.trim()) payload.topic = options.topic.trim();
      }
      const data = (await fetchJson(`${base}/practice/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      })) as { sessionId?: string };
      await loadSessions();
      if (data.sessionId) setActiveId(data.sessionId);
      if (options) {
        setCustomOpen(false);
        setCustomTopic("");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  function toggleCustomPrompt() {
    const next = !customOpen;
    setCustomOpen(next);
    if (next && seeds === null) {
      void fetchJson(`${base}/practice/prompts`)
        .then((res) => {
          const list = (res as { seeds?: PracticeSeedItem[] })?.seeds;
          setSeeds(Array.isArray(list) ? list : []);
        })
        .catch(() => setSeeds([]));
    }
  }

  // 个人交稿与看稿可分开进行。已交稿只锁定正文，仍可用原稿重试看稿。
  const bookReview = useBookPracticeReview(personal ? undefined : bookId, activeId, detail, refresh);
  const reviewedSecond = detail?.reviewRound === 2;
  const canReview = personal ? !reviewedSecond : Boolean(onSendToNarrator) && !reviewedSecond && (!draftLocked || Boolean(bookReview.error));
  const unchangedRevision = personal && round === 2 && !draftLocked && draft.trim() === firstDraft.trim();
  const canSubmit = Boolean(activeId && detail && draft.trim() && !unchangedRevision && !submitting && !busy && !bookReview.pending);

  async function submitDraft(action: "drafts" | "feedback") {
    if (!activeId || !canSubmit || (action === "feedback" ? !canReview : !personal || draftLocked)) return;
    setSubmitting(action);
    setError(null);
    try {
      if (!personal) {
        const saved = draftLocked || bookReview.saved;
        await bookReview.send(activeId, round, saved, () => onSendToNarrator?.(buildReviewRequestMessage(activeId, draft, saved)));
        return;
      }
      await fetchJson(`${base}/practice/sessions/${encodeURIComponent(activeId)}/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ draft }),
      });
      await refresh();
    } catch (e) {
      // 看稿可能在交稿成功后才失败。核对稿次，保留原错误及本地缓存，不重复交稿。
      if (personal) await refresh();
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(null);
    }
  }

  const filterSessionsByOption = useCallback(
    (list: readonly PracticeSessionSummaryItem[], filterValue: string): PracticeSessionSummaryItem[] => {
      if (!personal || filterValue === "all") return [...list];
      if (filterValue === "generic") return list.filter((s) => !s.referenceBookTitle);
      if (filterValue === "legacy-untyped") {
        return list.filter((s) => Boolean(s.referenceBookTitle) && !s.referenceBookKind);
      }
      const parsed = decodeRefBookOption(filterValue);
      if (parsed?.kind) {
        return list.filter((s) => matchesReferenceBookStrict(s, parsed.title, parsed.kind!));
      }
      return [...list];
    },
    [personal],
  );

  const historyFilterOptions = useMemo(() => {
    if (!personal) return [];
    const typedBooks = new Map<string, { title: string; kind: PracticeBookKind }>();
    for (const b of shelfBooks) {
      typedBooks.set(encodeRefBookOption(b.title, b.kind), { title: b.title, kind: b.kind });
    }
    let hasGeneric = false;
    let hasLegacyUntyped = false;
    for (const s of sessions) {
      if (!s.referenceBookTitle) {
        hasGeneric = true;
      } else if (s.referenceBookKind === "novel" || s.referenceBookKind === "knowledge") {
        const key = encodeRefBookOption(s.referenceBookTitle, s.referenceBookKind);
        if (!typedBooks.has(key)) {
          typedBooks.set(key, { title: s.referenceBookTitle, kind: s.referenceBookKind });
        }
      } else {
        hasLegacyUntyped = true;
      }
    }
    return {
      typedBooks: [...typedBooks.entries()].map(([value, info]) => ({
        value,
        label: `《${info.title}》· ${info.kind === "knowledge" ? "知识书" : "小说"}`,
      })),
      hasGeneric,
      hasLegacyUntyped,
    };
  }, [personal, sessions, shelfBooks]);

  const visibleSessions = useMemo(
    () => filterSessionsByOption(sessions, historyFilter),
    [filterSessionsByOption, historyFilter, sessions],
  );

  /** 删除一条练笔历史：同时清掉对应的草稿，并严格按书名+书种匹配自动后继（绝不串入同名异种或猜测旧无书种记录）。 */
  async function deleteSession(sessionId: string) {
    setBusy(true);
    setError(null);
    try {
      await fetchJson(`${base}/practice/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
      try {
        const storage = getSafeWebStorage();
        const key = practiceDraftStorageKey(bookId, sessionId, personalScopeId);
        storage?.removeItem(key);
        storage?.removeItem(`${key}:draft2`);
      } catch {
        // 忽略无痕模式存储限制
      }
      setSessions((prev) => {
        const deletedItem = prev.find((item) => item.id === sessionId);
        const next = prev.filter((item) => item.id !== sessionId);
        if (activeId === sessionId) {
          let nextActiveId: string | null = null;
          if (personal && historyFilter !== "all") {
            const nextFiltered = filterSessionsByOption(next, historyFilter);
            nextActiveId = nextFiltered[0]?.id ?? null;
          } else if (deletedItem?.referenceBookTitle && deletedItem.referenceBookKind) {
            const sameBookAndKind = next.find((item) =>
              matchesReferenceBookStrict(item, deletedItem.referenceBookTitle!, deletedItem.referenceBookKind!),
            );
            if (sameBookAndKind) {
              nextActiveId = sameBookAndKind.id;
            } else if (
              selectedRefParsed?.title === deletedItem.referenceBookTitle
              && selectedRefParsed?.kind === deletedItem.referenceBookKind
            ) {
              nextActiveId = null;
            } else {
              nextActiveId =
                next.find((item) => item.referenceBookTitle !== deletedItem.referenceBookTitle)?.id ?? null;
            }
          } else if (deletedItem?.referenceBookTitle && !deletedItem.referenceBookKind) {
            // 旧记录无书种时绝不猜测同名书记录归属
            nextActiveId =
              next.find((item) => item.referenceBookTitle !== deletedItem.referenceBookTitle)?.id ?? null;
          } else {
            nextActiveId = next[0]?.id ?? null;
          }
          setActiveId(nextActiveId);
          if (!nextActiveId) setDetail(null);
        }
        return next;
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function refresh() {
    setError(null);
    try {
      await Promise.all([loadSessions(), activeId ? loadDetail(activeId) : undefined]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }
  useWritingProgressRefresh(personal ? undefined : bookId, () => { void refresh(); }, { scopes: ["dissect"], debounceMs: 150 });

  /** 导出输入法词库：取文本触发浏览器下载，专名原样 UTF-8。 */
  async function downloadImeDict() {
    setImeBusy(true);
    setError(null);
    try {
      const response = await fetch(`${base}/ime-dictionary?format=${imeFormat}`);
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { summary?: string } | null;
        throw new Error(body?.summary ?? `导出失败（HTTP ${response.status}）`);
      }
      const text = await response.text();
      const disposition = response.headers.get("content-disposition") ?? "";
      const starMatch = /filename\*=UTF-8''([^;]+)/iu.exec(disposition);
      const plainMatch = /filename="([^"]+)"/u.exec(disposition);
      const filename = starMatch ? decodeURIComponent(starMatch[1]!) : (plainMatch?.[1] ?? `novelfork-dict.${imeFormat === "rime" ? "dict.yaml" : "txt"}`);
      const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setImeBusy(false);
    }
  }

  const review = detail?.review ?? null;
  const canCompare = Boolean(detail?.drafts?.draft1 && detail?.drafts?.draft2);
  const hasServerDraft = Boolean(firstDraft.trim());

  return (
    <div className="flex h-full w-full min-h-0 min-w-0 flex-1 [container-type:inline-size]">
    <div className="flex h-full w-full min-h-0 min-w-0 flex-1 bg-card [@container_(max-width:42rem)]:flex-col">
      {/* 左侧可折叠练笔历史与定向出题栏 */}
      {!sidebarCollapsed ? (
        <aside
          className="flex w-60 shrink-0 flex-col border-r border-[var(--nf-hairline)] bg-muted/15 xl:w-64 [@container_(max-width:42rem)]:w-full [@container_(max-width:42rem)]:border-b [@container_(max-width:42rem)]:border-r-0"
          aria-label="练笔历史与操作"
        >
          <header className="flex h-10 items-center justify-between border-b border-[var(--nf-hairline)] px-3 [@container_(max-width:42rem)]:hidden">
            <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <PenLine className="size-4 text-primary" strokeWidth={1.65} />
              <span>练笔历史（{sessions.length}）</span>
            </span>
            <button
              type="button"
              onClick={() => setSidebarCollapsed(true)}
              aria-label="收起练笔历史栏"
              title="收起练笔历史栏"
              className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <PanelLeftClose className="size-3.5" />
            </button>
          </header>

          <div className="flex flex-col gap-1.5 border-b border-border p-2.5">
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant={detail && (personal || onSendToNarrator) ? "outline" : "default"}
                className="h-8 flex-1 justify-center gap-1.5 text-xs"
                disabled={busy || personalPending}
                onClick={() => void openPrompt()}
                data-testid="practice-open-prompt"
              >
                <Dices className="size-3.5" />
                出一道题
              </Button>
              <Button
                type="button"
                size="sm"
                variant={customOpen ? "secondary" : "outline"}
                className="h-8 shrink-0 gap-1 px-2 text-xs"
                disabled={busy || personalPending}
                aria-expanded={customOpen}
                onClick={toggleCustomPrompt}
                data-testid="practice-custom-open-toggle"
                title="按技法种子或自定义情境定向开题"
              >
                <SlidersHorizontal className="size-3.5" />
                <span>选题</span>
              </Button>
            </div>

            {customOpen ? (
              <div className="space-y-2.5 rounded-lg border border-border bg-background/80 p-2.5 text-xs" data-testid="practice-custom-box">
                {personal ? (
                  <div className="flex items-center gap-1 rounded-md border border-border bg-card p-0.5" role="tablist" aria-label="练笔题源类型">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={seedSourceMode === "book"}
                      data-testid="practice-source-tab-book"
                      onClick={() => setSeedSourceMode("book")}
                      className={`min-h-7 flex-1 rounded px-2 text-2xs transition-colors ${
                        seedSourceMode === "book"
                          ? "bg-primary/15 font-semibold text-primary"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      参考书派生题
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={seedSourceMode === "generic"}
                      data-testid="practice-source-tab-generic"
                      onClick={() => setSeedSourceMode("generic")}
                      className={`min-h-7 flex-1 rounded px-2 text-2xs transition-colors ${
                        seedSourceMode === "generic"
                          ? "bg-primary/15 font-semibold text-primary"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      通用练习题
                    </button>
                  </div>
                ) : null}

                {personal && seedSourceMode === "book" ? (
                  <div className="space-y-2" data-testid="practice-book-seed-picker">
                    <label className="block space-y-1">
                      <span className="text-2xs text-muted-foreground">选择个人拆书库中的参考书</span>
                      <select
                        aria-label="选择练笔参考书"
                        data-testid="practice-ref-book-select"
                        value={selectedRefOption}
                        onChange={(e) => setSelectedRefOption(e.currentTarget.value)}
                        className="h-8 w-full rounded-md border border-[var(--nf-hairline)] bg-card px-2 text-xs text-foreground outline-none focus:border-primary"
                      >
                        <option value="">请选择参考书…</option>
                        {selectedRefParsed
                        && (!selectedRefParsed.kind
                          || !shelfBooks.some(
                            (b) => b.title === selectedRefParsed.title && b.kind === selectedRefParsed.kind,
                          )) ? (
                          <option value={selectedRefOption}>
                            《{selectedRefParsed.title}》
                            {selectedRefParsed.kind
                              ? ` · ${selectedRefParsed.kind === "knowledge" ? "知识书" : "小说"}`
                              : " · 待指定书种"}
                          </option>
                        ) : null}
                        {shelfBooks.map((b) => {
                          const optVal = encodeRefBookOption(b.title, b.kind);
                          return (
                            <option key={optVal} value={optVal}>
                              《{b.title}》· {b.kind === "knowledge" ? "知识书" : b.category || "小说"}
                            </option>
                          );
                        })}
                      </select>
                    </label>
                    {selectedRefParsed?.title ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-auto min-h-8 w-full whitespace-normal border-[var(--nf-hairline)] bg-card px-2.5 py-1.5 text-center text-xs leading-snug"
                        onClick={() => setActiveId(null)}
                      >
                        在右侧展开《{selectedRefParsed.title}》
                        {selectedRefParsed.kind
                          ? `（${selectedRefParsed.kind === "knowledge" ? "知识书" : "小说"}）`
                          : ""}
                        题源（{bookSeeds.length}）
                      </Button>
                    ) : (
                      <p className="text-2xs text-muted-foreground">
                        选定一本参考书后，右侧将列出从该书真实结构与技法报告派生的训练题。
                      </p>
                    )}
                  </div>
                ) : (
                  <>
                    <label className="block space-y-1">
                      <span className="text-2xs text-muted-foreground">专项技法（通用题库）</span>
                      <select
                        aria-label="专项技法选择"
                        value={selectedTechnique}
                        onChange={(e) => setSelectedTechnique(e.currentTarget.value)}
                        className="h-8 w-full rounded-md border border-[var(--nf-hairline)] bg-card px-2 text-xs text-foreground outline-none focus:border-primary"
                      >
                        <option value="">随机轮换通用技法</option>
                        {Array.from(new Set((seeds ?? []).map((s) => s.technique).filter(Boolean))).map((tech) => (
                          <option key={tech} value={tech}>
                            {tech}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="block space-y-1">
                      <span className="text-2xs text-muted-foreground">情境 / 关键词（可选）</span>
                      <input
                        type="text"
                        aria-label="练笔自定义情境"
                        value={customTopic}
                        onChange={(e) => setCustomTopic(e.currentTarget.value)}
                        placeholder="如：雨夜客栈对峙"
                        className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      />
                    </label>
                    <Button
                      type="button"
                      size="sm"
                      className="h-8 w-full text-xs"
                      disabled={busy || personalPending}
                      onClick={() => void openPrompt({ techniqueHint: selectedTechnique, topic: customTopic })}
                    >
                      按此条件开题
                    </Button>
                  </>
                )}
              </div>
            ) : null}

            {!personal ? (
              <div className="flex items-center gap-1">
                <select
                  aria-label="词库格式"
                  className="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                  value={imeFormat}
                  onChange={(event) => setImeFormat(event.target.value === "rime" ? "rime" : "sogou")}
                  data-testid="ime-format-select"
                >
                  <option value="sogou">搜狗/QQ 拼音</option>
                  <option value="rime">Rime</option>
                </select>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-8 shrink-0 gap-1 px-2 text-xs"
                  disabled={imeBusy}
                  onClick={() => void downloadImeDict()}
                  data-testid="ime-export-button"
                  title="导出本书经纬专名（人物/地点/势力/功法等，含别名）为输入法词库"
                >
                  <Download className="size-3.5" />
                  词库
                </Button>
              </div>
            ) : null}
          </div>

          {personal && sessions.length > 0 && !Array.isArray(historyFilterOptions) ? (
            <div className="border-b border-border px-2.5 py-2">
              <select
                aria-label="按参考书筛选练笔历史"
                data-testid="practice-history-filter"
                value={historyFilter}
                onChange={(e) => setHistoryFilter(e.currentTarget.value)}
                className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground"
              >
                <option value="all">全部记录（{sessions.length}）</option>
                {historyFilterOptions.typedBooks.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
                {historyFilterOptions.hasGeneric ? (
                  <option value="generic">通用练习题</option>
                ) : null}
                {historyFilterOptions.hasLegacyUntyped ? (
                  <option value="legacy-untyped">旧记录（未标书种）</option>
                ) : null}
              </select>
            </div>
          ) : null}

          <div className="min-h-0 flex-1 overflow-auto p-2 [@container_(max-width:42rem)]:flex-none">
            {sessions.length === 0 ? (
              <p className="p-2 text-xs leading-relaxed text-muted-foreground">
                还没有练笔。出一道题，写几百字，让 AI 用两个视角看一遍——一次只改一件事。
              </p>
            ) : visibleSessions.length === 0 ? (
              <p className="p-2 text-xs leading-relaxed text-muted-foreground">
                当前筛选下暂无匹配的练笔记录。
              </p>
            ) : (
              <ul className="flex flex-col gap-1 [@container_(max-width:42rem)]:flex-row">
                {visibleSessions.map((item) => (
                  <li key={item.id} className="group relative flex items-start gap-0.5 [@container_(max-width:42rem)]:w-56 [@container_(max-width:42rem)]:shrink-0">
                    <button
                      type="button"
                      disabled={personalPending}
                      aria-current={activeId === item.id ? "page" : undefined}
                      onClick={() => {
                        setError(null);
                        setActiveId(item.id);
                      }}
                      className="flex min-h-8 min-w-0 flex-1 flex-col rounded-lg px-2.5 py-2 text-left transition-colors motion-reduce:transition-none hover:bg-muted/60 aria-[current=page]:bg-primary/10"
                      data-testid={`practice-session-${item.id}`}
                    >
                      <span className="flex w-full items-center justify-between gap-1">
                        <span className="truncate text-xs font-semibold text-foreground">{item.technique}</span>
                        <Badge variant="secondary" className="h-4 shrink-0 px-1.5 text-2xs">
                          {practiceStageLabel(item)}
                        </Badge>
                      </span>
                      {item.referenceBookTitle ? (
                        <span className="mt-0.5 truncate text-2xs text-primary/85">
                          《{item.referenceBookTitle}》·{" "}
                          {item.referenceBookKind === "knowledge"
                            ? "知识书"
                            : item.referenceBookKind === "novel"
                              ? "小说"
                              : "未标书种"}
                        </span>
                      ) : null}
                      <span className="mt-1 line-clamp-2 text-2xs leading-snug text-muted-foreground">{item.prompt}</span>
                      <span className="mt-1 text-2xs text-muted-foreground/70 tabular-nums">{formatTime(item.createdAt)}</span>
                    </button>
                    <button
                      type="button"
                      aria-label={`删除练笔 ${item.technique}`}
                      title="删除这条练笔记录"
                      disabled={busy || personalPending || (activeId === item.id && bookReview.pending)}
                      onClick={() => void deleteSession(item.id)}
                      data-testid={`practice-delete-${item.id}`}
                      className="mt-1 flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-opacity hover:bg-destructive/10 hover:text-destructive motion-reduce:transition-none [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:focus-visible:opacity-100 [@media(hover:hover)]:group-hover:opacity-100"
                    >
                      <Trash2 className="size-3.5" strokeWidth={1.65} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </aside>
      ) : null}

      {/* 右侧主训练台 */}
      <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden [container-type:inline-size] [overflow-wrap:anywhere]">
        <header className="flex h-10 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--nf-hairline)] bg-card px-4 sm:px-5">
          <div className="flex items-center gap-2">
            {sidebarCollapsed ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => setSidebarCollapsed(false)}
                aria-label="展开练笔历史栏"
                className="h-8 gap-1 px-2 text-xs"
              >
                <PanelLeftOpen className="size-3.5" />
                <span>历史（{sessions.length}）</span>
              </Button>
            ) : null}
            <span className="font-serif text-sm font-semibold text-foreground">
              {detail ? `刻意练笔 · ${detail.prompt.technique}` : "刻意练笔工坊"}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            {personal && detail ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-testid="practice-open-book-derived-btn"
                className="h-8 gap-1 text-xs"
                disabled={personalPending}
                onClick={() => {
                  setSeedSourceMode("book");
                  setCustomOpen(true);
                  setActiveId(null);
                }}
              >
                <BookOpen className="size-3" />
                从参考书选题
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="ghost"
              className="h-8 gap-1 text-xs"
              disabled={personalPending}
              onClick={() => void refresh()}
              data-testid="practice-refresh"
            >
              <RefreshCw className="size-3" />
              刷新看稿
            </Button>
          </div>
        </header>

        {error ? (
          <p role="alert" className="shrink-0 border-b border-destructive/20 bg-destructive/5 px-5 py-2 text-xs text-destructive">
            {error}
          </p>
        ) : null}

        {!detail ? (
          personal && (seedSourceMode === "book" || Boolean(selectedRefParsed?.title)) ? (
            <div className="min-h-0 flex-1 overflow-y-auto p-5 sm:p-6" data-testid="practice-derived-stage">
              <div className="mx-auto max-w-4xl space-y-5">
                <div className="rounded-xl border border-[var(--nf-hairline)] bg-muted/15 p-5">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1">
                      <h3 className="nf-display text-lg font-semibold text-foreground">选择本次刻意练笔题源</h3>
                      <p className="text-xs text-muted-foreground">
                        参考书派生题基于你拆书库中的真实结构指标与技法分析生成可迁移训练（绝不照搬原文）；通用练习题独立于参考书。
                      </p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-8 gap-1.5 text-xs"
                      disabled={busy || personalPending}
                      onClick={() => void openPrompt()}
                    >
                      <Dices className="size-3.5" />
                      随机通用题
                    </Button>
                  </div>

                  <div className="mt-4 flex flex-wrap items-center gap-2.5 border-t border-border/60 pt-4">
                    <label className="flex min-w-[240px] flex-1 items-center gap-2 text-xs">
                      <span className="shrink-0 font-medium text-foreground">参考书题源：</span>
                      <select
                        aria-label="主舞台选择练笔参考书"
                        data-testid="practice-stage-ref-book-select"
                        value={selectedRefOption}
                        onChange={(e) => {
                          setSelectedRefOption(e.currentTarget.value);
                          setSeedSourceMode("book");
                        }}
                        className="h-9 min-w-0 flex-1 rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
                      >
                        <option value="">请选择个人拆书库中的参考书…</option>
                        {selectedRefParsed
                        && (!selectedRefParsed.kind
                          || !shelfBooks.some(
                            (b) => b.title === selectedRefParsed.title && b.kind === selectedRefParsed.kind,
                          )) ? (
                          <option value={selectedRefOption}>
                            《{selectedRefParsed.title}》
                            {selectedRefParsed.kind
                              ? ` · ${selectedRefParsed.kind === "knowledge" ? "知识书" : "小说"}`
                              : " · 待指定书种"}
                          </option>
                        ) : null}
                        {shelfBooks.map((b) => {
                          const optVal = encodeRefBookOption(b.title, b.kind);
                          return (
                            <option key={optVal} value={optVal}>
                              《{b.title}》· {b.kind === "knowledge" ? "知识书" : b.category || "小说"}
                            </option>
                          );
                        })}
                      </select>
                    </label>
                    {selectedRefParsed?.title && selectedRefParsed.kind && onOpenReferenceBookInDissect ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        data-testid="practice-stage-view-book-btn"
                        className="h-9 gap-1 text-xs"
                        onClick={() => onOpenReferenceBookInDissect(selectedRefParsed.title, selectedRefParsed.kind)}
                      >
                        <ArrowLeft className="size-3.5" />
                        回到《{selectedRefParsed.title}》（{selectedRefParsed.kind === "knowledge" ? "知识书" : "小说"}）拆书页
                      </Button>
                    ) : null}
                  </div>
                </div>

                {!selectedRefParsed?.title ? (
                  <div className="rounded-xl border border-dashed border-border bg-card/40 p-8 text-center text-xs text-muted-foreground">
                    {shelfBooks.length === 0
                      ? "个人拆书库中还没有参考书。你可以先回「拆书库」导入参考书提取派生题，或点击右上角「随机通用题」直接开练。"
                      : "请在上方选择一本参考书以加载该书派生的专项训练题，或点击「随机通用题」进行通用技法练习。"}
                  </div>
                ) : bookSeedsLoading ? (
                  <div role="status" className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
                    <Loader2 className="size-4 animate-spin text-primary" />
                    <span>正在从《{selectedRefParsed.title}》的拆书结构与报告中提取技法题源…</span>
                  </div>
                ) : bookSeedsError ? (
                  <div role="alert" data-testid="practice-book-seeds-error" className="space-y-3 rounded-xl border border-destructive/35 bg-destructive/10 p-4 text-xs text-destructive">
                    <p>{bookSeedsError}</p>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-8 text-xs"
                        onClick={() => void loadBookDerivedSeeds(selectedRefParsed.title, selectedRefParsed.kind)}
                      >
                        重试获取题源
                      </Button>
                      {selectedRefParsed.kind && onOpenReferenceBookInDissect ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          data-testid="practice-back-to-dissect-btn"
                          className="h-8 gap-1 text-xs"
                          onClick={() => onOpenReferenceBookInDissect(selectedRefParsed.title, selectedRefParsed.kind)}
                        >
                          <ArrowLeft className="size-3.5" />
                          返回《{selectedRefParsed.title}》（{selectedRefParsed.kind === "knowledge" ? "知识书" : "小说"}）检查拆书资料
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ) : bookSeeds.length === 0 ? (
                  <div
                    data-testid="practice-book-seeds-empty"
                    className="space-y-3 rounded-xl border border-dashed border-border bg-card p-6 text-xs"
                  >
                    <div className="space-y-1">
                      <p className="font-semibold text-foreground">
                        《{selectedRefParsed.title}》
                        {selectedRefParsed.kind
                          ? `（${selectedRefParsed.kind === "knowledge" ? "知识书" : "小说"}）`
                          : ""}
                        暂未提取出可用的派生练习题源
                      </p>
                      <p className="leading-relaxed text-muted-foreground">
                        原因：派生题仅从参考书已检出的显著技法特征（如高对白推进、冲突加码、章末钩子、句长节奏或技法报告条目）生成，不会用通用随机题冒充该书练习。当前样本可能篇幅过短或尚未补充技法分析。
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {selectedRefParsed.kind && onOpenReferenceBookInDissect ? (
                        <Button
                          type="button"
                          size="sm"
                          data-testid="practice-back-to-dissect-btn"
                          className="h-8 gap-1 text-xs"
                          onClick={() => onOpenReferenceBookInDissect(selectedRefParsed.title, selectedRefParsed.kind)}
                        >
                          <ArrowLeft className="size-3.5" />
                          返回《{selectedRefParsed.title}》（{selectedRefParsed.kind === "knowledge" ? "知识书" : "小说"}）补充拆书分析
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-8 text-xs"
                        disabled={busy || personalPending}
                        onClick={() => void openPrompt()}
                      >
                        改用随机通用练习题
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-3" data-testid="practice-book-seeds-list">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold text-foreground">
                        《{selectedRefParsed.title}》
                        {selectedRefParsed.kind
                          ? `（${selectedRefParsed.kind === "knowledge" ? "知识书" : "小说"}）`
                          : ""}
                        派生训练题（共 {bookSeeds.length} 道 · 只练可迁移技法，不复制原书词句）
                      </span>
                    </div>
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                      {bookSeeds.map((seed) => (
                        <article
                          key={seed.id}
                          data-testid={`practice-derived-seed-${seed.id}`}
                          className="flex flex-col justify-between gap-3 rounded-xl border border-border bg-card p-4 shadow-2xs transition-colors hover:border-primary/40"
                        >
                          <div className="space-y-2">
                            <div className="flex flex-wrap items-center justify-between gap-1.5">
                              <div className="flex items-center gap-1.5">
                                <span className="text-xs font-semibold text-foreground">{seed.technique}</span>
                                <Badge variant="secondary" className="text-2xs">
                                  {seed.referenceBookKind === "knowledge"
                                    ? "知识书派生"
                                    : seed.referenceBookKind === "novel"
                                      ? "小说派生"
                                      : "参考书派生"}
                                </Badge>
                              </div>
                              <span className="text-2xs text-muted-foreground" title={seed.source}>
                                来源：{seed.source}
                              </span>
                            </div>
                            <p className="text-xs leading-relaxed text-foreground">{seed.prompt}</p>
                            <p className="rounded-md bg-muted/40 px-2.5 py-1.5 text-2xs leading-relaxed text-muted-foreground">
                              训练约束：{seed.constraints}
                            </p>
                          </div>
                          <div className="flex justify-end">
                            <Button
                              type="button"
                              size="sm"
                              data-testid={`practice-start-seed-${seed.id}`}
                              disabled={busy || personalPending}
                              onClick={() =>
                                void openPrompt({
                                  referenceBookTitle: seed.referenceBookTitle,
                                  referenceBookKind: seed.referenceBookKind ?? selectedRefParsed.kind,
                                  seedId: seed.id,
                                })
                              }
                              className="h-8 gap-1.5 text-xs"
                            >
                              <PenLine className="size-3.5" />
                              以此题开练
                            </Button>
                          </div>
                        </article>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-4 p-8 text-center">
              <div className="flex size-12 items-center justify-center rounded-xl bg-primary/10 text-primary">
                <Feather className="size-6" strokeWidth={1.5} />
              </div>
              <div className="max-w-md space-y-1.5">
                <h3 className="nf-display text-xl font-semibold text-foreground">一次只练一个技法，一稿只改一件事</h3>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {personal
                    ? "抽一道题，写三五百字。草稿实时保存在此浏览器；交稿后可请 AI 从网文责编和原作者双视角点评，再写第二稿前后对照。"
                    : "直接抽题写稿，草稿自动保存在本地。需要看稿时，让叙述者从责编与原作者双视角给出聚焦到单点的修改意见。"}
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2.5">
                <Button
                  size="sm"
                  className="h-9 gap-1.5 px-4 text-xs"
                  disabled={busy || personalPending}
                  onClick={() => void openPrompt()}
                >
                  <Dices className="size-4" />
                  立即出一道题
                </Button>
                {personal ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="practice-empty-pick-book-btn"
                    className="h-9 gap-1.5 px-4 text-xs"
                    disabled={busy || personalPending}
                    onClick={() => {
                      setSeedSourceMode("book");
                      setCustomOpen(true);
                    }}
                  >
                    <BookOpen className="size-4 text-primary" />
                    从参考书选派生题
                  </Button>
                ) : null}
              </div>
            </div>
          )
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto p-5 sm:p-6">
            <div className={`mx-auto grid gap-5 ${review ? "max-w-6xl grid-cols-1 [@container_(min-width:60rem)]:grid-cols-12" : "max-w-3xl grid-cols-1"}`}>
              {/* 左列：题目卡 + 稿面写作区 + 前后稿对照 */}
              <div className={`flex min-w-0 flex-col gap-4 [container-type:inline-size] ${review ? "[@container_(min-width:60rem)]:col-span-7" : ""}`}>
                {/* 题目卡 */}
                <div className="rounded-xl border border-[var(--nf-hairline)] bg-muted/15 p-4 sm:p-5" data-testid="practice-prompt-card">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <ClipboardList className="size-4 text-primary" strokeWidth={1.65} />
                      <span className="text-xs font-semibold text-foreground">{detail.prompt.technique}</span>
                      {detail.prompt.referenceBookTitle ? (
                        <Badge variant="secondary" className="min-h-4 max-w-full whitespace-normal px-1.5 text-2xs">
                          参考书派生 · 对标《{detail.prompt.referenceBookTitle}》
                          {detail.prompt.referenceBookKind === "knowledge"
                            ? "（知识书）"
                            : detail.prompt.referenceBookKind === "novel"
                              ? "（小说）"
                              : "（旧记录未标书种）"}
                        </Badge>
                      ) : (
                        <Badge variant="outline" className="text-2xs font-normal text-muted-foreground">
                          通用练习题
                        </Badge>
                      )}
                    </div>
                    {detail.prompt.referenceBookTitle && detail.prompt.referenceBookKind && onOpenReferenceBookInDissect ? (
                      <button
                        type="button"
                        data-testid="practice-prompt-return-book-btn"
                        onClick={() =>
                          onOpenReferenceBookInDissect(
                            detail.prompt.referenceBookTitle!,
                            detail.prompt.referenceBookKind,
                          )
                        }
                        className="text-2xs text-primary hover:underline"
                      >
                        查阅《{detail.prompt.referenceBookTitle}》（{detail.prompt.referenceBookKind === "knowledge" ? "知识书" : "小说"}）拆书 →
                      </button>
                    ) : detail.prompt.referenceBookTitle && !detail.prompt.referenceBookKind ? (
                      <span
                        data-testid="practice-legacy-untyped-note"
                        className="text-2xs text-muted-foreground"
                      >
                        旧记录未保存书种，不自动猜测原书
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-2.5 text-sm leading-relaxed text-foreground">{detail.prompt.prompt}</p>
                  <p className="mt-1.5 text-xs text-muted-foreground">练习约束：{detail.prompt.constraints}</p>
                  {detail.prompt.referenceCard ? (
                    <details className="mt-3 rounded-lg border border-dashed border-border bg-muted/35 px-3 py-2">
                      <summary className="cursor-pointer text-xs font-medium text-muted-foreground hover:text-foreground">
                        查看脱敏参考素材卡（只学结构，不抄原句）
                      </summary>
                      <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap text-xs leading-relaxed text-muted-foreground">
                        {detail.prompt.referenceCard}
                      </pre>
                    </details>
                  ) : null}
                </div>

                {/* 稿面质感写稿区 */}
                <div className="rounded-xl border border-[var(--nf-hairline)] bg-card p-4 sm:p-5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground" aria-live="polite">
                      {round === 2 ? (draftLocked ? "第二稿（已提交）" : "第二稿草稿") : hasServerDraft ? "初稿（已提交）" : "练笔写稿区"}
                    </span>
                    <span className="text-2xs text-muted-foreground tabular-nums" data-testid="practice-char-count">
                      {charCount(draft)} 字{draftPersisted && !draftLocked ? " · 草稿已保存在此浏览器" : ""}
                    </span>
                  </div>
                  <textarea
                    aria-label="练笔稿"
                    className="mt-2.5 min-h-60 w-full resize-y rounded-lg border border-input bg-[var(--nf-paper,var(--background))] p-4 font-serif text-base leading-loose text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-70"
                    placeholder="在这里落笔。三五百字即可——把注意力放在题目要求的单一技法上。"
                    value={draft}
                    disabled={draftLocked}
                    readOnly={personalPending || bookReview.pending || bookReview.saved}
                    onChange={(event) => changeDraft(event.target.value)}
                    data-testid="practice-draft-editor"
                  />
                  {bookReview.error ? (
                    <Alert className="mt-2 whitespace-pre-wrap text-destructive">{bookReview.error}</Alert>
                  ) : personal && !draftLocked ? (
                    <p className="mt-1.5 text-2xs text-muted-foreground">
                      {unchangedRevision ? "先在初稿基础上修改，再提交第二稿。" : "提交后不可覆盖。只提交不调用 AI；点击「交给 AI 看稿」会同时提交并请求双视角点评。"}
                    </p>
                  ) : personal && !reviewedSecond ? (
                    <p className="mt-1.5 text-2xs text-muted-foreground">
                      {round === 1 ? "初稿已提交。请 AI 看稿后，即可针对核心建议修写第二稿。" : "第二稿已提交。可展开前后稿对照，或请 AI 复评第二稿。"}
                    </p>
                  ) : secondDraft.trim() ? (
                    <p className="mt-1.5 text-2xs text-muted-foreground">两稿均已归档。可展开前后稿对照检验进步，或开一道新题继续训练。</p>
                  ) : hasServerDraft ? (
                    <p className="mt-1.5 text-2xs text-muted-foreground">
                      {round === 2 ? "照着右侧「下一稿只改这一件事」，专注改好这一处再交第二稿。" : "初稿已落盘。等待看稿结果返回后再写第二稿。"}
                    </p>
                  ) : null}

                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    {personal && !draftLocked ? (
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-8 gap-1.5 text-xs"
                        disabled={!canSubmit}
                        onClick={() => void submitDraft("drafts")}
                        data-testid="practice-submit-draft"
                      >
                        {submitting === "drafts" ? "提交中…" : round === 1 ? "只提交初稿" : "只提交第二稿"}
                      </Button>
                    ) : null}
                    {(personal ? !reviewedSecond : onSendToNarrator) ? (
                      <Button
                        size="sm"
                        className="h-8 gap-1.5 text-xs"
                        disabled={!canSubmit || !canReview}
                        onClick={() => void submitDraft("feedback")}
                        data-testid="practice-send-review"
                      >
                        <Send className="size-3.5" />
                        {bookReview.pending || submitting === "feedback" ? "AI 正在看稿…" : bookReview.error ? "重试看稿" : "交给 AI 看稿"}
                      </Button>
                    ) : null}
                    {canCompare ? (
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-8 gap-1.5 text-xs"
                        onClick={() => setShowCompare((value) => !value)}
                        data-testid="practice-compare-toggle"
                      >
                        <Columns2 className="size-3.5" />
                        {showCompare ? "收起对照" : "前后稿对照"}
                      </Button>
                    ) : null}
                    {!personal && hasServerDraft && !onSendToNarrator ? (
                      <span className="text-2xs text-muted-foreground">看稿需在写作台对话中由叙述者完成</span>
                    ) : null}
                  </div>
                </div>

                {/* 前后两稿并排对照 */}
                {showCompare && canCompare ? (
                  <div className="grid gap-3 [@container_(min-width:34rem)]:grid-cols-2" data-testid="practice-compare">
                    <section className="rounded-xl border border-border bg-card p-4" aria-label="初稿">
                      <span className="text-xs font-semibold text-muted-foreground">初稿</span>
                      <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap font-serif text-sm leading-relaxed text-foreground">
                        {detail.drafts?.draft1}
                      </pre>
                    </section>
                    <section className="rounded-xl border border-primary/30 bg-card p-4" aria-label="第二稿">
                      <span className="text-xs font-semibold text-primary">第二稿（定向修订后）</span>
                      <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap font-serif text-sm leading-relaxed text-foreground">
                        {detail.drafts?.draft2}
                      </pre>
                    </section>
                  </div>
                ) : null}
              </div>

              {/* 右列：焦点行动卡 + 双视角点评栏 */}
              {review ? (
                <div className="flex min-w-0 flex-col gap-3.5 [container-type:inline-size] [@container_(min-width:60rem)]:col-span-5" data-testid="practice-review">
                  {personal ? (
                    <div className="flex items-center justify-between">
                      <h3 className="text-xs font-semibold text-foreground">{reviewedSecond ? "第二稿看稿意见" : "初稿看稿意见"}</h3>
                      <Badge variant="outline" className="text-2xs">双视角审读</Badge>
                    </div>
                  ) : null}

                  {/* 下一稿只改这一件事：提升至点评栏首屏最醒目位置 */}
                  <div className="rounded-xl border-2 border-primary/60 bg-primary/5 p-4" data-testid="practice-one-thing">
                    <span className="text-xs font-semibold text-primary">下一稿只改这一件事</span>
                    <p className="mt-1.5 text-base font-medium leading-relaxed text-foreground">{review.oneThingToChange}</p>
                    {!secondDraft ? (
                      <p className="mt-1.5 text-2xs text-muted-foreground">一次只改一件。改完这一处，在左侧写稿区提交第二稿。</p>
                    ) : null}
                  </div>

                  <div className="grid grid-cols-1 gap-3 [@container_(min-width:42rem)]:grid-cols-2">
                    <section className="rounded-xl border border-border bg-card p-4" aria-label="网文责编视角" data-testid="review-editor-view">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Eye className="size-4 shrink-0 text-primary" strokeWidth={1.65} />
                        <span className="shrink-0 whitespace-nowrap text-xs font-semibold text-foreground">责编视角</span>
                        <span className="text-2xs text-muted-foreground">读者会不会划走</span>
                      </div>
                      <p className="mt-2 text-sm leading-relaxed text-foreground">{review.editorView.verdict}</p>
                      {review.editorView.points.length > 0 ? (
                        <ul className="mt-2 space-y-1">
                          {review.editorView.points.map((point, index) => (
                            <li key={index} className="text-xs leading-relaxed text-muted-foreground">
                              · {point}
                            </li>
                          ))}
                        </ul>
                      ) : null}
                      <p className="mt-2.5 rounded-lg bg-muted/50 px-2.5 py-1.5 text-xs leading-relaxed text-muted-foreground">
                        追问：{review.editorView.followUp}
                      </p>
                    </section>

                    <section className="rounded-xl border border-border bg-card p-4" aria-label="原作者视角" data-testid="review-author-view">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <BookOpenText className="size-4 shrink-0 text-primary" strokeWidth={1.65} />
                        <span className="shrink-0 whitespace-nowrap text-xs font-semibold text-foreground">作者视角</span>
                        <span className="text-2xs text-muted-foreground">人物与细节立不立得住</span>
                      </div>
                      <p className="mt-2 text-sm leading-relaxed text-foreground">{review.authorView.verdict}</p>
                      {review.authorView.points.length > 0 ? (
                        <ul className="mt-2 space-y-1">
                          {review.authorView.points.map((point, index) => (
                            <li key={index} className="text-xs leading-relaxed text-muted-foreground">
                              · {point}
                            </li>
                          ))}
                        </ul>
                      ) : null}
                      <p className="mt-2.5 rounded-lg bg-muted/50 px-2.5 py-1.5 text-xs leading-relaxed text-muted-foreground">
                        追问：{review.authorView.followUp}
                      </p>
                    </section>
                  </div>

                  {(detail.reviewJargon?.length ?? 0) > 0 ? (
                    <p className="rounded-lg border border-dashed border-border px-3 py-2 text-2xs leading-relaxed text-muted-foreground">
                      看稿里有学院派黑话（{(detail.reviewJargon ?? []).join("、")}），别管它——只看具体说发生了什么的那部分。
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
        )}
      </section>
    </div>
    </div>
  );
}

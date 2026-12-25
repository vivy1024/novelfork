import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  BookOpenText,
  CheckCircle2,
  Columns2,
  Eye,
  Loader2,
  PenTool,
  Plus,
  Save,
  Send,
  Trash2,
} from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { useBookPracticeReview } from "./practice/use-book-practice-review";
import { Button } from "@/components/ui/button";
import type { DissectBookKind } from "../../engine/dissect-library/dissect-library";
import { evaluateRealPracticeDraft, getSafeWebStorage } from "./b4-study-model";
import {
  buildReviewRequestMessage,
  matchesReferenceBookStrict,
  practiceDraftStorageKey,
  practiceStageLabel,
  type PracticeSessionDetail,
  type PracticeSessionSummaryItem,
} from "./practice/PracticeWorkshopPanel";

interface BookDerivedSeedItem {
  readonly id: string;
  readonly referenceBookTitle: string;
  readonly referenceBookKind?: DissectBookKind;
  readonly technique: string;
  readonly prompt: string;
  readonly constraints: string;
  readonly source: string;
  readonly ordinal?: number;
}

interface GenericSeedItem {
  readonly id: string;
  readonly technique: string;
  readonly prompt: string;
  readonly constraints: string;
}

export interface B4TargetedDrillRequest {
  readonly seq: number;
  readonly drillHint: string;
  readonly chapterNumber: number;
  readonly cardTitle: string;
  readonly quote: string;
  readonly transferRule: string;
}

export interface B4InlinePracticeSandboxProps {
  readonly bookId: string;
  readonly personalScopeId?: string;
  readonly referenceBookTitle: string;
  readonly referenceBookKind: DissectBookKind;
  readonly activeReferenceQuote?: string | null;
  readonly drillRequest?: B4TargetedDrillRequest | null;
  readonly fetchJson: (path: string, init?: RequestInit) => Promise<unknown>;
  readonly onSendToNarrator?: (message: string) => Promise<void> | void;
  readonly onOpenFullPracticePage?: () => void;
}

function preSessionDraftKey(scopeKey: string, bookKind: DissectBookKind, bookTitle: string, seedId: string): string {
  return `novelfork:b4-seed-draft:${scopeKey}:${bookKind}:${bookTitle}:${seedId}`;
}

function activeSessionRememberKey(scopeKey: string, bookKind: DissectBookKind, bookTitle: string): string {
  return `novelfork:b4-active-session:${scopeKey}:${bookKind}:${bookTitle}`;
}

export function B4InlinePracticeSandbox({
  bookId,
  personalScopeId,
  referenceBookTitle,
  referenceBookKind,
  activeReferenceQuote,
  drillRequest,
  fetchJson,
  onSendToNarrator,
  onOpenFullPracticePage,
}: B4InlinePracticeSandboxProps) {
  const personal = Boolean(personalScopeId);
  const practiceBase = personal ? "/api/novelfork/study" : `/api/books/${encodeURIComponent(bookId)}`;
  const scopeKey = personalScopeId ? `personal:${personalScopeId}` : `book:${bookId}`;

  const [seedSourceMode, setSeedSourceMode] = useState<"book" | "generic">(personal ? "book" : "generic");
  const [bookSeeds, setBookSeeds] = useState<readonly BookDerivedSeedItem[]>([]);
  const [genericSeeds, setGenericSeeds] = useState<readonly GenericSeedItem[]>([]);
  const [seedsLoading, setSeedsLoading] = useState(false);
  const [seedError, setSeedError] = useState<string | null>(null);
  const [selectedSeedId, setSelectedSeedId] = useState<string>("");

  const [sessions, setSessions] = useState<readonly PracticeSessionSummaryItem[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [loadedDetail, setDetail] = useState<PracticeSessionDetail | null>(null);
  const detail = loadedDetail?.id === activeSessionId ? loadedDetail : null;
  const detailRequest = useRef(0);
  const [draft, setDraft] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [submitting, setSubmitting] = useState<"drafts" | "feedback" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [showCompare, setShowCompare] = useState(false);
  const [targetedBanner, setTargetedBanner] = useState<string | null>(null);

  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  const handledDrillSeqRef = useRef<number>(0);
  const sessionsHydratedRef = useRef<boolean>(false);

  // ─── 1. 加载本书派生题源与通用种子题源（严格区分，409 诚实展示后端 explanation） ───
  const loadPromptSeeds = useCallback(async () => {
    setSeedsLoading(true);
    setSeedError(null);
    try {
      if (personal && referenceBookTitle.trim()) {
        const params = new URLSearchParams({
          referenceBookTitle: referenceBookTitle.trim(),
          referenceBookKind,
        });
        const res = (await fetchJson(
          `${practiceBase}/practice/prompts?${params.toString()}`,
        )) as {
          seeds?: readonly GenericSeedItem[];
          bookDerivedSeeds?: readonly BookDerivedSeedItem[];
        };
        const derived = Array.isArray(res?.bookDerivedSeeds) ? res.bookDerivedSeeds : [];
        const generic = Array.isArray(res?.seeds) ? res.seeds : [];
        setBookSeeds(derived);
        setGenericSeeds(generic);
        setSelectedSeedId((prev) => {
          if (derived.some((s) => s.id === prev)) return prev;
          return derived[0]?.id ?? generic[0]?.id ?? "";
        });
      } else {
        const res = (await fetchJson(`${practiceBase}/practice/prompts`)) as {
          seeds?: readonly GenericSeedItem[];
        };
        const generic = Array.isArray(res?.seeds) ? res.seeds : [];
        setBookSeeds([]);
        setGenericSeeds(generic);
        setSelectedSeedId((prev) => (generic.some((s) => s.id === prev) ? prev : (generic[0]?.id ?? "")));
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "读取参考书派生题源失败";
      setBookSeeds([]);
      setSeedError(msg);
      // 单独拉取通用题库备用（仅当用户主动点击切换时才使用，绝不静默冒充本书派生题）
      try {
        const fallback = (await fetchJson(`${practiceBase}/practice/prompts`)) as {
          seeds?: readonly GenericSeedItem[];
        };
        setGenericSeeds(Array.isArray(fallback?.seeds) ? fallback.seeds : []);
      } catch {
        setGenericSeeds([]);
      }
    } finally {
      setSeedsLoading(false);
    }
  }, [fetchJson, personal, practiceBase, referenceBookTitle]);

  useEffect(() => {
    setSeedSourceMode(personal ? "book" : "generic");
    setTargetedBanner(null);
    void loadPromptSeeds();
  }, [loadPromptSeeds, personal, referenceBookKind, referenceBookTitle]);

  // ─── 2. 加载练笔历史并恢复本书上次活跃会话 ─────────────────────────────────
  const loadSessions = useCallback(async () => {
    try {
      const res = (await fetchJson(`${practiceBase}/practice/sessions`)) as {
        sessions?: readonly PracticeSessionSummaryItem[];
      };
      const list = Array.isArray(res?.sessions) ? res.sessions : [];
      setSessions(list);
      return list;
    } catch {
      return [] as readonly PracticeSessionSummaryItem[];
    }
  }, [fetchJson, practiceBase]);

  const loadSessionDetail = useCallback(
    async (sessionId: string) => {
      const seq = ++detailRequest.current;
      const raw = (await fetchJson(
        `${practiceBase}/practice/sessions/${encodeURIComponent(sessionId)}`,
      )) as { session?: PracticeSessionDetail } | PracticeSessionDetail;
      const unwrapped =
        raw && typeof raw === "object" && "session" in raw && raw.session
          ? raw.session
          : (raw as PracticeSessionDetail);
      if (seq === detailRequest.current && unwrapped?.id === sessionId) setDetail(unwrapped);
      return unwrapped;
    },
    [fetchJson, practiceBase],
  );

  useEffect(() => {
    let cancelled = false;
    sessionsHydratedRef.current = false;
    let rememberedBeforeLoad: string | null = null;
    try {
      rememberedBeforeLoad =
        getSafeWebStorage()?.getItem(
          activeSessionRememberKey(scopeKey, referenceBookKind, referenceBookTitle),
        ) ?? null;
    } catch {
      rememberedBeforeLoad = null;
    }
    setDetail(null);
    setActiveSessionId(null);
    void loadSessions().then((list) => {
      if (cancelled) return;
      if (rememberedBeforeLoad === "__new__") {
        setActiveSessionId(null);
        sessionsHydratedRef.current = true;
        return;
      }
      if (rememberedBeforeLoad && rememberedBeforeLoad !== "__new__") {
        const rememberedItem = list.find((s) => s.id === rememberedBeforeLoad);
        if (
          rememberedItem
          && (!personal
            || !rememberedItem.referenceBookTitle
            || matchesReferenceBookStrict(rememberedItem, referenceBookTitle, referenceBookKind))
        ) {
          setActiveSessionId(rememberedItem.id);
          sessionsHydratedRef.current = true;
          return;
        }
      }
      const forThisBook = personal
        ? list.find((s) => matchesReferenceBookStrict(s, referenceBookTitle, referenceBookKind))
        : list[0];
      if (forThisBook) {
        setActiveSessionId(forThisBook.id);
      }
      sessionsHydratedRef.current = true;
    });
    return () => {
      cancelled = true;
    };
  }, [loadSessions, referenceBookKind, referenceBookTitle, scopeKey]);

  useEffect(() => {
    if (!activeSessionId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    void loadSessionDetail(activeSessionId).catch((err: unknown) => {
      if (!cancelled) {
        setActionError(err instanceof Error ? err.message : "读取练笔记录失败");
      }
    });
    return () => {
      cancelled = true;
    };
  }, [activeSessionId, loadSessionDetail]);

  // 仅在会话列表完成首次恢复后，才同步记录用户当前选中的会话（防止首次挂载时的 null 覆盖已存会话 ID）
  useEffect(() => {
    if (!sessionsHydratedRef.current) return;
    try {
      getSafeWebStorage()?.setItem(
        activeSessionRememberKey(scopeKey, referenceBookKind, referenceBookTitle),
        activeSessionId ?? "__new__",
      );
    } catch {
      // ignore
    }
  }, [activeSessionId, referenceBookKind, referenceBookTitle, scopeKey]);

  // ─── 3. 响应左侧技法卡片「练这一手」定向触发 ──────────────────────────────
  useEffect(() => {
    if (!drillRequest || handledDrillSeqRef.current === drillRequest.seq) return;
    handledDrillSeqRef.current = drillRequest.seq;
    setActionError(null);
    setShowCompare(false);
    setActiveSessionId(null);
    setDetail(null);

    if (personal && bookSeeds.length > 0) {
      setSeedSourceMode("book");
      const exactChapterAndTech = bookSeeds.find(
        (s) => s.technique.includes(drillRequest.drillHint) && s.ordinal === drillRequest.chapterNumber,
      );
      const exactTech = bookSeeds.find((s) => s.technique.includes(drillRequest.drillHint));
      const sameChapter = bookSeeds.find((s) => s.ordinal === drillRequest.chapterNumber);
      const picked = exactChapterAndTech ?? exactTech ?? sameChapter ?? bookSeeds[0]!;
      setSelectedSeedId(picked.id);
      setTargetedBanner(`已从左侧技法「${drillRequest.cardTitle}」定位到本书练习题：${picked.technique}`);
    } else if (personal && seedError) {
      setSeedSourceMode("book");
      setTargetedBanner(`尝试从「${drillRequest.cardTitle}」调取本书派生题，但当前题源存在冲突（详见下方提示）。`);
    } else if (genericSeeds.length > 0) {
      setSeedSourceMode("generic");
      const matched =
        genericSeeds.find((s) => s.technique.includes(drillRequest.drillHint)) ?? genericSeeds[0]!;
      setSelectedSeedId(matched.id);
      setTargetedBanner(`已按技法「${drillRequest.cardTitle}」匹配专项练习：${matched.technique}`);
    }

    requestAnimationFrame(() => {
      editorRef.current?.focus();
    });
  }, [bookSeeds, drillRequest, genericSeeds, personal, seedError]);

  // ─── 4. 当前活跃题目与草稿自动恢复/持久化 ──────────────────────────────────
  const activeSeed = useMemo(() => {
    const pool = seedSourceMode === "book" ? bookSeeds : genericSeeds;
    return pool.find((s) => s.id === selectedSeedId) ?? pool[0] ?? null;
  }, [bookSeeds, genericSeeds, seedSourceMode, selectedSeedId]);

  const firstDraft = detail?.drafts?.draft1 ?? detail?.draft1 ?? "";
  const secondDraft = detail?.drafts?.draft2 ?? detail?.draft2 ?? "";
  const hasReview = Boolean(detail?.review);
  const round: 1 | 2 = activeSessionId && detail ? (hasReview ? 2 : 1) : 1;
  const draftLocked = Boolean(
    activeSessionId && detail && (round === 1 ? firstDraft.trim() : secondDraft.trim()),
  );
  const reviewedSecond = detail?.reviewRound === 2;
  const bookReview = useBookPracticeReview(personal ? undefined : bookId, activeSessionId, detail, async () => {
    if (!activeSessionId) return;
    try {
      await Promise.all([loadSessions(), loadSessionDetail(activeSessionId)]);
      setActionError(null);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "未能刷新看稿，请稍后重试。");
    }
  });

  // 切换会话或切换候选种子时恢复草稿
  useEffect(() => {
    if (activeSessionId) {
      if (!detail || detail.id !== activeSessionId) return;
      const baseKey = practiceDraftStorageKey(bookId, activeSessionId, personalScopeId);
      const key = round === 2 ? `${baseKey}:draft2` : baseKey;
      const serverText = round === 2 ? secondDraft : firstDraft;
      let cached = "";
      try {
        cached = getSafeWebStorage()?.getItem(key) ?? "";
      } catch {
        cached = "";
      }
      setDraft(serverText || cached || (round === 2 ? firstDraft : ""));
      return;
    }
    if (activeSeed) {
      let cached = "";
      try {
        cached =
          getSafeWebStorage()?.getItem(
            preSessionDraftKey(scopeKey, referenceBookKind, referenceBookTitle, activeSeed.id),
          ) ?? "";
      } catch {
        cached = "";
      }
      setDraft(cached);
    } else {
      setDraft("");
    }
  }, [
    activeSeed,
    activeSessionId,
    bookId,
    detail,
    firstDraft,
    personalScopeId,
    referenceBookKind,
    referenceBookTitle,
    round,
    scopeKey,
    secondDraft,
  ]);

  const handleDraftChange = (nextValue: string) => {
    setDraft(nextValue);
    const storage = getSafeWebStorage();
    if (!storage) return;
    try {
      if (activeSessionId && detail) {
        const baseKey = practiceDraftStorageKey(bookId, activeSessionId, personalScopeId);
        const key = round === 2 ? `${baseKey}:draft2` : baseKey;
        if (nextValue) storage.setItem(key, nextValue);
        else storage.removeItem(key);
      } else if (activeSeed) {
        const key = preSessionDraftKey(scopeKey, referenceBookKind, referenceBookTitle, activeSeed.id);
        if (nextValue) storage.setItem(key, nextValue);
        else storage.removeItem(key);
      }
    } catch {
      // ignore storage quota errors
    }
  };

  // ─── 5. 提交初稿/第二稿或请求 AI 双视角看稿 ────────────────────────────────
  const submitPractice = async (action: "drafts" | "feedback") => {
    const trimmed = draft.trim();
    if (!trimmed || busy || submitting) return;
    if (seedSourceMode === "book" && !activeSessionId && !activeSeed) return;

    setSubmitting(action);
    setActionError(null);
    let currentId = activeSessionId;
    try {
      // 若当前在候选种子上直接落笔，先向后端正式开题建立会话（绝不伪造）
      if (!currentId) {
        if (!activeSeed) throw new Error("请先选择一道有效的练习题目。");
        const openPayload: Record<string, unknown> =
          personal && seedSourceMode === "book"
            ? {
                referenceBookTitle,
                referenceBookKind:
                  ("referenceBookKind" in activeSeed && activeSeed.referenceBookKind)
                    ? activeSeed.referenceBookKind
                    : referenceBookKind,
                seedId: activeSeed.id,
              }
            : { seedId: activeSeed.id, techniqueHint: activeSeed.technique };
        const opened = (await fetchJson(`${practiceBase}/practice/sessions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(openPayload),
        })) as { sessionId?: string };
        if (!opened?.sessionId) throw new Error("未能创建练笔会话，请重试。");
        currentId = opened.sessionId;
        // 迁移候选草稿到正式会话草稿键
        try {
          const storage = getSafeWebStorage();
          storage?.removeItem(
            preSessionDraftKey(scopeKey, referenceBookKind, referenceBookTitle, activeSeed.id),
          );
          storage?.setItem(
            practiceDraftStorageKey(bookId, currentId, personalScopeId),
            draft,
          );
        } catch {
          // ignore
        }
        setActiveSessionId(currentId);
      }

      if (!personal) {
        if (action !== "feedback" || !onSendToNarrator) return;
        const saved = draftLocked || bookReview.saved;
        const message = buildReviewRequestMessage(currentId, draft, saved);
        await bookReview.send(currentId, round, saved, () => onSendToNarrator(message));
        if (!activeSessionId) await loadSessions();
        return;
      }

      await fetchJson(`${practiceBase}/practice/sessions/${encodeURIComponent(currentId)}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ draft }),
      });
      const [, loadedDetail] = await Promise.all([loadSessions(), loadSessionDetail(currentId)]);
      if (loadedDetail?.drafts?.draft1 && loadedDetail?.drafts?.draft2) {
        setShowCompare(true);
      }
    } catch (err: unknown) {
      if (currentId) {
        await Promise.all([loadSessions(), loadSessionDetail(currentId)]).catch(() => {});
      }
      setActionError(err instanceof Error ? err.message : "提交练笔失败");
    } finally {
      setSubmitting(null);
    }
  };

  const deleteCurrentSession = async () => {
    if (!activeSessionId || busy || submitting) return;
    setBusy(true);
    setActionError(null);
    try {
      await fetchJson(`${practiceBase}/practice/sessions/${encodeURIComponent(activeSessionId)}`, {
        method: "DELETE",
      });
      try {
        const storage = getSafeWebStorage();
        const baseKey = practiceDraftStorageKey(bookId, activeSessionId, personalScopeId);
        storage?.removeItem(baseKey);
        storage?.removeItem(`${baseKey}:draft2`);
      } catch {
        // ignore
      }
      const remaining = await loadSessions();
      const nextForBook = personal
        ? remaining.find((s) => matchesReferenceBookStrict(s, referenceBookTitle, referenceBookKind))
        : remaining[0];
      setActiveSessionId(nextForBook?.id ?? null);
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : "删除练笔记录失败");
    } finally {
      setBusy(false);
    }
  };

  const effectiveConstraints = detail?.prompt.constraints ?? activeSeed?.constraints ?? "";
  const effectiveTechnique = detail?.prompt.technique ?? activeSeed?.technique ?? "";
  const effectivePromptText = detail?.prompt.prompt ?? activeSeed?.prompt ?? "";
  const effectiveSource =
    detail?.prompt.source
    ?? detail?.prompt.referenceCard
    ?? (activeSeed && "source" in activeSeed ? (activeSeed as BookDerivedSeedItem).source : null);

  // B4 单书沙盒仅展示严格匹配当前「书名 + 书种」的记录（以及当前在此沙盒刚打开的通用练习），绝不混入同名异种或猜测无书种旧记录
  const sandboxSessions = useMemo(
    () =>
      personal
        ? sessions.filter(
            (s) =>
              matchesReferenceBookStrict(s, referenceBookTitle, referenceBookKind)
              || (!s.referenceBookTitle && s.id === activeSessionId),
          )
        : sessions,
    [activeSessionId, personal, referenceBookKind, referenceBookTitle, sessions],
  );

  const liveChecks = useMemo(
    () =>
      evaluateRealPracticeDraft(draft, {
        constraints: effectiveConstraints,
        technique: effectiveTechnique,
        referenceQuote: activeReferenceQuote,
      }),
    [activeReferenceQuote, draft, effectiveConstraints, effectiveTechnique],
  );

  const nonWsCount = draft.replace(/\s+/gu, "").length;
  const unchangedRound2 =
    personal && Boolean(activeSessionId) && round === 2 && !draftLocked && draft.trim() === firstDraft.trim();
  const canSaveDraft =
    Boolean(draft.trim())
    && !draftLocked
    && !unchangedRound2
    && !submitting
    && !busy
    && Boolean(activeSessionId || activeSeed);
  const canRequestReview =
    Boolean(draft.trim())
    && !unchangedRound2
    && !submitting
    && !busy
    && Boolean(activeSessionId || activeSeed)
    && (!activeSessionId || Boolean(detail))
    && !bookReview.pending
    && !reviewedSecond
    && (personal || (Boolean(onSendToNarrator) && (!draftLocked || Boolean(bookReview.error))));
  const canCompare = Boolean(detail?.drafts?.draft1 && detail?.drafts?.draft2);
  const review = detail?.review ?? null;

  return (
    <div className="flex min-w-0 flex-col gap-4 [container-type:inline-size] [overflow-wrap:anywhere]" data-testid="b4-inline-practice-sandbox">
      {/* 主卡：隔离练笔沙盒 */}
      <section
        aria-label="隔离练笔沙盒"
        className="rounded-xl border border-[var(--nf-hairline)] bg-card p-4 sm:p-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="nf-display flex items-center gap-1.5 text-sm font-semibold text-foreground">
              <PenTool className="size-4 text-primary" aria-hidden="true" />
              <span>隔离练笔沙盒</span>
            </h3>
            <Badge variant={round === 2 ? "default" : "secondary"} className="text-2xs">
              {activeSessionId && detail
                ? round === 2
                  ? reviewedSecond
                    ? "第二稿已审阅"
                    : "第二稿 · 定向重写"
                  : draftLocked
                    ? "初稿已存档"
                    : "初稿撰写"
                : "随时落笔 · 自动存草稿"}
            </Badge>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              练笔字数：{nonWsCount} 字
            </span>

            {sandboxSessions.length > 0 ? (
              <div className="flex items-center gap-1">
                <select
                  aria-label="切换已保存练笔记录"
                  data-testid="b4-practice-session-select"
                  value={activeSessionId ?? "__new__"}
                  onChange={(e) => {
                    const val = e.currentTarget.value;
                    setActionError(null);
                    setShowCompare(false);
                    setActiveSessionId(val === "__new__" ? null : val);
                  }}
                  className="h-8 max-w-48 truncate rounded-md border border-input bg-background px-2 text-xs text-foreground"
                >
                  <option value="__new__">+ 新练一题（选题草稿）</option>
                  {sandboxSessions.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.referenceBookTitle
                        ? `《${item.referenceBookTitle}》（${item.referenceBookKind === "knowledge" ? "知识书" : "小说"}）`
                        : ""}
                      {item.technique}（{practiceStageLabel(item)}）
                    </option>
                  ))}
                </select>
                {activeSessionId ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => void deleteCurrentSession()}
                    disabled={busy || Boolean(submitting) || bookReview.pending}
                    aria-label="删除当前练笔记录"
                    title="删除当前练笔记录"
                    className="h-8 w-8 p-0 text-muted-foreground hover:text-destructive"
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>

        {targetedBanner ? (
          <p
            role="status"
            className="mt-2.5 rounded-md border border-primary/30 bg-primary/8 px-3 py-1.5 text-xs text-foreground"
          >
            {targetedBanner}
          </p>
        ) : null}

        {/* 题源模式与题目切换（未打开历史归档会话时显示选题胶丸；已打开会话时可一键新练一题） */}
        {!activeSessionId ? (
          <div className="mt-3 space-y-2.5">
            {personal ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/50 p-0.5">
                  <button
                    type="button"
                    aria-pressed={seedSourceMode === "book"}
                    onClick={() => setSeedSourceMode("book")}
                    className={`min-h-7 rounded px-2.5 text-2xs font-medium transition-colors motion-reduce:transition-none ${
                      seedSourceMode === "book"
                        ? "bg-card text-primary shadow-2xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    《{referenceBookTitle}》派生题
                  </button>
                  <button
                    type="button"
                    aria-pressed={seedSourceMode === "generic"}
                    onClick={() => {
                      setSeedSourceMode("generic");
                      if (genericSeeds[0] && !genericSeeds.some((s) => s.id === selectedSeedId)) {
                        setSelectedSeedId(genericSeeds[0].id);
                      }
                    }}
                    className={`min-h-7 rounded px-2.5 text-2xs font-medium transition-colors motion-reduce:transition-none ${
                      seedSourceMode === "generic"
                        ? "bg-card text-primary shadow-2xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    通用技法题库（非本书派生）
                  </button>
                </div>
                {onOpenFullPracticePage ? (
                  <button
                    type="button"
                    onClick={onOpenFullPracticePage}
                    className="text-2xs text-muted-foreground underline-offset-2 hover:text-primary hover:underline"
                  >
                    全部练笔台账 →
                  </button>
                ) : null}
              </div>
            ) : null}

            {seedsLoading ? (
              <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin text-primary" />
                <span>正在提取练习题源…</span>
              </div>
            ) : seedSourceMode === "book" && seedError ? (
              <div
                role="alert"
                data-testid="b4-practice-seed-error"
                className="rounded-md border border-warning/40 bg-warning/10 p-3 text-xs leading-relaxed text-foreground"
              >
                <p className="font-semibold text-warning">无法确定《{referenceBookTitle}》专属题源</p>
                <p className="mt-1">{seedError}</p>
                {genericSeeds.length > 0 ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="mt-2 h-8 text-xs"
                    onClick={() => {
                      setSeedSourceMode("generic");
                      setSelectedSeedId(genericSeeds[0]!.id);
                    }}
                  >
                    显式切到通用技法题库练习
                  </Button>
                ) : null}
              </div>
            ) : seedSourceMode === "book" && bookSeeds.length === 0 ? (
              <div className="rounded-md border border-dashed border-border bg-muted/40 p-3 text-xs leading-relaxed text-muted-foreground">
                <p>
                  《{referenceBookTitle}》当前暂未检出结构化派生题源（短篇文本或尚未运行模型精拆时可能无派生条目）。
                </p>
                {genericSeeds.length > 0 ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="mt-2 h-8 text-xs"
                    onClick={() => {
                      setSeedSourceMode("generic");
                      setSelectedSeedId(genericSeeds[0]!.id);
                    }}
                  >
                    切到通用技法题库练习
                  </Button>
                ) : null}
              </div>
            ) : (
              <div className="flex flex-wrap gap-1.5" role="group" aria-label="练习题目切换">
                {(seedSourceMode === "book" ? bookSeeds : genericSeeds).map((seed) => {
                  const active = activeSeed?.id === seed.id;
                  const ordBadge =
                    "ordinal" in seed && typeof seed.ordinal === "number"
                      ? ` · 第${seed.ordinal}${referenceBookKind === "knowledge" ? "节" : "章"}`
                      : "";
                  return (
                    <button
                      key={seed.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setSelectedSeedId(seed.id)}
                      data-testid={`b4-seed-pill-${seed.technique}`}
                      className={`min-h-8 rounded-md px-3 py-1 text-xs font-medium transition-colors motion-reduce:transition-none ${
                        active
                          ? "bg-primary text-primary-foreground"
                          : "border border-border bg-card text-foreground hover:bg-accent"
                      }`}
                    >
                      {seed.technique}
                      {ordBadge}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <Badge variant="outline" className="text-2xs">
                {detail?.prompt.referenceBookTitle
                  ? `参考书派生 · 《${detail.prompt.referenceBookTitle}》${
                      detail.prompt.referenceBookKind === "knowledge"
                        ? "（知识书）"
                        : detail.prompt.referenceBookKind === "novel"
                          ? "（小说）"
                          : ""
                    }`
                  : "通用技法训练"}
              </Badge>
              <span className="font-semibold text-foreground">{detail?.prompt.technique}</span>
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-8 gap-1 text-xs"
              onClick={() => {
                setShowCompare(false);
                setActiveSessionId(null);
              }}
            >
              <Plus className="size-3.5" />
              <span>换题新练</span>
            </Button>
          </div>
        )}

        {/* 题目描述与练笔约束 */}
        {(effectivePromptText || effectiveConstraints) ? (
          <div className="mt-3 space-y-1.5 rounded-md border border-border bg-muted/60 p-3 text-xs leading-relaxed">
            {effectivePromptText ? (
              <p className="font-medium text-foreground">{effectivePromptText}</p>
            ) : null}
            {effectiveConstraints ? (
              <p className="text-muted-foreground">
                <strong className="text-foreground">练笔约束：</strong>
                {effectiveConstraints}
              </p>
            ) : null}
            {effectiveSource ? (
              <p className="text-2xs text-muted-foreground">结构来源：{effectiveSource}</p>
            ) : null}
          </div>
        ) : null}

        {bookReview.error ? <Alert className="mt-2 whitespace-pre-wrap text-destructive">{bookReview.error}</Alert> : null}
        {actionError ? (
          <p
            role="alert"
            data-testid="b4-practice-action-error"
            className="mt-3 rounded-md border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {actionError}
          </p>
        ) : null}

        {/* 稿纸级练笔输入框 */}
        <label htmlFor="b4-formal-practice-editor" className="sr-only">
          隔离练笔输入框
        </label>
        <textarea
          ref={editorRef}
          id="b4-formal-practice-editor"
          data-testid="b4-practice-textarea"
          value={draft}
          readOnly={draftLocked || bookReview.pending || bookReview.saved || (!personal && Boolean(submitting))}
          onChange={(e) => handleDraftChange(e.currentTarget.value)}
          rows={reviewedSecond || (showCompare && canCompare) ? 4 : 6}
          style={{ backgroundColor: "var(--nf-paper, var(--card))" }}
          className="mt-3 w-full resize-y rounded-lg border border-border p-4 font-serif text-base leading-8 text-foreground outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-ring/40 read-only:opacity-85"
          placeholder={
            round === 2
              ? "紧盯下方「下一稿只改这一件事」，在初稿基础上定向重写第二稿…"
              : "在此落笔练习迁移技法（草稿实时保存在本地隔离沙盒，绝不写入正式作品稿）…"
          }
        />

        {unchangedRound2 ? (
          <p className="mt-1.5 text-2xs text-warning">
            第二稿内容与初稿相同，请针对「下一稿只改这一件事」做出修改后再提交。
          </p>
        ) : null}

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <span className="text-2xs text-muted-foreground">
            参考书《{referenceBookTitle}》原文只读，练笔仅存入{personal ? "个人" : "本书"}练笔台账。
          </span>

          <div className="flex flex-wrap items-center gap-2">
            {personal && !draftLocked ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="b4-save-draft-btn"
                disabled={!canSaveDraft}
                onClick={() => void submitPractice("drafts")}
                className="h-8 gap-1.5 text-xs"
              >
                <Save className="size-3.5" />
                <span>
                  {submitting === "drafts"
                    ? "保存中…"
                    : round === 2
                      ? "保存第二稿"
                      : "保存初稿"}
                </span>
              </Button>
            ) : null}

            {(personal ? !reviewedSecond : Boolean(onSendToNarrator)) ? (
              <Button
                type="button"
                size="sm"
                data-testid="b4-send-review-btn"
                disabled={!canRequestReview}
                onClick={() => void submitPractice("feedback")}
                className="h-8 gap-1.5 text-xs"
              >
                <Send className="size-3.5" />
                <span>
                  {submitting === "feedback" || bookReview.pending
                    ? "AI 正在双视角看稿…"
                    : bookReview.error ? "重试看稿"
                    : round === 2 ? "提交第二稿请 AI 复评" : "交给 AI 看稿"}
                </span>
              </Button>
            ) : null}

            {canCompare ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="b4-compare-drafts-toggle"
                onClick={() => setShowCompare((v) => !v)}
                className="h-8 gap-1.5 text-xs"
              >
                <Columns2 className="size-3.5" />
                <span>{showCompare ? "收起两稿对比" : "前后两稿对比"}</span>
              </Button>
            ) : null}
          </div>
        </div>

        {/* 前后两稿并排对比 */}
        {showCompare && canCompare ? (
          <div
            data-testid="b4-drafts-compare-grid"
            className="mt-4 grid grid-cols-1 gap-3 border-t border-border pt-4 [@container_(min-width:42rem)]:grid-cols-2"
          >
            <section
              aria-label="初稿"
              style={{ backgroundColor: "var(--nf-paper, var(--card))" }}
              className="rounded-lg border border-border p-3.5"
            >
              <span className="text-xs font-semibold text-muted-foreground">初稿</span>
              <pre className="mt-2 max-h-72 overflow-y-auto whitespace-pre-wrap font-serif text-sm leading-relaxed text-foreground">
                {detail?.drafts?.draft1}
              </pre>
            </section>
            <section
              aria-label="第二稿"
              style={{ backgroundColor: "var(--nf-paper, var(--card))" }}
              className="rounded-lg border border-primary/40 p-3.5"
            >
              <span className="text-xs font-semibold text-primary">第二稿（定向修订后）</span>
              <pre className="mt-2 max-h-72 overflow-y-auto whitespace-pre-wrap font-serif text-sm leading-relaxed text-foreground">
                {detail?.drafts?.draft2}
              </pre>
            </section>
          </div>
        ) : null}
      </section>

      {/* AI 双视角看稿意见与「只改一件事」 */}
      {review ? (
        <section
          aria-label="AI 双视角看稿意见"
          data-testid="b4-practice-review"
          className="space-y-3 rounded-lg border border-border bg-card p-4 sm:p-5"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="nf-display text-sm font-semibold text-foreground">
              {reviewedSecond ? "第二稿双视角复评意见" : "初稿双视角看稿意见"}
            </h3>
            <Badge variant="outline" className="text-2xs">
              双视角审读
            </Badge>
          </div>

          <div
            data-testid="b4-practice-one-thing"
            className="rounded-xl border border-primary/35 bg-primary/6 p-3.5"
          >
            <span className="text-xs font-semibold text-primary">下一稿只改这一件事</span>
            <p className="mt-1 text-sm font-medium leading-relaxed text-foreground">
              {review.oneThingToChange}
            </p>
            {!secondDraft ? (
              <p className="mt-1 text-2xs text-muted-foreground">
                一次只改一处。直接在上方练笔输入框按此方向重写第二稿并再次提交复评。
              </p>
            ) : null}
          </div>

          <div className="grid grid-cols-1 gap-3 [@container_(min-width:42rem)]:grid-cols-2">
            <article
              aria-label="网文责编视角"
              data-testid="b4-review-editor-view"
              className="rounded-lg border border-border bg-background/60 p-3.5"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <Eye className="size-4 shrink-0 text-primary" />
                <span className="shrink-0 whitespace-nowrap text-xs font-semibold text-foreground">
                  责编视角
                </span>
                <span className="text-2xs text-muted-foreground">读者会不会划走</span>
              </div>
              <p className="mt-2 text-xs font-medium leading-relaxed text-foreground">
                {review.editorView.verdict}
              </p>
              {review.editorView.points.length > 0 ? (
                <ul className="mt-1.5 space-y-1">
                  {review.editorView.points.map((pt, idx) => (
                    <li key={idx} className="text-xs leading-relaxed text-muted-foreground">
                      · {pt}
                    </li>
                  ))}
                </ul>
              ) : null}
              <p className="mt-2 rounded bg-muted/60 px-2.5 py-1.5 text-2xs leading-relaxed text-muted-foreground">
                追问：{review.editorView.followUp}
              </p>
            </article>

            <article
              aria-label="原作者视角"
              data-testid="b4-review-author-view"
              className="rounded-lg border border-border bg-background/60 p-3.5"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <BookOpenText className="size-4 shrink-0 text-primary" />
                <span className="shrink-0 whitespace-nowrap text-xs font-semibold text-foreground">
                  作者视角
                </span>
                <span className="text-2xs text-muted-foreground">人物与细节立不立得住</span>
              </div>
              <p className="mt-2 text-xs font-medium leading-relaxed text-foreground">
                {review.authorView.verdict}
              </p>
              {review.authorView.points.length > 0 ? (
                <ul className="mt-1.5 space-y-1">
                  {review.authorView.points.map((pt, idx) => (
                    <li key={idx} className="text-xs leading-relaxed text-muted-foreground">
                      · {pt}
                    </li>
                  ))}
                </ul>
              ) : null}
              <p className="mt-2 rounded bg-muted/60 px-2.5 py-1.5 text-2xs leading-relaxed text-muted-foreground">
                追问：{review.authorView.followUp}
              </p>
            </article>
          </div>
        </section>
      ) : null}

      {/* 本地规则与约束即时反馈（零外发、不打总分） */}
      <section
        aria-label="本地规则与约束即时反馈"
        aria-live="polite"
        data-testid="b4-live-feedback"
        className="rounded-xl border border-[var(--nf-hairline)] bg-muted/10 p-4"
      >
        <h3 className="text-xs font-semibold text-muted-foreground">
          本地规则与约束即时反馈（零外发、不打总分）
        </h3>
        <ul className="mt-2.5 space-y-1.5">
          {liveChecks.map((chk) => (
            <li
              key={chk.id}
              className={`rounded-lg border px-3 py-2 text-xs ${
                chk.passed
                  ? "border-success/25 bg-success/6 text-foreground"
                  : "border-warning/30 bg-warning/8 text-foreground"
              }`}
            >
              <div className="flex items-center gap-2 font-semibold">
                {chk.passed ? (
                  <CheckCircle2 className="size-4 shrink-0 text-success" aria-hidden="true" />
                ) : (
                  <AlertCircle className="size-4 shrink-0 text-warning" aria-hidden="true" />
                )}
                <span>{chk.label}</span>
              </div>
              <p className="mt-1 leading-relaxed text-muted-foreground">{chk.detail}</p>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

/**
 * 刻意练笔工坊面板（双视角看稿）：
 *
 * 产品纪律：
 * - 正文永远作者写。面板只出题、收稿、把「交给 AI 看稿」的请求发给叙述者；
 *   看稿本身是叙述者经 practice_draft / practice_review 工具落盘后回填到这里展示的。
 * - 「下一稿只改这一件事」是全场最醒目的元素——一次改一件，其余都是噪音。
 *
 * 布局：左侧练笔历史 + 出一道题；中间题目卡 + 写稿区（localStorage 自动保存草稿）；
 * 看稿回填后两栏并排（网文责编视角 / 原作者视角）+ 底部那一件事 + 前后稿对照。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  BookOpenText,
  ClipboardList,
  Columns2,
  Dices,
  Download,
  Eye,
  Feather,
  PenLine,
  RefreshCw,
  Send,
  Trash2,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { fetchJson as defaultFetch } from "@/hooks/use-api";
import { useWritingProgressRefresh } from "../use-writing-progress-refresh";

// ─── 数据模型（与路由返回对齐） ─────────────────────────────────────────────

export interface PracticePromptPayload {
  id: string;
  prompt: string;
  technique: string;
  constraints: string;
  referenceCard?: string;
  referenceBookTitle?: string;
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
}

export interface PracticeSessionDetail {
  id: string;
  createdAt: string;
  updatedAt: string;
  prompt: PracticePromptPayload;
  draft1?: string;
  draft2?: string;
  review?: PracticeReviewPayload;
  reviewJargon?: string[];
  drafts?: { draft1: string | null; draft2: string | null; oneThingToChange: string | null };
}

export interface PracticeWorkshopPanelProps {
  bookId: string;
  fetchJson?: (path: string, init?: RequestInit) => Promise<unknown>;
  /** 把「交给 AI 看稿」的请求交给对话侧的叙述者（与 DissectLibraryPanel 同款回调）。 */
  onSendToNarrator?: (message: string) => Promise<void> | void;
}

// ─── 纯函数（可测） ─────────────────────────────────────────────────────────

/** localStorage 草稿键：一书一会话一格，互不串稿。 */
export function practiceDraftStorageKey(bookId: string, sessionId: string): string {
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
export function buildReviewRequestMessage(sessionId: string, draft: string): string {
  return [
    "请帮我看这篇练笔稿（严格按双视角看稿协议，不要替我改写）：",
    `1. 用 book.import 的 practice_draft 交稿，sessionId 是 ${sessionId}，draft 全文如下；`,
    "2. 按返回的看稿协议看稿；",
    `3. 把看稿结果用 practice_review 交回（同一个 sessionId ${sessionId}），不合格按打回修正到合格为止；`,
    "4. 最后用三两句话把「责编怎么说、作者视角怎么说、下一稿只改哪一件事」讲给我听。",
    "",
    "—— 练笔稿全文 ——",
    draft,
  ].join("\n");
}

/** 「出一道题」发给叙述者的话：不带主题时纯轮换。 */
export function buildPromptRequestMessage(topic: string): string {
  const trimmed = topic.trim();
  return trimmed
    ? `给我出一道练笔题（用 book.import 的 practice_open，topic 是「${trimmed}」）。只出题，别替我写。`
    : "给我出一道练笔题（用 book.import 的 practice_open）。只出题，别替我写。";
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

export function PracticeWorkshopPanel({ bookId, fetchJson = defaultFetch, onSendToNarrator }: PracticeWorkshopPanelProps) {
  const base = `/api/books/${encodeURIComponent(bookId)}`;
  const [sessions, setSessions] = useState<PracticeSessionSummaryItem[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [loadedDetail, setDetail] = useState<PracticeSessionDetail | null>(null);
  const detail = loadedDetail?.id === activeId ? loadedDetail : null;
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [imeFormat, setImeFormat] = useState<"sogou" | "rime">("sogou");
  const [imeBusy, setImeBusy] = useState(false);
  const [showCompare, setShowCompare] = useState(false);
  const [draftPersisted, setDraftPersisted] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const detailRequest = useRef(0);

  const round = detail?.review ? 2 : 1;
  const storageKey = useMemo(() => activeId ? `${practiceDraftStorageKey(bookId, activeId)}${round === 2 ? ":draft2" : ""}` : null, [bookId, activeId, round]);

  const loadSessions = useCallback(async () => {
    try {
      const data = (await fetchJson(`${base}/practice/sessions`)) as { sessions?: PracticeSessionSummaryItem[] };
      setSessions(Array.isArray(data?.sessions) ? data.sessions : []);
    } catch {
      // 历史拉取失败不挡写作，错误由主操作路径展示。
    }
  }, [base, fetchJson]);

  const loadDetail = useCallback(async (id: string) => {
    const seq = ++detailRequest.current;
    const data = (await fetchJson(`${base}/practice/sessions/${encodeURIComponent(id)}`)) as { session?: PracticeSessionDetail };
    if (detailRequest.current === seq && data?.session?.id === id) setDetail(data.session);
  }, [base, fetchJson]);

  useEffect(() => {
    void loadSessions();
  }, [loadSessions]);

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
      try { cached = window.localStorage.getItem(storageKey); } catch { /* 缓存不可用时仍可写。 */ }
    }
    setDraft(cached ?? fallback);
    setDraftPersisted(cached !== null);
  }, [hasDetail, firstDraft, secondDraft, storageKey, draftLocked]);

  function changeDraft(value: string) {
    setDraft(value);
    if (!storageKey || draftLocked) return;
    // 练笔稿体积小，立即保存，避免切换拆书或关闭工作台时防抖尚未执行。
    try {
      window.localStorage.setItem(storageKey, value);
      setDraftPersisted(true);
    } catch {
      setDraftPersisted(false);
    }
  }

  /** 出一道题：面板自己开题（零叙述者往返），失败时给作者人话错误。 */
  async function openPrompt() {
    setBusy(true);
    setError(null);
    try {
      const data = (await fetchJson(`${base}/practice/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      })) as { sessionId?: string };
      await loadSessions();
      if (data.sessionId) setActiveId(data.sessionId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  /** 由当前作品的叙述者走 practice_draft / practice_review 工具落盘。 */
  async function sendToReview() {
    if (!activeId || !detail || !onSendToNarrator || !draft.trim() || draftLocked || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onSendToNarrator(buildReviewRequestMessage(activeId, draft));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  }

  /** 删除一条练笔历史：同时清掉对应的 localStorage 草稿。 */
  async function deleteSession(sessionId: string) {
    setBusy(true);
    setError(null);
    try {
      await fetchJson(`${base}/practice/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
      try {
        const key = practiceDraftStorageKey(bookId, sessionId);
        window.localStorage.removeItem(key);
        window.localStorage.removeItem(`${key}:draft2`);
      } catch {
        // 忽略无痕模式存储限制
      }
      setSessions((prev) => {
        const next = prev.filter((item) => item.id !== sessionId);
        if (activeId === sessionId) {
          setActiveId(next[0]?.id ?? null);
          if (next.length === 0) setDetail(null);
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
  useWritingProgressRefresh(bookId, () => { void refresh(); }, { scopes: ["dissect"], debounceMs: 150 });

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
    <div className="flex h-full min-h-0 bg-background" data-testid="practice-workshop">
      {/* 左侧：练笔历史 + 出题 + 词库导出 */}
      <aside className="flex w-56 shrink-0 flex-col border-r border-border bg-card" aria-label="练笔历史与操作">
        <header className="border-b border-border px-3 py-2.5">
          <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <PenLine className="size-4 text-primary" strokeWidth={1.65} />
            练笔工坊
          </span>
        </header>
        <div className="space-y-1.5 border-b border-border p-2">
          <Button
            size="sm"
            className="h-8 w-full justify-start gap-1.5 text-xs"
            disabled={busy}
            onClick={() => void openPrompt()}
            data-testid="practice-open-prompt"
          >
            <Dices className="size-3.5" />
            出一道题
          </Button>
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
        </div>
        <div className="min-h-0 flex-1 overflow-auto p-2">
          {sessions.length === 0 ? (
            <p className="p-2 text-xs leading-relaxed text-muted-foreground">
              还没有练笔。出一道题，写几百字，让 AI 用两个视角看一遍——一次只改一件事。
            </p>
          ) : (
            <ul className="space-y-1">
              {sessions.map((item) => (
                <li key={item.id} className="group relative flex items-start gap-0.5">
                  <button
                    type="button"
                    aria-current={activeId === item.id ? "page" : undefined}
                    onClick={() => setActiveId(item.id)}
                    className="flex min-h-8 min-w-0 flex-1 flex-col rounded-lg px-2 py-1.5 text-left transition-colors motion-reduce:transition-none hover:bg-muted aria-[current=page]:bg-primary/10"
                    data-testid={`practice-session-${item.id}`}
                  >
                    <span className="flex w-full items-center justify-between gap-1">
                      <span className="truncate text-xs font-medium text-foreground">{item.technique}</span>
                      <Badge variant="secondary" className="h-4 shrink-0 px-1 text-2xs">
                        {practiceStageLabel(item)}
                      </Badge>
                    </span>
                    <span className="mt-0.5 line-clamp-2 text-2xs leading-snug text-muted-foreground">{item.prompt}</span>
                    <span className="mt-0.5 text-2xs text-muted-foreground/70 tabular-nums">{formatTime(item.createdAt)}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={`删除练笔 ${item.technique}`}
                    title="删除这条练笔记录"
                    disabled={busy}
                    onClick={() => void deleteSession(item.id)}
                    data-testid={`practice-delete-${item.id}`}
                    className="mt-1 flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-destructive/10 hover:text-destructive focus-visible:opacity-100 group-hover:opacity-100"
                  >
                    <Trash2 className="size-3.5" strokeWidth={1.65} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </aside>

      {/* 右侧主区 */}
      <section className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center justify-between border-b border-border px-4 py-2">
          <span className="text-xs text-muted-foreground">
            {detail ? `练笔 · ${detail.prompt.technique}` : "挑一次练笔，或出一道新题"}
          </span>
          <Button size="xs" variant="ghost" className="h-7 gap-1 text-xs" onClick={() => void refresh()} data-testid="practice-refresh">
            <RefreshCw className="size-3" />
            刷新看稿
          </Button>
        </header>

        {error && (
          <p role="alert" className="border-b border-destructive/20 bg-destructive/5 px-4 py-2 text-xs text-destructive">
            {error}
          </p>
        )}

        {!detail ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
            <div className="flex size-12 items-center justify-center rounded-2xl bg-primary/10 text-primary">
              <Feather className="size-6" strokeWidth={1.5} />
            </div>
            <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
              可以直接抽题、写稿，草稿保存在此浏览器。需要看稿时，再让叙述者从责编和原作者两个视角提出建议。
            </p>
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-auto">
            <div className="mx-auto max-w-3xl space-y-4 p-4">
              {/* 题目卡 */}
              <div className="rounded-xl border border-border bg-card p-4" data-testid="practice-prompt-card">
                <div className="flex items-center gap-2">
                  <ClipboardList className="size-4 text-primary" strokeWidth={1.65} />
                  <span className="text-xs font-semibold text-foreground">{detail.prompt.technique}</span>
                  {detail.prompt.referenceBookTitle ? (
                    <Badge variant="secondary" className="h-4 px-1.5 text-2xs">对标《{detail.prompt.referenceBookTitle}》</Badge>
                  ) : null}
                </div>
                <p className="mt-2 text-sm leading-relaxed text-foreground">{detail.prompt.prompt}</p>
                <p className="mt-1.5 text-xs text-muted-foreground">{detail.prompt.constraints}</p>
                {detail.prompt.referenceCard ? (
                  <details className="mt-2 rounded-lg border border-dashed border-border bg-muted/40 px-3 py-2">
                    <summary className="cursor-pointer text-xs text-muted-foreground">安全素材卡（已脱敏，只学结构不抄句子）</summary>
                    <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap text-xs leading-relaxed text-muted-foreground">{detail.prompt.referenceCard}</pre>
                  </details>
                ) : null}
              </div>

              {/* 写稿区 */}
              <div className="rounded-xl border border-border bg-card p-4">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-foreground">
                    {round === 2 ? (draftLocked ? "第二稿（已落盘）" : "第二稿草稿") : hasServerDraft ? "初稿（已落盘）" : "写稿区"}
                  </span>
                  <span className="text-2xs text-muted-foreground tabular-nums" data-testid="practice-char-count">
                    {charCount(draft)} 字{draftPersisted && !draftLocked ? " · 草稿已保存在此浏览器" : ""}
                  </span>
                </div>
                <textarea
                  aria-label="练笔稿"
                  className="mt-2 min-h-48 w-full resize-y rounded-lg border border-input bg-background p-3 text-sm leading-relaxed text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-70"
                  placeholder="在这里写。写多少是多少，几百字就够——练的是那一个技法。"
                  value={draft}
                  disabled={draftLocked}
                  onChange={(event) => changeDraft(event.target.value)}
                  data-testid="practice-draft-editor"
                />
                {secondDraft.trim() ? (
                  <p className="mt-1 text-2xs text-muted-foreground">两稿都已落盘。可对照两稿，或开新题继续练。</p>
                ) : hasServerDraft ? (
                  <p className="mt-1 text-2xs text-muted-foreground">
                    {round === 2 ? "照着看稿建议，只改下面那一件事，再交第二稿。" : "初稿已落盘。等看稿结果回来，再开始第二稿。"}
                  </p>
                ) : null}
                <div className="mt-2 flex items-center gap-2">
                  {onSendToNarrator ? (
                    <Button
                      size="sm"
                      className="h-8 gap-1.5 text-xs"
                      disabled={!activeId || !draft.trim() || draftLocked || submitting}
                      onClick={() => void sendToReview()}
                      data-testid="practice-send-review"
                    >
                      <Send className="size-3.5" />
                      交给 AI 看稿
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
                  {hasServerDraft && !onSendToNarrator ? (
                    <span className="text-2xs text-muted-foreground">看稿要由对话里的叙述者完成</span>
                  ) : null}
                </div>
              </div>

              {/* 看稿两栏 */}
              {review ? (
                <div className="space-y-3" data-testid="practice-review">
                  <div className="grid gap-3 md:grid-cols-2">
                    <section className="rounded-xl border border-border bg-card p-4" aria-label="网文责编视角" data-testid="review-editor-view">
                      <div className="flex items-center gap-1.5">
                        <Eye className="size-4 text-primary" strokeWidth={1.65} />
                        <span className="text-xs font-semibold text-foreground">责编视角</span>
                        <span className="text-2xs text-muted-foreground">读者会不会划走</span>
                      </div>
                      <p className="mt-2 text-sm leading-relaxed text-foreground">{review.editorView.verdict}</p>
                      {review.editorView.points.length > 0 ? (
                        <ul className="mt-2 space-y-1">
                          {review.editorView.points.map((point, index) => (
                            <li key={index} className="text-xs leading-relaxed text-muted-foreground">· {point}</li>
                          ))}
                        </ul>
                      ) : null}
                      <p className="mt-2 rounded-lg bg-muted/50 px-2.5 py-1.5 text-xs leading-relaxed text-muted-foreground">
                        追问：{review.editorView.followUp}
                      </p>
                    </section>
                    <section className="rounded-xl border border-border bg-card p-4" aria-label="原作者视角" data-testid="review-author-view">
                      <div className="flex items-center gap-1.5">
                        <BookOpenText className="size-4 text-primary" strokeWidth={1.65} />
                        <span className="text-xs font-semibold text-foreground">作者视角</span>
                        <span className="text-2xs text-muted-foreground">人物与细节立不立得住</span>
                      </div>
                      <p className="mt-2 text-sm leading-relaxed text-foreground">{review.authorView.verdict}</p>
                      {review.authorView.points.length > 0 ? (
                        <ul className="mt-2 space-y-1">
                          {review.authorView.points.map((point, index) => (
                            <li key={index} className="text-xs leading-relaxed text-muted-foreground">· {point}</li>
                          ))}
                        </ul>
                      ) : null}
                      <p className="mt-2 rounded-lg bg-muted/50 px-2.5 py-1.5 text-xs leading-relaxed text-muted-foreground">
                        追问：{review.authorView.followUp}
                      </p>
                    </section>
                  </div>

                  {/* 下一稿只改这一件事：全场最醒目 */}
                  <div
                    className="rounded-xl border-2 border-primary/60 bg-primary/5 p-4"
                    data-testid="practice-one-thing"
                  >
                    <span className="text-xs font-semibold text-primary">下一稿只改这一件事</span>
                    <p className="mt-1.5 text-base font-medium leading-relaxed text-foreground">{review.oneThingToChange}</p>
                    <p className="mt-1 text-2xs text-muted-foreground">一次只改一件。改完它，把第二稿贴进写稿区再交一次。</p>
                  </div>

                  {(detail.reviewJargon?.length ?? 0) > 0 ? (
                    <p className="rounded-lg border border-dashed border-border px-3 py-2 text-2xs leading-relaxed text-muted-foreground">
                      看稿里有学院派黑话（{(detail.reviewJargon ?? []).join("、")}），别管它——只看具体说发生了什么的那部分。
                    </p>
                  ) : null}
                </div>
              ) : null}

              {/* 前后稿对照 */}
              {showCompare && canCompare ? (
                <div className="grid gap-3 md:grid-cols-2" data-testid="practice-compare">
                  <section className="rounded-xl border border-border bg-card p-4" aria-label="初稿">
                    <span className="text-xs font-semibold text-muted-foreground">初稿</span>
                    <pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap text-xs leading-relaxed text-foreground">{detail.drafts?.draft1}</pre>
                  </section>
                  <section className="rounded-xl border border-border bg-card p-4" aria-label="第二稿">
                    <span className="text-xs font-semibold text-muted-foreground">第二稿</span>
                    <pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap text-xs leading-relaxed text-foreground">{detail.drafts?.draft2}</pre>
                  </section>
                </div>
              ) : null}
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

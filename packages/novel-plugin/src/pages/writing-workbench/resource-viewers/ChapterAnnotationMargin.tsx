/**
 * ChapterAnnotationMargin —— 章节稿纸的页边细线旁批。
 *
 * 宽屏：稿纸右侧一条 176px 页边轨，每条旁批一个细线圆点便签，垂直位置跟随正文锚点；
 * 窄屏：页边轨收起，只剩行间徽标 + 右下角悬浮圆片。
 * 便签分「灵感随记 / 给 AI 的就地指令」两型；后者可一键发给叙述者处理。
 * 旁批随书存进 story/annotations/（读写由宿主经 use-chapter-annotations 完成），不参与叙事结算。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { Editor } from "@tiptap/react";
import { MessageSquarePlus, Pin, Send, X } from "lucide-react";

import {
  ANNOTATION_KIND_LABELS,
  buildAnnotationNarratorMessage,
  buildBatchAnnotationNarratorMessage,
  createAnnotation,
  normalizeQuote,
  removeAnnotation,
  sortAnnotationsByAnchor,
  upsertAnnotation,
  type AnnotationKind,
  type ChapterAnnotation,
} from "../chapter-annotations";
import { matchAnnotationsInDoc } from "../ide/AnnotationExtension";

export interface ChapterAnnotationMarginProps {
  readonly editor: Editor | null;
  readonly chapterNumber?: number;
  /** 旁批列表由宿主（ChapterEditor）持有并持久化，本组件受控渲染。 */
  readonly annotations: readonly ChapterAnnotation[];
  readonly onPersistAnnotations: (next: readonly ChapterAnnotation[]) => void;
  /** 读取或写回书目录失败时的提示（宿主给出；成功后为 null）。 */
  readonly syncNotice?: string | null;
  /** 稿纸滚动容器（页边便签垂直跟随需要它的滚动偏移）。 */
  readonly scrollerRef: RefObject<HTMLDivElement | null>;
  readonly onSendToNarrator?: (message: string) => Promise<void> | void;
  readonly onApplyAnnotations?: (items: readonly ChapterAnnotation[]) => Promise<void> | void;
}

interface ComposerState {
  readonly quote: string;
  readonly quoteOffset?: number;
}

export function ChapterAnnotationMargin({
  editor,
  chapterNumber,
  annotations,
  onPersistAnnotations,
  syncNotice = null,
  scrollerRef,
  onSendToNarrator,
  onApplyAnnotations,
}: ChapterAnnotationMarginProps) {
  const enabled = typeof chapterNumber === "number" && !!editor;
  const [panelOpen, setPanelOpen] = useState(false);
  const [railExpanded, setRailExpanded] = useState<boolean | null>(null);
  const showRail = railExpanded ?? (annotations.length > 0);
  const [composer, setComposer] = useState<ComposerState | null>(null);
  const [composerKind, setComposerKind] = useState<AnnotationKind>("note");
  const [composerText, setComposerText] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState("");
  const [editingKind, setEditingKind] = useState<AnnotationKind>("note");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [layoutTick, setLayoutTick] = useState(0);
  const railRef = useRef<HTMLDivElement>(null);
  const latestAnnotations = useRef(annotations);
  latestAnnotations.current = annotations;
  const sendScope = useRef(Symbol());
  const [sending, setSending] = useState(false);

  // 换章时收起未完成的编辑态，并恢复页边轨默认展开策略（有旁批展开、0 旁批收起）
  useEffect(() => {
    setComposer(null);
    setEditingId(null);
    setConfirmDeleteId(null);
    setRailExpanded(null);
    setSending(false);
    setNotice(null);
    return () => { sendScope.current = Symbol(); };
  }, [chapterNumber]);

  useEffect(() => {
    if (!editor) return;
    const refresh = () => setLayoutTick((tick) => tick + 1);
    editor.on("update", refresh);
    return () => { editor.off("update", refresh); };
  }, [editor]);

  const persist = useCallback((next: readonly ChapterAnnotation[]) => {
    onPersistAnnotations(next);
    setLayoutTick((tick) => tick + 1);
  }, [onPersistAnnotations]);

  // 正文变化 / 滚动 / 尺寸变化时刷新页边便签位置
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    let frame = 0;
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setLayoutTick((tick) => tick + 1));
    };
    scroller.addEventListener("scroll", schedule, { passive: true });
    const observer = new ResizeObserver(schedule);
    observer.observe(scroller);
    return () => {
      cancelAnimationFrame(frame);
      scroller.removeEventListener("scroll", schedule);
      observer.disconnect();
    };
  }, [scrollerRef, editor]);

  // 锚点（layoutTick 在滚动/编辑/批注变化后递增，强制重算）
  const anchors = useMemo(() => {
    if (!editor || editor.isDestroyed || annotations.length === 0) return [];
    return matchAnnotationsInDoc(editor.state.doc, annotations);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, annotations, layoutTick]);

  const anchorPosById = useMemo(() => {
    const map = new Map<string, number>();
    for (const anchor of anchors) map.set(anchor.id, anchor.from);
    return map;
  }, [anchors]);

  const sorted = useMemo(
    () => sortAnnotationsByAnchor(annotations, (item) => anchorPosById.get(item.id) ?? null),
    [annotations, anchorPosById],
  );

  /** 宽屏页边轨上每条便签的垂直位置（相对页边轨容器）。 */
  const railTopOf = useCallback((id: string): number | null => {
    if (!editor || editor.isDestroyed) return null;
    const anchor = anchors.find((item) => item.id === id);
    const rail = railRef.current;
    if (!anchor || !rail) return null;
    try {
      const coords = editor.view.coordsAtPos(anchor.from);
      const railBox = rail.getBoundingClientRect();
      return Math.max(0, coords.top - railBox.top - 4);
    } catch {
      return null;
    }
  }, [editor, anchors]);

  const beginComposer = useCallback(() => {
    if (!editor) return;
    const { from, to, empty } = editor.state.selection;
    if (empty) {
      setNotice("先在正文里选中一段文字，再加旁批。");
      window.setTimeout(() => setNotice(null), 2400);
      return;
    }
    const selected = editor.state.doc.textBetween(from, to, " ", " ");
    const quote = normalizeQuote(selected);
    if (!quote) {
      setNotice("选中内容里没有可锚定的文字。");
      window.setTimeout(() => setNotice(null), 2400);
      return;
    }
    setComposer({ quote, quoteOffset: from });
    setComposerKind("note");
    setComposerText("");
    setPanelOpen(true);
  }, [editor]);

  const commitComposer = useCallback(() => {
    if (!composer || !composerText.trim()) return;
    const annotation = createAnnotation({
      quote: composer.quote,
      ...(composer.quoteOffset !== undefined ? { quoteOffset: composer.quoteOffset } : {}),
      kind: composerKind,
      text: composerText.trim(),
    });
    persist(upsertAnnotation(annotations, annotation));
    setComposer(null);
    setComposerText("");
  }, [composer, composerKind, composerText, annotations, persist]);

  const commitEdit = useCallback(() => {
    if (!editingId || !editingText.trim()) return;
    const target = annotations.find((item) => item.id === editingId);
    if (!target) return;
    persist(upsertAnnotation(annotations, { ...target, kind: editingKind, text: editingText.trim(), updatedAt: new Date().toISOString() }));
    setEditingId(null);
    setEditingText("");
  }, [editingId, editingKind, editingText, annotations, persist]);

  const scrollToAnchor = useCallback((id: string) => {
    if (!editor) return;
    const anchor = anchors.find((item) => item.id === id);
    if (!anchor) {
      setNotice("原文已改动，这段文字在正文中找不到了。");
      window.setTimeout(() => setNotice(null), 2400);
      return;
    }
    editor.chain().focus().setTextSelection({ from: anchor.from, to: anchor.to }).scrollIntoView().run();
  }, [editor, anchors]);

  const sendAnnotations = async (items: readonly ChapterAnnotation[], send: () => Promise<void> | void) => {
    if (sending || !items.length) return;
    const scope = sendScope.current;
    setSending(true);
    setNotice(null);
    try {
      await send();
      if (scope !== sendScope.current) return;
      const sentAt = new Date().toISOString();
      const versions = new Map(items.map((item) => [item.id, item.updatedAt]));
      persist(latestAnnotations.current.map((item) => versions.get(item.id) === item.updatedAt
        ? { ...item, sentAt, updatedAt: sentAt }
        : item));
    } catch (error) {
      if (scope === sendScope.current) setNotice(error instanceof Error ? error.message : "发送批注失败，请重试。");
    } finally {
      if (scope === sendScope.current) setSending(false);
    }
  };

  const unresolved = sorted.filter((item) => !item.resolvedAt);
  const canResolve = unresolved.some((item) => item.sentAt);
  const applyBatch = () => {
    if (typeof chapterNumber !== "number") return;
    if (onApplyAnnotations) {
      void sendAnnotations(unresolved, () => onApplyAnnotations(unresolved));
    } else if (onSendToNarrator) {
      void sendAnnotations(unresolved, () => onSendToNarrator(buildBatchAnnotationNarratorMessage(chapterNumber, unresolved)));
    }
  };

  const resolveAllSent = () => {
    const resolvedAt = new Date().toISOString();
    persist(annotations.map((item) => item.sentAt && !item.resolvedAt
      ? { ...item, resolvedAt, updatedAt: resolvedAt }
      : item));
  };

  // 行间徽标点击委托：正文里点击徽标/细线片段即打开面板并定位到该条
  useEffect(() => {
    if (!editor) return;
    const dom = editor.view.dom;
    const handler = (event: Event) => {
      const target = event.target instanceof HTMLElement
        ? event.target.closest<HTMLElement>("[data-annotation-id]")
        : null;
      if (!target?.dataset.annotationId) return;
      event.preventDefault();
      setPanelOpen(true);
      scrollToAnchor(target.dataset.annotationId);
    };
    dom.addEventListener("click", handler);
    return () => dom.removeEventListener("click", handler);
  }, [editor, scrollToAnchor]);

  if (!enabled) return null;

  return (
    <>
      <style>{`
.nf-annotation-line { box-shadow: inset 0 -1px 0 color-mix(in srgb, var(--primary) 55%, transparent); }
.nf-annotation-badge { display: inline-flex; align-items: center; justify-content: center; width: 15px; height: 15px; margin-inline: 2px; border-radius: 999px; font-size: 9px; line-height: 1; vertical-align: 2px; cursor: pointer; border: 1px solid color-mix(in srgb, var(--primary) 45%, transparent); color: var(--primary); background: color-mix(in srgb, var(--primary) 8%, transparent); }
.nf-annotation-badge--instruction { border-color: color-mix(in srgb, var(--warning, #d97706) 50%, transparent); color: var(--warning, #d97706); background: color-mix(in srgb, var(--warning, #d97706) 10%, transparent); font-size: 7px; font-weight: 700; }
.nf-annotation-rail { position: relative; width: 176px; flex-shrink: 0; border-left: 1px solid color-mix(in srgb, var(--border) 55%, transparent); overflow: hidden; }
.nf-annotation-rail-item { position: absolute; left: 0; right: 0; padding-inline: 8px; }
.nf-annotation-rail-item::before { content: ""; position: absolute; left: -1px; top: 10px; width: 1px; height: 18px; background: color-mix(in srgb, var(--primary) 55%, transparent); }
@media (max-width: 1180px) { .nf-annotation-rail { display: none; } }
@media (prefers-reduced-motion: reduce) { .nf-annotation-rail-item, .nf-annotation-fab { transition: none !important; } }
`}</style>

      {/* 宽屏页边轨：有旁批时默认展开，0 旁批时默认收起以把宽度还给稿纸，仍允许手动折叠 */}
      {showRail ? (
        <div
          ref={railRef}
          className="nf-annotation-rail hidden min-h-0 xl:block"
          data-testid="chapter-annotation-rail"
          aria-label="页边旁批"
        >
          <div className="sticky top-0 z-10 flex items-center justify-between gap-1 border-b border-border/50 bg-background/85 px-2 py-1.5 backdrop-blur-sm">
            <span className="text-2xs text-muted-foreground">旁批 {annotations.length > 0 ? annotations.length : ""}</span>
            <div className="flex items-center gap-0.5">
              {typeof chapterNumber === "number" && unresolved.length > 0 && (onApplyAnnotations || onSendToNarrator) ? (
                <button
                  type="button"
                  data-testid="annotation-rail-batch-btn"
                  disabled={sending}
                  onClick={applyBatch}
                  title={`按本章 ${unresolved.length} 条未解决旁批统一修改`}
                  className="inline-flex h-6 items-center rounded px-1.5 text-2xs font-medium text-primary transition-colors hover:bg-primary/10 disabled:opacity-50"
                >
                  统一改
                </button>
              ) : null}
              <button
                type="button"
                data-testid="annotation-add-btn"
                onClick={beginComposer}
                title="选中正文片段后点此加旁批"
                className="inline-flex size-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <MessageSquarePlus className="size-3.5" strokeWidth={1.65} />
              </button>
              <button
                type="button"
                data-testid="annotation-rail-collapse-btn"
                onClick={() => setRailExpanded(false)}
                title="收起页边旁批栏"
                aria-label="收起页边旁批栏"
                className="inline-flex size-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <X className="size-3.5" strokeWidth={1.65} />
              </button>
            </div>
          </div>
          {sorted.map((item) => {
            const top = railTopOf(item.id);
            if (top === null) return null;
            return (
              <button
                key={item.id}
                type="button"
                data-testid={`annotation-rail-item-${item.id}`}
                className="nf-annotation-rail-item group text-left transition-transform duration-150 ease-out"
                style={{ top: `${top}px` }}
                onClick={() => {
                  setPanelOpen(true);
                  scrollToAnchor(item.id);
                }}
              >
                <span className="flex items-start gap-1">
                  <Pin className={`mt-0.5 size-2.5 shrink-0 ${item.kind === "instruction" ? "text-warning" : "text-primary"}`} strokeWidth={2} />
                  <span className="line-clamp-2 text-2xs leading-4 text-muted-foreground transition-colors group-hover:text-foreground">
                    {item.text}
                  </span>
                </span>
              </button>
            );
          })}
          {notice ?? syncNotice ? (
            <p className="absolute bottom-2 left-2 right-2 rounded bg-warning/10 px-2 py-1 text-2xs text-warning">{notice ?? syncNotice}</p>
          ) : null}
        </div>
      ) : null}

      {/* 悬浮圆片：窄屏（以及宽屏）统一入口 */}
      <button
        type="button"
        data-testid="annotation-fab"
        aria-label={`旁批面板（${annotations.length} 条）`}
        aria-pressed={panelOpen}
        onClick={() => {
          if (!panelOpen && annotations.length === 0 && editor && !editor.state.selection.empty) {
            beginComposer();
          } else {
            setPanelOpen((open) => !open);
          }
        }}
        className="nf-annotation-fab absolute bottom-14 right-4 z-30 inline-flex size-9 items-center justify-center rounded-full border border-border bg-popover text-muted-foreground shadow-md transition-colors duration-150 ease-out hover:text-foreground aria-pressed:border-primary/40 aria-pressed:text-primary"
      >
        <MessageSquarePlus className="size-4" strokeWidth={1.65} />
        {annotations.length > 0 ? (
          <span className="absolute -right-1 -top-1 inline-flex min-w-4 items-center justify-center rounded-full bg-primary px-1 text-2xs font-semibold leading-4 text-primary-foreground tabular-nums">
            {annotations.length}
          </span>
        ) : null}
      </button>

      {/* 旁批面板：覆盖在稿纸右侧，不切走上下文 */}
      {panelOpen ? (
        <aside
          data-testid="annotation-panel"
          aria-label="旁批面板"
          className="absolute inset-y-0 right-0 z-30 flex w-72 flex-col border-l border-border bg-popover/98 shadow-lg backdrop-blur-sm"
        >
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
            <span className="text-xs font-medium text-foreground">本章旁批</span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                data-testid="annotation-add-in-panel"
                onClick={beginComposer}
                className="inline-flex h-8 items-center gap-1 rounded px-2 text-2xs text-primary transition-colors hover:bg-primary/10"
              >
                <MessageSquarePlus className="size-3.5" strokeWidth={1.65} />
                加旁批
              </button>
              <button
                type="button"
                aria-label="关闭旁批面板"
                onClick={() => setPanelOpen(false)}
                className="inline-flex size-8 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <X className="size-4" strokeWidth={1.65} />
              </button>
            </div>
          </div>

          {unresolved.length > 0 ? (
            <div className="flex shrink-0 flex-wrap items-center gap-x-2 bg-muted/25 px-3 py-1">
              {onApplyAnnotations || onSendToNarrator ? (
                <button
                  type="button"
                  data-testid="batch-apply-annotations-btn"
                  disabled={sending}
                  onClick={applyBatch}
                  className="min-h-8 rounded bg-primary/10 px-2 text-xs font-medium text-primary tabular-nums hover:bg-primary/15 disabled:opacity-50"
                >
                  按批注统一修改（{unresolved.length}）
                </button>
              ) : null}
              {canResolve ? (
                <button
                  type="button"
                  data-testid="batch-resolve-annotations-btn"
                  title="仅标记已发给 AI 的旁批；未交办的旁批保留"
                  onClick={resolveAllSent}
                  className="min-h-8 rounded px-2 text-2xs text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  全部标为已解决
                </button>
              ) : null}
            </div>
          ) : null}

          {notice ?? syncNotice ? (
            <p
              role="status"
              data-testid="annotation-sync-notice"
              className="shrink-0 border-b border-border bg-warning/10 px-3 py-1.5 text-2xs leading-4 text-warning"
            >
              {notice ?? syncNotice}
            </p>
          ) : null}

          <div className="min-h-0 flex-1 overflow-y-auto p-2.5">
            {composer ? (
              <div data-testid="annotation-composer" className="mb-2.5 rounded-lg border border-primary/30 bg-primary/5 p-2.5">
                <p className="line-clamp-2 rounded bg-background/70 px-2 py-1 text-2xs italic text-muted-foreground">
                  「{composer.quote}」
                </p>
                <div className="mt-2 flex items-center gap-1" role="group" aria-label="便签类型">
                  {(["note", "instruction"] as const).map((kind) => (
                    <button
                      key={kind}
                      type="button"
                      aria-pressed={composerKind === kind}
                      data-testid={`annotation-kind-${kind}`}
                      onClick={() => setComposerKind(kind)}
                      className="inline-flex h-8 items-center rounded px-2 text-2xs transition-colors hover:bg-muted aria-pressed:bg-primary/15 aria-pressed:font-semibold aria-pressed:text-primary"
                    >
                      {ANNOTATION_KIND_LABELS[kind]}
                    </button>
                  ))}
                </div>
                <textarea
                  aria-label="旁批内容"
                  value={composerText}
                  onChange={(event) => setComposerText(event.target.value)}
                  rows={3}
                  placeholder={composerKind === "instruction" ? "想让 AI 对这段文字做什么…" : "随手记一笔灵感…"}
                  className="mt-2 w-full resize-none rounded-md border border-border bg-background px-2 py-1.5 text-xs leading-5 outline-none focus-visible:ring-1 focus-visible:ring-ring"
                />
                <div className="mt-1.5 flex justify-end gap-1.5">
                  <button
                    type="button"
                    onClick={() => { setComposer(null); setComposerText(""); }}
                    className="inline-flex h-8 items-center rounded px-2 text-2xs text-muted-foreground transition-colors hover:bg-muted"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    data-testid="annotation-save-btn"
                    disabled={!composerText.trim()}
                    onClick={commitComposer}
                    className="inline-flex h-8 items-center rounded bg-primary px-2.5 text-2xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-40"
                  >
                    存旁批
                  </button>
                </div>
              </div>
            ) : null}

            {sorted.length === 0 && !composer ? (
              <div className="flex flex-col items-center gap-1.5 px-4 py-8 text-center">
                <MessageSquarePlus className="size-5 text-muted-foreground/60" strokeWidth={1.5} />
                <p className="text-xs text-muted-foreground">还没有旁批。</p>
                <p className="text-2xs leading-4 text-muted-foreground/80">
                  在正文里选中一段文字，点「加旁批」，灵感和给 AI 的就地指令都会钉在页边。
                </p>
              </div>
            ) : null}

            <ul className="space-y-2">
              {sorted.map((item) => {
                const orphan = !anchorPosById.has(item.id);
                return (
                  <li
                    key={item.id}
                    data-testid={`annotation-card-${item.id}`}
                    className="rounded-lg border border-border/70 bg-card p-2.5"
                  >
                    <div className="flex items-center gap-1.5">
                      <span className={`rounded px-1.5 py-0.5 text-2xs font-medium ${item.kind === "instruction" ? "bg-warning/12 text-warning" : "bg-primary/10 text-primary"}`}>
                        {ANNOTATION_KIND_LABELS[item.kind]}
                      </span>
                      {orphan ? (
                        <span className="rounded bg-warning/12 px-1.5 py-0.5 text-2xs text-warning" title="引文在正文中找不到了，便签保留">原文已改动</span>
                      ) : null}
                      {item.resolvedAt || item.sentAt ? (
                        <span className="text-2xs text-muted-foreground">{item.resolvedAt ? "已解决" : "已发给 AI"}</span>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      onClick={() => scrollToAnchor(item.id)}
                      className="mt-1 line-clamp-1 block w-full truncate text-left text-2xs italic text-muted-foreground transition-colors hover:text-foreground"
                      title="定位到锚点"
                    >
                      「{item.quote}」
                    </button>
                    {editingId === item.id ? (
                      <div className="mt-1.5">
                        <div className="flex items-center gap-1" role="group" aria-label="便签类型">
                          {(["note", "instruction"] as const).map((kind) => (
                            <button
                              key={kind}
                              type="button"
                              aria-pressed={editingKind === kind}
                              data-testid={`annotation-edit-kind-${kind}`}
                              onClick={() => setEditingKind(kind)}
                              className="inline-flex h-8 items-center rounded px-2 text-2xs transition-colors hover:bg-muted aria-pressed:bg-primary/15 aria-pressed:font-semibold aria-pressed:text-primary"
                            >
                              {ANNOTATION_KIND_LABELS[kind]}
                            </button>
                          ))}
                        </div>
                        <textarea
                          aria-label="编辑旁批"
                          value={editingText}
                          onChange={(event) => setEditingText(event.target.value)}
                          rows={3}
                          className="mt-1 w-full resize-none rounded-md border border-border bg-background px-2 py-1.5 text-xs leading-5 outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        />
                        <div className="mt-1 flex justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => setEditingId(null)}
                            className="inline-flex h-8 items-center rounded px-2 text-2xs text-muted-foreground hover:bg-muted"
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            data-testid="annotation-edit-save"
                            disabled={!editingText.trim()}
                            onClick={commitEdit}
                            className="inline-flex h-8 items-center rounded bg-primary px-2 text-2xs text-primary-foreground disabled:opacity-40"
                          >
                            保存
                          </button>
                        </div>
                      </div>
                    ) : (
                      <p className="mt-1 whitespace-pre-wrap text-xs leading-5 text-foreground">{item.text}</p>
                    )}

                    {editingId !== item.id ? (
                      <div className="mt-1.5 flex flex-wrap items-center justify-end gap-1">
                        {confirmDeleteId === item.id ? (
                          <span className="inline-flex items-center gap-1" role="group" aria-label="确认删除旁批">
                            <span className="text-2xs text-muted-foreground">删除这条？</span>
                            <button
                              type="button"
                              data-testid={`annotation-confirm-delete-${item.id}`}
                              onClick={() => {
                                persist(removeAnnotation(annotations, item.id));
                                setConfirmDeleteId(null);
                              }}
                              className="inline-flex h-8 items-center rounded px-1.5 text-2xs font-medium text-destructive hover:bg-destructive/10"
                            >
                              删除
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className="inline-flex h-8 items-center rounded px-1.5 text-2xs text-muted-foreground hover:bg-muted"
                            >
                              留着
                            </button>
                          </span>
                        ) : (
                          <>
                            <button
                              type="button"
                              data-testid={`annotation-edit-${item.id}`}
                              onClick={() => { setEditingId(item.id); setEditingText(item.text); setEditingKind(item.kind); }}
                              className="inline-flex h-8 items-center rounded px-1.5 text-2xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                            >
                              编辑
                            </button>
                            <button
                              type="button"
                              data-testid={`annotation-delete-${item.id}`}
                              onClick={() => setConfirmDeleteId(item.id)}
                              className="inline-flex h-8 items-center rounded px-1.5 text-2xs text-muted-foreground transition-colors hover:bg-muted hover:text-destructive"
                            >
                              删除
                            </button>
                            {onSendToNarrator && typeof chapterNumber === "number" && !item.resolvedAt ? (
                              <button
                                type="button"
                                data-testid={`annotation-send-${item.id}`}
                                disabled={sending}
                                onClick={() => void sendAnnotations([item], () => onSendToNarrator(buildAnnotationNarratorMessage({ chapterNumber, annotation: item })))}
                                className="inline-flex h-8 items-center gap-1 rounded px-1.5 text-2xs font-medium text-primary transition-colors hover:bg-primary/10"
                              >
                                <Send className="size-3" strokeWidth={1.65} />
                                {item.sentAt ? "再发一次" : "发给 AI 处理"}
                              </button>
                            ) : null}
                          </>
                        )}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </div>
        </aside>
      ) : null}
    </>
  );
}

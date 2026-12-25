import { useEditor, EditorContent, BubbleMenu } from "@tiptap/react";
import { createDocument, Extension } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import { TextSelection } from "@tiptap/pm/state";
import { Slice, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { ReplaceStep, type Mappable } from "@tiptap/pm/transform";
import StarterKit from "@tiptap/starter-kit";
import Placeholder from "@tiptap/extension-placeholder";
import { Markdown } from "tiptap-markdown";
import { useContext, useEffect, useMemo, useRef, useState, useCallback } from "react";
import type { Editor } from "@tiptap/react";
import {
  countChapterLength,
  resolveLengthCountingMode,
  type LengthLanguage,
} from "@vivy1024/novelfork-core/utils/length-metrics";
import { Loader2, RotateCcw } from "lucide-react";
import { ChapterEditorPaperBar, type ChapterReviewMode } from "./ChapterEditorPaperBar";
import { buildNarrativeRiskAuditMessage } from "../narrative-risk-audit-request";
import { CHINESE_PARAGRAPH_INDENT, formatChineseNovelProse, type ChapterMarkdownParser } from "./chapter-format";
import { applyParagraphDiffHunks, computeParagraphDiffHunks } from "./paragraph-diff";
import { fetchJson } from "@/hooks/use-api";
import { findMatches, SearchExtension } from "../ide/SearchExtension";
import { ChapterLocationContext, RETURN_TO_MANUSCRIPT_EVENT } from "../ide/chapter-location";
import { buildMentionIndex, findMentionsInText, ENTITY_MENTION_REFRESH, EntityMentionExtension, type MentionEntity } from "../ide/EntityMentionExtension";
import { ANNOTATION_REFRESH, AnnotationExtension } from "../ide/AnnotationExtension";
import { buildBatchAnnotationNarratorMessage, type ChapterAnnotation } from "../chapter-annotations";
import { useChapterAnnotations } from "../use-chapter-annotations";
import { ChapterAnnotationMargin } from "./ChapterAnnotationMargin";
import { ChapterMentionsBar } from "./ChapterMentionsBar";
import {
  AUDIT_ISSUE_REFRESH,
  AuditIssueExtension,
  matchAuditIssuesInDoc,
  type EditorAuditHighlight,
} from "../ide/AuditIssueExtension";
import {
  buildAuditFixTask,
  isAutoFixableIssue,
  locateAuditIssueQuote,
  LOCATE_IN_EDITOR_EVENT,
  type AuditIssueLite,
} from "../audit-issue-actions";
import { SearchBar } from "../ide/SearchBar";
import { EditorMinimap } from "./EditorMinimap";
import { composeCustomConstraintsSection } from "../../../engine/writing-layers/style-preset-custom-constraints";
import { fetchCustomConstraints } from "../style-custom-constraints";
import { toWireToolName } from "../../../engine/workflows/run-brief";
import { analyzeWordFrequency, scanMetaLeaks } from "../../../engine/compliance/prose-lenses";

// ---------------------------------------------------------------------------
// BubbleMenu AI actions
// ---------------------------------------------------------------------------

type AiAction = "continue" | "polish" | "rewrite" | "expand" | "naturalize" | "compress";
export type SelectionAction = Exclude<AiAction, "naturalize">;

/** from/to 是 TipTap 文档坐标；请求与结果用浏览器生成的 requestId 配对。 */
export interface SelectionRequest {
  readonly requestId: string;
  readonly bookId: string;
  readonly chapterNumber: number;
  readonly from: number;
  readonly to: number;
  readonly sourceText: string;
  readonly action: SelectionAction;
}

/**
 * 叙述者产出的选区改写候选。from/to 可省略：整章人文化等场景里叙述者不知道
 * 编辑器文档坐标，编辑器应用时按 sourceText 逐字在正文里定位（唯一出现才应用）。
 */
export interface SelectionCandidate extends Omit<SelectionRequest, "from" | "to"> {
  readonly kind: "selection-candidate";
  readonly id: string;
  readonly candidateText: string;
  readonly from?: number;
  readonly to?: number;
}

const AI_ACTION_LABELS: Record<AiAction, string> = {
  continue: "续写",
  polish: "润色",
  rewrite: "改写",
  expand: "扩写",
  naturalize: "人味化",
  compress: "精简",
};

/**
 * 「人味化」走本地纯规则引擎，同步出候选，不依赖模型通道。
 * 其余动作需要语义判断，交给叙述者执行 —— 产品 HTTP 适配层没有 Provider，
 * 直接调 inline-write 只会拿到 prompt-preview，点了等于没反应。
 */
const LOCAL_RULE_ACTIONS = new Set<AiAction>(["naturalize"]);

const NARRATOR_TASK_LABELS: Record<Exclude<AiAction, "naturalize">, string> = {
  continue: "在选中位置之后自然续写 500-1500 字，保持人称、时态与文风一致",
  polish: "润色选中段落，只优化表达不改情节，字数保持在 ±20%",
  rewrite: "改写选中段落，含义不变但换全新表述，保持文风一致",
  expand: "扩写选中段落，在感官、动作或环境维度补细节，扩到 1.5x-2x",
  compress: "精简选中段落，删掉冗余修饰与解释性旁白，压到原文 50%-70%，保留全部情节节点与伏笔",
};

function BubbleButton({ onClick, disabled, children }: { onClick: () => void; disabled?: boolean; children: React.ReactNode }) {
  return (
    <button
      type="button"
      className="text-xs px-2 py-1 rounded hover:bg-muted disabled:opacity-50 disabled:pointer-events-none transition-colors"
      onClick={onClick}
      disabled={disabled}
    >
      {children}
    </button>
  );
}

interface DeslopManualFlag {
  readonly rule: string;
  readonly excerpt: string;
  readonly reason: string;
  readonly instruction: string;
}

interface DeslopResponse {
  readonly result?: {
    readonly text?: string;
    readonly edits?: readonly { readonly rule: string; readonly reason: string }[];
    readonly manualFlags?: readonly DeslopManualFlag[];
  };
}

/** 纯规则去 AI 味：0 LLM，同步返回改写结果与需语义判断的标注。 */
async function callDeslop(selectedText: string): Promise<DeslopResponse["result"]> {
  const data = await fetchJson<DeslopResponse>("/api/filter/deslop", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: selectedText }),
  });
  return data.result;
}

/** 把选段任务组装成叙述者指令，由 Runtime 的 Agent Loop 与权限确认执行。 */
export function buildSelectionInstruction(
  request: SelectionRequest,
  manualFlags: readonly DeslopManualFlag[] = [],
  styleProfileSummary?: string,
  customConstraints?: readonly string[],
  task = `请${NARRATOR_TASK_LABELS[request.action]}。`,
): string {
  const lines = [
    task,
    `目标章节：第 ${request.chapterNumber} 章。`,
    "",
    "选中原文：",
    request.sourceText,
  ];
  if (styleProfileSummary?.trim()) {
    lines.push("", "全书文风基准：", styleProfileSummary.trim());
  }
  if (manualFlags.length > 0) {
    lines.push("", "本地规则已标出以下需要语义判断的问题，请一并处理：");
    for (const flag of manualFlags) {
      lines.push(`- 「${flag.excerpt}」：${flag.reason}。${flag.instruction}`);
    }
  }
  // 作者硬约束先于工具说明注入；没有约束时不添任何行，输出与现状逐字一致。
  const hardConstraints = composeCustomConstraintsSection(customConstraints);
  if (hardConstraints.length > 0) lines.push("", ...hardConstraints);
  lines.push(
    "",
    `请调用 ${toWireToolName("chapter.propose_selection")}，把下列字段原样传入工具，并将生成的候选正文作为 candidateText 传入。from/to 是编辑器文档坐标；不要换算成 Markdown 字符偏移。`,
    JSON.stringify(request),
    "工具只返回候选，不要直接修改章节正文。作者会在正文中审阅并决定是否应用。",
  );
  return lines.filter((line) => line !== undefined).join("\n");
}

interface PendingInlineEdit {
  readonly action: AiAction;
  readonly from: number;
  readonly to: number;
  readonly sourceText: string;
  readonly text: string;
  /** 纯规则改了几处。 */
  readonly autoEditCount: number;
  /** 规则没动、需要语义判断的项。 */
  readonly manualFlags: readonly DeslopManualFlag[];
}

interface AIBubbleMenuProps {
  editor: Editor;
  bookId?: string;
  chapterNumber?: number;
  disabled?: boolean;
  onSendToNarrator?: (message: string, request?: SelectionRequest) => Promise<void> | void;
  styleProfileSummary?: string;
}

function AIBubbleMenu({ editor, bookId, chapterNumber, disabled = false, onSendToNarrator, styleProfileSummary }: AIBubbleMenuProps) {
  const [loading, setLoading] = useState<AiAction | null>(null);
  const [pending, setPending] = useState<PendingInlineEdit | null>(null);
  const [pendingError, setPendingError] = useState<string | null>(null);
  const [handedOff, setHandedOff] = useState<AiAction | null>(null);
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;

  /** 作者硬约束随叙述者指令注入；读取失败按未注入继续，结果显示处会说明。 */
  const loadCustomConstraints = useCallback(async (): Promise<readonly string[]> => {
    if (!bookId) return [];
    try {
      return await fetchCustomConstraints(bookId);
    } catch {
      setPendingError("读取文风预设的硬约束失败，本次未注入。");
      return [];
    }
  }, [bookId]);

  const handleAction = useCallback(async (action: AiAction) => {
    const { from, to } = editor.state.selection;
    const selectedText = editor.state.doc.textBetween(from, to, " ");
    if (!selectedText.trim()) return;

    setPending(null);
    setPendingError(null);
    setHandedOff(null);
    setLoading(action);
    try {
      if (LOCAL_RULE_ACTIONS.has(action)) {
        const result = await callDeslop(selectedText);
        const revised = result?.text ?? "";
        const autoEditCount = result?.edits?.length ?? 0;
        const manualFlags = result?.manualFlags ?? [];
        if (autoEditCount === 0 && manualFlags.length === 0) {
          setPendingError("本地规则没有发现可确定性改写的 AI 味特征。");
          return;
        }
        // 只有确定性改写才产生候选；语义项单独列出，不混进候选正文。
        setPending({ action, from, to, sourceText: selectedText, text: revised, autoEditCount, manualFlags });
        return;
      }

      // 语义类动作交给叙述者：产品 HTTP 层没有 Provider，直接调模型拿不到结果。
      if (!onSendToNarrator) {
        setPendingError("当前视图没有可用的叙述者，无法执行该操作。");
        return;
      }
      if (!bookId || !chapterNumber) {
        setPendingError("当前章节缺少章号，无法生成可核对的候选。");
        return;
      }
      // 走到这里 action 已不可能是 naturalize（本地规则分支已早退，TS 不能依 Set.has 窄化，显式断言）。
      const request: SelectionRequest = { requestId: crypto.randomUUID(), bookId, chapterNumber, from, to, sourceText: selectedText, action: action as SelectionAction };
      const customConstraints = await loadCustomConstraints();
      await onSendToNarrator(buildSelectionInstruction(request, [], styleProfileSummary, customConstraints), request);
      setHandedOff(action);
    } catch (cause) {
      setPendingError(cause instanceof Error ? cause.message : "操作失败");
    } finally {
      setLoading(null);
    }
  }, [editor, bookId, chapterNumber, onSendToNarrator, styleProfileSummary, loadCustomConstraints]);

  const applyPending = useCallback(() => {
    if (!pending) return;
    const currentText = editor.state.doc.textBetween(pending.from, pending.to, " ");
    if (currentText !== pending.sourceText) {
      setPendingError("选中文本已变化，请重新选择后生成候选");
      return;
    }
    if (pending.action === "continue") {
      editor.chain().focus().insertContentAt(pending.to, pending.text).run();
    } else {
      editor.chain().focus().deleteRange({ from: pending.from, to: pending.to }).insertContentAt(pending.from, pending.text).run();
    }
    setPending(null);
    setPendingError(null);
  }, [editor, pending]);

  /** 把规则没动的语义项连同原文一起交给叙述者。 */
  const handOffManualFlags = useCallback(async () => {
    if (!pending || !onSendToNarrator) return;
    if (!bookId || !chapterNumber || editor.state.doc.textBetween(pending.from, pending.to, " ") !== pending.sourceText) {
      setPendingError("选区原文已变化，请重新选择后生成候选。");
      return;
    }
    const request: SelectionRequest = { requestId: crypto.randomUUID(), bookId, chapterNumber, from: pending.from, to: pending.to, sourceText: pending.sourceText, action: "polish" };
    const customConstraints = await loadCustomConstraints();
    try {
      await onSendToNarrator(buildSelectionInstruction(request, pending.manualFlags, styleProfileSummary, customConstraints), request);
      setHandedOff("naturalize");
      setPending(null);
    } catch (error) {
      setPendingError(error instanceof Error ? error.message : "未能发送选区润色请求，请重试。");
    }
  }, [pending, editor, bookId, onSendToNarrator, chapterNumber, styleProfileSummary, loadCustomConstraints]);

  return (
    <BubbleMenu
      editor={editor}
      tippyOptions={{ duration: 100 }}
      shouldShow={({ editor: ed, view, element, state, from, to }) => {
        if (disabledRef.current || !ed.isEditable) return false;
        const isChildOfMenu = element.contains(document.activeElement);
        const hasEditorFocus = view.hasFocus() || isChildOfMenu;
        if (!hasEditorFocus || state.selection.empty) return false;
        return state.doc.textBetween(from, to).length > 0;
      }}
    >
      <div className="max-w-sm rounded-lg border bg-card p-1.5 shadow-lg">
        {pending ? (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2 px-1">
              <span className="text-2xs font-medium">
                {AI_ACTION_LABELS[pending.action]}：规则已改 {pending.autoEditCount} 处
              </span>
              <span className="text-2xs text-muted-foreground">不会自动覆盖正文</span>
            </div>
            {pending.autoEditCount > 0 ? (
              <div className="max-h-28 overflow-y-auto rounded bg-muted/50 p-2 text-xs whitespace-pre-wrap">{pending.text}</div>
            ) : (
              <div className="rounded bg-muted/50 px-2 py-1.5 text-2xs text-muted-foreground">
                没有可确定性改写的部分，以下问题需要语义判断。
              </div>
            )}
            {pending.manualFlags.length > 0 ? (
              <div className="space-y-1 rounded border border-warning/30 bg-warning/5 p-1.5">
                <div className="text-xs font-medium text-warning">
                  {pending.manualFlags.length} 处需语义判断，规则未改
                </div>
                <div className="max-h-20 space-y-0.5 overflow-y-auto">
                  {pending.manualFlags.slice(0, 5).map((flag, index) => (
                    <div key={`${flag.rule}-${index}`} className="text-2xs text-muted-foreground">
                      「{flag.excerpt}」{flag.reason}
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
            {pendingError ? <div className="px-1 text-xs text-destructive">{pendingError}</div> : null}
            <div className="flex justify-end gap-1">
              <BubbleButton onClick={() => { setPending(null); setPendingError(null); }}>放弃</BubbleButton>
              {pending.manualFlags.length > 0 && onSendToNarrator ? (
                <BubbleButton onClick={() => void handOffManualFlags()}>交叙述者</BubbleButton>
              ) : null}
              {pending.autoEditCount > 0 ? (
                <BubbleButton onClick={applyPending}>应用候选</BubbleButton>
              ) : null}
            </div>
          </div>
        ) : handedOff ? (
          <div className="space-y-1 px-1 py-0.5">
            <div className="text-2xs font-medium">已把{AI_ACTION_LABELS[handedOff]}任务交给叙述者</div>
            <div className="text-2xs text-muted-foreground">在对话面板查看结果，确认后再回写正文。</div>
            {pendingError ? <div className="text-xs text-destructive">{pendingError}</div> : null}
            <div className="flex justify-end">
              <BubbleButton onClick={() => setHandedOff(null)}>知道了</BubbleButton>
            </div>
          </div>
        ) : (
          <div className="space-y-1">
            <div className="flex gap-1">
              {(Object.keys(AI_ACTION_LABELS) as AiAction[]).map((action) => (
                <BubbleButton
                  key={action}
                  onClick={() => void handleAction(action)}
                  disabled={loading !== null}
                >
                  {loading === action ? (
                    <Loader2 className="size-3 animate-spin inline" />
                  ) : (
                    AI_ACTION_LABELS[action]
                  )}
                </BubbleButton>
              ))}
            </div>
            {pendingError ? <div className="px-1 pb-0.5 text-xs text-destructive">{pendingError}</div> : null}
          </div>
        )}
      </div>
    </BubbleMenu>
  );
}

/**
 * 叙述者送回的选区改写候选：原文对照 + 作者确认后才落进正文。
 * 原文显示的是候选生成时随请求带回的快照；采用时再与文档现状逐字核对，
 * 防止作者中途又改过原文而应用过期候选。
 */
/** 全文按原文定位候选锚点；只在唯一出现时才允许应用。 */
function locateCandidateRange(doc: { descendants: (visit: (node: { isTextblock: boolean; textContent: string }, pos: number) => boolean | void) => void }, text: string): { from: number; to: number } | "not-found" | "multiple" {
  const hits: { from: number; to: number }[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return false;
    let index = node.textContent.indexOf(text);
    while (index !== -1) {
      const from = pos + 1 + index;
      hits.push({ from, to: from + text.length });
      index = node.textContent.indexOf(text, index + 1);
    }
    return false;
  });
  if (hits.length === 0) return "not-found";
  return hits.length === 1 ? hits[0]! : "multiple";
}

const ANNOTATION_REQUEST_PREFIX = "annotation-chapter-";

function SelectionCandidatePanel({ editor, candidate, chapterNumber, getChapterMarkdown, onApplyChapter, onDismiss }: {
  editor: Editor;
  candidate: SelectionCandidate;
  chapterNumber?: number;
  getChapterMarkdown: () => string;
  onApplyChapter: (markdown: string) => void;
  onDismiss?: () => void;
}) {
  const [applyError, setApplyError] = useState<string | null>(null);
  const [choices, setChoices] = useState<Record<string, boolean>>({});
  const [finished, setFinished] = useState(false);
  const chapterMismatch = typeof chapterNumber === "number" && candidate.chapterNumber !== chapterNumber;
  const byCoordinates = typeof candidate.from === "number" && typeof candidate.to === "number" && candidate.to > candidate.from;
  const [wholeChapter] = useState(() => candidate.requestId.startsWith(ANNOTATION_REQUEST_PREFIX) || (
    !byCoordinates && candidate.sourceText.includes("\n") && candidate.sourceText === getChapterMarkdown()
  ));
  const source = candidate.action === "continue" ? "" : candidate.sourceText;
  const hunks = useMemo(() => computeParagraphDiffHunks(source, candidate.candidateText), [source, candidate.candidateText]);
  const finish = () => {
    setFinished(true);
    onDismiss?.();
  };

  const apply = (accepts: (id: string) => boolean) => {
    if (chapterMismatch || !editor.isEditable || finished) return;
    if (!hunks.some((hunk) => accepts(hunk.id))) {
      finish();
      return;
    }
    const result = applyParagraphDiffHunks(source, hunks, accepts);
    if (wholeChapter) {
      if (getChapterMarkdown() !== candidate.sourceText) {
        setApplyError("本章正文已变化，候选已过期；请重新按批注生成候选。");
        return;
      }
      onApplyChapter(result);
      finish();
      return;
    }
    let range: { from: number; to: number };
    if (byCoordinates) {
      if (candidate.from! < 1 || candidate.to! > editor.state.doc.content.size ||
          editor.state.doc.textBetween(candidate.from!, candidate.to!, " ") !== candidate.sourceText) {
        setApplyError("选区原文已变化，候选已过期；请重新划词生成候选。");
        return;
      }
      range = { from: candidate.from!, to: candidate.to! };
    } else {
      const located = locateCandidateRange(editor.state.doc, candidate.sourceText);
      if (located === "not-found") {
        setApplyError("正文里找不到这段原文，候选已过期；请重新生成候选。");
        return;
      }
      if (located === "multiple") {
        setApplyError("这段原文在正文里出现多次，没法确定位置；请划词选中它，再让叙述者生成定点候选。");
        return;
      }
      range = located;
    }
    if (candidate.action === "continue") {
      editor.chain().focus().insertContentAt(range.to, result).run();
    } else {
      const chain = editor.chain().focus().deleteRange(range);
      if (result) chain.insertContentAt(range.from, result);
      chain.run();
    }
    finish();
  };

  const choose = (id: string, accept: boolean) => {
    const next = { ...choices, [id]: accept };
    setChoices(next);
    if (hunks.every((hunk) => next[hunk.id] !== undefined)) apply((key) => next[key] === true);
  };

  if (finished) return null;

  return (
    <div className="border-b border-border bg-card/60 px-3 py-2" data-testid="selection-candidate-panel">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium">
          {AI_ACTION_LABELS[candidate.action]}候选 · 第 {candidate.chapterNumber} 章
        </span>
        <span className="text-2xs text-muted-foreground" data-testid="selection-candidate-mode">
          {wholeChapter ? "整章对照 · 未改段落已折叠" : byCoordinates ? "确认前不会覆盖正文" : "按原文定位 · 确认前不会覆盖正文"}
        </span>
      </div>
      {chapterMismatch ? (
        <p className="mt-1 text-xs text-warning" data-testid="selection-candidate-mismatch">
          这个候选属于第 {candidate.chapterNumber} 章，当前打开的是第 {chapterNumber ?? "?"} 章；请打开对应章节再应用。
        </p>
      ) : null}
      {applyError ? <p role="alert" className="mt-1 text-xs text-destructive" data-testid="selection-candidate-error">{applyError}</p> : null}
      <div className="mt-1 flex flex-wrap items-center justify-end gap-2">
        <span className="mr-auto text-2xs text-muted-foreground tabular-nums">已选 {Object.keys(choices).length} / {hunks.length} 处</span>
        <button
          type="button"
          className="min-h-8 rounded px-2 text-xs hover:bg-accent"
          onClick={finish}
          data-testid="selection-candidate-dismiss"
        >
          保留原稿
        </button>
        <button
          type="button"
          className="min-h-8 rounded px-2 text-xs hover:bg-accent disabled:opacity-40"
          disabled={chapterMismatch || Object.keys(choices).length === 0}
          title="未选择的变更保留原文"
          onClick={() => apply((id) => choices[id] === true)}
          data-testid="selection-candidate-apply-selected"
        >
          应用已选结果
        </button>
        <button
          type="button"
          className="min-h-8 rounded bg-primary px-2 text-xs text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
          disabled={chapterMismatch || hunks.length === 0}
          onClick={() => apply(() => true)}
          data-testid="selection-candidate-apply"
        >
          全部采纳
        </button>
      </div>
      <div className="mt-1 max-h-64 space-y-2 overflow-y-auto" aria-label="段落变更">
        {hunks.length === 0 ? <p className="text-xs text-muted-foreground">候选与原稿相同。</p> : null}
        {hunks.map((hunk, index) => (
          <section key={hunk.id} className="rounded bg-background/60 p-2" data-testid={`selection-candidate-${hunk.id}`}>
            <div className="mb-1 flex flex-wrap items-center justify-between gap-x-2">
              <span className="text-2xs font-medium text-muted-foreground tabular-nums">第 {index + 1} 处</span>
              <div className="flex gap-1" role="group" aria-label={`第 ${index + 1} 处变更的选择`}>
                <button
                  type="button"
                  aria-pressed={choices[hunk.id] === true}
                  data-testid={`accept-${hunk.id}`}
                  className="min-h-8 rounded px-2 text-xs hover:bg-accent aria-pressed:bg-success/15 aria-pressed:text-success disabled:opacity-40"
                  disabled={chapterMismatch}
                  onClick={() => choose(hunk.id, true)}
                >采纳此处</button>
                <button
                  type="button"
                  aria-pressed={choices[hunk.id] === false}
                  data-testid={`keep-${hunk.id}`}
                  className="min-h-8 rounded px-2 text-xs hover:bg-accent aria-pressed:bg-accent disabled:opacity-40"
                  disabled={chapterMismatch}
                  onClick={() => choose(hunk.id, false)}
                >保留原句</button>
              </div>
            </div>
            {hunk.originalLines.length > 0 ? (
              <div className="rounded bg-destructive/10 px-2 py-1 text-xs text-destructive">
                <span className="text-2xs">− 原稿</span>
                <p className="whitespace-pre-wrap break-words" data-testid={index === 0 ? "selection-candidate-source" : undefined}>{hunk.originalLines.join("\n") || "（空行）"}</p>
              </div>
            ) : null}
            {hunk.revisedLines.length > 0 ? (
              <div className="rounded bg-success/10 px-2 py-1 text-xs text-success">
                <span className="text-2xs">+ {candidate.action === "continue" ? "接在原文之后" : "改稿"}</span>
                <p className="whitespace-pre-wrap break-words" data-testid={index === 0 ? "selection-candidate-text" : undefined}>{hunk.revisedLines.join("\n") || "（空行）"}</p>
              </div>
            ) : null}
          </section>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * 新章只有标题行（`# 起笔开篇`）时稿纸上没有可落笔的段落：点稿纸空白处光标会落进标题，
 * 作者写下的正文全并进标题（字数也记 0）。载入内容后文末是标题就补一个空段落承接正文。
 * 空段落序列化为空串，不改变 Markdown；补段时标记为外部更新，不触发 onUpdate 写回、不进撤销栈。
 */
function ensureTrailingParagraph(editor: Editor, externalUpdate: { current: boolean }): void {
  if (editor.isDestroyed) return;
  const { doc, schema } = editor.state;
  const paragraph = schema.nodes.paragraph;
  if (!paragraph || doc.lastChild?.type.name !== "heading") return;
  externalUpdate.current = true;
  try {
    editor.view.dispatch(editor.state.tr.insert(doc.content.size, paragraph.create()).setMeta("addToHistory", false));
  } finally {
    externalUpdate.current = false;
  }
}

export function normalizePaperText(text: string): string {
  return text.replace(/^[\t \u3000]+/gm, "").replace(/\.{3,}|…+/g, "……").replace(/--+|—+/g, "——").replace(/"([^"\n]+)"/g, "“$1”").replace(/'([^'\n]+)'/g, "‘$1’").replace(/\n[\t \u3000]*\n(?:[\t \u3000]*\n)+/g, "\n\n");
}
export type PaperMode = "none" | "lines" | "grid";

export function loadPaperMode(): PaperMode {
  try {
    const mode = localStorage.getItem("novelfork:paper-mode");
    if (mode === "none" || mode === "lines" || mode === "grid") return mode;
    const legacy = localStorage.getItem("novelfork:paper-lines");
    if (legacy === "0") return "none";
    if (legacy === "1") return "lines";
    return "lines";
  } catch {
    return "lines";
  }
}

export function savePaperMode(mode: PaperMode): void {
  try {
    localStorage.setItem("novelfork:paper-mode", mode);
    localStorage.setItem("novelfork:paper-lines", mode === "none" ? "0" : "1");
  } catch { /* ignore */ }
}

export interface ZeroTokenCleanResult {
  readonly text: string;
  readonly editCount: number;
  readonly manualFlags: readonly DeslopManualFlag[];
}

function paperStorageGet(key: string, fallback: number): number {
  try { const value = localStorage.getItem(key); const number = value === null ? fallback : Number(value); return Number.isFinite(number) && number >= 0 ? number : fallback; } catch { return fallback; }
}
function paperStorageSet(key: string, value: number) { try { localStorage.setItem(key, String(value)); } catch { /* 浏览器禁止持久化时仍可写作。 */ } }

function countWords(text: string, language: LengthLanguage): number {
  return countChapterLength(text, resolveLengthCountingMode(language));
}

function getChapterMarkdownParser(editor: Editor): { md: ChapterMarkdownParser; parse(content: string): string } {
  return editor.storage.markdown.parser;
}

// 跟随 ProseMirror 原生撤销/重做，保留文档模型无法逐字还原的 Markdown 源码。
class ChapterMarkdownReplaceStep extends ReplaceStep {
  constructor(
    step: ReplaceStep,
    private readonly previousMarkdown: string,
    readonly markdown: string,
  ) {
    super(step.from, step.to, step.slice, "structure" in step && step.structure === true);
  }

  invert(doc: ProseMirrorNode): ChapterMarkdownReplaceStep {
    return new ChapterMarkdownReplaceStep(super.invert(doc), this.markdown, this.previousMarkdown);
  }

  map(mapping: Mappable): ChapterMarkdownReplaceStep | null {
    const step = super.map(mapping);
    return step && new ChapterMarkdownReplaceStep(step, this.previousMarkdown, this.markdown);
  }

  merge() {
    return null;
  }
}

// Markdown-it 对段落调用 trim()，会误删全角缩进。只恢复正文段首，保持其他 Markdown 块不变。
interface MarkdownIndentState {
  src: string;
  tokens: { type: string; level: number; map: [number, number] | null; content: string }[];
}

interface MarkdownIndentParser {
  core: { ruler: { after: (name: string, newName: string, rule: (state: MarkdownIndentState) => void) => void } };
}

const indentParsers = new WeakSet<MarkdownIndentParser>();
const MarkdownParagraphIndent = Extension.create({
  name: "chineseParagraphIndent",
  addStorage() {
    return { markdown: { parse: { setup(parser: MarkdownIndentParser) {
      if (indentParsers.has(parser)) return;
      indentParsers.add(parser);
      parser.core.ruler.after("block", "novelfork_preserve_paragraph_indent", ({ src, tokens }) => {
        if (!src.includes("　")) return;
        const lines = src.split("\n");
        for (const [index, token] of tokens.entries()) {
          const parent = tokens[index - 1];
          if (token.type !== "inline" || !token.map || parent?.type !== "paragraph_open" || parent.level !== 0) continue;
          const firstLine = lines[token.map[0]] ?? "";
          const indent = firstLine.match(/^[\t ]*(　+)/u)?.[1];
          if (indent) token.content = indent + token.content;
        }
      });
    } } } };
  },
});

// ---------------------------------------------------------------------------
// ChapterEditor 组件
// ---------------------------------------------------------------------------

export interface LiveChapterStreamInfo {
  readonly chapterNumber: number;
  readonly title: string;
  readonly toolName: "Write" | "Edit";
  readonly content: string;
  readonly status: "streaming" | "completing";
}

interface ChapterEditorProps {
  content: string;
  liveChapterStream?: LiveChapterStreamInfo | null;
  readonly?: boolean;
  onContentChange?: (content: string) => void;
  onRestoreChapter?: import("../use-resource-autosave").RestoreChapter;
  draftOwnerId?: string;
  manuscriptId?: string | null;
  externalRevision?: number;
  placeholder?: string;
  /** 编辑器的 accessible name */
  ariaLabel?: string;
  /** Minimap 功能开关（默认开启） */
  showMinimap?: boolean;
  /** 报告等复用编辑器的文档不显示码字工具。 */
  showPaperBar?: boolean;
  /** 书籍 ID，用于选中浮出工具栏调用本地规则与叙述者。 */
  bookId?: string;
  /** 当前章号，写进交给叙述者的选段指令。 */
  chapterNumber?: number;
  /**
   * 语义类选段动作（续写/润色/改写/扩写/精简）的执行通道。
   * 缺省时这些按钮会明确提示「没有可用叙述者」，而不是静默无反应。
   */
  onSendToNarrator?: (message: string, request?: SelectionRequest) => Promise<void> | void;
  /** 叙述者结果卡送回的待审阅候选；正文由作者决定是否应用。 */
  selectionCandidate?: SelectionCandidate | null;
  onDismissSelectionCandidate?: () => void;
  /** 正文语言，决定长度按中文字符或英文单词统计。 */
  language?: LengthLanguage;
  /** 全书文风基准摘要（由宿主从 style/preset 的写法指南读取透传），注入划词 AI prompt。 */
  styleProfileSummary?: string;
  /** 正文里要高亮的经纬实体（规范名 + 别名），由宿主从叙事结构快照传入。 */
  mentionEntities?: readonly MentionEntity[];
  /** Ctrl / ⌘ + 点击实体提及时打开资料卡。 */
  onOpenEntity?: (name: string) => void;
}

export function ChapterEditor({
  content,
  readonly: resourceReadonly,
  liveChapterStream,
  onContentChange,
  onRestoreChapter,
  draftOwnerId,
  manuscriptId,
  externalRevision,
  placeholder,
  ariaLabel = "章节正文",
  showMinimap = false,
  showPaperBar = true,
  bookId,
  chapterNumber,
  onSendToNarrator,
  selectionCandidate,
  onDismissSelectionCandidate,
  language = "zh",
  styleProfileSummary,
  mentionEntities,
  onOpenEntity,
}: ChapterEditorProps) {
  const activeStream = liveChapterStream?.chapterNumber === chapterNumber ? liveChapterStream : null;
  const writePreview = activeStream?.toolName === "Write" ? activeStream.content : null;
  const isLiveWrite = writePreview !== null;
  const readonly = resourceReadonly || isLiveWrite;
  const streamScrollerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (writePreview === null) return;
    const viewport = streamScrollerRef.current;
    if (viewport && viewport.scrollHeight > viewport.clientHeight) {
      const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      viewport.scrollTo({ top: viewport.scrollHeight, behavior: reduceMotion ? "instant" : "smooth" });
    }
  }, [writePreview]);

  const [wordCount, setWordCount] = useState(0);
  const [paperMode, setPaperMode] = useState<PaperMode>(loadPaperMode);
  const paperLines = paperMode !== "none";
  const [mobileWidth, setMobileWidth] = useState(() => paperStorageGet("novelfork:mobile-width", 0) === 1);
  const [reading, setReading] = useState(false);
  const [liveText, setLiveText] = useState(content);
  const [searchMode, setSearchMode] = useState<"search" | "replace" | null>(null);
  const locationRequest = useContext(ChapterLocationContext);
  const [searchSeed, setSearchSeed] = useState({ seq: 0, query: "" });
  const [locateNotice, setLocateNotice] = useState<{
    readonly kind: "missing" | "ambiguous";
    readonly quote: string;
    readonly count: number;
  } | null>(null);
  const savedReturnViewportRef = useRef<{ scrollTop: number; from: number; to: number }>({
    scrollTop: 0,
    from: 1,
    to: 1,
  });
  const showMatch = useCallback((query: string, mode: "search" | "replace") => {
    setSearchSeed(prev => ({ seq: prev.seq + 1, query }));
    setSearchMode(mode);
  }, []);
  const isExternalUpdate = useRef(false);
  // 编辑前保留原始 Markdown（如分隔线写法、单换行和代码块），改动后再用文档的新序列化。
  const markdownSnapshot = useRef<{ doc: Editor["state"]["doc"]; markdown: string } | null>(null);
  const readChapterMarkdown = useCallback((ed: Editor): string => {
    const snapshot = markdownSnapshot.current;
    return snapshot?.doc === ed.state.doc ? snapshot.markdown : ed.storage.markdown.getMarkdown() as string;
  }, []);
  const languageRef = useRef(language);
  languageRef.current = language;

  // 零 Token 本地规则清理条、词频/穿帮词透镜抽屉与章节 Git 版本历史抽屉
  const [cleaning, setCleaning] = useState(false);
  const [cleanResult, setCleanResult] = useState<ZeroTokenCleanResult | null>(null);
  const [cleanNotice, setCleanNotice] = useState<string | null>(null);
  const [sendingReview, setSendingReview] = useState(false);
  const [lensOpen, setLensOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyCommits, setHistoryCommits] = useState<readonly {
    readonly sha: string;
    readonly shortSha: string;
    readonly message: string;
    readonly committedAt: string;
    readonly author: string;
  }[]>([]);
  const [historyPreview, setHistoryPreview] = useState<{ readonly sha: string; readonly content: string } | null>(null);
  const [historyRestoring, setHistoryRestoring] = useState<string | null>(null);
  const [confirmRestoreSha, setConfirmRestoreSha] = useState<string | null>(null);

  const loadChapterHistory = useCallback(async () => {
    if (!bookId || !chapterNumber) return;
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const data = await fetchJson<{
        ok?: boolean;
        isGitRepo?: boolean;
        commits?: Array<{ sha: string; shortSha: string; message: string; committedAt: string; author: string }>;
        reason?: string;
      }>(`/api/books/${encodeURIComponent(bookId)}/chapters/${chapterNumber}/history?limit=20`);
      setHistoryCommits(Array.isArray(data.commits) ? data.commits : []);
      if (data.isGitRepo === false) {
        setHistoryError("本书目录尚未初始化 Git 历史仓库，暂无历史版本。");
      }
    } catch (error) {
      setHistoryError(error instanceof Error ? error.message : "读取章节版本历史失败");
    } finally {
      setHistoryLoading(false);
    }
  }, [bookId, chapterNumber]);

  const toggleHistoryDrawer = useCallback(() => {
    setHistoryOpen((prev) => {
      const next = !prev;
      if (next) {
        setHistoryPreview(null);
        setConfirmRestoreSha(null);
        void loadChapterHistory();
      }
      return next;
    });
  }, [loadChapterHistory]);

  const previewChapterCommit = useCallback(async (sha: string) => {
    if (!bookId || !chapterNumber) return;
    setHistoryError(null);
    try {
      const data = await fetchJson<{ ok?: boolean; commitSha?: string; content?: string }>(
        `/api/books/${encodeURIComponent(bookId)}/chapters/${chapterNumber}/history?commitSha=${encodeURIComponent(sha)}`,
      );
      setHistoryPreview({ sha: data.commitSha ?? sha.slice(0, 7), content: data.content ?? "" });
    } catch (error) {
      setHistoryError(error instanceof Error ? error.message : "读取该版本内容失败");
    }
  }, [bookId, chapterNumber]);

  const editorInstanceRef = useRef<Editor | null>(null);

  const restoreChapterCommit = useCallback(async (sha: string) => {
    if (!onRestoreChapter || readonly) return;
    setHistoryRestoring(sha);
    setHistoryError(null);
    try {
      // 保存会话推进正文、指纹和文件缓存，不把已恢复的内容再当成一次输入。
      const notice = await onRestoreChapter(sha);
      if (!editorInstanceRef.current || !notice) return;
      setCleanNotice(notice);
      setHistoryPreview(null);
      setConfirmRestoreSha(null);
      void loadChapterHistory();
    } catch (error) {
      setHistoryError(error instanceof Error ? error.message : "恢复历史版本失败");
    } finally {
      setHistoryRestoring(null);
    }
  }, [onRestoreChapter, readonly, loadChapterHistory]);

  const metaLeakHits = useMemo(() => (showPaperBar ? scanMetaLeaks(liveText || content) : []), [showPaperBar, liveText, content]);
  const wordFreqItems = useMemo(
    () => (showPaperBar && lensOpen ? analyzeWordFrequency(liveText || content, { minCount: 3, limit: 12 }) : []),
    [showPaperBar, lensOpen, liveText, content],
  );
  const groupedMetaLeaks = useMemo(() => {
    const map = new Map<string, { term: string; count: number; quote: string; suggestion: string }>();
    for (const hit of metaLeakHits) {
      const existing = map.get(hit.term);
      if (existing) {
        existing.count += 1;
      } else {
        map.set(hit.term, {
          term: hit.term,
          count: 1,
          quote: hit.quote,
          suggestion: hit.explanation.suggestedAction,
        });
      }
    }
    return [...map.values()];
  }, [metaLeakHits]);

  // 本章审稿意见：拉取后在正文用波浪线标注，点击出现原地 PopConfirm 建议卡
  const [auditIssues, setAuditIssues] = useState<readonly AuditIssueLite[]>([]);
  const [dismissedAuditKeys, setDismissedAuditKeys] = useState<Set<string>>(() => new Set());
  const [activeAuditPopup, setActiveAuditPopup] = useState<{
    highlight: EditorAuditHighlight;
    top: number;
    left: number;
    sending?: boolean;
    status?: string;
  } | null>(null);
  const auditIssuesRef = useRef<readonly AuditIssueLite[]>(auditIssues);
  auditIssuesRef.current = auditIssues;
  const dismissedAuditKeysRef = useRef<Set<string>>(dismissedAuditKeys);
  dismissedAuditKeysRef.current = dismissedAuditKeys;
  const containerBoxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setActiveAuditPopup(null);
    setDismissedAuditKeys(new Set());
    setCleanResult(null);
    setCleanNotice(null);
    if (!bookId || !chapterNumber || !showPaperBar) {
      setAuditIssues([]);
      return;
    }
    let cancelled = false;
    void fetchJson<{ issues?: readonly AuditIssueLite[] }>(
      `/api/books/${encodeURIComponent(bookId)}/narrative-memory/audit-issues?chapter=${chapterNumber}`,
    )
      .then((payload) => {
        if (!cancelled) setAuditIssues(Array.isArray(payload?.issues) ? payload.issues : []);
      })
      .catch(() => {
        if (!cancelled) setAuditIssues([]);
      });
    return () => { cancelled = true; };
  }, [bookId, chapterNumber, showPaperBar]);

  // 实体提及：扩展只读 ref，名单或回调变化不需要重建编辑器
  const mentionEntitiesRef = useRef<readonly MentionEntity[]>(mentionEntities ?? []);
  mentionEntitiesRef.current = mentionEntities ?? [];
  const onOpenEntityRef = useRef(onOpenEntity);
  onOpenEntityRef.current = onOpenEntity;

  // 页边旁批：随书存进 story/annotations/（读写与旧浏览器旁批迁移见 use-chapter-annotations）；
  // 扩展只读 ref，增删改后由下方「旁批载入或变化后重算锚点装饰」的 effect 刷新装饰
  const {
    annotations,
    persistAnnotations,
    syncNotice: annotationSyncNotice,
  annotationRecovery,
  } = useChapterAnnotations(bookId, chapterNumber, draftOwnerId, manuscriptId);
  const annotationsRef = useRef<readonly ChapterAnnotation[]>(annotations);
  annotationsRef.current = annotations;

  // Task B: Minimap 需要的 ref
  const editorRef = useRef<HTMLDivElement>(null);

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        history: { depth: 100 },
      }),
      Placeholder.configure({
        placeholder: placeholder ?? "开始写作…",
      }),
      Markdown.configure({
        html: false,
        transformPastedText: true,
        transformCopiedText: true,
      }),
      MarkdownParagraphIndent,
      // TipTap 扩展实例持有可变 storage，分屏与保活标签不能共用查询。
      SearchExtension.configure({}),
      EntityMentionExtension.configure({
        getEntities: () => mentionEntitiesRef.current,
        onOpen: (name) => onOpenEntityRef.current?.(name),
      }),
      AuditIssueExtension.configure({
        getIssues: () => auditIssuesRef.current,
        getDismissedKeys: () => dismissedAuditKeysRef.current,
        onSelectIssue: (highlight, rect) => {
          const box = containerBoxRef.current?.getBoundingClientRect();
          const top = box ? Math.max(44, rect.bottom - box.top + 6) : 56;
          const left = box ? Math.max(12, Math.min(rect.left - box.left, Math.max(12, box.width - 340))) : 16;
          setActiveAuditPopup({ highlight, top, left });
        },
      }),
      AnnotationExtension.configure({
        getAnnotations: () => annotationsRef.current,
      }),
    ],
    content: content || "",
    editable: !readonly && !reading,
    onCreate: ({ editor: ed }) => {
      // StrictMode 丢弃的编辑器也会延迟触发 create，不能覆盖当前稿纸的原始 Markdown 快照。
      if (editorInstanceRef.current !== ed) return;
      const markdown = readChapterMarkdown(ed);
      ensureTrailingParagraph(ed, isExternalUpdate);
      markdownSnapshot.current = { doc: ed.state.doc, markdown };
    },
    editorProps: {
      attributes: {
        "aria-label": ariaLabel,
      },
      handleKeyDown(view, event) {
        if (!view.editable || event.isComposing || event.keyCode === 229 || event.key !== "Tab" ||
            event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return false;
        event.preventDefault();
        view.dispatch(view.state.tr.insertText(CHINESE_PARAGRAPH_INDENT).scrollIntoView());
        return true;
      },
    },
    onSelectionUpdate: ({ editor: ed }) => {
      if (ed.isDestroyed || ed.view.dom.closest('[inert], [aria-hidden="true"]')) return;
      savedReturnViewportRef.current = {
        scrollTop: editorRef.current?.scrollTop ?? savedReturnViewportRef.current.scrollTop,
        from: ed.state.selection.from,
        to: ed.state.selection.to,
      };
    },
    onUpdate: ({ editor: ed, transaction }) => {
      if (!ed.isDestroyed && !ed.view.dom.closest('[inert], [aria-hidden="true"]')) {
        savedReturnViewportRef.current = {
          scrollTop: editorRef.current?.scrollTop ?? savedReturnViewportRef.current.scrollTop,
          from: ed.state.selection.from,
          to: ed.state.selection.to,
        };
      }
      if (isExternalUpdate.current || isLiveWrite) return;

      // 整章操作及其撤销沿用原始 Markdown，其余输入照常序列化。
      const replacement = transaction.steps.find((step) => step instanceof ChapterMarkdownReplaceStep);
      const markdown = replacement instanceof ChapterMarkdownReplaceStep ? replacement.markdown : readChapterMarkdown(ed);
      markdownSnapshot.current = { doc: ed.state.doc, markdown };
      const length = countWords(markdown, languageRef.current);
      setWordCount(length);
      setLiveText(ed.getText());
      onContentChange?.(markdown);
    },
  });
  if (editor && editorInstanceRef.current !== editor) {
    markdownSnapshot.current = { doc: editor.state.doc, markdown: content };
  }
  editorInstanceRef.current = editor;

  // 名单或审稿意见变化时重算高亮
  const mentionSignature = (mentionEntities ?? []).map((entity) => `${entity.name}:${(entity.aliases ?? []).join("/")}`).join("|");
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    editor.view.dispatch(editor.state.tr.setMeta(ENTITY_MENTION_REFRESH, true));
  }, [editor, mentionSignature]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    editor.view.dispatch(editor.state.tr.setMeta(AUDIT_ISSUE_REFRESH, true));
  }, [editor, auditIssues, dismissedAuditKeys]);

  // 旁批载入或变化后重算锚点装饰
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    editor.view.dispatch(editor.state.tr.setMeta(ANNOTATION_REFRESH, true));
  }, [editor, annotations]);

  // Sync editable state
  useEffect(() => {
    if (editor) {
      // 切换编辑权限不是正文输入，不能触发 onUpdate 把 Markdown 规范化结果自动写回。
      editor.setEditable(!readonly && !reading, false);
    }
  }, [editor, readonly, reading]);

  // 外部换版不能用长度差判断：同长度改字也必须与新指纹同步。
  const appliedRevision = useRef(externalRevision);
  useEffect(() => {
    if (!editor) return;
    const forceSync = appliedRevision.current !== externalRevision;
    appliedRevision.current = externalRevision;
    const currentMd = readChapterMarkdown(editor);
    if (content !== currentMd) {
      // If user is editing, do not swallow composition/letters unless it's a huge external change (e.g. Git load)
      if (!forceSync && editor.isFocused && Math.abs((content || "").length - currentMd.length) < 50) {
        return;
      }
      isExternalUpdate.current = true;
      editor.commands.setContent(content || "");
      isExternalUpdate.current = false;
      ensureTrailingParagraph(editor, isExternalUpdate);
      markdownSnapshot.current = { doc: editor.state.doc, markdown: content };
      setWordCount(countWords(content, language));
      setLiveText(editor.getText());
    }
  }, [editor, content, language, externalRevision, readChapterMarkdown]);

  // Initial word count and language changes both use the original Markdown source.
  useEffect(() => {
    if (editor) {
      setWordCount(countWords(content, language));
      setLiveText(editor.getText());
    }
  }, [editor, content, language]);

  // Ctrl+F / Ctrl+H keyboard shortcuts
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      const isMod = e.ctrlKey || e.metaKey;
      if (!isMod) return;

      // Skip if event originates from inside the search bar (let SearchBar handle its own keys)
      const target = e.target as HTMLElement;
      if (target.closest(".ide-search-bar")) return;

      if (e.key === "f") {
        e.preventDefault();
        e.stopPropagation();
        setSearchMode("search");
      } else if (e.key === "h") {
        e.preventDefault();
        e.stopPropagation();
        setSearchMode("replace");
      }
    },
    [],
  );

  const handleCloseSearch = useCallback(() => {
    setSearchMode(null);
    setSearchSeed(prev => ({ ...prev, query: "" }));
  }, []);

  const locateQuoteWithPrecision = useCallback((rawQuote: string) => {
    if (!editor || editor.isDestroyed) return;
    const trimmed = rawQuote.trim();
    if (!trimmed) return;
    const matches = findMatches(editor.state.doc, trimmed);
    if (matches.length === 1) {
      setLocateNotice(null);
      showMatch(trimmed, "search");
      return;
    }
    if (matches.length === 0) {
      // 若原句跨越行内样式（粗体/斜体），按段落纯文本再验一次唯一性
      const blockHit = locateCandidateRange(editor.state.doc, trimmed);
      if (typeof blockHit === "object") {
        setLocateNotice(null);
        editor.chain().clearSearch().setTextSelection(blockHit).scrollIntoView().run();
        setSearchMode(null);
        return;
      }
      if (blockHit === "multiple") {
        editor.chain().clearSearch().run();
        setSearchMode(null);
        setLocateNotice({ kind: "ambiguous", quote: trimmed, count: 2 });
        return;
      }
      editor.chain().clearSearch().run();
      setSearchMode(null);
      setLocateNotice({ kind: "missing", quote: trimmed, count: 0 });
      return;
    }
    // 多处命中时不乱选第一处，显式提示歧义并允许作者按需打开搜索逐处核对
    editor.chain().clearSearch().run();
    setSearchMode(null);
    setLocateNotice({ kind: "ambiguous", quote: trimmed, count: matches.length });
  }, [editor, showMatch]);

  useEffect(() => {
    setLocateNotice(null);
  }, [bookId, chapterNumber]);

  useEffect(() => {
    const scroller = editorRef.current;
    if (!scroller) return;
    const onScroll = () => {
      if (scroller.closest('[inert], [aria-hidden="true"]')) return;
      savedReturnViewportRef.current = {
        ...savedReturnViewportRef.current,
        scrollTop: scroller.scrollTop,
      };
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => scroller.removeEventListener("scroll", onScroll);
  }, [editor]);

  useEffect(() => {
    if (!editor) return;
    const onReturnToManuscript = () => {
      if (
        editor.isDestroyed
        || editor.view.dom.closest('[inert], [aria-hidden="true"], [data-draft-pane="split"]')
      ) {
        return;
      }
      const saved = savedReturnViewportRef.current;
      const maxPos = Math.max(1, editor.state.doc.content.size - 1);
      const from = Math.min(Math.max(1, saved.from), maxPos);
      const to = Math.min(Math.max(from, saved.to), maxPos);
      if (editor.state.selection.from !== from || editor.state.selection.to !== to) {
        editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)));
      }
      if (typeof Range !== "undefined" && typeof Range.prototype.getClientRects === "function") {
        (editor.view.dom as HTMLElement).focus?.({ preventScroll: true });
      }
      if (editorRef.current) {
        editorRef.current.scrollTop = saved.scrollTop;
        const targetTop = saved.scrollTop;
        requestAnimationFrame(() => {
          if (editorRef.current) editorRef.current.scrollTop = targetTop;
        });
      }
    };
    window.addEventListener(RETURN_TO_MANUSCRIPT_EVENT, onReturnToManuscript);
    return () => window.removeEventListener(RETURN_TO_MANUSCRIPT_EVENT, onReturnToManuscript);
  }, [editor]);

  useEffect(() => {
    if (!editor || editor.isDestroyed || !locationRequest) return;
    if (locationRequest.bookId !== bookId || locationRequest.chapterNumber !== chapterNumber) return;
    locateQuoteWithPrecision(locationRequest.quote);
    locationRequest.consumed();
  }, [editor, locationRequest, bookId, chapterNumber, locateQuoteWithPrecision]);
  useEffect(() => {
    if (!editor) return;
    const onLocate = (event: Event) => {
      const quote = (event as CustomEvent<{ quote?: string }>).detail?.quote?.trim();
      if (!quote || editor.isDestroyed || editor.view.dom.closest('[inert], [aria-hidden="true"], [data-draft-pane="split"]') || !editor.view.dom.getClientRects().length) return;
      locateQuoteWithPrecision(quote);
    };
    window.addEventListener(LOCATE_IN_EDITOR_EVENT, onLocate);
    return () => window.removeEventListener(LOCATE_IN_EDITOR_EVENT, onLocate);
  }, [editor, locateQuoteWithPrecision]);

  if (!editor) return null;

  const applyChapterMarkdown = (markdown: string) => {
    const { state, view } = editor;
    const current = readChapterMarkdown(editor);
    if (markdown === current) return;
    const parsed = createDocument(getChapterMarkdownParser(editor).parse(markdown), state.schema);
    const step = new ReplaceStep(0, state.doc.content.size, new Slice(parsed.content, 0, 0));
    // 两侧隔开历史分组，排版只撤自身，不会把前后的作者输入合进同一步。
    view.dispatch(closeHistory(state.tr).step(new ChapterMarkdownReplaceStep(step, current, markdown)));
    view.dispatch(closeHistory(view.state.tr));
  };

  const formatChapter = () => {
    if (!editor.isEditable) return;
    const current = readChapterMarkdown(editor);
    applyChapterMarkdown(formatChineseNovelProse(current, getChapterMarkdownParser(editor).md));
  };

  const sendReview = async (mode: ChapterReviewMode) => {
    if (!onSendToNarrator || !chapterNumber || isLiveWrite || sendingReview) return;
    const current = readChapterMarkdown(editor);
    if (!current.trim()) return;
    setSendingReview(true);
    setCleanNotice(null);
    try {
      const message = mode === "narrative"
        ? buildNarrativeRiskAuditMessage({ chapterNumber, content: current })
        : mode === "adversarial"
          ? `请按当前作品创作工作流装配的审查工序，对第 ${chapterNumber} 章正文进行多视角对抗式审查，只输出问题清单，不修改正文。\n\n${current}`
          : [
              `请对照第 ${chapterNumber} 章当前正文，最多给出 3 条带原文原句引用的可选改进建议。`,
              "不打分、不套八股模板；日常或过渡章不要强塞章末悬念或反转。如果已经很顺畅，就直说无需硬改。只给建议，不修改正文。",
              "【当前正文】",
              current,
            ].join("\n");
      await onSendToNarrator(message);
    } catch (error) {
      setCleanNotice(error instanceof Error ? error.message : "未能将审稿请求发给叙述者，请重试。");
    } finally {
      setSendingReview(false);
    }
  };

  const sendBatchAnnotationRevision = (items: readonly ChapterAnnotation[]) => {
    if (!onSendToNarrator || !chapterNumber) return;
    const message = buildBatchAnnotationNarratorMessage(chapterNumber, items);
    const sourceText = readChapterMarkdown(editor);
    // 现有候选工具限制原文最多 10,000 字符。超长章节仍可在对话里给改稿候选。
    if (!sourceText.trim() || sourceText.length > 10_000) {
      return onSendToNarrator(`${message}\n当前稿纸无法承载整章候选；请核对该章原文，在对话中逐处给出改前和改后，不直接写入。`);
    }
    const request = {
      requestId: `${ANNOTATION_REQUEST_PREFIX}${crypto.randomUUID()}`,
      chapterNumber,
      from: 1,
      to: editor.state.doc.content.size - 1,
      sourceText,
      action: "rewrite",
    } as const;
    return onSendToNarrator([
      message,
      `请以以下字段中的 sourceText 为当前全文快照，生成完整修订稿作为 candidateText，并原样带回其他字段调用 ${toWireToolName("chapter.propose_selection")}。等待作者在稿纸上选择采纳，不要直接修改章节。`,
      JSON.stringify(request),
    ].join("\n"));
  };
  const runZeroTokenClean = async () => {
    if (!editor || cleaning || readonly || reading) return;
    const rawMarkdown = editor.storage.markdown.getMarkdown() as string;
    if (!rawMarkdown.trim()) {
      setCleanNotice("正文为空，无需清理。");
      return;
    }
    setCleaning(true);
    setCleanNotice(null);
    try {
      const result = await callDeslop(rawMarkdown);
      const cleaned = typeof result?.text === "string" ? result.text : rawMarkdown;
      const editCount = Array.isArray(result?.edits) ? result.edits.length : 0;
      const manualFlags = Array.isArray(result?.manualFlags) ? result.manualFlags : [];
      if (cleaned === rawMarkdown && manualFlags.length === 0) {
        setCleanResult(null);
        setCleanNotice("没有发现固定规则能处理的 AI 腔或冗余痕迹。");
      } else {
        setCleanResult({ text: cleaned, editCount, manualFlags });
      }
    } catch (error) {
      setCleanNotice(error instanceof Error ? error.message : "规则清理调用失败。");
    } finally {
      setCleaning(false);
    }
  };

  const applyZeroTokenClean = () => {
    if (!editor || !cleanResult) return;
    applyChapterMarkdown(cleanResult.text);
    setCleanNotice(`已按固定规则替换 ${cleanResult.editCount} 处（可 Ctrl+Z 撤销）。`);
    setCleanResult(null);
  };

  const dismissAuditHighlight = (key: string) => {
    setDismissedAuditKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    setActiveAuditPopup(null);
  };

  const locateMention = (entity: MentionEntity) => {
    const index = buildMentionIndex(mentionEntities ?? []);
    let selection: { from: number; to: number } | undefined;
    editor.state.doc.descendants((node, pos) => {
      if (selection) return false;
      if (!node.isText) return true;
      const hit = findMentionsInText(node.textContent, index).find(match => match.entity === entity);
      if (hit) selection = { from: pos + hit.start, to: pos + hit.end };
      return false;
    });
    if (selection) editor.chain().focus().setTextSelection(selection).scrollIntoView().run();
  };
  return (
    <div
      ref={containerBoxRef}
      className="chapter-editor relative flex flex-col h-full min-h-0"
      data-paper-lines={paperLines && showPaperBar ? "true" : "false"}
      data-paper-mode={showPaperBar ? paperMode : "none"}
      data-mobile-width={mobileWidth && showPaperBar ? "true" : "false"}
      data-reading={reading}
      onKeyDown={handleKeyDown}
    >
      <style>{`.chapter-editor .chapter-editor-wrapper { background-color: var(--nf-paper, var(--card)); padding: 8px 24px 32px; }
.chapter-editor .chapter-editor__content { max-width: 680px; margin: 0 auto; min-height: calc(100% - 8px); border-radius: 0; border: 0; background-color: transparent; box-shadow: none; padding: 20px 20px 48px; transition: max-width 0.18s ease, background-color 0.2s ease; }
.chapter-editor .chapter-editor__content .tiptap { outline: none; min-height: 460px; font-family: var(--font-prose, serif); font-size: var(--prose-size, 16px); line-height: var(--prose-line-height, 2); }
.chapter-editor .chapter-editor__content .tiptap p { line-height: inherit; margin-block: 0; }
/* 让每个文本块从自己的行框起算，标题、段间距和窄屏内边距不会让下一段错行。 */
.chapter-editor[data-paper-lines="true"] .tiptap :is(p,h1,h2,h3,h4,h5,h6) {
  --paper-rule: linear-gradient(to bottom, transparent calc(100% - 1px), color-mix(in srgb, var(--nf-grid, var(--border)) 55%, transparent) 0);
  background-image: var(--paper-rule);
  background-origin: content-box;
  background-clip: content-box;
  background-size: 100% 1lh;
}
.chapter-editor[data-paper-mode="grid"] .tiptap :is(p,h1,h2,h3,h4,h5,h6) {
  background-image: linear-gradient(to right, color-mix(in srgb, var(--nf-grid, var(--border)) 45%, transparent) 1px, transparent 1px), var(--paper-rule);
  background-size: 1.5em 1lh, 100% 1lh;
}
.chapter-editor[data-mobile-width="true"] .chapter-editor__content { max-width: 380px; padding-inline: 18px; border-radius: 14px; border: 1px solid var(--nf-hairline, var(--border)); background-color: var(--card); box-shadow: var(--shadow-sm); }
.chapter-editor[data-reading="true"] .tiptap { caret-color: transparent; }
.chapter-editor { container: manuscript / inline-size; }
@container manuscript (max-width: 560px) {
  .chapter-editor .chapter-editor-wrapper { padding: 0; }
  .chapter-editor .chapter-editor__content { border: 0; border-radius: 0; box-shadow: none; padding: 0; }
  .chapter-editor .chapter-editor__content .tiptap { padding: 1rem clamp(12px, 4cqi, 20px) 30vh; }
}
@media (prefers-reduced-motion: reduce) {
  .chapter-editor .chapter-editor__content { transition: none; }
}`}</style>
      {activeStream ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-border bg-primary/10 px-4 py-2 text-xs text-primary">
          <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-current motion-safe:animate-pulse" />
          <span role="status">
            {isLiveWrite
              ? activeStream.status === "completing"
                ? `正在同步第 ${chapterNumber} 章，稍后恢复编辑…`
                : `叙述者正在流式执笔第 ${chapterNumber} 章`
              : `叙述者正在局部精修第 ${chapterNumber} 章，完成后自动刷新…`}
          </span>
          {writePreview !== null ? (
            <span className="tabular-nums">· {countWords(writePreview, language)} {language === "en" ? "words" : "字"}</span>
          ) : null}
        </div>
      ) : null}
      {annotationRecovery && (
        <details className="shrink-0 bg-warning/10 px-3 py-2 text-xs">
          <summary className="cursor-pointer">旁批未写入当前稿，展开复制留存</summary>
          <textarea aria-label="未写入的旁批" readOnly value={annotationRecovery.text} onFocus={event => event.currentTarget.select()} className="min-h-16 w-full bg-background p-2" />
          <button type="button" className="min-h-8 rounded px-2 hover:bg-muted" onClick={annotationRecovery.discard}>已留存，清除这份备份</button>
        </details>
      )}
      {showPaperBar && (
        <ChapterEditorPaperBar
          canEdit={!readonly && !reading}
          reading={reading}
          cleaning={cleaning}
          lensOpen={lensOpen}
          historyOpen={historyOpen}
          paperMode={paperMode}
          mobileWidth={mobileWidth}
          leakCount={metaLeakHits.length}
          auditCount={auditIssues.length}
          onFormat={formatChapter}
          onInsertRule={() => editor.chain().focus().setHorizontalRule().run()}
          onFind={() => setSearchMode("replace")}
          onToggleReading={() => setReading(!reading)}
          onClean={runZeroTokenClean}
          onReview={onSendToNarrator && chapterNumber && liveText.trim() && !isLiveWrite && !sendingReview ? sendReview : undefined}
          onToggleLens={() => setLensOpen((prev) => !prev)}
          onToggleHistory={bookId && chapterNumber ? toggleHistoryDrawer : undefined}
          onPaperModeChange={(mode) => {
            setPaperMode(mode);
            savePaperMode(mode);
          }}
          onMobileWidthChange={(next) => {
            setMobileWidth(next);
            paperStorageSet("novelfork:mobile-width", next ? 1 : 0);
          }}
        />
      )}
      {showPaperBar && historyOpen && bookId && chapterNumber ? (
        <div
          className="space-y-2 border-b border-border bg-card/85 px-3 py-2 text-xs"
          data-testid="chapter-history-drawer"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-foreground">第 {chapterNumber} 章版本历史（恢复会生成新版本，原版本不丢失）</span>
            <div className="flex items-center gap-1.5">
              <button type="button" className="rounded px-2 py-0.5 text-2xs text-muted-foreground hover:bg-muted" onClick={() => void loadChapterHistory()} disabled={historyLoading}>
                刷新
              </button>
              <button type="button" className="rounded px-2 py-0.5 text-2xs text-muted-foreground hover:bg-muted" onClick={() => setHistoryOpen(false)}>
                收起
              </button>
            </div>
          </div>
          {historyError ? <p className="text-2xs text-destructive">{historyError}</p> : null}
          {historyLoading ? (
            <div className="flex items-center gap-1.5 text-2xs text-muted-foreground">
              <Loader2 className="size-3 animate-spin" />
              <span>正在读取版本历史…</span>
            </div>
          ) : historyCommits.length === 0 ? (
            <p className="text-2xs text-muted-foreground">本章尚无历史提交，入库或修订后会自动留痕。</p>
          ) : (
            <div className="max-h-48 space-y-1 overflow-y-auto">
              {historyCommits.map((commit, index) => (
                <div key={commit.sha} className="flex items-center justify-between gap-2 rounded border border-border/70 bg-background/70 px-2 py-1 text-2xs">
                  <div className="min-w-0 flex-1">
                    <span className="font-mono text-muted-foreground">{commit.shortSha}</span>
                    {index === 0 ? <span className="ml-1 rounded bg-primary/10 px-1 py-0 text-primary">最新</span> : null}
                    <span className="ml-1.5 text-foreground">{commit.message}</span>
                    <span className="ml-2 text-muted-foreground">
                      {(() => {
                        const parsed = new Date(commit.committedAt);
                        if (Number.isNaN(parsed.getTime())) return commit.committedAt.slice(0, 16).replace("T", " ");
                        const pad = (n: number) => String(n).padStart(2, "0");
                        return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
                      })()}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      className="rounded border border-border px-1.5 py-0.5 hover:bg-muted"
                      onClick={() => void previewChapterCommit(commit.sha)}
                    >
                      预览
                    </button>
                    {index > 0 ? (
                      confirmRestoreSha === commit.sha ? (
                        <span className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            disabled={readonly || !onRestoreChapter || historyRestoring !== null}
                            data-testid={`chapter-history-restore-confirm-${commit.shortSha}`}
                            className="inline-flex items-center gap-0.5 rounded bg-destructive px-1.5 py-0.5 text-destructive-foreground hover:bg-destructive/90 disabled:opacity-50"
                            onClick={() => void restoreChapterCommit(commit.sha)}
                          >
                            <RotateCcw className="size-2.5" />
                            <span>
                              {historyRestoring === commit.sha
                                ? "恢复中…"
                                : "确认恢复"}
                            </span>
                          </button>
                          <button
                            type="button"
                            className="rounded border border-border px-1.5 py-0.5 hover:bg-muted"
                            onClick={() => setConfirmRestoreSha(null)}
                          >
                            取消
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          disabled={readonly || !onRestoreChapter || historyRestoring !== null}
                          data-testid={`chapter-history-restore-${commit.shortSha}`}
                          className="inline-flex items-center gap-0.5 rounded bg-primary px-1.5 py-0.5 text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                          onClick={() => setConfirmRestoreSha(commit.sha)}
                        >
                          <RotateCcw className="size-2.5" />
                          <span>恢复此版</span>
                        </button>
                      )
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          )}
          {historyPreview ? (
            <div className="space-y-1 rounded border border-border bg-background p-2">
              <div className="flex items-center justify-between text-2xs text-muted-foreground">
                <span>历史版本预览 · {historyPreview.sha}（{historyPreview.content.replace(/\s+/gu, "").length} 字）</span>
                <button type="button" className="hover:text-foreground" onClick={() => setHistoryPreview(null)}>关闭预览</button>
              </div>
              <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words font-sans text-xs text-foreground/90">{historyPreview.content.slice(0, 2000)}{historyPreview.content.length > 2000 ? "\n……（仅预览前 2000 字）" : ""}</pre>
            </div>
          ) : null}
        </div>
      ) : null}
      {showPaperBar && cleanResult ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card/70 px-3 py-1.5 text-xs" data-testid="zero-token-clean-bar">
          <div className="min-w-0 flex-1">
            <span className="font-medium text-foreground">快速清理预览（不调用 AI）</span>
            <span className="ml-2 text-muted-foreground">
              可规则替换 {cleanResult.editCount} 处
              {cleanResult.manualFlags.length > 0 ? ` · 另有 ${cleanResult.manualFlags.length} 处需语义判断` : ""}
            </span>
            {cleanResult.manualFlags.length > 0 && (
              <details className="mt-1">
                <summary className="cursor-pointer">查看片段，选中原文后可用「人味化」处理</summary>
                <ul className="max-h-24 overflow-y-auto">
                  {cleanResult.manualFlags.map((flag, index) => (
                    <li key={index}>「{flag.excerpt}」{flag.reason}</li>
                  ))}
                </ul>
              </details>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {cleanResult.editCount > 0 ? (
              <button type="button" className="rounded bg-primary px-2 py-0.5 text-primary-foreground hover:bg-primary/90" onClick={applyZeroTokenClean}>
                应用 {cleanResult.editCount} 处清理
              </button>
            ) : null}
            <button type="button" className="rounded px-2 py-0.5 text-muted-foreground hover:bg-muted" onClick={() => setCleanResult(null)}>
              收起
            </button>
          </div>
        </div>
      ) : null}
      {showPaperBar && cleanNotice ? (
        <div className="flex items-center justify-between border-b border-border/60 bg-muted/30 px-3 py-1 text-2xs text-muted-foreground">
          <span>{cleanNotice}</span>
          <button type="button" className="hover:text-foreground" onClick={() => setCleanNotice(null)}>关闭</button>
        </div>
      ) : null}
      {locateNotice ? (
        <div
          role="status"
          data-testid="chapter-locate-notice"
          data-locate-kind={locateNotice.kind}
          className="flex flex-wrap items-center justify-between gap-2 border-b border-warning/35 bg-warning/10 px-3 py-1.5 text-xs text-foreground"
        >
          <span className="min-w-0 flex-1">
            {locateNotice.kind === "missing"
              ? `原句可能已修改或不在本章，未能精确定位：「${locateNotice.quote.slice(0, 36)}${locateNotice.quote.length > 36 ? "…" : ""}」`
              : `原句在本章出现 ${locateNotice.count} 处，存在歧义，未自动跳到第一处：「${locateNotice.quote.slice(0, 36)}${locateNotice.quote.length > 36 ? "…" : ""}」`}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            {locateNotice.kind === "ambiguous" ? (
              <button
                type="button"
                data-testid="chapter-locate-open-search"
                className="min-h-8 rounded-md border border-border bg-card px-2.5 text-2xs font-medium text-foreground hover:bg-muted"
                onClick={() => {
                  const q = locateNotice.quote;
                  setLocateNotice(null);
                  showMatch(q, "search");
                }}
              >
                逐处搜索（{locateNotice.count} 处）
              </button>
            ) : null}
            <button
              type="button"
              data-testid="chapter-locate-dismiss"
              className="min-h-8 rounded-md px-2 text-2xs text-muted-foreground hover:bg-muted hover:text-foreground"
              onClick={() => setLocateNotice(null)}
            >
              知道了
            </button>
          </div>
        </div>
      ) : null}
      {showPaperBar && lensOpen ? (
        <div
          className="space-y-1.5 border-b border-border bg-card/75 px-3 py-2 text-2xs"
          data-testid="chapter-prose-lens-bar"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-foreground">
              词频与穿帮词透镜（点击胶囊可在正文中高亮定位并打开替换栏）
            </span>
            <button
              type="button"
              className="rounded px-1.5 py-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
              onClick={() => setLensOpen(false)}
            >
              收起
            </button>
          </div>
          {groupedMetaLeaks.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-medium text-destructive">工程穿帮词告警：</span>
              {groupedMetaLeaks.map((item) => (
                <button
                  key={`leak-${item.term}`}
                  type="button"
                  title={item.suggestion}
                  onClick={() => showMatch(item.term, "replace")}
                  className="inline-flex items-center gap-1 rounded-full border border-destructive/40 bg-destructive/10 px-2 py-0.5 font-medium text-destructive hover:bg-destructive/15"
                >
                  <span>{item.term}</span>
                  <span>×{item.count}</span>
                </button>
              ))}
            </div>
          ) : (
            <div className="text-muted-foreground">未发现写作工程元信息穿帮词。</div>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-medium text-muted-foreground">本章高频词 Top 12：</span>
            {wordFreqItems.length > 0 ? (
              wordFreqItems.map((item) => (
                <button
                  key={`freq-${item.term}`}
                  type="button"
                  title={item.category === "fatigue" ? `网文高频疲劳套话 · 示例：${item.sampleQuote}` : `本章高频实词 · 示例：${item.sampleQuote}`}
                  onClick={() => showMatch(item.term, "replace")}
                  className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 transition-colors ${
                    item.category === "fatigue"
                      ? "border-warning/45 bg-warning/10 font-medium text-warning hover:bg-warning/15"
                      : "border-border bg-background/80 text-foreground hover:bg-muted"
                  }`}
                >
                  <span>{item.term}</span>
                  <span className="text-muted-foreground">×{item.count}</span>
                </button>
              ))
            ) : (
              <span className="text-muted-foreground">暂无出现 ≥3 次的重复疲劳词或实词。</span>
            )}
          </div>
        </div>
      ) : null}
      {/* AI BubbleMenu — 选中文本后出现。
          BubbleMenuView 构造时会调用 element.remove() 把自身 DOM 移出原父容器交给 tippy 托管，
          必须用独立的稳定 div 包裹且保持挂载，通过 shouldShow 控制显隐，避免：
          1) 前方条件条（零 Token 清理条 / 词频透镜）插入时 React 以被移走的节点做 insertBefore 锚点；
          2) 切换阅读/只读模式卸载 BubbleMenu 时触发 removeChild NotFoundError。 */}
      <div hidden aria-hidden="true">
        <AIBubbleMenu
          editor={editor}
          bookId={bookId}
          chapterNumber={chapterNumber}
          disabled={!bookId || readonly || reading}
          onSendToNarrator={onSendToNarrator}
          styleProfileSummary={styleProfileSummary}
        />
      </div>

      {/* 叙述者送回的选区改写候选：作者在正文里对照后决定应用或放弃 */}
      {!readonly && !reading && selectionCandidate && (!bookId || selectionCandidate.bookId === bookId) ? (
        <SelectionCandidatePanel
          key={selectionCandidate.id}
          editor={editor}
          candidate={selectionCandidate}
          chapterNumber={chapterNumber}
          getChapterMarkdown={() => readChapterMarkdown(editor)}
          onApplyChapter={applyChapterMarkdown}
          onDismiss={onDismissSelectionCandidate}
        />
      ) : null}

      {/* Editor content with minimap */}
      <div
        className="flex-1 flex min-h-0"
        onClick={(event) => {
          const target = event.target instanceof HTMLElement
            ? event.target.closest<HTMLElement>(".nf-audit-underline")
            : null;
          const key = target?.dataset.auditKey;
          if (!target || !key || !editor) return;
          const match = matchAuditIssuesInDoc(editor.state.doc, auditIssuesRef.current)
            .find((item) => item.key === key);
          if (!match) return;
          const rect = target.getBoundingClientRect();
          const box = containerBoxRef.current?.getBoundingClientRect();
          const top = box ? Math.max(44, rect.bottom - box.top + 6) : 56;
          const left = box ? Math.max(12, Math.min(rect.left - box.left, Math.max(12, box.width - 340))) : 16;
          setActiveAuditPopup({ highlight: match, top, left });
        }}
      >
        {/* 流式稿只占据稿纸视图，不写入 TipTap 文档、撤销历史或作者草稿。 */}
        <div ref={editorRef} hidden={isLiveWrite} className="chapter-editor-wrapper flex-1 min-h-0 overflow-y-auto">
          <EditorContent editor={editor} className="chapter-editor__content" />
        </div>
        {writePreview !== null ? (
          <div ref={streamScrollerRef} className="chapter-editor-wrapper min-w-0 flex-1 overflow-y-auto">
            <div className="chapter-editor__content">
              <div role="textbox" aria-label={ariaLabel} aria-multiline="true" aria-readonly="true" tabIndex={0} className="tiptap whitespace-pre-wrap break-words focus-visible:ring-1 focus-visible:ring-ring">{writePreview}</div>
            </div>
          </div>
        ) : null}

        {/* Task B: Minimap */}
        {!isLiveWrite && showMinimap && editor && (
          <EditorMinimap editor={editor} scrollContainerRef={editorRef} />
        )}

        {/* 页边细线旁批：宽屏出页边轨，窄屏折为行间徽标 + 悬浮圆片 */}
        {!isLiveWrite && showPaperBar ? (
          <ChapterAnnotationMargin
            key={`${bookId}:${chapterNumber}`}
            editor={editor}
            {...(typeof chapterNumber === "number" ? { chapterNumber } : {})}
            annotations={annotations}
            onPersistAnnotations={persistAnnotations}
            syncNotice={annotationSyncNotice}
            scrollerRef={editorRef}
            {...(onSendToNarrator ? { onSendToNarrator, onApplyAnnotations: sendBatchAnnotationRevision } : {})}
          />
        ) : null}
      </div>

      {/* Floating search bar */}
      {!isLiveWrite && searchMode && (
        <SearchBar key={searchSeed.seq} initialQuery={searchSeed.query} editor={editor} mode={searchMode} onClose={handleCloseSearch} />
      )}

      {/* 原地 PopConfirm 审稿建议气泡：点击正文波浪线时在旁边弹出，不切走焦点 */}
      {activeAuditPopup ? (
        <div
          role="dialog"
          aria-label="审稿建议气泡"
          data-testid="audit-issue-popconfirm"
          className="absolute z-40 w-80 rounded-lg border border-border bg-popover p-3 text-xs text-popover-foreground shadow-lg"
          style={{ top: `${activeAuditPopup.top}px`, left: `${activeAuditPopup.left}px` }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <span className="rounded bg-warning/15 px-1.5 py-0.5 text-2xs font-medium text-warning">
                {activeAuditPopup.highlight.issue.category ?? "审稿意见"}
              </span>
              <span className="text-2xs text-muted-foreground">
                {activeAuditPopup.highlight.severity}
              </span>
            </div>
            <button
              type="button"
              className="text-2xs text-muted-foreground hover:text-foreground"
              onClick={() => setActiveAuditPopup(null)}
            >
              关闭
            </button>
          </div>
          <p className="mt-1.5 leading-5 text-foreground">{activeAuditPopup.highlight.issue.description}</p>
          <p className="mt-1 truncate rounded bg-muted/60 px-2 py-1 text-2xs text-muted-foreground">
            定位片段：{activeAuditPopup.highlight.quote}
          </p>
          {activeAuditPopup.status ? <p role="status" className="mt-1 text-2xs text-primary">{activeAuditPopup.status}</p> : null}
          <div className="mt-2 flex flex-wrap justify-end gap-1.5">
            <button
              type="button"
              className="rounded border border-border px-2 py-1 text-2xs hover:bg-muted"
              onClick={() => dismissAuditHighlight(activeAuditPopup.highlight.key)}
            >
              忽略此条
            </button>
            <button
              type="button"
              className="rounded border border-border px-2 py-1 text-2xs hover:bg-muted"
              onClick={() => {
                editor
                  .chain()
                  .focus()
                  .setTextSelection({
                    from: activeAuditPopup.highlight.from,
                    to: activeAuditPopup.highlight.to,
                  })
                  .scrollIntoView()
                  .run();
                setActiveAuditPopup(null);
              }}
            >
              选中原文
            </button>
            {onSendToNarrator && bookId && chapterNumber && !readonly ? (
              <button
                type="button"
                disabled={activeAuditPopup.sending || !isAutoFixableIssue(
                  activeAuditPopup.highlight.issue,
                  locateAuditIssueQuote(editor.getText(), activeAuditPopup.highlight.issue),
                )}
                className="min-h-8 rounded bg-primary px-2 py-1 text-2xs text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
                onClick={async () => {
                  const { highlight } = activeAuditPopup;
                  const { issue, from, to, quote } = highlight;
                  // 结果只回到发起请求的气泡，不能覆盖随后打开的另一条审稿意见。
                  const updateStatus = (status: string, sending = false) => {
                    setActiveAuditPopup((popup) => popup?.highlight === highlight ? { ...popup, status, sending } : popup);
                  };
                  updateStatus("正在生成修订请求…", true);
                  try {
                    const constraints = await fetchCustomConstraints(bookId);
                    if (editor.isDestroyed) return;
                    if (to > editor.state.doc.content.size || editor.state.doc.textBetween(from, to, " ") !== quote) {
                      updateStatus("原文已变化，请重新点击正文波浪线。");
                      return;
                    }
                    const request: SelectionRequest = {
                      requestId: crypto.randomUUID(), bookId, chapterNumber, from, to, sourceText: quote, action: "rewrite",
                    };
                    const message = buildSelectionInstruction(request, [], styleProfileSummary, constraints, buildAuditFixTask(issue));
                    await onSendToNarrator(message, request);
                    updateStatus("已发送给叙述者，候选返回后可在稿纸上确认。");
                  } catch (error) {
                    updateStatus(error instanceof Error ? error.message : "未能发送局部修订请求，请重试。");
                  }
                }}
              >
                生成修订提案
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {showPaperBar && (
        <footer className="flex shrink-0 items-center gap-3 border-t border-[var(--nf-hairline,var(--border))] bg-transparent px-4 py-1 text-2xs text-muted-foreground/80">
          <span className="shrink-0 tabular-nums">{wordCount} {language === "en" ? "words" : "字"}</span>
          <span aria-hidden="true" className="shrink-0 text-border">|</span>
          <ChapterMentionsBar
            entities={mentionEntities ?? []}
            content={liveText || content}
            {...(onOpenEntity ? { onOpenEntity: (entity) => onOpenEntity(entity.name) } : {})}
            onLocateEntity={locateMention}
          />
        </footer>
      )}
    </div>
  );
}

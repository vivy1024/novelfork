import { useEditor, EditorContent, BubbleMenu } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Placeholder from "@tiptap/extension-placeholder";
import { Markdown } from "tiptap-markdown";
import { useEffect, useMemo, useRef, useState, useCallback } from "react";
import type { Editor } from "@tiptap/react";
import {
  countChapterLength,
  resolveLengthCountingMode,
  type LengthLanguage,
} from "@vivy1024/novelfork-core/utils/length-metrics";
import { History, Loader2, RotateCcw, ScanSearch, Smartphone, Star, Sparkles } from "lucide-react";
import { fetchJson } from "@/hooks/use-api";
import { SearchExtension, scrollToCurrentMatch } from "../ide/SearchExtension";
import { ENTITY_MENTION_REFRESH, EntityMentionExtension, type MentionEntity } from "../ide/EntityMentionExtension";
import {
  AUDIT_ISSUE_REFRESH,
  AuditIssueExtension,
  matchAuditIssuesInDoc,
  type EditorAuditHighlight,
} from "../ide/AuditIssueExtension";
import {
  buildAuditFixProposalMessage,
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
): string {
  const lines = [
    `请${NARRATOR_TASK_LABELS[request.action]}。`,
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
    await onSendToNarrator(buildSelectionInstruction(request, pending.manualFlags, styleProfileSummary, customConstraints), request);
    setHandedOff("naturalize");
    setPending(null);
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

function SelectionCandidatePanel({ editor, candidate, chapterNumber, onDismiss }: {
  editor: Editor;
  candidate: SelectionCandidate;
  chapterNumber?: number;
  onDismiss?: () => void;
}) {
  const [applyError, setApplyError] = useState<string | null>(null);
  const chapterMismatch = typeof chapterNumber === "number" && candidate.chapterNumber !== chapterNumber;
  const byCoordinates = typeof candidate.from === "number" && typeof candidate.to === "number" && candidate.to > candidate.from;

  const apply = () => {
    if (chapterMismatch) return;
    let range: { from: number; to: number };
    if (byCoordinates) {
      if (editor.state.doc.textBetween(candidate.from!, candidate.to!, " ") !== candidate.sourceText) {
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
      editor.chain().focus().insertContentAt(range.to, candidate.candidateText).run();
    } else {
      editor.chain().focus().deleteRange({ from: range.from, to: range.to }).insertContentAt(range.from, candidate.candidateText).run();
    }
    onDismiss?.();
  };

  return (
    <div className="border-b border-border bg-card/60 px-3 py-2" data-testid="selection-candidate-panel">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium">
          {AI_ACTION_LABELS[candidate.action]}候选 · 第 {candidate.chapterNumber} 章
        </span>
        <span className="text-2xs text-muted-foreground" data-testid="selection-candidate-mode">
          {byCoordinates ? "确认前不会覆盖正文" : "按原文定位 · 确认前不会覆盖正文"}
        </span>
      </div>
      <div className="mt-1.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div className="min-w-0">
          <div className="mb-0.5 text-2xs text-muted-foreground">原文</div>
          <div className="max-h-28 overflow-y-auto whitespace-pre-wrap rounded bg-muted/50 p-2 text-xs" data-testid="selection-candidate-source">
            {candidate.sourceText}
          </div>
        </div>
        <div className="min-w-0">
          <div className="mb-0.5 text-2xs text-muted-foreground">
            候选（{candidate.action === "continue" ? "接在原文之后" : "替换原文"}）
          </div>
          <div className="max-h-28 overflow-y-auto whitespace-pre-wrap rounded bg-primary/10 p-2 text-xs" data-testid="selection-candidate-text">
            {candidate.candidateText}
          </div>
        </div>
      </div>
      {chapterMismatch ? (
        <p className="mt-1 text-xs text-warning" data-testid="selection-candidate-mismatch">
          这个候选属于第 {candidate.chapterNumber} 章，当前打开的是第 {chapterNumber ?? "?"} 章；请打开对应章节再应用。
        </p>
      ) : null}
      {applyError ? <p className="mt-1 text-xs text-destructive" data-testid="selection-candidate-error">{applyError}</p> : null}
      <div className="mt-1.5 flex justify-end gap-2">
        <button
          type="button"
          className="rounded border border-border px-2 py-1 text-xs hover:bg-accent"
          onClick={() => onDismiss?.()}
          data-testid="selection-candidate-dismiss"
        >
          放弃
        </button>
        <button
          type="button"
          className="rounded bg-primary px-2 py-1 text-xs text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
          disabled={chapterMismatch}
          onClick={apply}
          data-testid="selection-candidate-apply"
        >
          应用候选
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function cleanWhitespace(str: string): string {
  return (str || "").replace(/\r\n/g, "\n").trim();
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
  /** 全书文风基准摘要（由宿主从 style/profile 读取透传），注入划词 AI prompt。 */
  styleProfileSummary?: string;
  /** 正文里要高亮的经纬实体（规范名 + 别名），由宿主从叙事结构快照传入。 */
  mentionEntities?: readonly MentionEntity[];
  /** Ctrl / ⌘ + 点击实体提及时打开资料卡。 */
  onOpenEntity?: (name: string) => void;
  /** 正文右侧伴随栏状态（大纲经纬 | 记忆改动 | 本章质检 | 资料栏 | 关），传入时在码字工具条右侧渲染切换器。 */
  companionMode?: "outline" | "memory" | "quality" | "context" | "closed";
  onCompanionModeChange?: (mode: "outline" | "memory" | "quality" | "context" | "closed") => void;
}

export function ChapterEditor({
  content,
  readonly: resourceReadonly,
  liveChapterStream,
  onContentChange,
  placeholder,
  ariaLabel = "章节正文",
  showMinimap = true,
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
  companionMode,
  onCompanionModeChange,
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
  const isExternalUpdate = useRef(false);
  const languageRef = useRef(language);
  languageRef.current = language;

  // 零 Token 本地规则清理条、词频/穿帮词透镜抽屉与章节 Git 版本历史抽屉
  const [cleaning, setCleaning] = useState(false);
  const [cleanResult, setCleanResult] = useState<ZeroTokenCleanResult | null>(null);
  const [cleanNotice, setCleanNotice] = useState<string | null>(null);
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
    const activeEditor = editorInstanceRef.current;
    if (!bookId || !chapterNumber || !activeEditor) return;
    setHistoryRestoring(sha);
    setHistoryError(null);
    try {
      const data = await fetchJson<{ ok?: boolean; content?: string; restoredFromSha?: string; summary?: string }>(
        `/api/books/${encodeURIComponent(bookId)}/chapters/${chapterNumber}/restore`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ commitSha: sha }),
        },
      );
      if (typeof data.content === "string") {
        isExternalUpdate.current = true;
        activeEditor.commands.setContent(data.content);
        isExternalUpdate.current = false;
        onContentChange?.(data.content);
        setCleanNotice(data.summary ?? `已恢复至历史版本 ${data.restoredFromSha ?? sha.slice(0, 7)}（已生成新恢复记录，可随时切回）。`);
      }
      setHistoryPreview(null);
      setConfirmRestoreSha(null);
      void loadChapterHistory();
    } catch (error) {
      setHistoryError(error instanceof Error ? error.message : "恢复历史版本失败");
    } finally {
      setHistoryRestoring(null);
    }
  }, [bookId, chapterNumber, onContentChange, loadChapterHistory]);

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
  } | null>(null);
  const [auditPopupStatus, setAuditPopupStatus] = useState<string | null>(null);
  const auditIssuesRef = useRef<readonly AuditIssueLite[]>(auditIssues);
  auditIssuesRef.current = auditIssues;
  const dismissedAuditKeysRef = useRef<Set<string>>(dismissedAuditKeys);
  dismissedAuditKeysRef.current = dismissedAuditKeys;
  const containerBoxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setActiveAuditPopup(null);
    setAuditPopupStatus(null);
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
      SearchExtension,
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
          setAuditPopupStatus(null);
          setActiveAuditPopup({ highlight, top, left });
        },
      }),
    ],
    content: content || "",
    editable: !readonly && !reading,
    editorProps: {
      attributes: {
        "aria-label": ariaLabel,
      },
    },
    onUpdate: ({ editor: ed }) => {
      if (isExternalUpdate.current || isLiveWrite) return;

      // Update word count and surface content changes immediately so the
      // containing canvas can mark the resource dirty without waiting for an
      // autosave debounce.
      const markdown = ed.storage.markdown.getMarkdown() as string;
      const length = countWords(markdown, languageRef.current);
      setWordCount(length);
      setLiveText(ed.getText());
      onContentChange?.(markdown);
    },
  });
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

  // Sync editable state
  useEffect(() => {
    if (editor) {
      // 切换编辑权限不是正文输入，不能触发 onUpdate 把 Markdown 规范化结果自动写回。
      editor.setEditable(!readonly && !reading, false);
    }
  }, [editor, readonly, reading]);

  // Sync external content changes
  useEffect(() => {
    if (!editor) return;
    const currentMd = editor.storage.markdown.getMarkdown() as string;
    if (cleanWhitespace(content) !== cleanWhitespace(currentMd)) {
      // If user is editing, do not swallow composition/letters unless it's a huge external change (e.g. Git load)
      if (editor.isFocused && Math.abs((content || "").length - currentMd.length) < 50) {
        return;
      }
      isExternalUpdate.current = true;
      editor.commands.setContent(content || "");
      isExternalUpdate.current = false;
      setWordCount(countWords(content, language));
      setLiveText(editor.getText());
    }
  }, [editor, content, language]);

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
  }, []);

  useEffect(() => {
    if (!editor) return;
    const onLocate = (event: Event) => {
      const quote = (event as CustomEvent<{ quote?: string }>).detail?.quote?.trim();
      if (!quote) return;
      setSearchMode("search");
      editor.chain().setSearchQuery(quote).run();
      const container = editor.view.dom.closest(".chapter-editor");
      if (container) {
        requestAnimationFrame(() => scrollToCurrentMatch(editor, container as HTMLElement));
      }
    };
    window.addEventListener(LOCATE_IN_EDITOR_EVENT, onLocate);
    return () => window.removeEventListener(LOCATE_IN_EDITOR_EVENT, onLocate);
  }, [editor]);

  if (!editor) return null;

  const formatChapter = () => {
    // 单个 transaction，保留段落、节点与 mark，Ctrl+Z 一步撤销。
    const changes: { from: number; to: number; text: string }[] = [];
    let previousBlank = false;
    editor.state.doc.descendants((node, pos, parent, index) => {
      if (node.type.name === "paragraph" && node.content.size === 0) {
        if (previousBlank) changes.push({ from: pos, to: pos + node.nodeSize, text: "" });
        previousBlank = true; return false;
      }
      if (node.isTextblock) previousBlank = false;
      if (!node.isText || parent?.type.name === "codeBlock") return;
      let next = normalizePaperText(node.text ?? "");
      if (index !== 0) next = (node.text ?? "").replace(/\.{3,}|…+/g, "……").replace(/--+|—+/g, "——").replace(/"([^"\n]+)"/g, "“$1”");
      if (next !== node.text) changes.push({ from: pos, to: pos + node.nodeSize, text: next });
    });
    const tr = editor.state.tr.setMeta("paper-format", true);
    for (const change of changes.sort((a, b) => b.from - a.from)) {
      if (change.text) tr.insertText(change.text, change.from, change.to); else tr.delete(change.from, change.to);
    }
    if (tr.docChanged) editor.view.dispatch(tr);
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
        setCleanNotice("未发现规则层 AI 味或冗余痕迹（0 Token）。");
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
    isExternalUpdate.current = true;
    editor.commands.setContent(cleanResult.text);
    isExternalUpdate.current = false;
    onContentChange?.(cleanResult.text);
    setCleanNotice(`已按零 Token 规则替换 ${cleanResult.editCount} 处（可 Ctrl+Z 撤销）。`);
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

  const mentioned = (mentionEntities ?? []).filter((entity) => [entity.name, ...(entity.aliases ?? [])].some((name) => name.length >= 2 && liveText.includes(name)));
  const locateMention = (entity: MentionEntity) => {
    let found = false;
    editor.state.doc.descendants((node, pos) => {
      if (found || !node.isTextblock) return false;
      const hits = [entity.name, ...(entity.aliases ?? [])].map((name) => ({ name, index: node.textContent.indexOf(name) })).filter((hit) => hit.name.length >= 2 && hit.index >= 0).sort((a, b) => a.index - b.index);
      const hit = hits[0]; if (hit) { found = true; editor.chain().focus().setTextSelection({ from: pos + 1 + hit.index, to: pos + 1 + hit.index + hit.name.length }).scrollIntoView().run(); }
      return false;
    });
    onOpenEntity?.(entity.name);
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
      <style>{`.chapter-editor .chapter-editor-wrapper { background-color: var(--background); padding: 14px 16px 28px; }
.chapter-editor .chapter-editor__content { max-width: 680px; margin: 0 auto; min-height: calc(100% - 8px); border-radius: var(--radius-md, 8px); border: 1px solid color-mix(in srgb, var(--border) 82%, transparent); background-color: var(--nf-paper, var(--card)); box-shadow: var(--shadow-sm); padding: 20px 28px 40px; transition: max-width 0.18s ease, background-color 0.25s ease; }
.chapter-editor .chapter-editor__content .tiptap { outline: none; min-height: 460px; font-family: var(--font-prose, serif); font-size: var(--prose-size, 16px); line-height: 2rem; }
.chapter-editor .chapter-editor__content .tiptap p { text-indent: 2em; line-height: 2rem; margin-block: 0; }
.chapter-editor[data-paper-mode="lines"] .chapter-editor__content .tiptap { background-image: repeating-linear-gradient(to bottom, transparent 0, transparent calc(2rem - 1px), var(--nf-grid, color-mix(in srgb, var(--border) 60%, transparent)) calc(2rem - 1px), var(--nf-grid, color-mix(in srgb, var(--border) 60%, transparent)) 2rem); background-size: 100% 2rem; }
.chapter-editor[data-paper-mode="grid"] .chapter-editor__content .tiptap { background-image: linear-gradient(to right, color-mix(in srgb, var(--nf-grid, var(--border)) 72%, transparent) 1px, transparent 1px), repeating-linear-gradient(to bottom, transparent 0, transparent calc(2rem - 1px), var(--nf-grid, color-mix(in srgb, var(--border) 65%, transparent)) calc(2rem - 1px), var(--nf-grid, color-mix(in srgb, var(--border) 65%, transparent)) 2rem); background-size: 1.5rem 2rem, 100% 2rem; }
.chapter-editor[data-mobile-width="true"] .chapter-editor__content { max-width: 380px; padding-inline: 16px; border-radius: 14px; border-color: var(--primary); }
.chapter-editor[data-reading="true"] .tiptap { caret-color: transparent; }`}</style>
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
      {showPaperBar && <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border bg-card/85 px-3 py-1.5 text-xs text-muted-foreground" role="toolbar" aria-label="码字工具条">
        <BubbleButton disabled={readonly || reading} onClick={formatChapter}>一键排版</BubbleButton>
        <BubbleButton disabled={readonly || reading} onClick={() => editor.chain().focus().setHorizontalRule().run()}>插入分隔线</BubbleButton>
        <BubbleButton onClick={() => setSearchMode("replace")}>查找替换</BubbleButton>
        <button
          type="button"
          disabled={readonly || reading || cleaning}
          data-testid="zero-token-clean-btn"
          className="inline-flex items-center gap-1 rounded px-2 py-1 hover:bg-muted disabled:opacity-50"
          onClick={() => void runZeroTokenClean()}
          title="用本地确定性规则去除常见 AI 腔与空洞连接词（0 LLM Token）"
        >
          {cleaning ? <Loader2 className="size-3 animate-spin" /> : <Sparkles className="size-3 text-primary" strokeWidth={1.65} />}
          <span>零 Token 清理</span>
        </button>
        <button
          type="button"
          aria-pressed={lensOpen}
          data-testid="chapter-prose-lens-btn"
          className="inline-flex items-center gap-1 rounded px-2 py-1 hover:bg-muted aria-pressed:bg-primary/12 aria-pressed:font-semibold aria-pressed:text-primary"
          onClick={() => setLensOpen((prev) => !prev)}
          title="零 Token 扫描本章高频重复词、疲劳动作套话与写作工程穿帮词"
        >
          <ScanSearch className="size-3" strokeWidth={1.65} />
          <span>词频透镜</span>
          {groupedMetaLeaks.length > 0 ? (
            <span className="rounded-full bg-destructive/15 px-1.5 py-0 text-2xs font-semibold text-destructive">
              穿帮 {metaLeakHits.length}
            </span>
          ) : null}
        </button>
        {auditIssues.length > 0 ? (
          <span className="rounded-full bg-destructive/12 px-2 py-0.5 text-2xs font-medium text-destructive" title="点击正文中波浪线即可打开原地修改建议">
            审稿 {auditIssues.length} 处
          </span>
        ) : null}

        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <div className="inline-flex items-center rounded border border-border/80 bg-background/70 p-0.5" role="group" aria-label="稿纸模式">
            {(
              [
                { id: "none", label: "无稿纸" },
                { id: "lines", label: "横格" },
                { id: "grid", label: "方格" },
              ] as const
            ).map((mode) => (
              <button
                key={mode.id}
                type="button"
                aria-pressed={paperMode === mode.id}
                className="rounded px-1.5 py-0.5 text-2xs transition-colors hover:bg-muted aria-pressed:bg-primary/12 aria-pressed:font-semibold aria-pressed:text-primary"
                onClick={() => {
                  setPaperMode(mode.id);
                  savePaperMode(mode.id);
                }}
              >
                {mode.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            aria-pressed={mobileWidth}
            className="inline-flex items-center gap-1 rounded border border-border/70 bg-background/60 px-2 py-0.5 text-2xs hover:bg-muted aria-pressed:border-primary/40 aria-pressed:bg-primary/10 aria-pressed:font-semibold aria-pressed:text-primary"
            onClick={() => {
              const next = !mobileWidth;
              setMobileWidth(next);
              paperStorageSet("novelfork:mobile-width", next ? 1 : 0);
            }}
            title="模拟手机阅读宽度（380px），核查网文分段密度"
          >
            <Smartphone className="size-3" strokeWidth={1.65} />
            <span>手机宽</span>
          </button>
          {companionMode && onCompanionModeChange ? (
            <div className="inline-flex items-center rounded border border-border/80 bg-background/70 p-0.5" role="group" aria-label="伴随画板模式">
              {(
                [
                  { id: "outline", label: "大纲与资料", match: (m: string) => m === "outline" || m === "context" },
                  { id: "quality", label: "质检与记忆", match: (m: string) => m === "quality" || m === "memory" },
                  { id: "closed", label: "关", match: (m: string) => m === "closed" },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  aria-pressed={tab.match(companionMode)}
                  onClick={() => onCompanionModeChange(tab.id)}
                  className="rounded px-1.5 py-0.5 text-2xs transition-colors hover:bg-muted aria-pressed:bg-primary/12 aria-pressed:font-semibold aria-pressed:text-primary"
                >
                  {tab.label}
                </button>
              ))}
            </div>
          ) : null}
          <button type="button" aria-pressed={reading} className="rounded px-2 py-0.5 text-2xs hover:bg-muted aria-pressed:font-semibold aria-pressed:text-primary" onClick={() => setReading(!reading)}>{reading ? "返回码字" : "阅读本章"}</button>
          {bookId && chapterNumber ? (
            <button
              type="button"
              aria-pressed={historyOpen}
              data-testid="chapter-history-btn"
              className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-2xs hover:bg-muted aria-pressed:bg-primary/12 aria-pressed:font-semibold aria-pressed:text-primary"
              onClick={toggleHistoryDrawer}
              title="查看本章 Git 版本历史并一键恢复任意旧版"
            >
              <History className="size-3" strokeWidth={1.65} />
              <span>版本历史</span>
            </button>
          ) : null}
        </div>
      </div>}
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
                            disabled={readonly || historyRestoring !== null}
                            data-testid={`chapter-history-restore-confirm-${commit.shortSha}`}
                            className="inline-flex items-center gap-0.5 rounded bg-destructive px-1.5 py-0.5 text-destructive-foreground hover:bg-destructive/90 disabled:opacity-50"
                            onClick={() => void restoreChapterCommit(commit.sha)}
                          >
                            <RotateCcw className="size-2.5" />
                            <span>
                              {historyRestoring === commit.sha
                                ? "恢复中…"
                                : liveText !== content
                                  ? "覆盖未保存并恢复"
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
                          disabled={readonly || historyRestoring !== null}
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
            <span className="font-medium text-foreground">零 Token 清理预览</span>
            <span className="ml-2 text-muted-foreground">
              可规则替换 {cleanResult.editCount} 处
              {cleanResult.manualFlags.length > 0 ? ` · 另有 ${cleanResult.manualFlags.length} 处需语义判断` : ""}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {cleanResult.editCount > 0 ? (
              <button type="button" className="rounded bg-primary px-2 py-0.5 text-primary-foreground hover:bg-primary/90" onClick={applyZeroTokenClean}>
                应用 {cleanResult.editCount} 处清理
              </button>
            ) : null}
            {cleanResult.manualFlags.length > 0 && onSendToNarrator && chapterNumber ? (
              <button
                type="button"
                className="rounded border border-border px-2 py-0.5 hover:bg-muted"
                onClick={() => {
                  const summary = cleanResult.manualFlags
                    .slice(0, 6)
                    .map((flag, i) => `${i + 1}. 「${flag.excerpt}」— ${flag.reason}（${flag.instruction}）`)
                    .join("\n");
                  void Promise.resolve(onSendToNarrator(`请针对第 ${chapterNumber} 章以下需语义润色的片段做局部去 AI 味改写，保留情节原意：\n${summary}`));
                  setCleanResult(null);
                  setCleanNotice("已将需语义判断的片段交给叙述者处理。");
                }}
              >
                送叙述者处理语义项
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
      {showPaperBar && lensOpen ? (
        <div
          className="space-y-1.5 border-b border-border bg-card/75 px-3 py-2 text-2xs"
          data-testid="chapter-prose-lens-bar"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-foreground">
              零 Token 词频与穿帮透镜（点击胶囊可在正文中高亮定位并打开替换栏）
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
                  onClick={() => {
                    setSearchMode("replace");
                    editor.chain().setSearchQuery(item.term).run();
                    const container = editor.view.dom.closest(".chapter-editor");
                    if (container) {
                      requestAnimationFrame(() => scrollToCurrentMatch(editor, container as HTMLElement));
                    }
                  }}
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
                  onClick={() => {
                    setSearchMode("replace");
                    editor.chain().setSearchQuery(item.term).run();
                    const container = editor.view.dom.closest(".chapter-editor");
                    if (container) {
                      requestAnimationFrame(() => scrollToCurrentMatch(editor, container as HTMLElement));
                    }
                  }}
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
      {!readonly && selectionCandidate ? (
        <SelectionCandidatePanel
          editor={editor}
          candidate={selectionCandidate}
          chapterNumber={chapterNumber}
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
          setAuditPopupStatus(null);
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
      </div>

      {/* Floating search bar */}
      {!isLiveWrite && searchMode && (
        <SearchBar editor={editor} mode={searchMode} onClose={handleCloseSearch} />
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
          {auditPopupStatus ? <p className="mt-1 text-2xs text-primary">{auditPopupStatus}</p> : null}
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
            {onSendToNarrator && chapterNumber ? (
              <button
                type="button"
                disabled={!isAutoFixableIssue(
                  activeAuditPopup.highlight.issue,
                  locateAuditIssueQuote(editor.getText(), activeAuditPopup.highlight.issue),
                )}
                className="rounded bg-primary px-2 py-1 text-2xs text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
                onClick={() => {
                  const message = buildAuditFixProposalMessage({
                    chapterNumber,
                    issue: activeAuditPopup.highlight.issue,
                    quote: activeAuditPopup.highlight.quote,
                  });
                  void Promise.resolve(onSendToNarrator(message));
                  setAuditPopupStatus("已发送给叙述者生成局部修订候选。");
                }}
              >
                送叙述者原地修
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {showPaperBar && (
        <footer className="flex shrink-0 items-center gap-3 border-t border-border px-4 py-1.5 text-2xs text-muted-foreground">
          <span className="shrink-0 tabular-nums">{wordCount} {language === "en" ? "words" : "字"}</span>
          <span aria-hidden="true" className="shrink-0 text-border">|</span>
          <div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto" aria-label="本章提及">
            <span className="shrink-0">本章提及</span>
            {mentioned.length ? mentioned.map((entity) => (
              <button
                type="button"
                key={entity.name}
                className="inline-flex shrink-0 items-center gap-1 rounded-full bg-primary/5 px-2 py-0.5 text-primary hover:bg-primary/10"
                onClick={() => locateMention(entity)}
              >
                <Star className="size-2.5" strokeWidth={1.65} />
                {entity.entityType === "location" ? "地点" : entity.entityType === "faction" ? "势力" : "角色"} · {entity.name}
              </button>
            )) : <span className="text-muted-foreground">暂无已登记的提及</span>}
          </div>
        </footer>
      )}
    </div>
  );
}

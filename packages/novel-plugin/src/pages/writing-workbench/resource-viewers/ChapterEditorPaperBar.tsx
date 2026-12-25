import { useRef, useState, type KeyboardEvent } from "react";
import {
  AlignLeft, BookOpen, Ellipsis, History, Loader2, MessageSquareText,
  PenLine, ScanSearch, Search, SeparatorHorizontal, Smartphone, Sparkles,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuGroup,
  DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem,
  DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { PaperMode } from "./ChapterEditor";

const chapterReviews = [
  { id: "gentle", label: "看看哪里能更好", hint: "只给最多三条改进建议" },
  { id: "narrative", label: "叙事审计", hint: "只读正文，检查九项叙事风险" },
  { id: "adversarial", label: "对抗审查", hint: "按本书工作流从多个视角找问题" },
] as const;
export type ChapterReviewMode = (typeof chapterReviews)[number]["id"];

interface ChapterEditorPaperBarProps {
  canEdit: boolean;
  reading: boolean;
  cleaning: boolean;
  lensOpen: boolean;
  historyOpen: boolean;
  paperMode: PaperMode;
  mobileWidth: boolean;
  leakCount: number;
  auditCount: number;
  onFormat: () => void;
  onInsertRule: () => void;
  onFind: () => void;
  onToggleReading: () => void;
  onClean: () => void;
  onReview?: (mode: ChapterReviewMode) => void;
  onToggleLens: () => void;
  onToggleHistory?: () => void;
  onPaperModeChange: (mode: PaperMode) => void;
  onMobileWidthChange: (mobileWidth: boolean) => void;
}

type PaperTool = "format" | "find" | "read" | "tools";

const paperModes = [
  { id: "none", label: "无稿纸" },
  { id: "lines", label: "横格" },
  { id: "grid", label: "方格" },
] as const;

function navigateToolbar(event: KeyboardEvent<HTMLDivElement>) {
  // 菜单通过 Portal 挂载，方向键、Home 和 End 在菜单内由 Radix 处理。
  if (!event.currentTarget.contains(event.target as Node) || event.altKey || event.ctrlKey || event.metaKey) return;
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"));
  const current = buttons.indexOf(event.target as HTMLButtonElement);
  if (current < 0) return;
  const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
    : (current + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
  event.preventDefault();
  buttons[next].focus();
}

/** 稿纸只占一行；容器缩窄时逐组收起文字，不卸载按钮或打断键盘焦点。 */
export function ChapterEditorPaperBar(props: ChapterEditorPaperBarProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [lastTool, setLastTool] = useState<PaperTool>("format");
  const focusEditor = useRef(false);
  const tabStop = !props.canEdit && lastTool === "format" ? "find" : lastTool;
  const tool = (id: PaperTool) => ({
    type: "button" as const,
    variant: "ghost" as const,
    className: "min-h-[32px] min-w-[32px] touch-manipulation gap-1 px-2 transition-colors focus-visible:ring-2 motion-reduce:transition-none aria-pressed:bg-primary/10 aria-pressed:text-primary [@container_(max-width:28rem)]:px-1",
    tabIndex: tabStop === id ? 0 : -1,
    onFocus: () => setLastTool(id),
  });
  const readingLabel = props.reading ? "返回码字" : "阅读本章";
  const ReadingIcon = props.reading ? PenLine : BookOpen;
  const audit = props.auditCount ? `审稿 ${props.auditCount} 处` : "";
  const leaks = props.leakCount ? `穿帮 ${props.leakCount}` : "";
  const issueCount = props.leakCount + props.auditCount;
  const toolsHint = [
    props.onToggleHistory ? "更多工具：清理、检查、稿纸外观、分隔线与版本历史" : "更多工具：清理、检查、稿纸外观与分隔线",
    props.cleaning && "正在清理",
    leaks,
    audit,
  ].filter(Boolean).join(" · ");

  return (
    <div
      role="toolbar"
      data-slot="chapter-paper-bar"
      aria-label="码字工具条"
      className="[container-type:inline-size] flex min-w-0 shrink-0 items-center overflow-x-auto border-b border-[var(--nf-hairline,var(--border))] bg-transparent px-3 py-0.5 text-xs text-muted-foreground"
      onKeyDown={navigateToolbar}
    >
      <Button
        {...tool("format")}
        data-testid="chapter-format-btn"
        aria-label="一键排版"
        title="一键排版：统一正文段首缩进、标点与段间空行（纯规则，可撤销）"
        disabled={!props.canEdit}
        onClick={props.onFormat}
      >
        <AlignLeft data-icon="inline-start" aria-hidden />
        <span className="[@container_(max-width:18rem)]:hidden"><span className="[@container_(max-width:28rem)]:hidden">一键</span>排版</span>
      </Button>
      <Button
        {...tool("find")}
        aria-label="查找替换"
        aria-keyshortcuts="Control+f Meta+f Control+h Meta+h"
        title="查找（Ctrl / ⌘ + F）或替换（Ctrl / ⌘ + H）"
        onClick={props.onFind}
      >
        <Search data-icon="inline-start" aria-hidden />
        <span className="[@container_(max-width:18rem)]:hidden">查找<span className="[@container_(max-width:28rem)]:hidden">替换</span></span>
      </Button>
      <div className="ml-auto flex shrink-0 items-center">
        <Button {...tool("read")} aria-label={readingLabel} title={readingLabel} aria-pressed={props.reading} onClick={props.onToggleReading}>
          <ReadingIcon data-icon="inline-start" aria-hidden />
          <span className="[@container_(max-width:18rem)]:hidden">
            {props.reading ? "返回" : "阅读"}<span className="[@container_(max-width:28rem)]:hidden">{props.reading ? "码字" : "本章"}</span>
          </span>
        </Button>
        <DropdownMenu modal={false} open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild>
            <Button
              {...tool("tools")}
              data-testid="chapter-tools-btn"
              aria-label="更多工具"
              aria-busy={props.cleaning}
              title={toolsHint}
            >
              {props.cleaning ? <Loader2 data-icon="inline-start" className="motion-safe:animate-spin" aria-hidden /> : <Ellipsis data-icon="inline-start" aria-hidden />}
              <span className="[@container_(max-width:14rem)]:hidden">更多<span className="[@container_(max-width:28rem)]:hidden">工具</span></span>
              {issueCount > 0 && (
                <span aria-hidden className="rounded-md bg-destructive/10 px-1 text-xs tabular-nums text-destructive">
                  {issueCount > 99 ? "99+" : issueCount}
                </span>
              )}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            collisionPadding={8}
            className="w-56 max-w-[calc(100vw-1rem)] motion-reduce:animate-none"
            onKeyDown={(event) => { if (event.key === "Tab") setMenuOpen(false); }}
            onCloseAutoFocus={(event) => {
              // 插入分隔线后继续在原光标处写作，避免菜单关闭时抢回正文焦点。
              if (focusEditor.current) event.preventDefault();
              focusEditor.current = false;
            }}
          >
            <DropdownMenuGroup aria-label="清理与检查">
              <DropdownMenuLabel>清理与检查</DropdownMenuLabel>
              {audit && (
                <p className="px-1.5 pb-1 text-xs text-muted-foreground">
                  <span className="tabular-nums text-destructive">{audit}</span>，点正文波浪线看建议
                </p>
              )}
              <DropdownMenuItem
                className="min-h-[32px]"
                data-testid="zero-token-clean-btn"
                disabled={!props.canEdit || props.cleaning}
                onSelect={props.onClean}
                title="不调用 AI，按固定规则去掉常见 AI 腔和空洞连接词；先预览，确认后再应用"
              >
                <Sparkles aria-hidden />快速清理（不调用 AI）
              </DropdownMenuItem>
              <DropdownMenuCheckboxItem
                className="min-h-[32px]"
                data-testid="chapter-prose-lens-btn"
                checked={props.lensOpen}
                onCheckedChange={props.onToggleLens}
                title="不调用 AI，扫描本章高频重复词、疲劳动作套话和误写进正文的写作术语"
              >
                <ScanSearch aria-hidden />词频透镜
                {leaks && <span className="truncate text-2xs tabular-nums text-destructive">{leaks}</span>}
              </DropdownMenuCheckboxItem>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger className="min-h-8 data-disabled:opacity-50" disabled={!props.onReview}>
                  <MessageSquareText aria-hidden />审查本章
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent collisionPadding={8} className="max-w-[calc(100vw-1rem)] motion-reduce:animate-none">
                  <DropdownMenuGroup aria-label="审查方式">
                    {chapterReviews.map(({ id, label, hint }) => (
                      <DropdownMenuItem key={id} aria-label={label} className="min-h-8 flex-col items-start gap-0.5" disabled={!props.onReview} onSelect={() => props.onReview?.(id)}>
                        {label}
                        <span className="text-xs text-muted-foreground">{hint}</span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuGroup>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup aria-label="稿纸外观">
              <DropdownMenuLabel>稿纸外观</DropdownMenuLabel>
              <DropdownMenuRadioGroup aria-label="稿纸模式" value={props.paperMode}>
                {paperModes.map(({ id, label }) => (
                  <DropdownMenuRadioItem key={id} className="min-h-[32px]" value={id} onSelect={() => props.onPaperModeChange(id)}>
                    {label}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
              <DropdownMenuCheckboxItem
                className="min-h-[32px]"
                checked={props.mobileWidth}
                onCheckedChange={props.onMobileWidthChange}
                title="模拟手机阅读宽度（380px），核查网文分段密度"
              >
                <Smartphone aria-hidden />手机宽
              </DropdownMenuCheckboxItem>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup aria-label="章节操作">
              <DropdownMenuLabel>章节操作</DropdownMenuLabel>
              <DropdownMenuItem
                className="min-h-[32px]"
                disabled={!props.canEdit}
                onSelect={() => {
                  focusEditor.current = true;
                  props.onInsertRule();
                }}
              >
                <SeparatorHorizontal aria-hidden />插入分隔线
              </DropdownMenuItem>
              {props.onToggleHistory && (
                <DropdownMenuCheckboxItem
                  className="min-h-[32px]"
                  data-testid="chapter-history-btn"
                  checked={props.historyOpen}
                  onCheckedChange={props.onToggleHistory}
                  title="查看本章版本历史并恢复旧版"
                >
                  <History aria-hidden />版本历史
                </DropdownMenuCheckboxItem>
              )}
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}

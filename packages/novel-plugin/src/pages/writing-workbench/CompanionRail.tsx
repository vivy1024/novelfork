import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { MessageSquareText, PanelRightClose, PanelRightOpen } from "lucide-react";

const MIN_WIDTH = 320;
const DEFAULT_WIDTH = 380;
const DEFAULT_DRAFT_WIDTH = 420;
const MIN_EDITOR_FLOOR = 220;
const RESIZE_STEP = 16;
const RESIZE_FAST_STEP = 48;
const WIDTH_KEY_PREFIX = "novelfork:companion-rail-width:v1:";

function loadRailWidth(bookId: string | undefined): number {
  try {
    const raw = window.localStorage.getItem(`${WIDTH_KEY_PREFIX}${bookId ?? "default"}`);
    const parsed = raw ? Number(raw) : NaN;
    if (Number.isFinite(parsed)) return Math.max(MIN_WIDTH, Math.round(parsed));
  } catch { /* 不可用的本地存储不阻挡工作台。 */ }
  return DEFAULT_WIDTH;
}

function saveRailWidth(bookId: string | undefined, width: number): void {
  try {
    window.localStorage.setItem(`${WIDTH_KEY_PREFIX}${bookId ?? "default"}`, String(width));
  } catch { /* 不可用的本地存储不阻挡工作台。 */ }
}

export interface CompanionRailProps {
  readonly bookId?: string;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly children: ReactNode;
  /** 合并进顶栏右侧的轻量操作按钮（会话历史 / 新建 / 独立打开等）。 */
  readonly headerActions?: ReactNode;
  /** 窄屏覆盖层铺满宿主，不提供拖宽。 */
  readonly fillWidth?: boolean;
  /** 宽屏下包含目录、稿纸与陪写栏的整行。 */
  readonly layoutRef?: RefObject<HTMLElement | null>;
  readonly directoryRef?: RefObject<HTMLElement | null>;
  readonly minimumDraftWidth?: number;
}

export function CompanionRail({
  bookId,
  open,
  onOpenChange,
  children,
  headerActions,
  fillWidth = false,
  layoutRef,
  directoryRef,
  minimumDraftWidth = DEFAULT_DRAFT_WIDTH,
}: CompanionRailProps) {
  const bodyId = useId();
  const [preferred, setPreferred] = useState(() => loadRailWidth(bookId));
  const [availableWidth, setAvailableWidth] = useState<number | null>(null);
  const dragRef = useRef<{ bookId: string | undefined; pointerId: number; startX: number; startWidth: number } | null>(null);
  const [dragWidth, setDragWidth] = useState<number | null>(null);

  useLayoutEffect(() => {
    setPreferred(loadRailWidth(bookId));
  }, [bookId]);

  // 外层工作区的 ref 在子组件布局提交后才保证可用。
  useEffect(() => {
    if (fillWidth) return;
    const layout = layoutRef?.current;
    const directory = directoryRef?.current;
    if (!layout) {
      setAvailableWidth(null);
      return;
    }
    const measure = () => {
      const total = layout.getBoundingClientRect().width;
      if (total <= 0) return;
      const occupied = directory?.getBoundingClientRect().width ?? 0;
      const rawAvailable = Math.floor(total - occupied - minimumDraftWidth);
      // 保护 Agent 输入框下限（320px），避免紧凑屏展开陪写时把发送框裁成 0 宽。
      const agentFloor = Math.min(MIN_WIDTH, Math.max(0, Math.floor(total - MIN_EDITOR_FLOOR)));
      setAvailableWidth(Math.max(agentFloor, rawAvailable));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(layout);
    if (directory) observer.observe(directory);
    return () => observer.disconnect();
  }, [fillWidth, layoutRef, directoryRef, minimumDraftWidth, open]);

  const maxWidth = availableWidth ?? DEFAULT_WIDTH;
  const minWidth = Math.min(MIN_WIDTH, maxWidth);
  const clamp = (width: number) => Math.min(maxWidth, Math.max(minWidth, Math.round(width)));
  const width = clamp(dragWidth ?? preferred);
  const adjustable = open && !fillWidth && maxWidth >= minWidth && maxWidth > 0;
  useLayoutEffect(() => {
    dragRef.current = null;
    setDragWidth(null);
  }, [adjustable, bookId]);

  // 只保存作者主动调整的尺寸，不拿窗口变窄时的临时限宽覆盖该书偏好。
  const resize = (next: number) => {
    if (next === clamp(preferred)) return;
    setPreferred(next);
    saveRailWidth(bookId, next);
  };

  const resetWidth = () => {
    dragRef.current = null;
    setDragWidth(null);
    setPreferred(DEFAULT_WIDTH);
    saveRailWidth(bookId, DEFAULT_WIDTH);
  };

  return (
    <div
      data-slot="companion-rail"
      className={open ? "relative flex h-full min-h-0 shrink-0 border-l border-[var(--nf-hairline,var(--border))] bg-card" : "flex h-full shrink-0"}
      style={open ? { width: fillWidth ? "100%" : `${width}px` } : undefined}
      data-testid={open ? "companion-rail" : "companion-rail-collapsed-host"}
      data-collapsed={open ? "false" : "true"}
    >
      {!open ? (
        <button
          type="button"
          data-testid="companion-rail-collapsed"
          aria-label="展开 AI 叙述者对话"
          aria-controls={bodyId}
          aria-expanded={false}
          onClick={() => onOpenChange(true)}
          className="flex h-full w-9 min-w-8 shrink-0 flex-col items-center gap-3 border-l border-[var(--nf-hairline,var(--border))] bg-muted/15 py-3 text-muted-foreground transition-colors duration-150 ease-out motion-reduce:transition-none hover:bg-muted/35 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <PanelRightOpen className="size-4" strokeWidth={1.65} />
          <MessageSquareText className="size-3.5 text-primary" strokeWidth={1.65} />
        </button>
      ) : null}

      {adjustable ? (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整陪写抽屉宽度"
          aria-controls={bodyId}
          aria-valuenow={width}
          aria-valuemin={minWidth}
          aria-valuemax={maxWidth}
          tabIndex={0}
          data-dragging={dragWidth !== null ? "true" : "false"}
          title={`调整陪写抽屉宽度（拖动调整 · 方向键微调 · 双击或回车复位 ${DEFAULT_WIDTH}px）`}
          onPointerDown={(event) => {
            if (event.button !== 0 || dragRef.current) return;
            event.preventDefault();
            event.currentTarget.focus();
            if (typeof event.currentTarget.setPointerCapture === "function") {
              try {
                event.currentTarget.setPointerCapture(event.pointerId);
              } catch {
                // 测试环境未挂载真实指针时忽略
              }
            }
            dragRef.current = { bookId, pointerId: event.pointerId, startX: event.clientX, startWidth: width };
          }}
          onPointerMove={(event) => {
            const drag = dragRef.current;
            if (!drag || drag.bookId !== bookId || drag.pointerId !== event.pointerId) return;
            // 分隔条在陪写栏左缘：向左拖 = 栏变宽。
            setDragWidth(clamp(drag.startWidth + drag.startX - event.clientX));
          }}
          onPointerUp={(event) => {
            const drag = dragRef.current;
            if (!drag || drag.bookId !== bookId || drag.pointerId !== event.pointerId) return;
            dragRef.current = null;
            setDragWidth(null);
            resize(clamp(drag.startWidth + drag.startX - event.clientX));
          }}
          onLostPointerCapture={(event) => {
            if (dragRef.current?.pointerId !== event.pointerId) return;
            dragRef.current = null;
            setDragWidth(null);
          }}
          onDoubleClick={(event) => {
            event.preventDefault();
            resetWidth();
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              resetWidth();
              return;
            }
            const step = event.shiftKey ? RESIZE_FAST_STEP : RESIZE_STEP;
            const next = {
              ArrowLeft: width + step,
              ArrowRight: width - step,
              Home: minWidth,
              End: maxWidth,
            }[event.key];
            if (next === undefined) return;
            event.preventDefault();
            resize(clamp(next));
          }}
          className="group absolute inset-y-0 left-0 z-20 flex w-3 -translate-x-1/2 cursor-col-resize touch-none select-none items-center justify-center outline-none transition-colors duration-150 ease-out motion-reduce:transition-none hover:bg-primary/15 focus-visible:bg-primary/20"
        >
          <span
            aria-hidden="true"
            className={`h-full w-0.5 rounded-full transition-colors duration-150 ease-out motion-reduce:transition-none ${
              dragWidth !== null
                ? "bg-primary"
                : "bg-transparent group-hover:bg-primary/50 group-focus-visible:bg-primary"
            }`}
          />
          <span
            aria-hidden="true"
            className={`pointer-events-none absolute top-1/2 h-8 w-1 -translate-y-1/2 rounded-full transition-opacity duration-150 ease-out motion-reduce:transition-none ${
              dragWidth !== null
                ? "bg-primary opacity-100"
                : "bg-primary/65 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"
            } group-focus-visible:ring-2 group-focus-visible:ring-ring/60`}
          />
        </div>
      ) : null}

      {/* 折叠只隐藏正文，保留对话草稿、滚动位置及原生面板状态。 */}
      <div
        className="flex min-w-0 flex-1 flex-col overflow-hidden"
        hidden={!open}
        style={open ? undefined : { display: "none" }}
        id={bodyId}
        data-testid="companion-rail-body"
      >
        <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-[var(--nf-hairline,var(--border))] px-3">
          <span className="inline-flex min-w-0 items-center gap-1.5 whitespace-nowrap text-xs font-medium text-foreground">
            <MessageSquareText className="size-3.5 shrink-0 text-primary/85" strokeWidth={1.65} />
            <span className="truncate">AI 陪写</span>
          </span>
          <div className="flex shrink-0 items-center gap-0.5">
            {headerActions}
            <button
              type="button"
              aria-label="收起 AI 陪写"
              aria-controls={bodyId}
              aria-expanded={true}
              data-testid="companion-rail-collapse"
              onClick={() => onOpenChange(false)}
              className="inline-flex size-7 min-h-7 min-w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors motion-reduce:transition-none hover:bg-muted/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <PanelRightClose className="size-4" strokeWidth={1.65} />
            </button>
          </div>
        </div>
        <div data-testid="companion-pane-narrator" className="flex min-h-0 flex-1 flex-col">
          {children}
        </div>
      </div>
    </div>
  );
}

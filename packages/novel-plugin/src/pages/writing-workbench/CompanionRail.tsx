import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { MessageSquareText, PanelRightClose, PanelRightOpen } from "lucide-react";

const MIN_WIDTH = 320;
const DEFAULT_WIDTH = 380;
const DEFAULT_DRAFT_WIDTH = 420;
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
      setAvailableWidth(Math.max(0, Math.floor(total - occupied - minimumDraftWidth)));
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
  const adjustable = open && !fillWidth && maxWidth > minWidth;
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

  return (
    <div
      data-slot="companion-rail"
      className={open ? "relative flex h-full min-h-0 shrink-0 border-l border-border bg-card" : "flex h-full shrink-0"}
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
          className="flex h-full w-9 shrink-0 flex-col items-center gap-3 border-l border-border bg-card/60 py-3 text-muted-foreground transition-colors duration-150 ease-out motion-reduce:transition-none hover:text-foreground"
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
          onPointerDown={(event) => {
            if (event.button !== 0 || dragRef.current) return;
            event.preventDefault();
            event.currentTarget.focus();
            event.currentTarget.setPointerCapture(event.pointerId);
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
          onKeyDown={(event) => {
            const next = {
              ArrowLeft: width + 16,
              ArrowRight: width - 16,
              Home: minWidth,
              End: maxWidth,
            }[event.key];
            if (next === undefined) return;
            event.preventDefault();
            resize(clamp(next));
          }}
          className="absolute inset-y-0 left-0 z-20 w-2 -translate-x-1/2 cursor-col-resize touch-none transition-colors motion-reduce:transition-none hover:bg-primary/30 focus-visible:bg-primary/40 focus-visible:outline-none"
        />
      ) : null}

      {/* 折叠只隐藏正文，保留对话草稿、滚动位置及原生面板状态。 */}
      <div
        className="flex min-w-0 flex-1 flex-col overflow-hidden"
        hidden={!open}
        style={open ? undefined : { display: "none" }}
        id={bodyId}
        data-testid="companion-rail-body"
      >
        <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border bg-muted/20 px-2.5">
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs font-semibold text-foreground">
            <MessageSquareText className="size-3.5 text-primary" strokeWidth={1.65} />
            AI 陪写
          </span>
          <button
            type="button"
            aria-label="收起 AI 陪写"
            aria-controls={bodyId}
            aria-expanded={true}
            data-testid="companion-rail-collapse"
            onClick={() => onOpenChange(false)}
            className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors motion-reduce:transition-none hover:bg-muted hover:text-foreground"
          >
            <PanelRightClose className="size-4" strokeWidth={1.65} />
          </button>
        </div>
        <div data-testid="companion-pane-narrator" className="flex min-h-0 flex-1 flex-col">
          {children}
        </div>
      </div>
    </div>
  );
}

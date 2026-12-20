import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { Compass, X } from "lucide-react";
import {
	formatWorkbenchFocusCapsule,
	type WorkbenchActiveFocus,
} from "@vivy1024/novelfork-novel-plugin/pages/writing-workbench";

const EmbeddedNarratorDockHost = lazy(() =>
	import("@vivy1024/narrafork-runtime-bridge/frontend/narrator-panel").then(
		(module) => ({
			default: module.EmbeddedNarratorDockHost,
		}),
	),
);

import type {
	RuntimeFileOpenInterceptor,
	RuntimeToolResultAction,
} from "@vivy1024/narrafork-runtime-bridge/frontend/narrator-panel";

import { useColorScheme } from "@/hooks/use-color-scheme";

import { executeToolResultAction } from "../tool-results/actions";
import { renderToolResult } from "../tool-results/registry";
import { chapterNumberFromRuntimeFilePath } from "./chapter-file-open";
import type { ToolResultAction, ToolResultArtifact } from "../tool-results/types";
import type { RuntimeNarratorSummary } from "./product-contract";
import type { RuntimeNarratorRecord } from "./runtime-narrator-client";

export interface RuntimeNativeNarratorPanelMountProps {
	readonly narratorId: string;
	readonly bookId?: string;
	readonly hideDockTabs?: boolean;
	/** 结果卡上的「在画布打开」：由宿主（写作工作台）决定打开哪个资源；不给则不显示该按钮。 */
	readonly onOpenArtifact?: (artifact: ToolResultArtifact) => void;
	/** 叙述者面板要打开文件时先交给宿主；返回 true 表示宿主已处理，不再打开 Runtime 文件面板。 */
	readonly onOpenFile?: RuntimeFileOpenInterceptor;
}

export interface RuntimeNarratorPanelMountProps {
	readonly bookId: string;
	readonly narrator: RuntimeNarratorSummary;
	readonly onOpenArtifact?: (artifact: ToolResultArtifact) => void;
	/** 叙述者面板里点开本书章节时交给写作台打开；不给则仍用 Runtime 的文件面板。 */
	readonly onOpenChapter?: (chapterNumber: number) => void;
	/** 左中栏当前画布焦点（T2.4），用于展示紧凑跟随胶囊。 */
	readonly activeFocus?: WorkbenchActiveFocus | null;
	/** 作者是否手动暂停了画布跟随。 */
	readonly focusPaused?: boolean;
	/** 切换暂停/恢复画布跟随。 */
	readonly onToggleFocusPaused?: () => void;
	/** 工作台陪写栏已有会话入口，不重复展示 Dock 标签；独立对话保留原生操作。 */
	readonly hideDockTabs?: boolean;
}

export interface RuntimeStandaloneNarratorPanelMountProps {
	readonly narrator: RuntimeNarratorRecord;
}

function readHighlightMessageId(): string | undefined {
	if (typeof globalThis.location?.hash !== "string") return undefined;
	return globalThis.location.hash.startsWith("#msg-")
		? globalThis.location.hash.slice(5)
		: undefined;
}

/** The single unguarded Studio mount for the native NarraFork NarratorPanel. */
export function RuntimeNativeNarratorPanelMount({
	narratorId,
	bookId,
	hideDockTabs,
	onOpenArtifact,
	onOpenFile,
}: RuntimeNativeNarratorPanelMountProps) {
	const [highlightMessageId, setHighlightMessageId] = useState(
		readHighlightMessageId,
	);
	// 嵌入的叙述者面板跟随 Studio 的明暗开关，而不是系统设置。
	const colorScheme = useColorScheme();
	const onAction = useCallback(
		(action: ToolResultAction) => {
			if (!bookId) {
				return Promise.reject(new Error("当前对话没有关联作品，无法执行这项操作。"));
			}
			return executeToolResultAction(bookId, action);
		},
		[bookId],
	);
	const renderToolResultWithAction = useCallback(
		(input: {
			toolName: string;
			renderer: string;
			result: unknown;
			onAction?: (action: RuntimeToolResultAction) => Promise<unknown> | unknown;
		}) => renderToolResult({
			toolName: input.toolName,
			result: input.result,
			...(bookId ? { bookId } : {}),
			onAction: input.onAction ?? onAction,
			...(onOpenArtifact ? { onOpenArtifact } : {}),
		}),
		[bookId, onAction, onOpenArtifact],
	);

	useEffect(() => {
		const update = () => setHighlightMessageId(readHighlightMessageId());
		window.addEventListener("hashchange", update);
		window.addEventListener("popstate", update);
		return () => {
			window.removeEventListener("hashchange", update);
			window.removeEventListener("popstate", update);
		};
	}, []);

	return (
		<section
			className="h-full min-h-0 w-full overflow-hidden"
			data-testid="native-runtime-narrator-panel"
			data-narrator-id={narratorId}
			data-book-chat-host={bookId ? "true" : undefined}
			data-hide-dock-tabs={hideDockTabs ? "true" : undefined}
		>
			<Suspense
				fallback={
					<div
						role="status"
						className="grid h-full min-h-[160px] place-items-center p-4 text-sm text-muted-foreground"
					>
						正在加载对话…
					</div>
				}
			>
				<EmbeddedNarratorDockHost
					key={narratorId}
					narratorId={narratorId}
					highlightMessageId={highlightMessageId}
					toolResultRenderer={renderToolResultWithAction}
					{...(onOpenFile ? { onOpenFile } : {})}
					colorScheme={colorScheme}
				/>
			</Suspense>
		</section>
	);
}

/** Trusted book-bound guard. */
export function RuntimeNarratorPanelMount({
	bookId,
	narrator,
	onOpenArtifact,
	onOpenChapter,
	activeFocus,
	focusPaused = false,
	onToggleFocusPaused,
	hideDockTabs,
}: RuntimeNarratorPanelMountProps) {
	const bookRoot = narrator.cwd;
	// 章节在写作台里编辑（字数、结算、设定都在那边）；工具改动的对比视图仍交给 Runtime。
	const onOpenFile = useCallback<RuntimeFileOpenInterceptor>(
		(request) => {
			if (!onOpenChapter || request.toolEdit || request.deviceId !== "local") return false;
			const chapterNumber = chapterNumberFromRuntimeFilePath(request.filePath, bookRoot);
			if (chapterNumber === null) return false;
			onOpenChapter(chapterNumber);
			return true;
		},
		[bookRoot, onOpenChapter],
	);
	if (narrator.bookId !== bookId || narrator.capabilities.read !== true) {
		return (
			<p role="alert" className="p-4 text-sm text-destructive">
				这个对话不属于本作品，或已无法打开
			</p>
		);
	}
	const focusLabel = activeFocus ? formatWorkbenchFocusCapsule(activeFocus) : null;
	return (
		<div className="flex h-full min-h-0 w-full flex-col overflow-hidden">
			{focusLabel ? (
				<div
					data-testid="workbench-focus-capsule"
					className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-muted/30 px-2.5 py-1 text-xs"
				>
					<div className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
						<Compass className="size-3.5 shrink-0 text-primary/80" />
						{focusPaused ? (
							<span className="truncate">已暂停跟随画布</span>
						) : (
							<span className="truncate">
								当前跟随：<span className="font-medium text-foreground">{focusLabel}</span>
							</span>
						)}
					</div>
					{onToggleFocusPaused ? (
						focusPaused ? (
							<button
								type="button"
								onClick={onToggleFocusPaused}
								className="shrink-0 rounded px-1.5 py-0.5 text-2xs font-medium text-primary hover:bg-primary/10"
								aria-label="恢复跟随"
							>
								恢复
							</button>
						) : (
							<button
								type="button"
								onClick={onToggleFocusPaused}
								className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
								aria-label="暂停跟随"
								title="暂停跟随"
							>
								<X className="size-3.5" />
							</button>
						)
					) : null}
				</div>
			) : null}
			<div className="min-h-0 flex-1 overflow-hidden">
				<RuntimeNativeNarratorPanelMount
					narratorId={narrator.id}
					bookId={bookId}
					hideDockTabs={hideDockTabs}
					{...(onOpenArtifact ? { onOpenArtifact } : {})}
					{...(onOpenChapter ? { onOpenFile } : {})}
				/>
			</div>
		</div>
	);
}

/** Canonical standalone guard. Chapter-bound IDs must never bypass product binding. */
export function RuntimeStandaloneNarratorPanelMount({
	narrator,
}: RuntimeStandaloneNarratorPanelMountProps) {
	if (
		narrator.binding.kind !== "standalone" ||
		narrator.chapterId !== null ||
		narrator.type !== "primary" ||
		narrator.variant !== "primary"
	) {
		return (
			<p role="alert" className="p-4 text-sm text-destructive">
				这个对话无法单独打开
			</p>
		);
	}
	return (
		<RuntimeNativeNarratorPanelMount
			narratorId={narrator.id}
		/>
	);
}

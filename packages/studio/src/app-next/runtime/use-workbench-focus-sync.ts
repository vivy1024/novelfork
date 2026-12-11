import { useEffect, useRef } from "react";
import {
	workbenchFocusKey,
	type WorkbenchActiveFocus,
} from "@vivy1024/novelfork-novel-plugin/pages/writing-workbench";

import { runtimeJson } from "./auth";

export interface UseWorkbenchFocusSyncOptions {
	readonly bookId: string;
	readonly focus: WorkbenchActiveFocus | null;
	readonly paused: boolean;
	readonly debounceMs?: number;
}

/**
 * 将左中栏画布焦点防抖同步到产品 Runtime 的轻量焦点状态端点。
 * 暂停跟随或切书/卸载时主动上报 null，清空该书焦点段。
 */
export function useWorkbenchFocusSync({
	bookId,
	focus,
	paused,
	debounceMs = 150,
}: UseWorkbenchFocusSyncOptions): void {
	const lastSentKeyRef = useRef<string | null>(null);
	const effectiveFocus = paused ? null : focus;
	const nextKey = `${bookId}::${workbenchFocusKey(effectiveFocus)}`;

	useEffect(() => {
		if (!bookId) return;
		if (lastSentKeyRef.current === nextKey) return;

		const controller = new AbortController();
		const timer = setTimeout(() => {
			lastSentKeyRef.current = nextKey;
			// 产品路由挂在 /api/books/:bookId 下（见 novelfork-product-runtime 的 bookDomainRoutes）；
			// 曾误写成 /api/novelfork/books/…，每次打开写作台都 404，叙述者拿不到画布焦点。
			void runtimeJson(`/api/books/${encodeURIComponent(bookId)}/workbench-focus`, {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ focus: effectiveFocus }),
				signal: controller.signal,
			}).catch(() => {
				// 焦点同步属于体验增强，网络抖动时不打断写作主流程
			});
		}, debounceMs);

		return () => {
			clearTimeout(timer);
			controller.abort();
		};
	}, [bookId, effectiveFocus, nextKey, debounceMs]);
}

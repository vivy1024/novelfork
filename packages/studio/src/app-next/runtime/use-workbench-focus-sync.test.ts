import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runtimeJson = vi.fn(async () => ({ ok: true }));
vi.mock("./auth", () => ({ runtimeJson: (...args: unknown[]) => runtimeJson(...(args as [])) }));

import { useWorkbenchFocusSync } from "./use-workbench-focus-sync";

describe("useWorkbenchFocusSync", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		runtimeJson.mockClear();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("把焦点 PUT 到产品路由 /api/books/:bookId/workbench-focus（不是会 404 的 /api/novelfork/books/…）", () => {
		renderHook(() => useWorkbenchFocusSync({ bookId: "书 1", focus: null, paused: false }));
		vi.advanceTimersByTime(200);
		expect(runtimeJson).toHaveBeenCalledTimes(1);
		const [url, init] = runtimeJson.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe(`/api/books/${encodeURIComponent("书 1")}/workbench-focus`);
		expect(init.method).toBe("PUT");
		expect(JSON.parse(String(init.body))).toEqual({ focus: null });
	});
});

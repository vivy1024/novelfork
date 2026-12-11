import { afterEach, describe, expect, it } from "bun:test";
import {
	clearWorkbenchFocus,
	getWorkbenchFocus,
	setWorkbenchFocus,
	WORKBENCH_FOCUS_EXTENSION_ID,
	workbenchFocusExtension,
} from "./workbench-focus";

describe("workbench-focus service", () => {
	afterEach(() => {
		clearWorkbenchFocus();
	});

	it("stores focus per book and renders independent prompt extension", () => {
		setWorkbenchFocus("book-a", {
			zone: "01-foundation",
			zoneLabel: "立书",
			kind: "map",
			label: "杜陵镇详图",
			targetId: "map-duling",
		});

		const ext = workbenchFocusExtension("book-a");
		expect(ext).not.toBeNull();
		expect(ext?.id).toBe(WORKBENCH_FOCUS_EXTENSION_ID);
		expect(ext?.content).toContain("立书 · 杜陵镇详图");
		expect(ext?.content).toContain("map-duling");
		expect(workbenchFocusExtension("book-b")).toBeNull();
	});

	it("clears focus when paused (null payload) and truncates long excerpts", () => {
		const longExcerpt = "甲".repeat(500);
		setWorkbenchFocus("book-a", {
			zone: "03-writing",
			zoneLabel: "执笔",
			kind: "selection",
			label: "第 12 章正文选段",
			chapterNumber: 12,
			selectedExcerpt: longExcerpt,
		});

		const saved = getWorkbenchFocus("book-a");
		expect(saved?.selectedExcerpt?.length).toBe(300);
		expect(workbenchFocusExtension("book-a")?.content).toContain("第 12 章");

		setWorkbenchFocus("book-a", null);
		expect(getWorkbenchFocus("book-a")).toBeNull();
		expect(workbenchFocusExtension("book-a")).toBeNull();
	});
});

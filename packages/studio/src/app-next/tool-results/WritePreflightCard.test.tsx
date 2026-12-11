// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { WritePreflightCard } from "./WritePreflightCard";

describe("WritePreflightCard ContextReceipt", () => {
	it("renders author-friendly receipt headline collapsed by default and expands details on click", () => {
		render(
			<WritePreflightCard
				toolName="chapter.preflight"
				result={{
					data: {
						ok: true,
						chapterNumber: 12,
						resolvedDirective: "写林渊夜探杜陵镇",
						recentChapters: [],
						contextReceipt: {
							id: "abc1234567",
							asOfChapter: 11,
							headline: "这章带上了：角色当前状态（林渊当前状态）、2 条伏笔",
							categories: [
								{
									key: "state",
									label: "角色当前状态",
									items: ["林渊当前状态"],
									sharePercent: 60,
									approxChars: 450,
								},
							],
							foldedPointers: [
								{
									title: "陈年宗门旧事",
									categoryLabel: "前文关键事实",
									reason: "篇幅紧张，已转为回查指针",
								},
							],
							includesUnconfirmedVolumeSummary: true,
						},
					},
				}}
			/>,
		);

		expect(screen.getByTestId("write-preflight-context-receipt")).toBeTruthy();
		expect(screen.getByText(/这章带上了：角色当前状态/)).toBeTruthy();
		expect(screen.getByText(/截至第 11 章/)).toBeTruthy();
		expect(screen.getByText(/包含尚未确认的卷摘要/)).toBeTruthy();
		// Details collapsed by default
		expect(screen.queryByText(/陈年宗门旧事/)).toBeNull();

		// Click to expand details
		fireEvent.click(screen.getByRole("button", { name: /查看明细/ }));
		expect(screen.getByText(/陈年宗门旧事/)).toBeTruthy();
		expect(screen.getByText(/约 450 字 · 占 60%/)).toBeTruthy();
	});
});

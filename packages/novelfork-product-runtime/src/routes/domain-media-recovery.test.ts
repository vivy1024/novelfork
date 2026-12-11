import { describe, expect, test } from "bun:test";
import { getSharedMediaJobManager } from "@vivy1024/novelfork-novel-plugin/engine";
import { mediaJobManager, scheduleMediaJobRecovery } from "./domain";

function silentLog() {
	const lines: string[] = [];
	return {
		lines,
		log: {
			info: (...args: unknown[]) => lines.push(`info:${String(args[0])}`),
			warn: (...args: unknown[]) => lines.push(`warn:${String(args[0])}`),
			error: (...args: unknown[]) => lines.push(`error:${String(args[0])}`),
		},
	};
}

describe("媒体任务启动恢复", () => {
	test("domain.ts 把唯一的媒体任务管理器登记为共享实例（media_manage 工具复用它）", () => {
		expect(getSharedMediaJobManager()).toBe(mediaJobManager);
	});

	test("存储未就绪时退避重试，就绪后恢复一次并记录日志", async () => {
		let readyAfter = 3;
		let recoverCalls = 0;
		const { lines, log } = silentLog();
		const handle = scheduleMediaJobRecovery(
			{
				recoverPendingJobs: async () => {
					recoverCalls += 1;
					return { resumed: 1, markedFailed: 2, salvaged: 0, requeued: 0, lost: 0 };
				},
			},
			{ isStorageReady: () => --readyAfter <= 0, delaysMs: [0, 5, 5, 5, 5], log },
		);
		expect(await handle.done).toBe("recovered");
		expect(recoverCalls).toBe(1);
		expect(lines.some((line) => line.startsWith("info:") && line.includes("继续轮询 1 个"))).toBe(true);
	});

	test("一直未就绪时放弃并告警，不静默吞掉", async () => {
		let recoverCalls = 0;
		const { lines, log } = silentLog();
		const handle = scheduleMediaJobRecovery(
			{ recoverPendingJobs: async () => { recoverCalls += 1; return { resumed: 0, markedFailed: 0, salvaged: 0, requeued: 0, lost: 0 }; } },
			{ isStorageReady: () => false, delaysMs: [0, 5, 5], log },
		);
		expect(await handle.done).toBe("gave-up");
		expect(recoverCalls).toBe(0);
		expect(lines.some((line) => line.startsWith("warn:"))).toBe(true);
	});

	test("恢复本身抛错时记录错误日志", async () => {
		const { lines, log } = silentLog();
		const handle = scheduleMediaJobRecovery(
			{ recoverPendingJobs: async () => { throw new Error("boom"); } },
			{ isStorageReady: () => true, delaysMs: [0], log },
		);
		expect(await handle.done).toBe("failed");
		expect(lines.some((line) => line.startsWith("error:"))).toBe(true);
	});
});

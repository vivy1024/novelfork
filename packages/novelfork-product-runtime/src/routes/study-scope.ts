import { createHash } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import { resolveGlobalConfigDir } from "@vivy1024/novelfork-core";
import type { Context, Hono, Next } from "hono";

const STUDY = "/api/novelfork/study";

/** 对每一级先验再下钻，不允许通过目录链接或 Windows 联接点切换账号。 */
async function checkedDirectory(parent: string, name: string, create = false): Promise<string | undefined> {
	const path = join(parent, name);
	let info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
		return undefined;
	});
	if (!info) {
		if (!create) return;
		await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
			// 首次同时打开拆书、练笔时，目录可能已由另一个请求建立。
			if (error.code !== "EEXIST") throw error;
		});
		info = await lstat(path);
	}
	if (!info.isDirectory() || info.isSymbolicLink() || relative(path, await realpath(path))) {
		throw new Error("个人库目录不安全");
	}
	return path;
}

async function prepareStudyRoot(sub: string): Promise<string> {
	const home = resolveGlobalConfigDir();
	await mkdir(home, { recursive: true, mode: 0o700 });
	let root = await realpath(home);
	const account = createHash("sha256").update(sub).digest("hex");
	// 练笔取材会从父目录和祖父目录扫描兄弟库；这两级必须都在账号目录之内。
	for (const part of [".study", account, "private", "library"]) {
		root = (await checkedDirectory(root, part, true))!;
	}
	// 目录树与练笔列表有快速扫描路径，进入扫描前也要校验其固定入口。
	const practice = await checkedDirectory(root, "practice");
	if (practice) await checkedDirectory(practice, "sessions");
	const story = await checkedDirectory(root, "story");
	const library = story && await checkedDirectory(story, "dissect-library");
	if (library) {
		await checkedDirectory(library, "小说");
		await checkedDirectory(library, "知识书");
	}
	return root;
}

/** 只读取本请求中间件写入的可信上下文，绝不回退到书籍或客户端路径。 */
export function resolveStudyRoot(c: { get(key: string): unknown }): string {
	const root = c.get("novelforkStudyRoot");
	if (typeof root !== "string" || !root) throw new Error("个人库尚未初始化");
	return root;
}

export function mountStudyScope(app: Hono): void {
	app.use(`${STUDY}/*`, async (c: Context, next: Next) => {
		c.header("Cache-Control", "private, no-store");
		const sub = (c.get("user") as { sub?: unknown } | undefined)?.sub;
		if (typeof sub !== "string" || !sub.trim()) {
			return c.json({
				code: "UNAUTHENTICATED",
				error: "请先登录后再打开个人库。",
				explanation: {
					whatHappened: "本次请求没有有效登录身份。",
					whyItMatters: "个人拆书和练笔只对本人开放。",
					suggestedAction: "请重新登录后再试。",
				},
			}, 401);
		}
		try {
			c.set("novelforkStudyRoot", await prepareStudyRoot(sub));
		} catch {
			return c.json({
				code: "STUDY_STORAGE_UNAVAILABLE",
				error: "个人库暂不可用。",
				explanation: {
					whatHappened: "无法安全打开个人库目录。",
					whyItMatters: "为避免访问错误的资料，本次操作已停止。",
					suggestedAction: "请检查数据目录的权限和链接设置后重试。",
				},
			}, 503);
		}
		await next();
	});
	app.get(STUDY, (c: Context) => {
		// 浏览器草稿的命名空间不是存储路径，也不是访问个人库的凭证。
		const scopeId = createHash("sha256").update("novelfork:study:drafts:").update(resolveStudyRoot(c)).digest("hex");
		return c.json({ scopeId });
	});
}

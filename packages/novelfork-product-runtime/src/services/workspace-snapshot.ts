import { createHash } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

/** 目录版和增量对账共用文件观察戳。只用它提示刷新，不把它当成正文写入基准。 */
export interface WorkspaceSnapshot {
	stamp: string;
	files: Map<string, { stamp: string; mtime: number }>;
}

export async function workspaceSnapshot(root: string, resourceVersions: readonly unknown[]): Promise<WorkspaceSnapshot> {
	const paths = ["book.json", "chapters/index.json"];
	async function walk(dir: string) {
		const entries = await readdir(join(root, dir), { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			const path = `${dir}/${entry.name}`;
			if (entry.isDirectory()) await walk(path);
			else if (entry.isFile() && /\.md$/iu.test(entry.name)) paths.push(path);
		}
	}
	await Promise.all(["chapters", "story", "jingwei"].map(walk));
	paths.sort();
	const files: WorkspaceSnapshot["files"] = new Map();
	const hash = createHash("sha256");
	// 分批并行，不为长篇的每一个文件同时排队。目录顺序与 stat 完成顺序都不影响结果。
	for (let i = 0; i < paths.length; i += 48) {
		const batch = paths.slice(i, i + 48);
		const infos = await Promise.all(batch.map(path => stat(join(root, path), { bigint: true }).catch(() => null)));
		for (const [j, path] of batch.entries()) {
			const info = infos[j];
			if (!info?.isFile()) continue;
			const stamp = `${info.mtimeNs}:${info.ctimeNs}:${info.ino}:${info.size}`;
			// 先合回浮点毫秒再取整，与写索引时 Math.floor(stat.mtimeMs) 的临界舍入一致。
			const mtime = Math.floor(Number(info.mtimeMs) + Number(info.mtimeNs % 1_000_000n) / 1e6);
			files.set(path, { stamp, mtime });
			hash.update(JSON.stringify([path, stamp]));
		}
	}
	return { files, stamp: hash.update(JSON.stringify(resourceVersions)).digest("hex").slice(0, 32) };
}

import { isAbsolute, relative, resolve } from "node:path";

/**
 * Writing Skill 目录扫描/物化共用的符号链接防御辅助。
 *
 * 为什么单独成模块：loader.ts（同步扫描）与 project-storage.ts（异步扫描 + 物化复制 + 删除）
 * 都要回答同一个问题——「realpath 之后这个目标还在扫描根里面吗」。各写一份必然漂移；
 * 符号链接逃逸（junction/symlink 指向宿主机任意目录）是真实发生过的攻击面。
 */

/** Windows 盘符大小写归一化（D:\… 与 d:\… 是同一个路径）；POSIX 原样返回。 */
export function normalizeRealPathForCompare(path: string): string {
  if (process.platform === "win32") return path.toLowerCase();
  return path;
}

/**
 * targetReal 是否位于 rootReal 之内（含等于根自身）。
 * 入参必须是已经 realpath 解析过的真实路径；内部再经 resolve() 归一化分隔符与盘符。
 */
export function isPathInsideRoot(rootReal: string, targetReal: string): boolean {
  const normalize = normalizeRealPathForCompare;
  const root = normalize(resolve(rootReal));
  const target = normalize(resolve(targetReal));
  if (root === target) return true;
  const rel = relative(root, target);
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

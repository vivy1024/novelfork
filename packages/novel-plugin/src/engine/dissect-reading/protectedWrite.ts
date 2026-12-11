/**
 * Markdown + JSON 双重哈希手改保护。
 *
 * 每份拆书产物（精读批注 md / 架构报告 / 提炼卡 / 结构化 JSON）落盘时，
 * 在产物清单 `_artifacts.json` 里记录内容哈希 aiContentHash。
 * 当作者在阅读器或本地手改了某份产物导致当前文件哈希 ≠ aiContentHash 时，
 * 标记 userModified=true，后续 AI 重跑或更新默认拒绝静默覆盖——
 * 除非显式传 forceOverwriteUserEdits: true，此时自动留存 .bak 历史副本再覆盖。
 *
 * 本模块只做哈希、清单读写与备份编排；调用方负责产出内容与路径决策。
 */

import { mkdir, readFile, rename, writeFile, copyFile, readdir } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";

export interface ArtifactManifestEntry {
  /** AI 最后一次写入时的内容哈希（sha256 hex）。 */
  readonly aiContentHash: string;
  /** 产物类别（reading-annotation / reading-record / report / card / evidence / session / method-card / other）。 */
  readonly kind: string;
  /** 最近一次 AI 写入时间。 */
  readonly updatedAt: string;
}

export interface ArtifactManifest {
  readonly version: 1;
  readonly files: Record<string, ArtifactManifestEntry>;
}

export function contentHash(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function emptyManifest(): ArtifactManifest {
  return { version: 1, files: {} };
}

export async function readArtifactManifest(manifestPath: string): Promise<ArtifactManifest> {
  try {
    const parsed = JSON.parse(await readFile(manifestPath, "utf8")) as ArtifactManifest;
    if (parsed && parsed.version === 1 && parsed.files && typeof parsed.files === "object") return parsed;
    return emptyManifest();
  } catch {
    return emptyManifest();
  }
}

async function atomicWrite(absPath: string, content: string): Promise<void> {
  await mkdir(dirname(absPath), { recursive: true });
  const temp = join(dirname(absPath), `.protected-${randomUUID()}.tmp`);
  try {
    await writeFile(temp, content, "utf8");
    await rename(temp, absPath);
  } finally {
    try {
      const { rm } = await import("node:fs/promises");
      await rm(temp, { force: true });
    } catch {
      // 临时文件清理失败不影响主流程。
    }
  }
}

export interface ArtifactStatus {
  readonly exists: boolean;
  /** 文件哈希与清单里 AI 写入哈希不一致（或文件在清单之外），视为作者手改。 */
  readonly userModified: boolean;
  readonly currentHash?: string;
  readonly aiContentHash?: string;
}

/** 检查产物当前状态：不存在 / AI 原样 / 作者已手改。 */
export async function checkArtifactStatus(absPath: string, manifest: ArtifactManifest): Promise<ArtifactStatus> {
  let content: string;
  try {
    content = await readFile(absPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false, userModified: false };
    throw error;
  }
  const currentHash = contentHash(content);
  const entry = manifest.files[absPath];
  if (!entry) {
    // 清单里没有记录但文件存在：保守视为作者手改（不静默覆盖任何来路不明的内容）。
    return { exists: true, userModified: true, currentHash };
  }
  return {
    exists: true,
    userModified: entry.aiContentHash !== currentHash,
    currentHash,
    aiContentHash: entry.aiContentHash,
  };
}

export interface ProtectedWriteResult {
  readonly written: boolean;
  readonly skippedUserModified: boolean;
  /** forceOverwriteUserEdits=true 时留存的历史副本路径（相对传入 root 的 posix 风格或绝对路径，同输入）。 */
  readonly backupPath?: string;
  readonly contentHash?: string;
}

export interface ProtectedWriteOptions {
  /** 产物类别标签，记入清单。 */
  readonly kind: string;
  /** 显式覆盖作者手改：留存 .bak 副本后写入。 */
  readonly forceOverwriteUserEdits?: boolean;
  readonly now?: Date;
}

/** 按清单路径串行化写入：md 与 json 双产物同写一份清单，并行 rename 在 Windows 上会 EPERM 且互相丢更新。 */
const manifestQueues = new Map<string, Promise<unknown>>();

function enqueueManifest<T>(manifestPath: string, work: () => Promise<T>): Promise<T> {
  const key = resolve(manifestPath);
  const previous = manifestQueues.get(key) ?? Promise.resolve();
  const running = previous.catch(() => undefined).then(work);
  manifestQueues.set(key, running);
  return running.finally(() => {
    if (manifestQueues.get(key) === running) manifestQueues.delete(key);
  });
}

/**
 * 手改保护写入：
 * - 文件不存在或与 AI 哈希一致 → 直接原子写入并更新清单；
 * - 作者手改过且未显式授权 → 拒绝写入（skippedUserModified=true），内容原样保留；
 * - forceOverwriteUserEdits=true → 先把作者手改版复制为 `原名.YYYYMMDD-HHMMSS.bak`，再写入并更新清单。
 *
 * 清单文件自身不参与保护（它是机器台账）；md 与 json 产物走同一套哈希逻辑，构成双重保护。
 */
export async function writeProtectedArtifact(
  absPath: string,
  content: string,
  manifestPath: string,
  options: ProtectedWriteOptions,
): Promise<ProtectedWriteResult> {
  return enqueueManifest(manifestPath, async () => {
    const manifest = await readArtifactManifest(manifestPath);
    const status = await checkArtifactStatus(absPath, manifest);
    const hash = contentHash(content);

    if (status.exists && status.userModified && !options.forceOverwriteUserEdits) {
      return { written: false, skippedUserModified: true, contentHash: hash };
    }

    let backupPath: string | undefined;
    if (status.exists && status.userModified && options.forceOverwriteUserEdits) {
      const stamp = (options.now ?? new Date()).toISOString().replace(/[-:T]/g, "").slice(0, 14);
      backupPath = `${absPath}.${stamp}.bak`;
      await copyFile(absPath, backupPath);
    }

    await atomicWrite(absPath, content);
    const next: ArtifactManifest = {
      version: 1,
      files: {
        ...manifest.files,
        [absPath]: {
          aiContentHash: hash,
          kind: options.kind,
          updatedAt: (options.now ?? new Date()).toISOString(),
        },
      },
    };
    await atomicWrite(manifestPath, `${JSON.stringify(next, null, 2)}\n`);
    return { written: true, skippedUserModified: false, ...(backupPath ? { backupPath } : {}), contentHash: hash };
  });
}

/** 列出某目录下的 .bak 历史副本（供界面或排查使用）。 */
export async function listArtifactBackups(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile() && entry.name.endsWith(".bak")).map((entry) => entry.name).sort();
  } catch {
    return [];
  }
}

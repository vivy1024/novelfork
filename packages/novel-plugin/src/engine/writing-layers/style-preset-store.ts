import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";

import { writeFileAtomic } from "../writing-resource/atomic-write.js";
import {
  composeStyleGuide, createStylePreset, StyleFingerprintSchema, StylePresetSchema,
  type StyleFingerprint, type StylePreset,
} from "./style-preset.js";

export const STYLE_PRESET_RELATIVE_PATH = join("story", "style_preset.json");
export const LEGACY_STYLE_PROFILE_RELATIVE_PATH = join("story", "style_profile.json");
const STYLE_PRESET_HISTORY_DIR = join("story", ".history", "style-preset");
const MAX_STYLE_PRESET_HISTORY = 10;
const HISTORY_ID_PATTERN = /^[a-zA-Z0-9._-]+$/u;

export interface StylePresetHistoryEntry {
  readonly id: string;
  readonly savedAt: string;
  readonly revision: string;
  readonly bytes: number;
}

export class StylePresetError extends Error {
  constructor(message: string, readonly code: "STYLE_PRESET_CORRUPTED" | "STYLE_PRESET_CONFLICT" | "STYLE_PRESET_INVALID") {
    super(message);
    this.name = "StylePresetError";
  }
}

export interface LoadedStylePreset {
  readonly preset: StylePreset | null;
  readonly revision: string | null;
  readonly source: "preset" | "legacy" | "none";
  readonly guideText: string;
}

function revision(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

async function readOptional(path: string): Promise<string | null> {
  try { return await readFile(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function loadStylePreset(bookRoot: string): Promise<LoadedStylePreset> {
  const raw = await readOptional(join(bookRoot, STYLE_PRESET_RELATIVE_PATH));
  if (raw !== null) {
    try {
      const preset = StylePresetSchema.parse(JSON.parse(raw));
      return { preset, revision: revision(raw), source: "preset", guideText: composeStyleGuide(preset) };
    } catch {
      throw new StylePresetError("本书文风预设损坏，已保留原文件；请恢复有效版本后重试。", "STYLE_PRESET_CORRUPTED");
    }
  }
  const legacy = await readOptional(join(bookRoot, LEGACY_STYLE_PROFILE_RELATIVE_PATH));
  if (legacy === null) return { preset: null, revision: null, source: "none", guideText: "" };
  try {
    const fingerprint = StyleFingerprintSchema.parse(JSON.parse(legacy));
    return { preset: createStylePreset(fingerprint), revision: revision(legacy), source: "legacy", guideText: "" };
  } catch {
    throw new StylePresetError("旧文风指纹无法读取，已保留原文件；请检查或恢复后重试。", "STYLE_PRESET_CORRUPTED");
  }
}

// 同一服务进程内串行读改写，避免预设编辑与统计蒸馏互相覆盖。
const writes = new Map<string, Promise<void>>();
async function withStyleWrite<T>(bookRoot: string, operation: () => Promise<T>): Promise<T> {
  const absolute = resolve(bookRoot);
  // Windows 的目录大小写别名指向同一份预设，必须共用读改写队列。
  const key = process.platform === "win32" ? absolute.toLowerCase() : absolute;
  const previous = writes.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  const tail = previous.then(() => gate);
  writes.set(key, tail);
  await previous;
  try { return await operation(); }
  finally {
    release();
    if (writes.get(key) === tail) writes.delete(key);
  }
}

async function snapshotExistingPreset(bookRoot: string, existingRaw: string): Promise<void> {
  const historyDir = join(bookRoot, STYLE_PRESET_HISTORY_DIR);
  await mkdir(historyDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
  const shortRev = revision(existingRaw).slice(0, 8);
  const fileName = `${stamp}_${shortRev}.json`;
  await writeFileAtomic(join(historyDir, fileName), existingRaw);
  const entries = (await readdir(historyDir).catch((error) => {
    console.warn(`[writing-layers] 历史快照目录读取失败（snapshotExistingPreset），跳过快照清理：${error instanceof Error ? error.message : String(error)}`);
    return [];
  }))
    .filter((name) => name.endsWith(".json"))
    .sort()
    .reverse();
  for (const stale of entries.slice(MAX_STYLE_PRESET_HISTORY)) {
    await unlink(join(historyDir, stale)).catch(() => {});
  }
}

async function writePreset(bookRoot: string, preset: StylePreset): Promise<LoadedStylePreset> {
  const dir = join(bookRoot, "story");
  await mkdir(dir, { recursive: true });
  const targetPath = join(bookRoot, STYLE_PRESET_RELATIVE_PATH);
  const raw = `${JSON.stringify(preset, null, 2)}\n`;
  const previousRaw = await readOptional(targetPath);
  if (previousRaw !== null && previousRaw !== raw) {
    // 快照失败不阻断本次写入（写入本身仍原子），但绝不能静默吞掉——
    // 作者依赖历史快照回滚文风预设，失败必须留痕可查。
    await snapshotExistingPreset(bookRoot, previousRaw).catch((error) => {
      console.warn(`[writing-layers] 文风预设历史快照失败，旧版本将不可回滚：${error instanceof Error ? error.message : String(error)}`);
    });
  }
  // 原子写（fsync + rename，Windows 瞬时占用自动重试）：写入中断时文风预设只会是旧版或新版。
  await writeFileAtomic(targetPath, raw);
  return { preset, revision: revision(raw), source: "preset", guideText: composeStyleGuide(preset) };
}

export async function listStylePresetHistory(bookRoot: string): Promise<StylePresetHistoryEntry[]> {
  const historyDir = join(bookRoot, STYLE_PRESET_HISTORY_DIR);
  const files = (await readdir(historyDir).catch(() => []))
    .filter((name) => name.endsWith(".json"))
    .sort()
    .reverse();
  const entries: StylePresetHistoryEntry[] = [];
  for (const file of files) {
    const raw = await readOptional(join(historyDir, file));
    if (raw === null) continue;
    const id = file.slice(0, -".json".length);
    const stampMatch = id.match(/^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)/u);
    const savedAt = stampMatch
      ? stampMatch[1]!.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/u, "T$1:$2:$3.$4Z")
      : "";
    entries.push({ id, savedAt, revision: revision(raw), bytes: Buffer.byteLength(raw, "utf8") });
  }
  return entries;
}

export async function restoreStylePresetFromHistory(
  bookRoot: string,
  historyId: string,
): Promise<LoadedStylePreset> {
  const cleanId = historyId.trim();
  if (!cleanId || !HISTORY_ID_PATTERN.test(cleanId)) {
    throw new StylePresetError("历史快照 ID 不合法。", "STYLE_PRESET_INVALID");
  }
  return withStyleWrite(bookRoot, async () => {
    const raw = await readOptional(join(bookRoot, STYLE_PRESET_HISTORY_DIR, `${cleanId}.json`));
    if (raw === null) {
      throw new StylePresetError(`找不到文风预设历史快照「${cleanId}」。`, "STYLE_PRESET_INVALID");
    }
    let parsed: StylePreset;
    try {
      parsed = StylePresetSchema.parse(JSON.parse(raw));
    } catch {
      throw new StylePresetError("目标历史快照格式无效，无法恢复。", "STYLE_PRESET_CORRUPTED");
    }
    return writePreset(bookRoot, parsed);
  });
}

export async function saveStylePreset(bookRoot: string, value: unknown, expectedRevision: string | null): Promise<LoadedStylePreset> {
  const parsed = StylePresetSchema.safeParse(value);
  if (!parsed.success) throw new StylePresetError("文风预设格式无效，请检查字段、来源证据与审核状态。", "STYLE_PRESET_INVALID");
  return withStyleWrite(bookRoot, async () => {
    const current = await loadStylePreset(bookRoot);
    if (expectedRevision !== current.revision) {
      throw new StylePresetError("文风预设已被更新；请重新载入，再合并你的修改。", "STYLE_PRESET_CONFLICT");
    }
    return writePreset(bookRoot, parsed.data);
  });
}

/** 作者主动提取统计时只更新指纹，已确认的写法、来源与范文不丢。 */
export async function updateStyleFingerprint(bookRoot: string, value: unknown): Promise<LoadedStylePreset> {
  const fingerprint = StyleFingerprintSchema.parse(value);
  return withStyleWrite(bookRoot, async () => {
    const current = await loadStylePreset(bookRoot);
    return writePreset(bookRoot, { ...(current.preset ?? createStylePreset()), fingerprint });
  });
}

export async function readStyleFingerprint(bookRoot: string): Promise<StyleFingerprint | null> {
  return (await loadStylePreset(bookRoot)).preset?.fingerprint ?? null;
}

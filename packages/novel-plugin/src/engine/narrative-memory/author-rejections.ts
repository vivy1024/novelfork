/**
 * 作者否决记忆：作者对 AI 建议说过「不要」的，下次不再提。
 *
 * 作者原话（2026-12-01）：伏笔、主线转折这类故事决策由作者定，AI 只给建议并询问；作者否决过的建议，AI 下次不该再提。
 * 覆盖四类建议：
 * - foreshadow-suggestion：章后结算返回的伏笔埋设 / 回收建议，键 = 规范化的伏笔名；
 * - story-decision：章后结算的故事走向确认（死亡 / 身份揭晓 / 主线转折 / 阵营反转），键 = 规范化的「主体|种类」；
 * - writing-suggestion：叙述者给的写作建议，键 = 规范化的建议标题；
 * - stage-shift-candidate：世界地图换地图候选（拆书初筛或卷纲推导），键 = 规范化的「舞台名|起始章」或「来源|舞台名」。
 *
 * 存储：narrative_author_rejection（迁移 0045，同步建表见 ensureAuthorRejectionSchema）。
 * 只记作者裁决，不存检测结果；同一键重复记录幂等。
 */
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { normalizeText } from "../jingwei/entry-identity.js";

export const AUTHOR_REJECTION_KINDS = [
  "foreshadow-suggestion",
  "story-decision",
  "writing-suggestion",
  "stage-shift-candidate",
] as const;
export type AuthorRejectionKind = (typeof AUTHOR_REJECTION_KINDS)[number];

export interface AuthorRejection {
  readonly id: string;
  readonly bookId: string;
  readonly kind: AuthorRejectionKind;
  /** 规范化键（去空白、标点、括注差异，小写）。 */
  readonly key: string;
  /** 作者否决时的原文（建议标题 / 摘要），便于回看。 */
  readonly text: string;
  readonly chapterNumber?: number;
  readonly createdAt: string;
}

export interface RecordAuthorRejectionInput {
  readonly bookId: string;
  readonly kind: AuthorRejectionKind;
  /** 未规范化的键；缺省时用 text 规范化。 */
  readonly key?: string;
  readonly text: string;
  readonly chapterNumber?: number;
  readonly now?: () => Date;
}

export function isAuthorRejectionKind(value: unknown): value is AuthorRejectionKind {
  return typeof value === "string" && (AUTHOR_REJECTION_KINDS as readonly string[]).includes(value);
}

/** 规范化否决键：标题措辞的空白、标点、括注差异不算不同的建议。 */
export function normalizeRejectionKey(raw: string): string {
  return normalizeText(raw.replace(/[（(][^）)]*[）)]\s*$/u, ""));
}

/** 故事走向确认的键：同一主体同一种决策（例如「林远|death」）。 */
export function storyDecisionRejectionKey(subject: string, kind: string): string {
  return `${normalizeRejectionKey(subject)}|${kind}`;
}

/**
 * 换地图候选的规范化否决键：同一舞台名（及可选来源或起始章）归并为一个稳定键，
 * 避免措辞标点微调导致作者点过「不是换图」后又重复冒出来。
 */
export function stageShiftCandidateRejectionKey(
  stageLabel: string,
  options?: { readonly source?: "dissect" | "outline"; readonly chapter?: number },
): string {
  const base = normalizeRejectionKey(stageLabel);
  if (!base) return "";
  const parts = [base];
  if (options?.source) parts.push(options.source);
  if (typeof options?.chapter === "number" && Number.isInteger(options.chapter) && options.chapter > 0) {
    parts.push(`ch${options.chapter}`);
  }
  return parts.length === 1 ? base : parts.join("|");
}

const ensured = new WeakSet<StorageDatabase>();

export function ensureAuthorRejectionSchema(storage: StorageDatabase): void {
  if (ensured.has(storage)) return;
  // 与迁移 0045 一致：不建 book 外键（认领的旧书不一定有 book 行），删书时按 book_id 统一清理。
  storage.sqlite.exec(`
    CREATE TABLE IF NOT EXISTS narrative_author_rejection (
      id TEXT PRIMARY KEY NOT NULL,
      book_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      rejection_key TEXT NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      chapter_number INTEGER,
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_narrative_author_rejection_key
      ON narrative_author_rejection(book_id, kind, rejection_key);
  `);
  ensured.add(storage);
}

interface RejectionRow {
  id: string;
  bookId: string;
  kind: string;
  rejectionKey: string;
  text: string;
  chapterNumber: number | null;
  createdAt: string;
}

function toRecord(row: RejectionRow): AuthorRejection | null {
  if (!isAuthorRejectionKind(row.kind)) return null;
  return {
    id: row.id,
    bookId: row.bookId,
    kind: row.kind,
    key: row.rejectionKey,
    text: row.text,
    ...(row.chapterNumber !== null ? { chapterNumber: row.chapterNumber } : {}),
    createdAt: row.createdAt,
  };
}

const SELECT = `
  SELECT id, book_id AS bookId, kind, rejection_key AS rejectionKey, text,
    chapter_number AS chapterNumber, created_at AS createdAt
  FROM narrative_author_rejection
`;

/** 记录一次作者否决；同书同种同键已存在时返回既有记录（幂等）。 */
export function recordAuthorRejection(storage: StorageDatabase, input: RecordAuthorRejectionInput): AuthorRejection {
  ensureAuthorRejectionSchema(storage);
  const text = input.text.trim().slice(0, 400);
  const key = input.key?.includes("|") ? input.key.trim() : normalizeRejectionKey(input.key ?? text);
  if (!input.bookId.trim()) throw new Error("记录作者否决缺少 bookId。");
  if (!key) throw new Error("记录作者否决缺少可识别的标题或键。");
  const createdAt = (input.now?.() ?? new Date()).toISOString();
  const id = `rej:${input.kind}:${key}`.slice(0, 200);
  storage.sqlite.prepare(`
    INSERT INTO narrative_author_rejection (id, book_id, kind, rejection_key, text, chapter_number, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(book_id, kind, rejection_key) DO NOTHING
  `).run(`${input.bookId}:${id}`, input.bookId, input.kind, key, text, input.chapterNumber ?? null, createdAt);
  const row = storage.sqlite.prepare<RejectionRow>(`${SELECT} WHERE book_id = ? AND kind = ? AND rejection_key = ?`)
    .get(input.bookId, input.kind, key);
  const record = row ? toRecord(row) : null;
  if (!record) throw new Error("作者否决写入后读不回。");
  return record;
}

/** 某条建议是否被作者否决过。key 传未规范化的标题即可（含「|」的复合键原样比对）。 */
export function isRejected(storage: StorageDatabase, bookId: string, kind: AuthorRejectionKind, key: string): boolean {
  return loadRejectedKeys(storage, bookId, kind).has(key.includes("|") ? key.trim() : normalizeRejectionKey(key));
}

/** 一次读出某种否决的全部键，供批量过滤。表不存在或读取失败时返回空集（不阻断建议）。 */
export function loadRejectedKeys(storage: StorageDatabase, bookId: string, kind: AuthorRejectionKind): Set<string> {
  try {
    ensureAuthorRejectionSchema(storage);
    return new Set(
      storage.sqlite.prepare<{ rejectionKey: string }>(
        `SELECT rejection_key AS rejectionKey FROM narrative_author_rejection WHERE book_id = ? AND kind = ?`,
      ).all(bookId, kind).map((row) => row.rejectionKey),
    );
  } catch {
    return new Set();
  }
}

export function listRejections(storage: StorageDatabase, bookId: string, kind?: AuthorRejectionKind): AuthorRejection[] {
  ensureAuthorRejectionSchema(storage);
  const rows = kind
    ? storage.sqlite.prepare<RejectionRow>(`${SELECT} WHERE book_id = ? AND kind = ? ORDER BY created_at DESC`).all(bookId, kind)
    : storage.sqlite.prepare<RejectionRow>(`${SELECT} WHERE book_id = ? ORDER BY created_at DESC`).all(bookId);
  return rows.map(toRecord).filter((item): item is AuthorRejection => item !== null);
}

/**
 * 撤销一条否决记录：按 book_id + id 精准删除，绝不跨书误删（id 虽带书前缀，仍以两列联合判定为准）。
 * 返回是否真正删掉了行；找不到时返回 false，由调用方决定 404 语义。
 */
export function removeAuthorRejection(storage: StorageDatabase, bookId: string, id: string): boolean {
  ensureAuthorRejectionSchema(storage);
  const trimmedBookId = bookId.trim();
  const trimmedId = id.trim();
  if (!trimmedBookId || !trimmedId) return false;
  const result = storage.sqlite.prepare(
    "DELETE FROM narrative_author_rejection WHERE book_id = ? AND id = ?",
  ).run(trimmedBookId, trimmedId);
  return result.changes > 0;
}

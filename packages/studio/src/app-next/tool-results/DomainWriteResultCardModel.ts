/**
 * 领域写类结果卡的数据解析、精确撤销凭据核验与历史快照归一化模型（A0.1）。
 */
import { buildBookScopedApiPath } from "../backend-contract/api-paths";
import { runtimeJson } from "../runtime/auth";
import { asRecord, getNumber, getString } from "./types";

export interface EntryUndoCredentials {
  readonly writeBeforeRevisionId: string;
  readonly expectedVersion: number;
}

export interface DomainWriteEntryItem {
  readonly entryId: string;
  readonly action: string;
  readonly title: string;
  readonly category: string;
  readonly undoCandidate: boolean;
  readonly credentials: EntryUndoCredentials | null;
}

export type EntryRevertOutcome =
  | { readonly status: "reverted" }
  | { readonly status: "conflict"; readonly message: string }
  | { readonly status: "missing-credentials"; readonly message: string }
  | { readonly status: "failed"; readonly message: string };

export interface RevisionApiItem {
  readonly id: string;
  readonly contentMd: string;
  readonly snapshotTitle: string;
  readonly snapshotVersion: number | null;
  readonly fields: Record<string, unknown>;
  readonly reason: string;
  readonly changedBy: string;
  readonly createdAt: number;
}

export interface LiveEntrySnapshot {
  readonly id: string;
  readonly title: string;
  readonly contentMd: string;
  readonly version: number | null;
  readonly fields: Record<string, unknown>;
}

export const ACTION_LABELS: Record<string, string> = {
  created: "新建",
  create: "新建",
  updated: "更新",
  update: "更新",
  deleted: "删除",
  delete: "删除",
  retired: "退役",
  retire: "退役",
  reverted: "回滚",
  revert: "回滚",
  conflict: "待核对",
  plant: "埋设",
  payoff: "兑现",
  set: "切换",
};

export const CHANGED_BY_LABELS: Record<string, string> = {
  user: "作者保存",
  agent: "AI 写入",
  "agent-write": "AI 写入",
  "hooks.manage": "伏笔变更",
  "lore.relate": "关系记录",
  "auto-settle": "章后结算",
  "agent-revert": "历史回退",
  "agent-retire": "条目退役",
};

export const UNDO_PROGRESS_SCOPES = ["jingwei", "hooks", "world-map", "outline", "memory"] as const;

export function positiveSafeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

function readEntryIds(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim())
    : [];
}

function isAsciiSlugMessage(text: string): boolean {
  return /^[A-Za-z0-9_.:-]+$/u.test(text.trim());
}

export function errorStatusAndCode(error: unknown): { status: number | null; code: string; rawMessage: string } {
  const status = typeof (error as { status?: unknown })?.status === "number"
    ? ((error as { status: number }).status)
    : null;
  const code = typeof (error as { code?: unknown })?.code === "string"
    ? (error as { code: string }).code
    : "";
  const rawMessage = error instanceof Error ? error.message.trim() : "";
  return { status, code, rawMessage };
}

export function friendlyRevertError(error: unknown, fallback: string): string {
  const { status, code, rawMessage } = errorStatusAndCode(error);
  if (status === 409 || code === "ENTRY_VERSION_CONFLICT") {
    return "你在这次修改后又改过该条目，已保留你的最新内容，未覆盖。";
  }
  if (status === 404 || code === "JINGWEI_ENTRY_NOT_FOUND") {
    return "找不到对应的条目或写前历史快照，未改动当前内容。";
  }
  if (rawMessage && !isAsciiSlugMessage(rawMessage)) return rawMessage;
  return fallback;
}

export function friendlyMethodUndoError(error: unknown): string {
  const { status, code, rawMessage } = errorStatusAndCode(error);
  if (status === 409 || code === "writing-method-conflict" || rawMessage === "writing-method-conflict") {
    return "本书写作法在之后已调整过，为保留你的当前设置，未自动切回。";
  }
  if (
    code === "expected-method-id-required"
    || rawMessage === "expected-method-id-required"
    || code === "method-id-required"
    || rawMessage === "method-id-required"
  ) {
    return "缺少切换前后的写作法核验凭据，未自动覆盖当前设置。";
  }
  if (rawMessage && !isAsciiSlugMessage(rawMessage)) return rawMessage;
  return "切回原写作法没有成功，请稍后再试。";
}

function isUndoCandidateAction(canonical: string, action: string): boolean {
  if (canonical === "jingwei.write") return action === "updated" || action === "update";
  if (canonical === "hooks.manage") return action === "payoff";
  return false;
}

export function skipReasonForAction(action: string): string {
  switch (action) {
    case "created":
    case "create":
      return "新建条目没有写前历史版本，已跳过";
    case "deleted":
    case "delete":
      return "删除操作无法通过历史快照自动还原，已跳过";
    case "retired":
    case "retire":
      return "退役操作不通过自动回退还原，已跳过";
    case "conflict":
      return "该条目当时未覆盖你的内容，无需回退";
    default:
      return "该项不支持自动回退，已跳过";
  }
}

function extractCredentials(
  record: Record<string, unknown>,
  trustedBookId: string,
): EntryUndoCredentials | null {
  const itemBookId = getString(record.bookId).trim();
  if (trustedBookId && itemBookId && itemBookId !== trustedBookId) return null;
  const writeBeforeRevisionId = getString(record.writeBeforeRevisionId).trim();
  const expectedVersion = positiveSafeInteger(record.version) ?? positiveSafeInteger(record.expectedVersion);
  if (!writeBeforeRevisionId || expectedVersion === null) return null;
  return { writeBeforeRevisionId, expectedVersion };
}

/** 解析可信 bookId：宿主上下文优先；若载荷内声明了不同 bookId，按跨书不匹配失败关闭。 */
export function resolveTrustedBookId(
  contextBookId: string | undefined,
  payload: Record<string, unknown>,
): string {
  const hostId = getString(contextBookId).trim();
  const payloadId = (getString(payload.bookId) || getString(asRecord(payload.book)?.id)).trim();
  if (hostId && payloadId && hostId !== payloadId) return "";
  return hostId || payloadId;
}

/** 从真实 Runtime 工具输出解析出逐条经纬/伏笔写入记录及其精确撤销凭据。 */
export function parseDomainWriteItems(
  canonical: string,
  payload: Record<string, unknown>,
  trustedBookId: string,
): DomainWriteEntryItem[] {
  if (canonical !== "jingwei.write" && canonical !== "hooks.manage") return [];
  const topAction = getString(payload.action).trim();
  const defaultCategory = canonical === "hooks.manage" ? "foreshadowing" : getString(payload.category).trim();

  if (Array.isArray(payload.results) && payload.results.length > 0) {
    const out: DomainWriteEntryItem[] = [];
    for (const raw of payload.results) {
      const rec = asRecord(raw);
      if (!rec) continue;
      const entryId = (getString(rec.entryId) || getString(rec.hookId)).trim();
      if (!entryId) continue;
      const action = getString(rec.action).trim() || topAction;
      const undoCandidate = isUndoCandidateAction(canonical, action);
      out.push({
        entryId,
        action,
        title: getString(rec.title).trim(),
        category: getString(rec.category).trim() || defaultCategory,
        undoCandidate,
        credentials: undoCandidate ? extractCredentials(rec, trustedBookId) : null,
      });
    }
    if (out.length > 0) return out;
  }

  const explicitIds = [
    ...(getString(payload.entryId).trim() ? [getString(payload.entryId).trim()] : []),
    ...(getString(payload.hookId).trim() ? [getString(payload.hookId).trim()] : []),
    ...readEntryIds(payload.entryIds),
  ].filter((id, index, all) => id.length > 0 && all.indexOf(id) === index);

  if (explicitIds.length === 0) return [];

  // 多条裸 entryIds 没有逐条写前快照与写后版本时，绝不把顶层单条凭据套用到多条记录上。
  const allowTopLevelCredentials = explicitIds.length === 1;
  const undoCandidate = isUndoCandidateAction(canonical, topAction);
  const topTitle = (getString(payload.title) || getString(payload.description)).trim();

  return explicitIds.map((entryId, index) => ({
    entryId,
    action: topAction,
    title: index === 0 ? topTitle : "",
    category: defaultCategory,
    undoCandidate,
    credentials: undoCandidate && allowTopLevelCredentials ? extractCredentials(payload, trustedBookId) : null,
  }));
}

/**
 * 精确回退单条经纬/伏笔变更：强制校验 writeBeforeRevisionId 与 expectedVersion。
 * 缺少任一凭据立即失败关闭，绝不退化为「拉最新历史盲目覆盖」。
 */
export async function revertEntryWithCredentials(
  bookId: string,
  entryId: string,
  credentials: EntryUndoCredentials | null | undefined,
): Promise<EntryRevertOutcome> {
  const trimmedBookId = bookId.trim();
  const trimmedEntryId = entryId.trim();
  const revisionId = credentials?.writeBeforeRevisionId?.trim() ?? "";
  const expectedVersion = credentials ? positiveSafeInteger(credentials.expectedVersion) : null;
  if (!trimmedBookId || !trimmedEntryId || !revisionId || expectedVersion === null) {
    return {
      status: "missing-credentials",
      message: "缺少本次写入的写前修订或版本凭据，为保护后续修改未自动回退。",
    };
  }
  try {
    const payload = await runtimeJson<{ ok?: boolean }>(
      buildBookScopedApiPath(trimmedBookId, "jingwei", "entries", trimmedEntryId, "revert"),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ revisionId, expectedVersion }),
      },
    );
    if (payload?.ok === true) return { status: "reverted" };
    return { status: "failed", message: "回退没有成功，未改动当前内容。" };
  } catch (error) {
    const { status, code } = errorStatusAndCode(error);
    if (status === 409 || code === "ENTRY_VERSION_CONFLICT") {
      return {
        status: "conflict",
        message: friendlyRevertError(error, "你在这次修改后又改过该条目，已保留你的最新内容，未覆盖。"),
      };
    }
    return {
      status: "failed",
      message: friendlyRevertError(error, "撤销失败，请稍后重试。"),
    };
  }
}

/** 撤销一次写作法切换：必须附带 expectedMethodId（当次切换后的方法 ID），缺失则拒绝发送。 */
export async function restoreWritingMethod(
  bookId: string,
  methodId: string,
  expectedMethodId: string,
): Promise<void> {
  const trimmedBookId = bookId.trim();
  const trimmedMethodId = methodId.trim();
  const trimmedExpected = expectedMethodId.trim();
  if (!trimmedBookId || !trimmedMethodId) {
    throw new Error("缺少原写作法信息，无法切回。");
  }
  if (!trimmedExpected) {
    throw new Error("缺少本次切换后的写作法核验凭据，为避免覆盖你之后的设置，未自动切回。");
  }
  const payload = await runtimeJson<{ error?: unknown }>(
    buildBookScopedApiPath(trimmedBookId, "writing-method"),
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ methodId: trimmedMethodId, expectedMethodId: trimmedExpected }),
    },
  );
  if (!payload || payload.error != null) {
    throw new Error("切回原写作法没有成功，请稍后再试。");
  }
}

export function normalizeRevisionRow(raw: unknown): RevisionApiItem | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const id = getString(rec.id).trim();
  if (!id) return null;
  const snapshot = asRecord(rec.snapshot);
  const snapshotFields = asRecord(snapshot?.fields) ?? {};
  const snapshotContent = snapshot ? getString(snapshot.contentMd) : "";
  const contentMd = snapshotContent || getString(rec.content_md);
  return {
    id,
    contentMd,
    snapshotTitle: snapshot ? getString(snapshot.title) : "",
    snapshotVersion: snapshot ? positiveSafeInteger(snapshot.version) : null,
    fields: snapshotFields,
    reason: getString(rec.reason),
    changedBy: getString(rec.changed_by),
    createdAt: getNumber(rec.created_at) ?? 0,
  };
}

export function normalizeLiveEntry(raw: unknown): LiveEntrySnapshot | null {
  const wrapper = asRecord(raw);
  const entry = asRecord(wrapper?.entry) ?? wrapper;
  if (!entry) return null;
  const id = getString(entry.id).trim();
  if (!id) return null;
  return {
    id,
    title: getString(entry.title),
    contentMd: getString(entry.contentMd) || getString(entry.content_md),
    version: positiveSafeInteger(entry.version),
    fields: asRecord(entry.fields) ?? {},
  };
}

export function formatShortFieldSummary(fields: Record<string, unknown>): string {
  const pairs = Object.entries(fields)
    .filter(([key, value]) => key !== "stagingId" && key !== "sourceRefs" && value !== undefined && value !== null && value !== "")
    .slice(0, 4)
    .map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
  return pairs.join(" · ");
}

export function formatRevisionTime(timestamp: number): string {
  if (!timestamp || !Number.isFinite(timestamp)) return "";
  try {
    return new Date(timestamp).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

import {
  writingProgressBookId,
  writingProgressMatchesScope,
  type WritingProgressDetail,
  type WritingProgressScope,
} from "@vivy1024/novelfork-novel-plugin/pages/writing-workbench/writing-progress-event";

export const LIVE_CHAPTER_REFRESH_REASON = "narrator-chapter-write";

/** 只处理会影响当前目录的外部变更；无范围的旧事件仍按全书刷新。 */
export function shouldReloadWorkspaceForProgress(event: Event, bookId: string): boolean {
  const source = writingProgressBookId(event);
  if (source && source !== bookId) return false;
  const reason = (event as CustomEvent<WritingProgressDetail>).detail?.reason;
  // 保存已合入回包，结果卡挂载不是新写入，工具和流式写入由完成回调决定是否先重拉。
  if (reason === "chapter-save" || reason === "chapter.commit" || reason === LIVE_CHAPTER_REFRESH_REASON
    || reason?.startsWith("narrator-tool:")) return false;
  return writingProgressMatchesScope(event, ["chapter", "settings"]);
}

export interface CompletedDomainToolSyncEvent {
  readonly toolName: string;
  readonly canonicalToolName: string;
  readonly toolUseId: string;
  readonly scopes: readonly WritingProgressScope[];
  /** 是否需要同时静默重拉工作区资源列表（例如章节提交、整段删章、拆书导入）。 */
  readonly reloadWorkspace: boolean;
  /** 工具的 action 入参（可识别时），供细粒度筛选。 */
  readonly action?: string;
  readonly practice?: WritingProgressDetail["practice"];
}

/**
 * memory.events 各动作的波及域：
 * - 事实/事件写操作与撤销（create/approve/reject/bulk_approve/undo_fact/reject_suggestion）→ 记忆域全家；
 * - config_update / config_rollback → 派发 memory（注入配置影响召回与预算），不需要 hooks/jingwei；
 * - list / config_read / config_history 是只读查询，不派发。
 */
const MEMORY_EVENTS_WRITE_SCOPES = ["memory", "hooks", "jingwei"] as const;
const MEMORY_EVENTS_CONFIG_SCOPES = ["memory"] as const;
const MEMORY_EVENTS_WRITE_ACTIONS = new Set([
  "create",
  "approve",
  "reject",
  "bulk_approve",
  "undo_fact",
  "reject_suggestion",
]);

function resolveMemoryEventsAction(rawInput: unknown): {
  readonly action?: string;
  readonly scopes: readonly WritingProgressScope[];
} | null {
  const input = rawInput && typeof rawInput === "object" ? rawInput as Record<string, unknown> : undefined;
  const action = typeof input?.action === "string" ? input.action.trim().toLowerCase() : "";
  if (!action) {
    // 帧里拿不到 action（例如订阅中途才挂上）：保守派发写操作域，宁可多刷不漏刷。
    return { scopes: MEMORY_EVENTS_WRITE_SCOPES };
  }
  if (MEMORY_EVENTS_WRITE_ACTIONS.has(action)) return { action, scopes: MEMORY_EVENTS_WRITE_SCOPES };
  if (action === "config_update" || action === "config_rollback") return { action, scopes: MEMORY_EVENTS_CONFIG_SCOPES };
  // list / config_read / config_history 与其余只读动作：无变更，不派发。
  return null;
}

/**
 * 将线上工具名（如 `jingwei_write`）或规范点号名（如 `jingwei.write`）统一转为规范名，
 * 并映射其修改所波及的前端工作台业务域。只读查询类工具返回 null，避免无谓重拉。
 */
const DOMAIN_WRITE_TOOL_SCOPES: Readonly<
  Record<string, { readonly scopes: readonly WritingProgressScope[]; readonly reloadWorkspace?: boolean }>
> = {
  "chapter.commit": {
    scopes: ["chapter", "memory", "outline", "hooks", "world-map"],
    reloadWorkspace: true,
  },
  "chapter.discard_range": {
    scopes: ["chapter", "memory", "outline", "hooks", "world-map"],
    reloadWorkspace: true,
  },
  "chapter.propose_selection": {
    scopes: ["chapter"],
  },
  "jingwei.write": {
    scopes: ["jingwei", "world-map", "outline", "hooks"],
  },
  "outline.volume": {
    scopes: ["outline", "jingwei"],
  },
  "hooks.manage": {
    scopes: ["hooks", "jingwei", "outline", "memory"],
  },
  "memory.settle": {
    scopes: ["memory", "chapter", "hooks", "world-map", "jingwei"],
  },
  // memory.events 的波及域按 action 细分（见 resolveMemoryEventsAction），这里只是兜底标记。
  "memory.events": {
    scopes: ["memory"],
  },
  "character.inspect": {
    scopes: ["jingwei", "memory"],
  },
  "style.manage": {
    scopes: ["style", "dissect", "prep"],
  },
  "mechanism.distill": {
    scopes: ["mechanism", "dissect", "prep"],
  },
  "skills.manage": {
    scopes: ["style", "settings"],
  },
  "writing.method": {
    scopes: ["settings", "outline", "prep"],
  },
  "book.import": {
    scopes: ["dissect", "jingwei", "outline", "world-map", "chapter"],
    reloadWorkspace: true,
  },
  "dissect.read": {
    scopes: ["dissect", "style"],
  },
  "media.manage": {
    scopes: ["media", "world-map", "jingwei"],
  },
  "workflow.manage": {
    scopes: ["workflow", "settings"],
  },
  "workflow.step": {
    scopes: ["workflow", "chapter", "outline"],
  },
};

const KNOWN_PREFIXES = [
  "book",
  "chapter",
  "jingwei",
  "outline",
  "hooks",
  "memory",
  "character",
  "style",
  "mechanism",
  "skills",
  "writing",
  "market",
  "workflow",
  "media",
  "dissect",
] as const;

export function normalizeNovelToolName(rawName: unknown): string | null {
  if (typeof rawName !== "string") return null;
  const trimmed = rawName.trim();
  if (!trimmed) return null;
  if (trimmed in DOMAIN_WRITE_TOOL_SCOPES) return trimmed;
  for (const prefix of KNOWN_PREFIXES) {
    if (trimmed.startsWith(`${prefix}_`) && trimmed.length > prefix.length + 1) {
      return `${prefix}.${trimmed.slice(prefix.length + 1)}`;
    }
  }
  return trimmed;
}

interface CompletedToolOptions {
  readonly input?: unknown;
  readonly output?: unknown;
  readonly status?: unknown;
}

function practiceResult({ input, output, status }: CompletedToolOptions): WritingProgressDetail["practice"] {
  let parsed = output;
  if (typeof output === "string") {
    try { parsed = JSON.parse(output); } catch { parsed = null; }
  }
  const result = parsed as { ok?: boolean; summary?: string; data?: { action?: string; practiceSessionId?: string } } | null;
  const params = input as { action?: string; practiceSessionId?: string } | undefined;
  const action = result?.data?.action ?? params?.action;
  const id = result?.data?.practiceSessionId ?? params?.practiceSessionId;
  if ((action !== "practice_draft" && action !== "practice_review") || typeof id !== "string" || !id.trim()) return;
  const failed = result?.ok === false || (status !== undefined && status !== "success");
  const summary = typeof result?.summary === "string" ? result.summary : !parsed && typeof output === "string" ? output : "";
  return {
    action,
    practiceSessionId: id.trim(),
    ...(failed ? { error: summary.trim() || "叙述者未完成练笔操作，请查看对话后重试。" } : {}),
  };
}

export function resolveCompletedDomainToolSync(
  toolName: unknown,
  toolUseId: unknown,
  options?: CompletedToolOptions,
): CompletedDomainToolSyncEvent | null {
  if (typeof toolUseId !== "string" || !toolUseId.trim()) return null;
  const canonical = normalizeNovelToolName(toolName);
  if (!canonical) return null;
  const entry = DOMAIN_WRITE_TOOL_SCOPES[canonical];
  if (!entry) return null;
  if (canonical === "book.import" && options) {
    const practice = practiceResult(options);
    if (practice) {
      return {
        toolName: String(toolName), canonicalToolName: canonical, toolUseId,
        scopes: ["practice"], reloadWorkspace: false, action: practice.action, practice,
      };
    }
  }
  if (canonical === "memory.events") {
    const resolved = resolveMemoryEventsAction(options?.input);
    if (!resolved) return null;
    return {
      toolName: typeof toolName === "string" ? toolName : canonical,
      canonicalToolName: canonical,
      toolUseId,
      scopes: resolved.scopes,
      reloadWorkspace: false,
      ...(resolved.action ? { action: resolved.action } : {}),
    };
  }
  return {
    toolName: typeof toolName === "string" ? toolName : canonical,
    canonicalToolName: canonical,
    toolUseId,
    scopes: entry.scopes,
    reloadWorkspace: entry.reloadWorkspace === true,
  };
}

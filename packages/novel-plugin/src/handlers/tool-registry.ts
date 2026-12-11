/**
 * Novel-domain session tool definitions (27 streamlined tools, see NOVEL_READY_RUNTIME_TOOL_NAMES).
 *
 * Architecture: inputSchema definitions live in packages/novel-plugin/src/tool-schemas.ts
 * (the single source of truth). This file adds session-specific metadata (risk, renderer,
 * enabledForModes, visibility) that only the studio/product runtime needs.
 */
import { NOVEL_TOOL_SCHEMAS } from "../tool-schemas.js";
import type { ToolInputSchema } from "../tool-schemas.js";
import { getCategoryDefaultLayer } from "../engine/jingwei/unified-categories.js";

/** Portable equivalents of Studio's session-tool contracts. Keep this catalog Studio-free. */
export type NovelRuntimeToolRisk = "read" | "draft-write" | "confirmed-write" | "destructive";
export type NovelSessionPermissionMode = "ask" | "edit" | "allow" | "read" | "plan";
export type NovelSessionToolVisibility = "author" | "advanced";
export type NovelSessionToolScope = "universal" | "novel" | "all";
export type NovelRuntimeStatus = "ready" | "unavailable";

export interface NovelToolPermissionPolicy {
  readonly risk: NovelRuntimeToolRisk;
  readonly enabledForModes: readonly NovelSessionPermissionMode[];
  readonly visibility: NovelSessionToolVisibility;
  readonly resolveRisk?: (input?: Record<string, unknown>) => NovelRuntimeToolRisk;
}

export interface NovelSessionToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: ToolInputSchema;
  readonly risk: NovelRuntimeToolRisk;
  readonly renderer: string;
  readonly enabledForModes: readonly NovelSessionPermissionMode[];
  readonly visibility: NovelSessionToolVisibility;
  readonly resolveRisk?: (input?: Record<string, unknown>) => NovelRuntimeToolRisk;
  readonly scope?: NovelSessionToolScope;
}

export interface NovelRuntimeToolCatalogEntry extends NovelSessionToolDefinition {
  /** Whether this tool can be safely contributed to the portable Runtime today. */
  readonly runtimeStatus: NovelRuntimeStatus;
}

export const NOVEL_READY_RUNTIME_TOOL_NAMES = [
  // 核心写章与章节（8）
  "book.overview",
  "chapter.preflight",
  "chapter.blueprint",
  "chapter.commit",
  "chapter.list",
  "chapter.audit",
  "chapter.propose_selection",
  "chapter.discard_range",
  // 经纬与大纲（4）
  "jingwei.read",
  "jingwei.write",
  "hooks.manage",
  "outline.volume",
  // 叙事记忆（5）
  "memory.read",
  "memory.search",
  "memory.graph",
  "memory.events",
  "memory.settle",
  // 专项与工作流（10）
  "character.inspect",
  "style.manage",
  "mechanism.distill",
  "book.import",
  "market.radar",
  "skills.manage",
  "workflow.step",
  "workflow.manage",
  "media.manage",
  "writing.method",
] as const;

const READY_RUNTIME_TOOL_NAMES = new Set<string>(NOVEL_READY_RUNTIME_TOOL_NAMES);
const ALL_SESSION_PERMISSION_MODES: readonly NovelSessionPermissionMode[] = ["ask", "edit", "allow", "read", "plan"];
const WRITE_SESSION_PERMISSION_MODES: readonly NovelSessionPermissionMode[] = ["ask", "edit", "allow"];

function toJsonObjectSchema(schema: ToolInputSchema): ToolInputSchema {
  return schema;
}

const RISK_RANK: Readonly<Record<NovelRuntimeToolRisk, number>> = { read: 0, "draft-write": 1, "confirmed-write": 2, destructive: 3 };

function maxRisk(risks: readonly NovelRuntimeToolRisk[]): NovelRuntimeToolRisk {
  return risks.reduce<NovelRuntimeToolRisk>((highest, risk) => (RISK_RANK[risk] > RISK_RANK[highest] ? risk : highest), "read");
}

function normalizedAction(input?: Record<string, unknown>): string {
  return typeof input?.action === "string" ? input.action.trim().toLowerCase() : "";
}

function jingweiWriteTargetsCanon(item: Record<string, unknown>): boolean {
  if (item.layer === "canon") return true;
  if (item.layer === "dynamic" || item.layer === "reference") return false;
  const category = typeof item.category === "string" ? item.category.trim() : "";
  if (!category || category === "setting") return true;
  return getCategoryDefaultLayer(category) === "canon";
}

const JINGWEI_WRITE_MAX_ENTRY_DEPTH = 4;

/**
 * jingwei.write 按动作与层级判定风险：
 * - 常规写入/更新/revert/relate/progress/propose/propose_storyline/stagingDecision=reject → draft-write（自动保留 revision 历史，随时可回滚）
 * - 仅 delete / retire（不可逆退出 AI 可读集）→ confirmed-write
 * - 批量 entries[] 取各项最高风险
 */
function resolveJingweiWriteRisk(input: Record<string, unknown> | undefined, depth = 0): NovelRuntimeToolRisk {
  if (depth > JINGWEI_WRITE_MAX_ENTRY_DEPTH) return "confirmed-write";
  const item = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const action = normalizedAction(item);
  if (action === "relate" || action === "progress" || action === "propose" || action === "propose_storyline" || action === "revert") {
    return "draft-write";
  }
  if (Array.isArray(item.entries) && item.entries.length > 0) {
    return maxRisk(item.entries.map((entry) => resolveJingweiWriteRisk(entry as Record<string, unknown>, depth + 1)));
  }
  if (item.stagingDecision === "reject" && typeof item.stagingId === "string" && item.stagingId.trim()) return "draft-write";
  if (action === "delete" || action === "retire") return "confirmed-write";
  if (action === "map" && item.mapAction === "save_map_version") return "confirmed-write";
  return "draft-write";
}

function sessionTool(
  definition: Omit<NovelSessionToolDefinition, "visibility"> & Partial<Pick<NovelSessionToolDefinition, "visibility">>,
): NovelRuntimeToolCatalogEntry {
  return {
    visibility: "author",
    runtimeStatus: READY_RUNTIME_TOOL_NAMES.has(definition.name) ? "ready" : "unavailable",
    ...definition,
  };
}

/**
 * 27 个小说领域工具定义（与 NOVEL_READY_RUNTIME_TOOL_NAMES 一致）
 */
export const NOVEL_RUNTIME_TOOL_CATALOG: readonly NovelRuntimeToolCatalogEntry[] = [
  // ─── 1. 核心写章与章节（8） ───────────────────────────────────────────────
  sessionTool({
    name: "book.overview",
    description:
      "全书概览（只读）：总章数、字数、当前卷、未兑现伏笔、最近正式章节摘要与健康度。会话开始、作者问进度或写前摸底时用。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["book.overview"]!),
    risk: "read",
    renderer: "cockpit.snapshot",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "chapter.preflight",
    description:
      "写新章第一步：检查就绪条件，返回目标章节路径（targetChapterPath）与写前召回包（recall.text）。未预检时 chapter.commit 以 recall-required 拒存（30 分钟有效）。ok=false 立即停写并转述 blockers；needsUserConfirm=true 时先向作者确认本章目标或传 acceptFocusDefault=true；writingSkillConstraints 的 severity=error 条目提交时校验。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["chapter.preflight"]!),
    risk: "read",
    renderer: "write.preflight",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "chapter.blueprint",
    description:
      "chapter.preflight 后（结合 jingwei.read/memory.read 备齐上下文）调用：校验并缓存写作蓝图，写正文前必调；仅当作者要求先审细纲或 writingState.requiresConfirmation=true 时用 EnterPlanMode+ExitPlanMode（inline_plan）呈批，否则直接写正文。userDirectives 须≥8 字。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["chapter.blueprint"]!),
    risk: "read",
    renderer: "scene.spec",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "chapter.commit",
    description:
      "章节入库：原生 Write/Edit 写好目标章节文件后调用，做技能合规校验、确定性审计、正式索引入库并自动发起 memory.settle。\n- mode=new（默认）：写新章，复用已缓存的 chapter.blueprint 蓝图与 chapter.preflight 召回。\n- mode=revision：改稿后更新索引、刷新审计并重结算。\n返回 settlementError 时正文已保存，由你直接重试 memory.settle。拒存码（recall-required / context-not-ready / writing-skill-compliance-failed）按说明修好重交。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["chapter.commit"]!),
    risk: "confirmed-write",
    renderer: "pipeline.chapter-result",
    enabledForModes: WRITE_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "chapter.list",
    description:       "列出全书章节的序号、标题、相对路径（path）、字数与状态。读/改正文用原生 Read / Edit / Write 操作对应路径。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["chapter.list"]!),
    risk: "read",
    renderer: "chapter.list",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "chapter.audit",
    description:
      "章节质量与投稿自检（只读，不改正文）：\n- mode=quality（默认）：审计单章节奏、AI 味、伏笔到期、连续性、经纬设定一致与视角（不传 content 自动读已保存章节）。\n- mode=publish：投稿前敏感词、AI 味、完整性与平台适配风险自检。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["chapter.audit"]!),
    risk: "read",
    renderer: "chapter.audit",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "chapter.propose_selection",
    description:
      "向写作台返回划词选区候选文本（不写文件）。requestId、from/to、sourceText 必须沿用作者划词指令原值，作者在编辑器确认后才应用。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["chapter.propose_selection"]!),
    risk: "draft-write",
    renderer: "chapter.selection-candidate",
    enabledForModes: WRITE_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "chapter.discard_range",
    description:
      "整段作废试写章节：从正史归档范围内章节并清除章域叙事记忆，按策略重置伏笔。须传 confirm=true；不可逆清理记忆，不动 canon 静态设定。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["chapter.discard_range"]!),
    risk: "destructive",
    renderer: "chapter.discard_range",
    enabledForModes: WRITE_SESSION_PERMISSION_MODES,
    visibility: "advanced",
    scope: "novel",
  }),

  // ─── 2. 经纬与大纲（4） ───────────────────────────────────────────────────
  sessionTool({
    name: "jingwei.read",
    description:
      "经纬静态设定读取（只读）：读取作者维护的角色、世界观、势力、规则、物品等静态设定。\n- scope=brief（默认）：核心包+分类目录\n- scope=category：按分类分页读\n- scope=search：关键词搜索\n- scope=audit：诊断设定条目是否满足启用门禁。动态剧情记忆请用 memory.read。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["jingwei.read"]!),
    risk: "read",
    renderer: "jingwei.read",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "jingwei.write",
    description:
      "经纬写入与剧情结构推进：\n- action=create/update/delete/retire：维护静态设定（canon/rules 须传 reason + source/evidence；错误 canon 用 retire 不硬删；entries[] 批量）。\n- action=relate：记录角色/势力关系变化。\n- action=progress：推进动态分类字段并留演变台账。\n- action=propose / propose_storyline：提交字段修改候选或剧情线归纳草稿。\n- action=map：增改世界地图地点/路线/层级（不动作者锁定坐标与已绑地名）。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["jingwei.write"]!),
    risk: "draft-write",
    resolveRisk: (input) => resolveJingweiWriteRisk(input),
    renderer: "jingwei.write",
    enabledForModes: WRITE_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "hooks.manage",
    description: "伏笔管理（plant 埋设 | payoff 兑现 | check_due 查到期 | list 列出 | delete 删除）。伏笔之外的动态字段推进用 jingwei.write(action=progress)。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["hooks.manage"]!),
    risk: "confirmed-write",
    resolveRisk: (input) => {
      const action = normalizedAction(input);
      return action === "list" || action === "check_due" ? "read" : "confirmed-write";
    },
    renderer: "hooks.manage",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "outline.volume",
    description:
      "卷级大纲与终局储备管理：action=get（默认，读卷纲）| suggest（按规则出草案不落盘）| set（落盘卷纲与底牌储备）。当前卷目标自动注入写前预检与蓝图。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["outline.volume"]!),
    risk: "confirmed-write",
    resolveRisk: (input) => {
      const action = normalizedAction(input);
      return action === "suggest" ? "draft-write" : action === "set" ? "confirmed-write" : "read";
    },
    renderer: "outline.volume",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),

  // ─── 3. 叙事记忆（5） ─────────────────────────────────────────────────────
  sessionTool({
    name: "memory.read",
    description:
      "动态叙事记忆召回（只读）：按通道补看近章事实、角色状态、关系、时间线与伏笔。不替代写新章前的 chapter.preflight。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["memory.read"]!),
    risk: "read",
    renderer: "narrative-memory.read",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "memory.search",
    description:
      "叙事记忆与正文检索（只读）：\n- mode=facts（默认）：关键词搜索事实与事件\n- mode=text：按关键词搜章节正文旧细节（返回章号与命中片段，看上下文用原生 Read）\n- mode=list：按状态/章节范围盘点记忆清单。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["memory.search"]!),
    risk: "read",
    renderer: "narrative-memory.admin",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "memory.graph",
    description: "动态叙事图谱（只读）：查看 relationship / timeline / character_arc / foreshadowing / conflict / event_chain / wave 视图。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["memory.graph"]!),
    risk: "read",
    renderer: "narrative-memory.graph",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "memory.events",
    description:
      "叙事事件与记忆配置管理：list 待确认事件 | create | approve/reject | bulk_approve | undo_fact；config 系列读写与回滚配置（config_update 必填 reason）。配置只有 waveEnabled 与 characterKernel.enabled 两个开关，其余全是内置固定行为，不能调参，超预算只能精简必带资料。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["memory.events"]!),
    risk: "draft-write",
    resolveRisk: (input) => {
      const action = normalizedAction(input);
      if (action === "list" || action === "config_read" || action === "config_history") return "read";
      if (action === "approve" || action === "reject" || action === "bulk_approve" || action === "undo_fact") return "confirmed-write";
      return "draft-write";
    },
    renderer: "narrative-memory.events",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "memory.settle",
    description:
      "章后叙事记忆结算：从已落盘正文抽取叙事事件并直接生效；新埋/回收伏笔只作 suggestedForeshadows 建议。\n- chapterNumber（或 action=chapter）：单章结算，用于重试或改稿重结。\n- fromChapter+toChapter（或 action=range）：回填历史空洞。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["memory.settle"]!),
    risk: "confirmed-write",
    renderer: "narrative-memory.settle",
    enabledForModes: WRITE_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),

  // ─── 4. 专项与工作流（10） ─────────────────────────────────────────────────
  sessionTool({
    name: "character.inspect",
    description:
      "角色深度核查与声线管理：\n- action=consistency：查角色在章节范围内的出场与语境\n- action=arc_status / arc_sync：查弧线停滞或按章同步 beats\n- action=voice_read / voice_draft：读声线约束或生成声线草稿（直接生效，不覆盖作者已改项）。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["character.inspect"]!),
    risk: "read",
    resolveRisk: (input) => {
      const action = normalizedAction(input);
      return action === "arc_sync" || action === "voice_draft" ? "draft-write" : "read";
    },
    renderer: "character.consistency",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "style.manage",
    description:
      "文风蒸馏与约束管理：index（列参考文件/机械索引）| preview（预览切章与估算）| start（后台分批抽规则，返回 jobId，带 jobId 续跑）| status（读进度，可 waitSeconds）| cancel | adopt（采纳作者点名的规则/范文）| consolidate（规则瘦身）| negative_override（置顶作者负反馈硬约束）。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["style.manage"]!),
    risk: "draft-write",
    resolveRisk: (input) => {
      const action = normalizedAction(input);
      if (action === "index" || action === "preview" || action === "status") return "read";
      if (action === "start" || action === "cancel") return "draft-write";
      return "confirmed-write";
    },
    renderer: "generic",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "mechanism.distill",
    description:
      "中观拆书机制卡管理（extract | list | update | delete | recall）：剥离原著专名提炼可迁移剧情机制，仅供大纲与细纲规划参考，不混入正文文风。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["mechanism.distill"]!),
    risk: "confirmed-write",
    resolveRisk: (input) => {
      const action = normalizedAction(input);
      if (action === "list" || action === "recall") return "read";
      if (action === "extract") return "draft-write";
      return "confirmed-write";
    },
    renderer: "generic",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "book.import",
    description:
      "旧书导入拆书、共享精读与刻意练笔中心：import_chapters 导入（默认 autoSettle）| dissect 按目的（写后续/同人/改编/AI漫剧）抽经纬草稿（apply/settle）| 精读 reading_begin 领方法卡→reading_window 调原文→lookup_paragraph/search_evidence 取证→reading_save 交批注落盘 | compare 零正文横评带 draft 熔断 | safe_reference 脱敏素材卡 | 练笔 practice_open 出题（只出题不写正文）→practice_draft 存作者稿领双视角看稿协议→practice_review 交看稿（宿主校验两视角+各一追问+只改一件事，不合格打回），practice_sessions/practice_session 查历史与前后稿对照，practice_ime_dict 导输入法词库。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["book.import"]!),
    risk: "confirmed-write",
    resolveRisk: (input) => {
      const action = normalizedAction(input);
      if (action === "dissect") {
        return input?.apply === true || input?.settle === true ? "draft-write" : "read";
      }
      if (action === "reading_save") {
        return input?.forceOverwriteUserEdits === true ? "confirmed-write" : "draft-write";
      }
      if (action === "reading_begin") return "draft-write";
      if (
        action === "reading_list_books" || action === "reading_window" || action === "lookup_paragraph"
        || action === "search_evidence" || action === "evidence_log" || action === "compare" || action === "safe_reference"
        || action === "practice_sessions" || action === "practice_session" || action === "practice_ime_dict"
      ) {
        return "read";
      }
      if (action === "practice_open" || action === "practice_draft" || action === "practice_review") {
        // 练笔写入只落在 practice/ 目录的练笔记录，不碰正文与经纬，按草稿级风险。
        return "draft-write";
      }
      return "confirmed-write";
    },
    renderer: "book.dissect",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "market.radar",
    description:
      "网文市场榜单与样章分析（与当前书无关，严禁写入经纬）：ranks（榜单清单）| scan（扫公开榜单存快照）| query（查历史快照与题材分析）| sample（采样番茄免费章节结构指标，不入库）。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["market.radar"]!),
    risk: "read",
    renderer: "market.query",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "universal",
  }),
  sessionTool({
    name: "skills.manage",
    description:
      "写作技能市场与合规：list（市场与本书已启用技能）| preview（技能正文）| enable/disable（本书启停）| recommend（按建书推荐）| check_compliance（校验正文合规项）。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["skills.manage"]!),
    risk: "read",
    resolveRisk: (input) => {
      const action = normalizedAction(input);
      if (action === "enable" || action === "disable") return "draft-write";
      return "read";
    },
    renderer: "writing-skills.compliance",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "workflow.step",
    description:
      "创作工作流执行、查询与控制：current | list_runs | inspect_run | read_artifact（全量分页读产物）| submit | blocker | pause | resume | cancel | retry_step | jump_to | approve / reject。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["workflow.step"]!),
    risk: "draft-write",
    resolveRisk: (input) => {
      const action = normalizedAction(input);
      if (action === "current" || action === "list_runs" || action === "inspect_run" || action === "read_artifact" || action === "blocker") {
        return "read";
      }
      return "draft-write";
    },
    renderer: "workflow",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "workflow.manage",
    description:
      "工作流与本书帮手管理（target=recipe|agent）：list / get / versions / diff / create / copy / edit / distill / rollback / label / set_head / set_default / start。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["workflow.manage"]!),
    risk: "draft-write",
    resolveRisk: (input) => {
      const action = normalizedAction(input);
      if (action === "list" || action === "get" || action === "versions" || action === "diff") return "read";
      return "draft-write";
    },
    renderer: "workflow",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "media.manage",
    description:
      "统一多模态媒体资产管理与生成（list_providers | list_assets | generate | bind_entity）：generate/bind_entity 走宿主确认；世界地图制图须先由 jingwei.write(action=map, mapAction=propose_cartography_plan) 签发一次性 planToken。严禁传入或声称已视觉核验像素。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["media.manage"]!),
    risk: "confirmed-write",
    resolveRisk: (input) => {
      const action = normalizedAction(input);
      if (action === "list_providers" || action === "list_assets") return "read";
      return "confirmed-write";
    },
    renderer: "media.asset",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "writing.method",
    // 工具说明合计有预算（model-facing-text.test.ts），用法放在 action 参数说明里。
    description: "写作法",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["writing.method"]!),
    risk: "draft-write",
    resolveRisk: (input) => (normalizedAction(input) === "set" || normalizedAction(input) === "pace" ? "draft-write" : "read"),
    renderer: "generic",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
] as const;

/**
 * 小说工具权限策略查询 — 供 novel-plugin 与 product-runtime 引用
 */
export function getNovelToolPermissionPolicy(toolName: string): NovelToolPermissionPolicy | null {
  const normalized = toolName.replace(/\./g, "_");
  const tool = NOVEL_RUNTIME_TOOL_CATALOG.find((entry) => entry.name === toolName || entry.name.replace(/\./g, "_") === normalized);
  if (!tool) return null;
  return {
    risk: tool.risk,
    enabledForModes: tool.enabledForModes,
    visibility: tool.visibility,
    ...(tool.resolveRisk ? { resolveRisk: tool.resolveRisk } : {}),
  };
}

/** Studio compatibility export; the portable catalog above remains authoritative. */
export const NOVEL_SESSION_TOOL_DEFINITIONS: readonly NovelSessionToolDefinition[] = NOVEL_RUNTIME_TOOL_CATALOG;

export const NOVEL_TOOL_NAMES: readonly string[] = NOVEL_RUNTIME_TOOL_CATALOG.map((t) => t.name);

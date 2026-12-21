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
 * - delete / retire、保存地图版本、联网下载街道参考包或古地名库 → confirmed-write
 * - 批量 entries[] 取各项最高风险
 */
function resolveJingweiWriteRisk(input: Record<string, unknown> | undefined, depth = 0): NovelRuntimeToolRisk {
  if (depth > JINGWEI_WRITE_MAX_ENTRY_DEPTH) return "confirmed-write";
  const item = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const action = normalizedAction(item);
  if (action === "download_streets" || action === "download_cbdb") return "confirmed-write";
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
      "写新章第一步：检查就绪条件，返回目标章节路径（targetChapterPath）与召回包（recall.text）。未预检时 chapter.commit 以 recall-required 拒存（30 分钟有效）。ok=false 立即停写并转述 blockers；needsUserConfirm=true 先向作者确认或传 acceptFocusDefault=true；writingSkillConstraints 的 severity=error 提交时校验。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["chapter.preflight"]!),
    risk: "read",
    renderer: "write.preflight",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "chapter.blueprint",
    description:
      "chapter.preflight 后（结合 jingwei.read/memory.read 备齐上下文）调用：校验并缓存写作蓝图，写正文前必调；作者要求先审细纲或 writingState.requiresConfirmation=true 时用 EnterPlanMode+ExitPlanMode（inline_plan）呈批，否则直接写正文。userDirectives 须≥8 字。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["chapter.blueprint"]!),
    risk: "read",
    renderer: "scene.spec",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "chapter.commit",
    description:
      "原生 Write/Edit 写章后调用：技能合规、确定性审计、蓝图兑现，入库并自动发起 memory.settle。mode=new（默认）复用本会话 chapter.preflight 召回与 chapter.blueprint 蓝图；mode=revision 改稿后重审重结。settlementError 表示正文已存，由你重试 memory.settle。拒存（context-not-ready/recall-outdated/blueprint-forbid-violated/blueprint-unfulfilled）按提示修好重交。",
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
      "章节质量审计与投稿前检查（只读，不改正文）：\n- mode=quality（默认）：审计单章节奏、AI 味、伏笔到期、连续性、经纬设定一致与视角（不传 content 自动读已保存章节）。写完自查质量、改稿后复核时用。\n- mode=publish：投稿/发布前敏感词、AI 味、完整性与平台适配风险自检。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["chapter.audit"]!),
    risk: "read",
    renderer: "chapter.audit",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "chapter.propose_selection",
    description:
      "划词改写/续写/润色：向写作台返回选区候选文本（不写文件）。作者选中一段文字要求续写、润色或改写时用；requestId、from/to、sourceText 必须沿用作者划词指令原值，作者在编辑器确认后才应用。",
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
      "只读经纬静态设定（角色、世界观、势力、规则、物品等）；动态记忆用 memory.read。\nscope=brief 默认读核心包和目录，category 分类分页，search 搜关键词，scope=audit 查启用门禁。\nscope=spatial 查章末地图、路径、场景。写第 N 章传 chapterNumber=N−1；observer=reader 或 character（须传 povCharacter）仅看当时可知。scene/evidence/changes 控摘要、依据与变动。仅作者：street_packs 查街道包；historical_place 按地名年份查古地名坐标。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["jingwei.read"]!),
    risk: "read",
    renderer: "jingwei.read",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "jingwei.write",
    description:
      "写入/修改/删除经纬静态设定（角色、世界观、势力、规则、物品等）：create/update/delete/retire，批量 entries[]。canon/rules 须传 reason + source/evidence；错误 canon 用 retire，不硬删。\naction=relate 记角色/势力关系变化，action=progress 推进动态字段并留演变台账；propose/propose_storyline 提修改候选/剧情线草稿。\naction=map 改地点/路线/层级，不动作者锁定坐标与已绑地名。record_belief 记角色获悉的说法，不改客观世界。\ndownload_cbdb 须确认非商用下载古地名库；download_streets 应作者要求下载局部街道参考包（先用 jingwei.read spatialAction=street_packs 查已有包），不写正史。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["jingwei.write"]!),
    risk: "draft-write",
    resolveRisk: (input) => resolveJingweiWriteRisk(input),
    renderer: "jingwei.write",
    enabledForModes: WRITE_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "hooks.manage",
    description: "伏笔管理（plant 埋设 | payoff 兑现 | check_due 查到期 | list 列出 | delete 删除）：登记、追踪、回收剧情伏笔/悬念/铺垫/钩子。伏笔之外的动态字段推进用 jingwei.write(action=progress)。",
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
      "卷级大纲、长线规划与终局储备管理：action=get（默认，读卷纲）| suggest（按规则出草案不落盘）| set（落盘卷纲与底牌储备）。规划整卷走向、分卷节奏、终局底牌时用。当前卷目标自动注入写前预检与蓝图。",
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
      "叙事记忆与正文检索（只读）：\n- mode=facts（默认）：关键词搜索事实与事件\n- mode=text：按关键词搜章节正文旧细节（返回章号与命中片段，看上下文用原生Read）\n- mode=list：按状态/章节范围盘点记忆清单。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["memory.search"]!),
    risk: "read",
    renderer: "narrative-memory.admin",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "memory.graph",
    description: "动态叙事图谱可视化（只读）：查看人物关系网（relationship）、时间线（timeline）、角色弧线（character_arc）、伏笔网络（foreshadowing）、冲突（conflict）、事件链（event_chain）、情绪波（wave）视图。梳理人物关系纠缠、查时间线穿帮、看情感线起伏时用。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["memory.graph"]!),
    risk: "read",
    renderer: "narrative-memory.graph",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "memory.events",
    description:
      "叙事事件与记忆管理：list/create/approve/reject/bulk_approve 待确认事件队列；undo_fact 撤销错误事实。config 系列读写、回滚记忆配置，config_update 必填 reason。修正记忆错误、清理待办事件、调整记忆开关时用。仅可开关 waveEnabled、characterKernel.enabled；超预算只能精简必带资料。",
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
      "章后结算从已存正文抽取事件，默认直接生效；新埋/回收伏笔仅作 suggestedForeshadows 建议。单章重试或改稿重结传 chapterNumber（action=chapter）；补历史缺口传 fromChapter+toChapter（action=range）。",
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
      "角色一致性核查与声线管理：consistency 按章节范围查角色出场与语境穿帮；arc_status 查角色弧线停滞，arc_sync 按章同步 beats；voice_read 读人物说话方式/声线约束，voice_draft 生成声线草稿（直接生效，不覆盖作者已改项）。角色塑造跑偏、说话不像本人时用。",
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
      "文风提取与文风管理：index 列参考文件/机械索引，preview 切章预估，start 后台分批抽规则（返回 jobId，可凭此续跑），status 查进度（可传 waitSeconds），cancel 取消，adopt 采纳作者点名的规则/范文，consolidate 精简规则，negative_override 置顶作者负反馈硬约束。学习某本书的遣词造句风格、统一全书画风时用。",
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
      "拆书剧情机制卡管理（extract | list | update | delete | recall）：从参考作品剥离原著专名，提炼可迁移的爽点设计、桥段套路、剧情机制卡，仅供大纲与细纲构思参考，不混入正文文风。",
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
      "旧书导入与拆书精读练笔：import_chapters 导入旧书文本（默认 autoSettle）；dissect 拆爆款/参考书，按写后续/同人/改编/AI漫剧抽经纬草稿（apply/settle）。\n精读拆书：reading_begin 领方法卡→reading_window 读原文→lookup_paragraph/search_evidence 取证→reading_save 存批注；compare 零正文横评带 draft 熔断，safe_reference 脱敏素材卡。\n刻意练笔：practice_open 只出题→凭 practiceSessionId 走 practice_draft 存作者稿领协议→practice_review 双视角看稿、各一追问、只改一件事；practice_sessions/practice_session 查历史/对稿，practice_ime_dict 导输入法词库。",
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
      "网文市场扫榜与题材趋势分析（与当前书无关，严禁写入经纬）：ranks（起点/番茄等公开榜单清单）| scan（扫公开榜单存快照）| query（查历史快照、热门题材、风向趋势分析）| sample（采样番茄免费章节结构指标，不入库）。选题、看市场风向、研究爆款时用。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["market.radar"]!),
    risk: "read",
    renderer: "market.query",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "universal",
  }),
  sessionTool({
    name: "skills.manage",
    description:
      "写作技能市场与合规：list（市场与本书已启用技能）| preview（技能正文）| enable/disable（本书启停）| recommend（按建书推荐）| check_compliance（校验正文合规项）。找写作技巧模板、装/卸技能、检查正文是否违反已启用技能约束时用。",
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
      "工作流工序执行与查询：current/list_runs/inspect_run/read_artifact（分页读产物）；submit/blocker/pause/resume/cancel/retry_step/jump_to/approve/reject。",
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
      "工作流方案与本书写作帮手管理（target=recipe|agent）：list/get/versions/diff/create/copy/edit/distill/rollback/label/set_head/set_default/start。定制写书流水线工序、创建/调整子代理帮手、启动工作流运行时用。",
    inputSchema: toJsonObjectSchema(NOVEL_TOOL_SCHEMAS["workflow.manage"]!),
    risk: "draft-write",
    resolveRisk: (input) => {
      const action = normalizedAction(input);
      if (action === "list" || action === "get" || action === "versions" || action === "diff" || action === "proposal") return "read";
      return "draft-write";
    },
    renderer: "workflow",
    enabledForModes: ALL_SESSION_PERMISSION_MODES,
    scope: "novel",
  }),
  sessionTool({
    name: "media.manage",
    description:
      "媒体资产与 AI 生图/生视频：list_providers/list_assets；generate 生成小说封面、角色立绘、场景图、分镜，bind_entity 绑定到经纬实体，须宿主确认。世界地图制图须先由 jingwei.write(action=map, mapAction=propose_cartography_plan) 签发一次性 planToken。严禁传入或声称已视觉核验像素。",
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
    description:
      "写作方法论与节奏管理：list 查可选写作法，get 查当前方法、分层问题、本章三问与节奏锚点，set 切换方法，pace 设快节奏/慢热等档位，suggest/inspire 按卡点和进度给写作方向与灵感（只建议不写入）。构思遇阻、想换写法、调节奏、找灵感时用。",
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

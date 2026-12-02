/**
 * 剧情舞台卡（StageCard）校验、卷纲一致性体检与候选落盘 helper（返工计划 §3.8 / §7）。
 *
 * 设计红线（单一权威源）：
 * - 舞台卡只存章节范围与舞台字段（战力/势力/资源/对手/回原图理由），绝不复制卷纲正文；
 * - 章节范围与经纬 `outline` 卷纲对不上时，只出结构化体检提示（auditStagesAgainstOutline），
 *   绝不自动修改或双向同步卷纲；
 * - 所有函数都是纯函数：不读盘、不碰数据库、同一输入同一输出。
 */

import type { StageCard, WorldAtlasDocument } from "./types.js";

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

export type StageValidationIssueCode =
  | "invalid-name"
  | "invalid-chapter-range"
  | "missing-map"
  | "petal-missing-hub"
  | "hub-not-found"
  | "hub-self-reference"
  | "hub-cycle"
  | "non-petal-has-hub";

export interface StageValidationIssue {
  readonly code: StageValidationIssueCode;
  readonly stageId: string;
  readonly field: string;
  readonly message: string;
  readonly explanation: {
    readonly what: string;
    readonly why: string;
    readonly next: string;
  };
}

export interface StageValidationResult {
  readonly valid: boolean;
  readonly issues: readonly StageValidationIssue[];
}

/** 卷纲最小只读输入：对齐 handlers/outline-volume.ts 的 VolumeEntry，避免引擎层反向依赖 handlers。 */
export interface OutlineVolumeRangeRef {
  readonly id: string;
  readonly title: string;
  readonly chapterRange: { readonly from: number; readonly to: number };
}

export type StageOutlineAuditCode =
  | "volume-uncovered"
  | "stage-overlap"
  | "stage-range-drift"
  | "stage-outside-outline";

export interface StageOutlineAuditItem {
  readonly code: StageOutlineAuditCode;
  readonly severity: "info" | "warning";
  readonly stageIds: readonly string[];
  readonly volumeId?: string;
  readonly volumeTitle?: string;
  readonly chapterRange: { readonly from: number; readonly to?: number };
  readonly message: string;
  readonly explanation: {
    readonly what: string;
    readonly why: string;
    readonly next: string;
  };
}

export interface StageOutlineAuditReport {
  readonly auditedStageCount: number;
  readonly auditedVolumeCount: number;
  readonly items: readonly StageOutlineAuditItem[];
}

export interface ConfirmStageCandidateOptions {
  readonly mapIds?: readonly string[];
  readonly role?: StageCard["role"];
  readonly hubStageId?: string;
  readonly name?: string;
  readonly chapterRange?: StageCard["chapterRange"];
  readonly protagonistStage?: string;
  readonly returnHook?: string;
}

export interface MergeStageCandidatePatch {
  readonly mapIds?: readonly string[];
  readonly chapterRange?: { readonly from: number; readonly to?: number };
  readonly protagonistStage?: string;
  readonly factions?: StageCard["factions"];
  readonly resources?: readonly string[];
  readonly coreEvents?: readonly string[];
  readonly evidenceChapters?: readonly number[];
  readonly returnHook?: string;
}

// ---------------------------------------------------------------------------
// 舞台卡校验（§3.8）
// ---------------------------------------------------------------------------

function makeIssue(
  code: StageValidationIssueCode,
  stageId: string,
  field: string,
  what: string,
  why: string,
  next: string,
): StageValidationIssue {
  return {
    code,
    stageId,
    field,
    message: what,
    explanation: { what, why, next },
  };
}

/**
 * 校验单张舞台卡在给定地图文档上下文中是否合法：
 * 1. name 非空；
 * 2. chapterRange：`from` 为正整数（≥ 1），若提供 `to` 则为正整数且 `to >= from`；
 * 3. `mapIds` 全部指向当前文档中现存的在用图（`doc.maps`）；
 * 4. 莲花图约束：
 *    - `role === "petal"` 时 `hubStageId` 必须指向现存舞台、不得指向自身，且沿 `hubStageId` 链条无环；
 *    - `role !== "petal"` 但填了 `hubStageId` 时同样检查引用有效、不得指向自身、无环（避免半配置残留悬空引用）。
 */
export function validateStageCard(
  doc: Pick<WorldAtlasDocument, "maps" | "stages">,
  stage: StageCard,
): StageValidationResult {
  const issues: StageValidationIssue[] = [];
  const stageId = stage.id || "(未命名舞台)";
  const stageName = stage.name?.trim() ?? "";

  if (!stageName) {
    issues.push(makeIssue(
      "invalid-name",
      stageId,
      "name",
      "舞台卡名称为空。",
      "舞台卡会在写前摘要、地图目录与换图体检里展示，没有名称无法识别。",
      "为这张舞台卡填写简洁可辨的舞台名（如「寒门助修 · 樊川」）。",
    ));
  }

  const from = stage.chapterRange?.from;
  const to = stage.chapterRange?.to;
  if (!Number.isInteger(from) || from < 1) {
    issues.push(makeIssue(
      "invalid-chapter-range",
      stageId,
      "chapterRange.from",
      `舞台卡「${stageName || stageId}」的起始章（${String(from)}）无效，必须是 ≥ 1 的整数。`,
      "写前注入和卷纲体检都靠章节范围定位当前生效的舞台。",
      "把 chapterRange.from 改为正整数（从第 1 章起）。",
    ));
  } else if (to !== undefined && (!Number.isInteger(to) || to < from)) {
    issues.push(makeIssue(
      "invalid-chapter-range",
      stageId,
      "chapterRange.to",
      `舞台卡「${stageName || stageId}」的章节范围颠倒或非法（第 ${from}–${String(to)} 章）。`,
      "结束章早于起始章会让该舞台永远无法命中任何章节。",
      `把 chapterRange.to 改为不小于 ${from} 的正整数，或留空表示开放式延续。`,
    ));
  }

  const activeMapIds = new Set(doc.maps.map((m) => m.id));
  for (const mapId of stage.mapIds) {
    if (!activeMapIds.has(mapId)) {
      issues.push(makeIssue(
        "missing-map",
        stageId,
        "mapIds",
        `舞台卡「${stageName || stageId}」引用的地图「${mapId}」在当前在用地图中不存在。`,
        "写前注入按地点所在图匹配舞台卡；悬空或已归档的 mapId 会让舞台约束失效。",
        "改绑到一张在用地图，或先新建对应地图再挂入 mapIds。",
      ));
    }
  }

  // 把待校验的 stage 覆盖进 stageById，确保能检测「把已有 hub 改成 petal 指向自己后代」形成的新环。
  const stageById = new Map<string, StageCard>();
  for (const existing of doc.stages) {
    stageById.set(existing.id, existing);
  }
  stageById.set(stage.id, stage);

  if (stage.role === "petal" && !stage.hubStageId?.trim()) {
    issues.push(makeIssue(
      "petal-missing-hub",
      stageId,
      "hubStageId",
      `花瓣舞台「${stageName || stageId}」未指定花芯舞台（hubStageId）。`,
      "莲花图里花瓣舞台用于外出历练后回流花芯；不填 hubStageId 就失去了回流锚点。",
      "指定对应的花芯舞台 ID，或把 role 改为 main / hub。",
    ));
  }

  if (stage.role !== "petal" && stage.hubStageId?.trim()) {
    issues.push(makeIssue(
      "non-petal-has-hub",
      stageId,
      "hubStageId",
      `舞台「${stageName || stageId}」的角色是 ${stage.role}，不应设置花芯引用 hubStageId（${stage.hubStageId}）。`,
      "只有花瓣舞台（petal）才指回花芯，非花瓣舞台挂 hubStageId 会混淆莲花图结构。",
      "清空 hubStageId，或把 role 改为 petal。",
    ));
  }

  if (stage.hubStageId?.trim()) {
    const hubId = stage.hubStageId.trim();
    if (hubId === stage.id) {
      issues.push(makeIssue(
        "hub-self-reference",
        stageId,
        "hubStageId",
        `舞台「${stageName || stageId}」的 hubStageId 不能指向自身。`,
        "自环会让莲花图回流查询陷入死循环。",
        "选择另一个真实存在的花芯舞台作为 hubStageId。",
      ));
    } else if (!stageById.has(hubId)) {
      issues.push(makeIssue(
        "hub-not-found",
        stageId,
        "hubStageId",
        `舞台「${stageName || stageId}」指向的花芯舞台「${hubId}」不存在。`,
        "悬空的花芯引用无法建立花瓣到花芯的回流关系。",
        "先创建花芯舞台，或把 hubStageId 改成已有舞台 ID。",
      ));
    } else {
      // 沿 hubStageId 追踪检测环路（A → B → A 或 A → B → C → A）。
      const visited = new Set<string>([stage.id]);
      let cursor: string | undefined = hubId;
      while (cursor) {
        if (visited.has(cursor)) {
          issues.push(makeIssue(
            "hub-cycle",
            stageId,
            "hubStageId",
            `舞台「${stageName || stageId}」的莲花图花芯链条形成循环引用（经过「${cursor}」）。`,
            "花瓣→花芯必须是有向无环关系，成环会导致回流路径无法收敛。",
            "断开环路中某一环的 hubStageId，让花芯舞台的 role 保持 hub 且不指回花瓣。",
          ));
          break;
        }
        visited.add(cursor);
        cursor = stageById.get(cursor)?.hubStageId?.trim() || undefined;
      }
    }
  }

  return { valid: issues.length === 0, issues };
}

/** 批量校验文档中的全部舞台卡，返回合并后的结果。 */
export function validateAllStageCards(
  doc: Pick<WorldAtlasDocument, "maps" | "stages">,
): StageValidationResult {
  const issues: StageValidationIssue[] = [];
  for (const stage of doc.stages) {
    const res = validateStageCard(doc, stage);
    issues.push(...res.issues);
  }
  return { valid: issues.length === 0, issues };
}

// ---------------------------------------------------------------------------
// 舞台卡 vs 经纬卷纲只读比对体检（§3.8：绝不自动改卷纲）
// ---------------------------------------------------------------------------

function formatRange(from: number, to?: number): string {
  return to === undefined ? `第 ${from} 章起` : `第 ${from}–${to} 章`;
}

function rangesOverlap(
  a: { readonly from: number; readonly to?: number },
  b: { readonly from: number; readonly to?: number },
): boolean {
  const aEnd = a.to ?? Number.POSITIVE_INFINITY;
  const bEnd = b.to ?? Number.POSITIVE_INFINITY;
  return a.from <= bEnd && b.from <= aEnd;
}

/**
 * 只读比对地图文档中的 `stages` 与经纬 `outline` 卷纲 `volumes` 的章节范围，
 * 输出缺口（volume-uncovered）、主线重叠（stage-overlap）、范围漂移（stage-range-drift）
 * 与越界舞台（stage-outside-outline）提示。
 *
 * 注意：
 * - 莲花图的花瓣舞台（`role === "petal"`）允许在花芯舞台时间窗内穿插支线，不与花芯判重叠；
 * - 只返回体检报告，绝不修改 doc 或 volumes（遵守单一权威源）。
 */
export function auditStagesAgainstOutline(
  doc: Pick<WorldAtlasDocument, "stages">,
  volumes: readonly OutlineVolumeRangeRef[],
  options: { readonly includeCandidates?: boolean } = {},
): StageOutlineAuditReport {
  const stages = (options.includeCandidates
    ? doc.stages
    : doc.stages.filter((stage) => stage.status === "confirmed")
  ).slice().sort((a, b) => a.chapterRange.from - b.chapterRange.from || a.id.localeCompare(b.id));

  const sortedVolumes = [...volumes]
    .filter((vol) => Number.isInteger(vol.chapterRange.from) && vol.chapterRange.from >= 1 && vol.chapterRange.to >= vol.chapterRange.from)
    .sort((a, b) => a.chapterRange.from - b.chapterRange.from || a.id.localeCompare(b.id));

  const items: StageOutlineAuditItem[] = [];

  // 1. 舞台之间重叠检测（仅检查非 petal 的主线/花芯舞台；petal 本身就允许在 hub 期间往返穿插）
  const primaryStages = stages.filter((stage) => stage.role !== "petal");
  for (let i = 0; i < primaryStages.length; i += 1) {
    for (let j = i + 1; j < primaryStages.length; j += 1) {
      const left = primaryStages[i]!;
      const right = primaryStages[j]!;
      if (!rangesOverlap(left.chapterRange, right.chapterRange)) continue;
      const overlapFrom = Math.max(left.chapterRange.from, right.chapterRange.from);
      const overlapTo = left.chapterRange.to === undefined && right.chapterRange.to === undefined
        ? undefined
        : Math.min(left.chapterRange.to ?? Number.POSITIVE_INFINITY, right.chapterRange.to ?? Number.POSITIVE_INFINITY);
      items.push({
        code: "stage-overlap",
        severity: "warning",
        stageIds: [left.id, right.id],
        chapterRange: { from: overlapFrom, ...(overlapTo !== undefined && Number.isFinite(overlapTo) ? { to: overlapTo } : {}) },
        message: `舞台「${left.name}」（${formatRange(left.chapterRange.from, left.chapterRange.to)}）与「${right.name}」（${formatRange(right.chapterRange.from, right.chapterRange.to)}）在${formatRange(overlapFrom, overlapTo)}重叠。`,
        explanation: {
          what: `两张主线舞台卡在${formatRange(overlapFrom, overlapTo)}同时生效。`,
          why: "同一章若命中多张主线舞台卡，写前注入的战力区间与主要对手约束会互相打架。",
          next: "收窄其中一张的 chapterRange，或将短途历练舞台改为花瓣（role=petal）并挂到花芯舞台下。",
        },
      });
    }
  }

  if (sortedVolumes.length === 0) {
    return { auditedStageCount: stages.length, auditedVolumeCount: 0, items };
  }

  const outlineMin = sortedVolumes[0]!.chapterRange.from;
  const outlineMax = Math.max(...sortedVolumes.map((v) => v.chapterRange.to));

  // 2. 逐卷检查覆盖缺口与边界漂移
  for (const volume of sortedVolumes) {
    const overlapping = stages.filter((stage) => rangesOverlap(stage.chapterRange, volume.chapterRange));
    if (overlapping.length === 0) {
      items.push({
        code: "volume-uncovered",
        severity: "info",
        stageIds: [],
        volumeId: volume.id,
        volumeTitle: volume.title,
        chapterRange: { from: volume.chapterRange.from, to: volume.chapterRange.to },
        message: `卷纲《${volume.title}》（${formatRange(volume.chapterRange.from, volume.chapterRange.to)}）尚未关联任何舞台卡。`,
        explanation: {
          what: `第 ${volume.chapterRange.from}–${volume.chapterRange.to} 章没有覆盖它的舞台卡。`,
          why: "写到这一卷时，写前摘要里不会注入当前舞台的战力天花板、资源与主要对手提示。",
          next: "运行「从正文/卷纲找换地图候选」或手动补建该卷的舞台卡。",
        },
      });
      continue;
    }

    // 检查卷内有没有未覆盖的章节空洞（合并 overlapping 区间求未覆盖段）
    const merged: Array<{ from: number; to: number }> = [];
    for (const stage of overlapping) {
      const sFrom = Math.max(volume.chapterRange.from, stage.chapterRange.from);
      const sTo = Math.min(volume.chapterRange.to, stage.chapterRange.to ?? volume.chapterRange.to);
      if (sFrom > sTo) continue;
      const last = merged.at(-1);
      if (!last || sFrom > last.to + 1) {
        merged.push({ from: sFrom, to: sTo });
      } else {
        last.to = Math.max(last.to, sTo);
      }
    }

    // 卷内空洞（部分覆盖）→ stage-range-drift
    const gaps: Array<{ from: number; to: number }> = [];
    let cursor = volume.chapterRange.from;
    for (const seg of merged) {
      if (seg.from > cursor) {
        gaps.push({ from: cursor, to: seg.from - 1 });
      }
      cursor = Math.max(cursor, seg.to + 1);
    }
    if (cursor <= volume.chapterRange.to) {
      gaps.push({ from: cursor, to: volume.chapterRange.to });
    }
    if (gaps.length > 0) {
      const gapText = gaps.map((g) => formatRange(g.from, g.to)).join("、");
      items.push({
        code: "stage-range-drift",
        severity: "warning",
        stageIds: overlapping.map((s) => s.id),
        volumeId: volume.id,
        volumeTitle: volume.title,
        chapterRange: { from: gaps[0]!.from, to: gaps.at(-1)!.to },
        message: `卷纲《${volume.title}》（${formatRange(volume.chapterRange.from, volume.chapterRange.to)}）与舞台卡边界未完全对齐，缺少舞台覆盖：${gapText}。`,
        explanation: {
          what: `该卷的 ${gapText} 未落入任何舞台卡范围（卷纲与舞台卡章节范围存在漂移）。`,
          why: "卷纲调整过章号后，舞台卡不会自动改写，漂移区间内的章节将丢失舞台硬约束。",
          next: "对照卷纲手动调整对应舞台卡的 chapterRange（卷纲仍以经纬为唯一权威源）。",
        },
      });
    }
  }

  // 3. 舞台卡完全落在卷纲范围之外
  for (const stage of stages) {
    const end = stage.chapterRange.to ?? stage.chapterRange.from;
    if (end < outlineMin || stage.chapterRange.from > outlineMax) {
      items.push({
        code: "stage-outside-outline",
        severity: "info",
        stageIds: [stage.id],
        chapterRange: { ...stage.chapterRange },
        message: `舞台「${stage.name}」（${formatRange(stage.chapterRange.from, stage.chapterRange.to)}）完全落在现有卷纲范围（第 ${outlineMin}–${outlineMax} 章）之外。`,
        explanation: {
          what: `舞台「${stage.name}」的章节区间在当前卷纲中没有对应卷。`,
          why: "可能是远期规划舞台，也可能是卷纲缩卷后残留的过期章节号。",
          next: "确认这是否属于远期舞台规划；若卷纲已调整，请同步更新该舞台卡的 chapterRange。",
        },
      });
    }
  }

  return {
    auditedStageCount: stages.length,
    auditedVolumeCount: sortedVolumes.length,
    items,
  };
}

// ---------------------------------------------------------------------------
// 候选转正与并入现有舞台（纯函数 helper，供路由与工具复用）
// ---------------------------------------------------------------------------

function mergeUniqueStrings(base: readonly string[], extra?: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of [...base, ...(extra ?? [])]) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function mergeUniqueChapters(base: readonly number[], extra?: readonly number[]): number[] {
  const set = new Set<number>();
  for (const ch of [...base, ...(extra ?? [])]) {
    if (Number.isInteger(ch) && ch >= 1) set.add(ch);
  }
  return [...set].sort((a, b) => a - b);
}

/**
 * 将文档里的一张候选舞台卡（或指定 stageId）转为 `confirmed` 并应用可选补丁。
 * 转正前通过 `validateStageCard` 校验；校验失败返回 issues 不改动文档。
 */
export function confirmStageCandidate(
  doc: WorldAtlasDocument,
  stageId: string,
  options: ConfirmStageCandidateOptions = {},
): { readonly ok: true; readonly doc: WorldAtlasDocument; readonly stage: StageCard }
  | { readonly ok: false; readonly error: string; readonly issues?: readonly StageValidationIssue[] } {
  const existing = doc.stages.find((stage) => stage.id === stageId);
  if (!existing) {
    return { ok: false, error: `找不到舞台卡「${stageId}」。` };
  }
  const updated: StageCard = {
    ...existing,
    status: "confirmed",
    ...(options.name?.trim() ? { name: options.name.trim() } : {}),
    ...(options.mapIds !== undefined ? { mapIds: mergeUniqueStrings([], options.mapIds) } : {}),
    ...(options.role !== undefined ? { role: options.role } : {}),
    ...(options.hubStageId !== undefined
      ? (options.hubStageId.trim() ? { hubStageId: options.hubStageId.trim() } : { hubStageId: undefined })
      : {}),
    ...(options.chapterRange !== undefined ? { chapterRange: { ...options.chapterRange } } : {}),
    ...(options.protagonistStage?.trim() ? { protagonistStage: options.protagonistStage.trim() } : {}),
    ...(options.returnHook?.trim() ? { returnHook: options.returnHook.trim() } : {}),
  };
  if (updated.hubStageId === undefined) delete updated.hubStageId;

  const validation = validateStageCard(doc, updated);
  if (!validation.valid) {
    return {
      ok: false,
      error: validation.issues[0]?.message ?? "舞台卡校验未通过。",
      issues: validation.issues,
    };
  }

  return {
    ok: true,
    stage: updated,
    doc: {
      ...doc,
      stages: doc.stages.map((s) => (s.id === existing.id ? updated : s)),
    },
  };
}

/**
 * 将一条换图候选的证据/地点图/势力/章节范围并入一张既有舞台卡（例如作者决定「不是新换图，并入现有舞台」）。
 * 若 candidateId 在 `doc.stages` 中也作为 candidate 存在，会自动从 `doc.stages` 中移除该候选条目避免重复。
 */
export function mergeCandidateIntoStage(
  doc: WorldAtlasDocument,
  targetStageId: string,
  patch: MergeStageCandidatePatch,
  options: { readonly removeCandidateStageId?: string } = {},
): { readonly ok: true; readonly doc: WorldAtlasDocument; readonly stage: StageCard }
  | { readonly ok: false; readonly error: string; readonly issues?: readonly StageValidationIssue[] } {
  const target = doc.stages.find((stage) => stage.id === targetStageId);
  if (!target) {
    return { ok: false, error: `找不到要并入的目标舞台卡「${targetStageId}」。` };
  }
  if (options.removeCandidateStageId && options.removeCandidateStageId === targetStageId) {
    return { ok: false, error: "不能把舞台卡并入自身。" };
  }

  const nextFrom = patch.chapterRange
    ? Math.min(target.chapterRange.from, patch.chapterRange.from)
    : target.chapterRange.from;
  let nextTo: number | undefined = target.chapterRange.to;
  if (patch.chapterRange) {
    if (target.chapterRange.to === undefined) {
      nextTo = undefined;
    } else if (patch.chapterRange.to !== undefined) {
      nextTo = Math.max(target.chapterRange.to, patch.chapterRange.to);
    } else {
      nextTo = Math.max(target.chapterRange.to, patch.chapterRange.from);
    }
  }

  const factionMap = new Map<string, StageCard["factions"][number]>();
  for (const faction of [...target.factions, ...(patch.factions ?? [])]) {
    const key = faction.factionId?.trim() || faction.name.trim();
    if (!key || factionMap.has(key)) continue;
    factionMap.set(key, faction);
  }

  const updated: StageCard = {
    ...target,
    mapIds: mergeUniqueStrings(target.mapIds, patch.mapIds),
    chapterRange: {
      from: nextFrom,
      ...(nextTo !== undefined ? { to: nextTo } : {}),
    },
    ...(patch.protagonistStage?.trim() && !target.protagonistStage
      ? { protagonistStage: patch.protagonistStage.trim() }
      : {}),
    factions: [...factionMap.values()],
    resources: mergeUniqueStrings(target.resources, patch.resources),
    coreEvents: mergeUniqueStrings(target.coreEvents, patch.coreEvents),
    evidenceChapters: mergeUniqueChapters(target.evidenceChapters, patch.evidenceChapters),
    ...(patch.returnHook?.trim() && !target.returnHook ? { returnHook: patch.returnHook.trim() } : {}),
  };

  const remainingStages = doc.stages
    .filter((s) => s.id !== options.removeCandidateStageId)
    .map((s) => (s.id === target.id ? updated : s));

  const validation = validateStageCard({ maps: doc.maps, stages: remainingStages }, updated);
  if (!validation.valid) {
    return {
      ok: false,
      error: validation.issues[0]?.message ?? "并入后的舞台卡校验未通过。",
      issues: validation.issues,
    };
  }

  return {
    ok: true,
    stage: updated,
    doc: {
      ...doc,
      stages: remainingStages,
    },
  };
}

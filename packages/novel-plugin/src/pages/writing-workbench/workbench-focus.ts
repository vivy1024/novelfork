/**
 * 写作工作台画布焦点模型（T2.4）。
 *
 * 将左中栏的五步分区、选中节点、地图/人物卡/章节筹备/正文选段归一化为
 * 结构化 WorkbenchActiveFocus，供右栏叙述者胶囊展示与轻量焦点上下文同步。
 */

import type { WorkbenchCanvasContext } from "./WorkbenchCanvas";

export type WorkbenchFocusKind =
  | "zone"
  | "map"
  | "character"
  | "chapter-prep"
  | "chapter"
  | "selection"
  | "node";

export interface WorkbenchActiveFocus {
  readonly zone: string;
  readonly zoneLabel: string;
  readonly kind: WorkbenchFocusKind;
  readonly label: string;
  readonly targetId?: string;
  readonly chapterNumber?: number;
  readonly selectedExcerpt?: string;
  readonly updatedAt: string;
}

/**
 * 分区内部标识 → 作者看到的中文名。右栏胶囊「当前跟随：…」与焦点上下文都读这里，
 * 不能把 write / lore 这类内部标识原样露给作者。
 */
const ZONE_LABELS: Readonly<Record<string, string>> = {
  // 写作台当前分区（StudioWorkbenchZone），与写作台标题栏的叫法一致
  lore: "立书",
  outline: "谋篇",
  write: "写章",
  workflow: "流水线",
  dissect: "养料",
  settings: "本书设置",
  // 早期五步分区标识（旧链接与存量焦点仍可能带着）；dissect 与当前分区同名，按当前叫法「养料」
  "01-foundation": "立书",
  "02-blueprint": "谋篇",
  "03-writing": "执笔",
  "04-dissect": "拆书",
  "05-publish": "成书",
  foundation: "立书",
  blueprint: "谋篇",
  writing: "执笔",
  publish: "成书",
};

export function resolveZoneLabel(zone: string | undefined): string {
  const key = zone?.trim();
  if (!key) return "工作台";
  const label = ZONE_LABELS[key];
  if (label) return label;
  // 没登记的内部标识（纯英文、数字、连字符）不原样露出，统一叫「工作台」；已是中文名的照用。
  return /^[\w-]+$/u.test(key) ? "工作台" : key;
}

export interface DeriveWorkbenchFocusInput {
  readonly activeZone?: string;
  readonly selectedNode?: {
    readonly id?: string;
    readonly title?: string;
    readonly kind?: string;
    readonly chapterNumber?: number;
  } | null;
  readonly canvasContext?: WorkbenchCanvasContext | null;
}

function extractChapterNumber(id: string | null | undefined, title: string | null | undefined): number | undefined {
  for (const raw of [id, title]) {
    if (!raw) continue;
    const m = /(?:chapter[:_-]?|第\s*)(\d+)/i.exec(raw);
    if (m?.[1]) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > 0) return Math.trunc(n);
    }
  }
  return undefined;
}

/** 根据当前分区、选中节点与画布上下文推导结构化焦点。 */
export function deriveWorkbenchActiveFocus(
  input: DeriveWorkbenchFocusInput,
): WorkbenchActiveFocus | null {
  const zone = input.activeZone?.trim() || "03-writing";
  const zoneLabel = resolveZoneLabel(zone);
  const now = new Date().toISOString();

  const ctx = input.canvasContext as (WorkbenchCanvasContext & {
    activeResource?: { id?: string; title?: string; kind?: string };
    selection?: { text?: string };
  }) | null | undefined;

  if (ctx) {
    const resId = ctx.activeResourceId ?? ctx.activeResource?.id ?? undefined;
    const resTitle = ctx.activeResource?.title?.trim() || undefined;
    const resKind = String(ctx.activeKind ?? ctx.activeResource?.kind ?? "").toLowerCase();
    const ch = extractChapterNumber(resId, resTitle);
    const selectedText = ctx.selection?.text?.trim();

    if (selectedText) {
      return {
        zone,
        zoneLabel,
        kind: "selection",
        label: ch ? `第 ${ch} 章正文选段` : (resTitle || "正文选段"),
        ...(resId ? { targetId: resId } : {}),
        ...(ch ? { chapterNumber: ch } : {}),
        selectedExcerpt: selectedText.slice(0, 300),
        updatedAt: now,
      };
    }

    if (resKind.includes("map")) {
      return {
        zone,
        zoneLabel,
        kind: "map",
        label: resTitle || "世界地图",
        ...(resId ? { targetId: resId } : {}),
        updatedAt: now,
      };
    }

    if (resKind.includes("character")) {
      return {
        zone,
        zoneLabel,
        kind: "character",
        label: resTitle || "人物卡",
        ...(resId ? { targetId: resId } : {}),
        updatedAt: now,
      };
    }

    if (resKind.includes("prep")) {
      return {
        zone,
        zoneLabel,
        kind: "chapter-prep",
        label: ch ? `第 ${ch} 章筹备` : (resTitle || "章节筹备"),
        ...(resId ? { targetId: resId } : {}),
        ...(ch ? { chapterNumber: ch } : {}),
        updatedAt: now,
      };
    }

    if (resKind.includes("chapter") || typeof ch === "number") {
      return {
        zone,
        zoneLabel,
        kind: "chapter",
        label: resTitle || (ch ? `第 ${ch} 章` : "章节正文"),
        ...(resId ? { targetId: resId } : {}),
        ...(ch ? { chapterNumber: ch } : {}),
        updatedAt: now,
      };
    }

    if (resTitle) {
      return {
        zone,
        zoneLabel,
        kind: "node",
        label: resTitle,
        ...(resId ? { targetId: resId } : {}),
        updatedAt: now,
      };
    }
  }

  const node = input.selectedNode;
  if (node && (node.title?.trim() || node.id?.trim())) {
    const kindStr = (node.kind ?? "").toLowerCase();
    const kind: WorkbenchFocusKind =
      kindStr.includes("map")
        ? "map"
        : kindStr.includes("character")
          ? "character"
          : kindStr.includes("prep")
            ? "chapter-prep"
            : kindStr.includes("chapter")
              ? "chapter"
              : "node";
    return {
      zone,
      zoneLabel,
      kind,
      // 没有标题时退回分区名，不把 chapter:12、file:… 这类内部 ID 显示给作者。
      label: node.title?.trim() || zoneLabel,
      ...(node.id ? { targetId: node.id } : {}),
      ...(typeof node.chapterNumber === "number" ? { chapterNumber: node.chapterNumber } : {}),
      updatedAt: now,
    };
  }

  return {
    zone,
    zoneLabel,
    kind: "zone",
    label: zoneLabel,
    updatedAt: now,
  };
}

/** 用于右栏紧凑胶囊展示的作者友好文案，如「立书 · 杜陵镇详图」。 */
export function formatWorkbenchFocusCapsule(focus: WorkbenchActiveFocus): string {
  const z = focus.zoneLabel.trim();
  const l = focus.label.trim();
  if (!l || l === z) return z || l || "当前画布";
  if (!z) return l;
  return `${z} · ${l}`;
}

/** 比较两个焦点是否在语义上相同（忽略 updatedAt），避免无意义重复上报。 */
export function workbenchFocusKey(focus: WorkbenchActiveFocus | null): string {
  if (!focus) return "";
  return JSON.stringify([
    focus.zone,
    focus.zoneLabel,
    focus.kind,
    focus.label,
    focus.targetId ?? "",
    focus.chapterNumber ?? "",
    focus.selectedExcerpt ?? "",
  ]);
}

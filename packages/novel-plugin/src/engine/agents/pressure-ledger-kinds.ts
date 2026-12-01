/**
 * 钱 / 证 / 仇 / 债资源种类词表：数值流水检查（narrative-memory/numeric-ledger-check）按它分类，
 * 不在别处另写一遍。原先的写后「压力账本闸」没有任何生产数据源（账本条目、资源台账、本章结清操作都没人产出），已删除。
 */

/** 钱 / 证 / 仇 / 债四类数值资源；数值流水检查（numeric-ledger-check）按它区分余额与欠款。 */
export type PressureResourceKind = "money" | "evidence" | "grudge" | "debt";

export const PRESSURE_RESOURCE_KIND_HINTS: ReadonlyArray<{
  readonly kind: PressureResourceKind;
  readonly terms: readonly string[];
}> = [
  { kind: "money", terms: ["钱", "灵石", "银两", "存款", "资金"] },
  { kind: "evidence", terms: ["证", "证据", "证物", "凭证"] },
  { kind: "grudge", terms: ["仇", "仇恨", "仇怨"] },
  { kind: "debt", terms: ["债", "欠条", "人情债"] },
];

export function classifyPressureResource(resourceId: string, name: string): PressureResourceKind | undefined {
  const blob = `${resourceId} ${name}`.toLowerCase();
  for (const hint of PRESSURE_RESOURCE_KIND_HINTS) {
    if (hint.terms.some((term) => blob.includes(term.toLowerCase()))) return hint.kind;
  }
  return undefined;
}

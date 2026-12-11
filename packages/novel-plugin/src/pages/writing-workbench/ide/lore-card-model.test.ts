import { describe, expect, it } from "vitest";

import type { WorkbenchResourceNode } from "../useWorkbenchResources";
import {
  cardReadableText,
  coldChapterGap,
  deriveLoreCardFace,
  entryNodeIdOf,
  factsForNodeOf,
  indexFacts,
  lastAppearanceOf,
  nodeAliasesOf,
  sortCastRows,
  type EntityFactLite,
} from "./lore-card-model";

function makeNode(id: string, title: string, extras: Record<string, unknown> = {}): WorkbenchResourceNode {
  return {
    id,
    kind: "jingwei-entry",
    title,
    capabilities: { open: true, readonly: false, unsupported: false, edit: true, delete: true, apply: true },
    metadata: extras,
  };
}

describe("entryNodeIdOf / nodeAliasesOf", () => {
  it("优先 metadata.entryId，否则从 jingwei-entry: 前缀剥出", () => {
    expect(entryNodeIdOf(makeNode("jingwei-entry:abc", "甲"))).toBe("abc");
    expect(entryNodeIdOf(makeNode("other:abc", "甲", { entryId: "real-id" }))).toBe("real-id");
    expect(entryNodeIdOf(makeNode("plain", "甲"))).toBeUndefined();
  });

  it("别名只收非空字符串，坏值被剔除", () => {
    expect(nodeAliasesOf(makeNode("jingwei-entry:a", "甲", { aliases: ["小甲", 42, "  ", null] }))).toEqual(["小甲"]);
    expect(nodeAliasesOf(makeNode("jingwei-entry:a", "甲"))).toEqual([]);
  });
});

describe("factsForNodeOf 事实按身份链与别名索引", () => {
  const facts: EntityFactLite[] = [
    { subject: "韩立", predicate: "境界", object: "筑基", sourceChapter: 8, subjectEntryId: "char-han" },
    { subject: "厉师兄", predicate: "位置", object: "药园", sourceChapter: 6 },
    { subject: "旁人", predicate: "境界", object: "炼气", sourceChapter: 3 },
  ];

  it("条目 id、规范名、别名三路都命中且去重", () => {
    const node = makeNode("jingwei-entry:char-han", "韩立", { aliases: ["厉师兄"] });
    const index = indexFacts(facts);
    const scoped = factsForNodeOf(node, "char-han", index);
    expect(scoped).toHaveLength(2);
    expect(scoped.some((fact) => fact.subject === "厉师兄")).toBe(true);
  });

  it("他人事实不会串台", () => {
    const node = makeNode("jingwei-entry:char-li", "历飞雨");
    const scoped = factsForNodeOf(node, "char-li", indexFacts(facts));
    expect(scoped).toHaveLength(0);
  });
});

describe("cardReadableText 卡面短文本纪律", () => {
  it("括号不配对、半句标点、超长文本不上卡面", () => {
    expect(cardReadableText("他握紧（断剑", 24)).toBeNull();
    expect(cardReadableText("，随后转身", 24)).toBeNull();
    expect(cardReadableText("一句话。里有句号", 24)).toBeNull();
    expect(cardReadableText("很".repeat(30), 24)).toBeNull();
  });

  it("能独立读懂的短语保留并去尾句号", () => {
    expect(cardReadableText("筑基初期。", 24)).toBe("筑基初期");
    expect(cardReadableText("重伤未愈", 24)).toBe("重伤未愈");
  });
});

describe("deriveLoreCardFace", () => {
  it("角色角标取角色定位；非角色取分类名", () => {
    const charNode = makeNode("jingwei-entry:a", "韩立", { category: "characters", fields: { roleType: "主角" } });
    const face = deriveLoreCardFace({ node: charNode, isCharacter: true, facts: [] });
    expect(face.badge).toBe("主角");

    const locNode = makeNode("jingwei-entry:b", "药园", { category: "locations" });
    const locFace = deriveLoreCardFace({ node: locNode, isCharacter: false, facts: [] });
    expect(locFace.badge).toBe("地点");
  });

  it("一行状态取最新事实；手填事实不算出场证据", () => {
    const node = makeNode("jingwei-entry:a", "韩立", { category: "characters" });
    const facts: EntityFactLite[] = [
      { subject: "韩立", predicate: "位置", object: "药园", sourceChapter: 4 },
      { subject: "韩立", predicate: "位置", object: "秘境", sourceChapter: 7 },
      { subject: "韩立", predicate: "境界", object: "筑基", sourceChapter: 9, sourceType: "manual" },
    ];
    const face = deriveLoreCardFace({ node, isCharacter: true, facts });
    expect(face.status?.value).toBe("秘境");
    expect(face.lastChapter).toBe(7);
  });

  it("久未出场超过读者记忆窗口时标冷场", () => {
    const node = makeNode("jingwei-entry:a", "韩立", { category: "characters" });
    const facts: EntityFactLite[] = [{ subject: "韩立", predicate: "位置", object: "药园", sourceChapter: 2 }];
    const face = deriveLoreCardFace({ node, isCharacter: true, facts, currentChapter: 30 });
    expect(face.coldGap).toBe(28);
    expect(face.coldGap! >= coldChapterGap(undefined)).toBe(true);

    const fresh = deriveLoreCardFace({ node, isCharacter: true, facts, currentChapter: 5 });
    expect(fresh.coldGap).toBeUndefined();
  });
});

describe("sortCastRows 最近出场排序", () => {
  it("最近出场的靠前，没有出场记录的垫底", () => {
    const rows = [
      { node: makeNode("jingwei-entry:a", "甲"), row: { lastChapter: 3 } },
      { node: makeNode("jingwei-entry:b", "乙"), row: { lastChapter: 9 } },
      { node: makeNode("jingwei-entry:c", "丙"), row: {} },
    ];
    const sorted = sortCastRows(rows, "desc");
    expect(sorted.map((item) => item.node.title)).toEqual(["乙", "甲", "丙"]);
  });
});

describe("lastAppearanceOf", () => {
  it("实体结构快照与事实取较大者", () => {
    const facts: EntityFactLite[] = [{ subject: "甲", predicate: "位置", object: "药园", sourceChapter: 12 }];
    expect(lastAppearanceOf({ id: "e", canonicalName: "甲", entityType: "character", lastChapter: 5 }, facts)).toBe(12);
    expect(lastAppearanceOf(undefined, facts)).toBe(12);
    expect(lastAppearanceOf(undefined, [])).toBeUndefined();
  });
});

import { describe, expect, it } from "vitest";

import { handleChapterAuditV2 } from "./chapter-audit-v2.js";

const baseContentShort = "短";

describe("chapter-audit-v2 S6 章内重复段落", () => {
  it("能被 S6 精准拦下同章重复", () => {
    const dup = "他把文件翻到最后一页，指尖停在签名栏上，墨水还没干。走廊里传来脚步声，他没回头。";
    const content = `${dup}\n\n她把门关上。\n\n${dup}\n\n他合上文件。`;

    const result = handleChapterAuditV2({
      bookId: "test-book",
      chapterNumber: 1,
      content,
    });

    const hit = result.softViolations.find((v) => v.ruleId === "S6");
    expect(hit).toBeDefined();
    expect(hit!.severity).toBe("soft");
    expect(hit!.description).toContain("重复");
  });

  it("干净正文不触发 S6", () => {
    const content = "他站起来，环顾四周。窗外的月光洒在地板上。她转身推开门。";

    const result = handleChapterAuditV2({
      bookId: "test-book",
      chapterNumber: 1,
      content,
    });

    expect(result.softViolations.some((v) => v.ruleId === "S6")).toBe(false);
  });

  it("checks=['continuity'] 时 S6 跑", () => {
    const dup = "这是为了构造一个让 continuity 能检的重复段落：他说了一句话，又重复了一遍。";
    const content = `${dup}\n\n中间隔一段。\n\n${dup}`;

    const result = handleChapterAuditV2({
      bookId: "test-book",
      chapterNumber: 1,
      content,
      checks: ["continuity"],
    });

    expect(result.softViolations.some((v) => v.ruleId === "S6")).toBe(true);
  });

  it("S7 能拦无证据结清", () => {
    const result = handleChapterAuditV2({
      bookId: "test-book",
      chapterNumber: 16,
      content: "薛行之把报告合上，转身离开实验室。",
      pressureLedger: {
        items: [{ id: "debt-1", kind: "debt", name: "实验债", status: "resolved", lastChapter: 16 }],
      },
    });
    const hit = result.hardViolations.find((v) => v.ruleId === "S7");
    expect(hit).toBeDefined();
    expect(hit!.description).toContain("没有对应证据");
  });

  it("checks 不含 continuity 时 S6 不跑", () => {
    const dup = "这段文字重复出现两次。";
    const content = `${dup}\n\n她快走到门口。\n\n${dup}`;

    const result = handleChapterAuditV2({
      bookId: "test-book",
      chapterNumber: 1,
      content,
      checks: ["rhythm"], // rhythm 白名单不含 S6
    });

    expect(result.softViolations.some((v) => v.ruleId === "S6")).toBe(false);
  });

  it("S10 能捕获正文中的写作工程穿帮词（如上一章、伏笔）并附带原句摘录供编辑器定位", () => {
    const content = [
      "# 第八章 暗潮",
      "",
      "接上一章结尾，沈追推门走进值房，案头那枚玉佩正是此前埋下的伏笔。",
    ].join("\n");

    const result = handleChapterAuditV2({
      bookId: "test-book",
      chapterNumber: 8,
      content,
    });

    const metaHits = result.softViolations.filter((v) => v.ruleId === "S10");
    expect(metaHits.length).toBeGreaterThanOrEqual(2);
    expect(metaHits.some((v) => v.description.includes("上一章") && v.description.includes("「"))).toBe(true);
    expect(metaHits.some((v) => v.description.includes("伏笔"))).toBe(true);
  });

  it("S11 与 S12 分别捕获冗余副词/弱化词聚集与有限 POV 自我不可见神情描写", () => {
    const content = [
      "# 第九章 试探",
      "",
      "沈追冷冷地说道，随即用力地关上木门，又缓缓地走近窗台。",
      "他大概似乎仿佛稍稍察觉了什么，沈追眼底闪过一丝冷芒。",
    ].join("\n");

    const result = handleChapterAuditV2({
      bookId: "test-book",
      chapterNumber: 9,
      povCharacter: "沈追",
      content,
    });

    expect(result.softViolations.some((v) => v.ruleId === "S11")).toBe(true);
    expect(result.softViolations.some((v) => v.ruleId === "S12" && v.description.includes("沈追眼底闪过"))).toBe(true);
  });
});

describe("chapter-audit-v2 文本计量 S13-S17", () => {
  it("S13 拦下超过 300 字的长段", () => {
    const long = "他走进去。".repeat(70); // ~350 字一段
    const content = `${long}\n\n她转身离开。`;
    const result = handleChapterAuditV2({ bookId: "t", chapterNumber: 1, content });
    const hit = result.softViolations.find((v) => v.ruleId === "S13");
    expect(hit).toBeDefined();
    expect(hit!.description).toContain("300 字");
  });

  it("S14 拦下段首引号占比过半的对白流", () => {
    const paras = Array.from({ length: 10 }, (_, i) =>
      i % 2 === 0 ? `「第${i}句台词，说完就走。」` : `他走到门口看了一眼。`);
    // 5/10 = 50% 边界不触发；改成 6/10
    paras[1] = "「又一句台词。」";
    const result = handleChapterAuditV2({ bookId: "t", chapterNumber: 1, content: paras.join("\n\n") });
    expect(result.softViolations.some((v) => v.ruleId === "S14")).toBe(true);
  });

  it("S14 不拦正常交替的章", () => {
    const paras = Array.from({ length: 10 }, (_, i) =>
      i % 3 === 0 ? `「一句台词。」` : `他推开门走进屋里，看见桌上的账本。`);
    const result = handleChapterAuditV2({ bookId: "t", chapterNumber: 1, content: paras.join("\n\n") });
    expect(result.softViolations.some((v) => v.ruleId === "S14")).toBe(false);
  });

  it("S15 拦下感叹号密度超标的咆哮体", () => {
    const filler = Array.from({ length: 60 }, () => "他推开门走进屋里看了看桌上的东西。").join("\n\n");
    const content = `${Array.from({ length: 30 }, () => "他大喊一声！").join("\n\n")}\n\n${filler}`;
    const result = handleChapterAuditV2({ bookId: "t", chapterNumber: 1, content });
    expect(result.softViolations.some((v) => v.ruleId === "S15")).toBe(true);
  });

  it("S16 拦下形容词连击", () => {
    const content = `那是一座古老的破败的阴森的庙宇。\n\n她缓步走进去。`;
    const result = handleChapterAuditV2({ bookId: "t", chapterNumber: 1, content });
    expect(result.softViolations.some((v) => v.ruleId === "S16")).toBe(true);
  });

  it("S17 拦下每段都以主角名开头的台账式叙事", () => {
    const paras = Array.from({ length: 8 }, () => "薛行之翻开账本看了一眼。");
    const result = handleChapterAuditV2({ bookId: "t", chapterNumber: 1, content: paras.join("\n\n"), povCharacter: "薛行之" });
    expect(result.softViolations.some((v) => v.ruleId === "S17")).toBe(true);
  });

  it("干净正文不触发 S13-S17", () => {
    const paras = Array.from({ length: 8 }, (_, i) =>
      i % 3 === 0 ? `「一句。」` : `门外传来脚步声，桌上的灯晃了一下，他按住了账本的页角。`);
    const result = handleChapterAuditV2({ bookId: "t", chapterNumber: 1, content: paras.join("\n\n"), povCharacter: "薛行之" });
    for (const rule of ["S13", "S14", "S15", "S16", "S17"]) {
      expect(result.softViolations.some((v) => v.ruleId === rule), rule).toBe(false);
    }
  });
});

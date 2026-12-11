/**
 * dissect-reading 纯函数引擎单测：
 * [章-段] 切分与引用提取、承重段上限/黑话拦截/松紧律/关键句/覆盖率/证据一票否决、
 * 宿主拼原文、千章漏斗、横评野生数字熔断、安全素材卡脱敏、证据档案读写。
 */
import { describe, expect, it } from "vitest";

import { extractChapterCitations, extractParagraphs, formatAnchor, formatParagraphWindow, sliceParagraphs } from "./paragraphs.js";
import {
  assembleReadingMarkdown,
  loadBearingLimit,
  locateKeySentence,
  readingChapterStats,
  validateReadingSubmission,
  type ReadingAnnotationInput,
  type ReadingValidationInput,
} from "./protocol.js";
import { ACADEMIC_JARGON_BLACKLIST, DEFAULT_READING_METHOD_CARD, clampMethodCard } from "./methodCard.js";
import {
  appendEvidenceHits,
  appendEvidenceReread,
  emptyEvidenceLog,
  evidencePredicate,
  hasEvidence,
  parseEvidenceLog,
  serializeEvidenceLog,
} from "./evidenceLog.js";
import { buildFunnelPlan } from "./funnel.js";
import { buildComparisonLedger, validateComparisonNumbers } from "./crossCompare.js";
import { buildSafeMaterialCard, extractBracketedEntities, sanitizeMaterialText } from "./safeReference.js";

const CHAPTER = [
  "唐三站在村口，望着远处的山峦。",
  "父亲递给他一把生锈的铁锤。",
  "“记住，”父亲说道，“锤子在手里，命就在手里。”",
  "唐三点了点头。",
  "山风呼啸而过。",
  "他没有说话，只是把锤子握得更紧了。",
  "就在这时，村口传来一阵急促的马蹄声。",
  "一队黑衣骑士冲进村子。",
  "为首之人冷冷扫视众人。",
  "“谁是唐三？”",
].join("\n\n");

function paragraphsOf(text = CHAPTER) {
  return extractParagraphs(text);
}

function baseInput(overrides: Partial<ReadingValidationInput> = {}): ReadingValidationInput {
  const paragraphs = paragraphsOf();
  const annotations: ReadingAnnotationInput[] = paragraphs.map((paragraph, index) => ({
    paragraphIndex: paragraph.number,
    // 一半短批注满足松紧律；每 5 条带一条读者体感
    note: index % 2 === 0 ? "交代处境。" : `这一段写出人物的具体动作与选择，场景落点清晰，第${index + 1}步推进明确。`,
    ...(index % 5 === 0 ? { readerSense: "读者此刻会好奇后面要出什么事，悬着一口气。" } : {}),
  }));
  return {
    annotations,
    review: {
      mainline: "唐三要被点名，敌人进村，冲突将起",
      turningPoint: "马蹄声进村",
      hook: "谁是唐三——追杀钩",
      valueShift: "安稳日常 → 危机降临",
      conclusion: "真正的危机不需要预告，马蹄声比任何形容词都快",
    },
    paragraphs,
    currentOrdinal: 1,
    hasEvidence: () => false,
    ...overrides,
  };
}

// ─── paragraphs ─────────────────────────────────────────────────────────────

describe("[章-段] 稳定切分", () => {
  it("空行分段：段号从 1 起，逐段内容与原文一致", () => {
    const paragraphs = paragraphsOf();
    expect(paragraphs).toHaveLength(10);
    expect(paragraphs[0]).toEqual({ number: 1, text: "唐三站在村口，望着远处的山峦。" });
    expect(paragraphs[9]?.text).toBe("“谁是唐三？”");
  });

  it("同一份正文永远切出同一套段号（稳定性）", () => {
    const first = paragraphsOf();
    const second = paragraphsOf();
    expect(second.map((p) => p.number)).toEqual(first.map((p) => p.number));
    expect(second.map((p) => p.text)).toEqual(first.map((p) => p.text));
  });

  it("无空行时退化逐行切分", () => {
    const lines = "第一行\n第二行\n第三行";
    const paragraphs = paragraphsOf(lines);
    expect(paragraphs).toHaveLength(3);
    expect(paragraphs[1]?.text).toBe("第二行");
  });

  it("CRLF 与 BOM 归一化后切分一致", () => {
    const withBom = "\uFEFF" + CHAPTER.replace(/\n/g, "\r\n");
    expect(paragraphsOf(withBom)).toEqual(paragraphsOf());
  });

  it("切片读取：sliceParagraphs 返回闭区间段", () => {
    const slice = sliceParagraphs(paragraphsOf(), 3, 5);
    expect(slice.map((p) => p.number)).toEqual([3, 4, 5]);
    expect(slice[0]?.text).toContain("父亲说道");
  });

  it("宿主拼原文窗口：每段带 [章-段] 锚点", () => {
    const window = formatParagraphWindow(3, sliceParagraphs(paragraphsOf(), 1, 2));
    expect(window).toContain("[3-1] 唐三站在村口");
    expect(window).toContain("[3-2] 父亲递给他");
    expect(formatAnchor(3, 12)).toBe("[3-12]");
  });
});

describe("跨章引用提取", () => {
  it("识别 [N-M] 锚点与「第 N 章段 M」写法", () => {
    const citations = extractChapterCitations("这里呼应 [3-12] 的铺垫，也与第 5 章段 7 的让步对照。");
    expect(citations).toContainEqual({ ordinal: 3, segment: 12 });
    expect(citations).toContainEqual({ ordinal: 5, segment: 7 });
  });

  it("「第 N 章」不带段号记为整章引用 segment 0", () => {
    const citations = extractChapterCitations("第 8 章埋的钩子在这里回收。");
    expect(citations).toContainEqual({ ordinal: 8, segment: 0 });
  });

  it("段范围展开为逐段引用", () => {
    const citations = extractChapterCitations("第 4 章段 2–4 三连试探。");
    for (const segment of [2, 3, 4]) {
      expect(citations).toContainEqual({ ordinal: 4, segment });
    }
  });
});

// ─── protocol 质量门禁 ─────────────────────────────────────────────────────

describe("精读质量门禁", () => {
  it("合格提交：每段覆盖、松紧律达标、无黑话 → ok", () => {
    const result = validateReadingSubmission(baseInput());
    expect(result.ok).toBe(true);
    expect(result.problems).toHaveLength(0);
    expect(result.annotations).toHaveLength(10);
  });

  it("承重段超标打回：10 段上限 2，标 3 个承重段必须打回", () => {
    expect(loadBearingLimit(10)).toBe(2);
    expect(loadBearingLimit(36)).toBe(4);
    expect(loadBearingLimit(1)).toBe(2);
    const input = baseInput();
    const annotations = input.annotations.map((a, i) => ({ ...a, isLoadBearing: i < 3 }));
    const result = validateReadingSubmission({ ...input, annotations });
    expect(result.ok).toBe(false);
    expect(result.problems.some((p) => p.includes("承重段 3 段") && p.includes("上限 2"))).toBe(true);
  });

  it("黑话拦截：批注里出现「期待视野」直接打回并给出改写指令", () => {
    const input = baseInput();
    const annotations = input.annotations.map((a, i) =>
      i === 0 ? { ...a, note: `这里形成了${ACADEMIC_JARGON_BLACKLIST[21]}的满足。` } : a,
    );
    expect(ACADEMIC_JARGON_BLACKLIST[21]).toBe("期待视野");
    const result = validateReadingSubmission({ ...input, annotations });
    expect(result.ok).toBe(false);
    expect(result.problems.some((p) => p.includes("期待视野") && p.includes("黑话"))).toBe(true);
  });

  it("覆盖率：缺段批注必须打回（过渡段可以一笔带过但不能缺席）", () => {
    const input = baseInput();
    const annotations = input.annotations.filter((a) => a.paragraphIndex !== 4);
    const result = validateReadingSubmission({ ...input, annotations });
    expect(result.ok).toBe(false);
    expect(result.problems.some((p) => p.includes("缺 1 段批注"))).toBe(true);
  });

  it("关键句：一字不差命中原文；编造关键句打回", () => {
    const paragraph = "“记住，”父亲说道，“锤子在手里，命就在手里。”";
    expect(locateKeySentence(paragraph, "锤子在手里")).toBe("锤子在手里");
    expect(locateKeySentence(paragraph, "锤子在手，命就在手")).toBeUndefined();

    const input = baseInput();
    const annotations = input.annotations.map((a) =>
      a.paragraphIndex === 3 ? { ...a, keySentence: "这句原文根本不存在" } : a,
    );
    const result = validateReadingSubmission({ ...input, annotations });
    expect(result.ok).toBe(false);
    expect(result.badKeys).toContain(3);
    expect(result.problems.some((p) => p.includes("关键句在原文里找不到"))).toBe(true);
  });

  it("关键句引号归一化：模型写直引号也能命中原文弯引号", () => {
    const paragraph = "“锤子在手里，命就在手里。”父亲说道。";
    const located = locateKeySentence(paragraph, '"锤子在手里，命就在手里。"');
    expect(located).toBeDefined();
    expect(located).toContain("锤子在手里");
  });

  it("松紧律：全部长批注必须打回", () => {
    const input = baseInput();
    const annotations = input.annotations.map((a) => ({
      ...a,
      note: "这是一段写得非常详细的长批注，逐句分析了场景调度、人物动机与节奏推进的全部细节。",
    }));
    const result = validateReadingSubmission({ ...input, annotations });
    expect(result.ok).toBe(false);
    expect(result.problems.some((p) => p.includes("松紧律不合格"))).toBe(true);
  });

  it("跨章未查证引用一票否决：提到第 5 章但证据档案没有 → 打回", () => {
    const input = baseInput({ currentOrdinal: 10 });
    const annotations = input.annotations.map((a) =>
      a.paragraphIndex === 1 ? { ...a, note: "这里回收了第 5 章埋下的马蹄声伏笔，两处对照明显。" } : a,
    );
    const result = validateReadingSubmission({ ...input, annotations });
    expect(result.ok).toBe(false);
    expect(result.uncitedReferences).toContainEqual({ ordinal: 5, segment: 0 });
    expect(result.problems.some((p) => p.includes("一票否决"))).toBe(true);
  });

  it("查证后放行：证据档案登记过 [5-x] 命中 → 引用通过", () => {
    let log = emptyEvidenceLog();
    log = appendEvidenceHits(log, [{ ordinal: 5, segment: 3, query: "马蹄声", snippet: "村口传来马蹄声" }]);
    const input = baseInput({ currentOrdinal: 10, hasEvidence: evidencePredicate(log) });
    const annotations = input.annotations.map((a) =>
      a.paragraphIndex === 1 ? { ...a, note: "这里回收了第 5 章段 3 埋下的马蹄声伏笔。" } : a,
    );
    const result = validateReadingSubmission({ ...input, annotations });
    expect(result.ok).toBe(true);
  });

  it("回读登记覆盖段范围：[8] 段 10–20 回读后，第 8 章段 15 引用放行，段 21 不放行", () => {
    let log = emptyEvidenceLog();
    log = appendEvidenceReread(log, 8, 10, 20);
    expect(hasEvidence(log, 8, 15)).toBe(true);
    expect(hasEvidence(log, 8, 21)).toBe(false);

    const input = baseInput({ currentOrdinal: 30, hasEvidence: evidencePredicate(log) });
    const annotations = input.annotations.map((a) =>
      a.paragraphIndex === 1 ? { ...a, note: "与第 8 章段 15 的让步形成对照，那里更隐忍。" } : a,
    );
    const result = validateReadingSubmission({ ...input, annotations });
    expect(result.ok).toBe(true);
  });

  it("本章引用无需查证：currentOrdinal 的引用直接豁免", () => {
    const input = baseInput({ currentOrdinal: 10 });
    const annotations = input.annotations.map((a) =>
      a.paragraphIndex === 9 ? { ...a, note: "呼应本章段 6 的沉默，第 10 章段 6 的握锤。" } : a,
    );
    // 注意：「第 10 章段 6」就是本章，豁免
    const result = validateReadingSubmission({ ...input, annotations });
    expect(result.ok).toBe(true);
  });

  it("越界段号与重复段批注打回", () => {
    const input = baseInput();
    const annotations = [
      ...input.annotations,
      { paragraphIndex: 99, note: "不存在的段。" },
      { paragraphIndex: 1, note: "重复的段批注。" },
    ];
    const result = validateReadingSubmission({ ...input, annotations });
    expect(result.ok).toBe(false);
    expect(result.problems.some((p) => p.includes("超出本章范围"))).toBe(true);
    expect(result.problems.some((p) => p.includes("重复提交"))).toBe(true);
  });
});

// ─── 宿主拼原文 ─────────────────────────────────────────────────────────────

describe("宿主拼原文", () => {
  it("成品 Markdown 100% 含原文每一段的完整文本", () => {
    const input = baseInput();
    const result = validateReadingSubmission(input);
    expect(result.ok).toBe(true);
    const markdown = assembleReadingMarkdown({
      bookTitle: "斗罗示例",
      ordinal: 1,
      chapterTitle: "风起",
      paragraphs: paragraphsOf(),
      annotations: result.annotations,
      review: input.review,
    });
    for (const paragraph of paragraphsOf()) {
      expect(markdown).toContain(paragraph.text);
    }
    // 锚点、承重星标、批注行
    expect(markdown).toContain("### [1-1]");
    expect(markdown).toContain("> **批注**：");
    expect(markdown).toContain("## 章级总评");
    expect(markdown).toContain("**主线**：");
  });

  it("承重段带 ⭐ 标记，非承重段不带", () => {
    const input = baseInput();
    const annotations = input.annotations.map((a) => ({ ...a, isLoadBearing: a.paragraphIndex === 3 }));
    const result = validateReadingSubmission({ ...input, annotations });
    const markdown = assembleReadingMarkdown({
      bookTitle: "书", ordinal: 1, chapterTitle: "章", paragraphs: paragraphsOf(),
      annotations: result.annotations, review: input.review,
    });
    expect(markdown).toContain("### [1-3] ⭐");
    expect(markdown).not.toContain("### [1-4] ⭐");
  });

  it("统计账本：字数/段数/承重段/关键句计数正确", () => {
    const input = baseInput();
    const annotations = input.annotations.map((a) => ({ ...a, isLoadBearing: a.paragraphIndex <= 2 }));
    const result = validateReadingSubmission({ ...input, annotations });
    const stats = readingChapterStats(paragraphsOf(), result.annotations);
    expect(stats.paragraphs).toBe(10);
    expect(stats.loadBearing).toBe(2);
    expect(stats.words).toBeGreaterThan(100);
  });
});

// ─── 方法卡 ────────────────────────────────────────────────────────────────

describe("精读方法卡", () => {
  it("默认稿非空且包含黑名单与两步删减法", () => {
    expect(DEFAULT_READING_METHOD_CARD).toContain("两步删减法");
    expect(DEFAULT_READING_METHOD_CARD).toContain("黑话黑名单");
    expect(DEFAULT_READING_METHOD_CARD).toContain("松紧律");
    expect(ACADEMIC_JARGON_BLACKLIST.length).toBeGreaterThan(20);
  });

  it("超上限截断", () => {
    const long = "x".repeat(13000);
    expect(clampMethodCard(long)).toContain("已截断");
    expect(clampMethodCard(DEFAULT_READING_METHOD_CARD)).toBe(DEFAULT_READING_METHOD_CARD);
  });
});

// ─── 证据档案 ──────────────────────────────────────────────────────────────

describe("证据档案", () => {
  it("Markdown 序列化/解析往返一致", () => {
    let log = emptyEvidenceLog();
    log = appendEvidenceHits(log, [
      { ordinal: 442, segment: 25, query: "佛怒唐莲", snippet: "暗器排行榜第一" },
    ]);
    log = appendEvidenceReread(log, 441, 1, 52);
    const text = serializeEvidenceLog(log, { bookTitle: "示例" });
    expect(text).toContain("[442-25] 佛怒唐莲");
    expect(text).toContain("[441] 段 1–52");
    const parsed = parseEvidenceLog(text);
    expect(parsed.hits[0]).toMatchObject({ ordinal: 442, segment: 25, query: "佛怒唐莲" });
    expect(parsed.rereads[0]).toMatchObject({ ordinal: 441, first: 1, last: 52 });
  });

  it("作者删行后该引用失效（删行即否决的合法操作）", () => {
    let log = emptyEvidenceLog();
    log = appendEvidenceHits(log, [{ ordinal: 5, segment: 3, query: "q", snippet: "s" }]);
    const text = serializeEvidenceLog(log, { bookTitle: "b" });
    // 模拟作者在编辑器里删掉命中行
    const edited = text.replace(/^- \[5-3\].*$/m, "");
    const parsed = parseEvidenceLog(edited);
    expect(hasEvidence(parsed, 5, 3)).toBe(false);
  });

  it("回读范围重叠合并", () => {
    let log = emptyEvidenceLog();
    log = appendEvidenceReread(log, 8, 1, 10);
    log = appendEvidenceReread(log, 8, 8, 20);
    expect(log.rereads).toHaveLength(1);
    expect(log.rereads[0]).toMatchObject({ first: 1, last: 20 });
  });
});

// ─── 千章漏斗 ──────────────────────────────────────────────────────────────

describe("千章漏斗", () => {
  it("千章书：黄金三章+前10章进 step1，预算内完成四步分层", () => {
    const chapters = Array.from({ length: 1000 }, (_, i) => ({
      number: i + 1,
      tension: [200, 500, 800].includes(i + 1) ? 90 : 20,
    }));
    const plan = buildFunnelPlan(chapters, { budget: 30 });
    expect(plan.totalChapters).toBe(1000);
    expect(plan.entries.length).toBeLessThanOrEqual(30);
    const step1 = plan.entries.filter((e) => e.step === 1).map((e) => e.ordinal);
    expect(step1).toContain(1);
    expect(step1).toContain(3);
    expect(step1).toContain(10);
    expect(plan.entries.filter((e) => e.step === 1)[0]?.reason).toContain("黄金三章");
    expect(plan.stepCounts.step1).toBeGreaterThan(0);
    expect(plan.stepCounts.step3).toBeGreaterThan(0);
    expect(plan.stepCounts.step4).toBeGreaterThan(0);
    expect(plan.omitted).toBe(1000 - plan.entries.length);
  });

  it("卷边界与高潮蓄水：边界章前一章同进，高潮前两章标记蓄水", () => {
    const chapters = Array.from({ length: 200 }, (_, i) => ({
      number: i + 1,
      tension: i + 1 === 100 ? 95 : 20,
    }));
    const plan = buildFunnelPlan(chapters, { budget: 30, volumeBoundaries: [101] });
    expect(plan.entries.find((e) => e.ordinal === 101)?.step).toBe(2);
    expect(plan.entries.find((e) => e.ordinal === 100)?.step).toBe(2); // 卷尾优先于高潮
    expect(plan.entries.find((e) => e.ordinal === 99)?.reason).toContain("蓄水");
  });

  it("短书：全员进漏斗不遗漏", () => {
    const chapters = Array.from({ length: 12 }, (_, i) => ({ number: i + 1, tension: 40 }));
    const plan = buildFunnelPlan(chapters, { budget: 30 });
    expect(plan.entries.length).toBe(12);
    expect(plan.omitted).toBe(0);
  });
});

// ─── 横评野生数字熔断 ──────────────────────────────────────────────────────

describe("横评零正文与野生数字熔断", () => {
  const ledger = buildComparisonLedger([
    {
      bookTitle: "甲书",
      totalChapters: 1000,
      chapters: [
        { number: 1, words: 3100, tension: 45, dialogueRatio: 0.4, hookCount: 1 },
        { number: 2, words: 3300, tension: 50, dialogueRatio: 0.35, hookCount: 2 },
        { number: 3, words: 3000, tension: 88, dialogueRatio: 0.3, hookCount: 1 },
      ],
    },
    {
      bookTitle: "乙书",
      totalChapters: 500,
      chapters: [
        { number: 1, words: 2200, tension: 60, dialogueRatio: 0.5, hookCount: 3 },
        { number: 2, words: 2400, tension: 70, dialogueRatio: 0.45, hookCount: 2 },
      ],
    },
  ]);

  it("账本摊平：数字集合包含总数、均值、峰值、逐章原值", () => {
    expect(ledger.numberSet).toContain(1000);
    expect(ledger.numberSet).toContain(88); // 甲书高潮张力
    expect(ledger.ledgerText).toContain("甲书");
    expect(ledger.books[0]?.climaxChapter).toBe(3);
  });

  it("合法引用全部放行（数字都在账本里）", () => {
    const draft = "甲书 1000 章，第 3 章张力冲到 88 分，黄金三章字数分别是 3100、3300、3000 字；乙书只有 500 章但钩子上来就给。";
    const check = validateComparisonNumbers(draft, ledger);
    expect(check.ok).toBe(true);
    expect(check.issues).toHaveLength(0);
  });

  it("野生数字熔断：模型瞎编的 4200 字、95 分打回并列出位置", () => {
    const draft = "甲书开篇第一章就写了 4200 字，张力直接拉到 95 分，比乙书强得多。";
    const check = validateComparisonNumbers(draft, ledger);
    expect(check.ok).toBe(false);
    expect(check.rejection).toContain("野生数字");
    expect(check.rejection).toContain("4200");
    expect(check.issues.map((i) => i.raw)).toContain("4200字");
  });

  it("章卷序号豁免：「第 15 章」的 15 是坐标不是统计数字", () => {
    const draft = "甲书第 15 章的转折与乙书第 8 章对照。";
    const check = validateComparisonNumbers(draft, ledger);
    expect(check.ok).toBe(true);
  });

  it("中文数字识别：三章、两处都参与校验", () => {
    // 「三章」是合法小序数叙述豁免不了量词「章」不带「第」
    const draft = "这本书前十五章都在铺垫。";
    const check = validateComparisonNumbers(draft, ledger);
    // 十五章的十五不在账本 → 熔断
    expect(check.ok).toBe(false);
  });
});

// ─── 安全素材卡脱敏 ────────────────────────────────────────────────────────

describe("防洗稿安全素材卡", () => {
  it("专名全部替换为槽位词，替换台账记录映射", () => {
    const material = "唐三握着玄天功站在昊天宗山门前，小舞拉住他的袖子。";
    const result = sanitizeMaterialText(material, [
      { name: "唐三", kind: "person" },
      { name: "玄天功", kind: "technique" },
      { name: "昊天宗", kind: "faction" },
      { name: "小舞", kind: "person" },
    ]);
    expect(result.text).not.toContain("唐三");
    expect(result.text).not.toContain("玄天功");
    expect(result.text).not.toContain("昊天宗");
    expect(result.text).not.toContain("小舞");
    expect(result.text).toContain("主角");
    expect(result.text).toContain("功法");
    expect(result.text).toContain("门派");
    expect(result.replacements.length).toBe(4);
  });

  it("先长后短替换：「唐门外门」不会被「唐门」截断错换", () => {
    const result = sanitizeMaterialText("唐门外门的弟子回了唐门。", [
      { name: "唐门", kind: "faction" },
      { name: "唐门外门", kind: "faction" },
    ]);
    expect(result.text).toBe("门派的弟子回了门派。");
    expect(result.text).not.toContain("唐门");
  });

  it("素材卡含防照抄护栏标记，节拍同步脱敏", () => {
    const card = buildSafeMaterialCard({
      bookTitle: "斗罗",
      techniqueCut: "先抑后扬：压制三拍再兑现",
      beats: ["唐三被长老质疑", "唐三当众展示玄天功", "围观者倒吸凉气"],
      material: "唐三在昊天宗门前停下脚步。",
      entities: [
        { name: "唐三", kind: "person" },
        { name: "玄天功", kind: "technique" },
        { name: "昊天宗", kind: "faction" },
      ],
    });
    expect(card.markdown).toContain("防照抄护栏");
    expect(card.markdown).toContain("严禁");
    expect(card.markdown).not.toContain("唐三");
    expect(card.markdown).not.toContain("昊天宗");
    expect(card.markdown).toContain("1. 主角被长老质疑");
    expect(card.markdown).toContain("技法结构切口");
  });

  it("书名号实体抽取", () => {
    const found = extractBracketedEntities("他练的是《玄天功》，住在【昊天宗】。");
    expect(found).toContain("玄天功");
    expect(found).toContain("昊天宗");
  });
});

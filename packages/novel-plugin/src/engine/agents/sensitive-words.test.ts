/**
 * 本书禁用词（customSensitiveWords）的解析与扫描：按行去空白、忽略空行与重复；
 * 中文按子串匹配，英文不区分大小写。
 */
import { describe, expect, it } from "vitest";

import {
  formatCustomSensitiveWordsForInjection,
  parseCustomSensitiveWords,
  scanCustomSensitiveWords,
} from "./sensitive-words.js";

describe("parseCustomSensitiveWords", () => {
  it("按行去空白、忽略空行与重复", () => {
    expect(parseCustomSensitiveWords(" 禁词甲\n\n禁词乙  \n禁词甲\n   \n禁词乙")).toEqual(["禁词甲", "禁词乙"]);
  });

  it("英文去重按小写归一，保留首次出现的写法", () => {
    expect(parseCustomSensitiveWords("Fuck\nfuck\nFUCK\nShit")).toEqual(["Fuck", "Shit"]);
  });

  it("空清单与全空行返回空数组", () => {
    expect(parseCustomSensitiveWords("")).toEqual([]);
    expect(parseCustomSensitiveWords(undefined)).toEqual([]);
    expect(parseCustomSensitiveWords(null)).toEqual([]);
    expect(parseCustomSensitiveWords("  \n\n   \n")).toEqual([]);
  });

  it("中文大小写不敏感规则不影响：中文词不折叠", () => {
    expect(parseCustomSensitiveWords("魔尊\n魔尊大人")).toEqual(["魔尊", "魔尊大人"]);
  });
});

describe("scanCustomSensitiveWords", () => {
  it("中文按子串匹配，聚合命中次数并带上下文片段", () => {
    const hits = scanCustomSensitiveWords("他说魔尊来了。魔尊冷笑着看你。", ["魔尊"]);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.word).toBe("魔尊");
    expect(hits[0]!.count).toBe(2);
    expect(hits[0]!.snippets[0]).toContain("【魔尊】");
    expect(hits[0]!.snippets).toHaveLength(2);
  });

  it("英文不区分大小写", () => {
    const hits = scanCustomSensitiveWords("He said FUCK you. Then fuck off.", ["fuck"]);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.count).toBe(2);
    expect(hits[0]!.snippets[0]).toContain("【FUCK】");
  });

  it("未命中的词不出现在结果里；空清单无结果", () => {
    expect(scanCustomSensitiveWords("正常正文。", ["魔尊"])).toEqual([]);
    expect(scanCustomSensitiveWords("魔尊出现。", [])).toEqual([]);
  });

  it("命中片段最多保留 5 处", () => {
    const content = Array.from({ length: 8 }, () => "魔尊现身。").join("\n");
    const hits = scanCustomSensitiveWords(content, ["魔尊"]);
    expect(hits[0]!.count).toBe(8);
    expect(hits[0]!.snippets).toHaveLength(5);
  });
});

describe("formatCustomSensitiveWordsForInjection", () => {
  it("渲染为一段「本书禁用词」写前提示", () => {
    const text = formatCustomSensitiveWordsForInjection(["魔尊", "禁词甲"]);
    expect(text).toContain("本书禁用词");
    expect(text).toContain("魔尊");
    expect(text).toContain("禁词甲");
  });
});

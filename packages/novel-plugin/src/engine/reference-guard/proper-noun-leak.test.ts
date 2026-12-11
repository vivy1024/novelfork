import { describe, expect, it } from "vitest";
import { detectReferenceProperNounLeaks } from "./proper-noun-leak.js";

const detect = (chapterText: string, referenceProperNouns: readonly string[], bookAllowedNouns: readonly string[] = []) =>
  detectReferenceProperNounLeaks({ chapterText, referenceProperNouns, bookAllowedNouns });

describe("detectReferenceProperNounLeaks", () => {
  it("按参考列表顺序返回命中专名、出现次数与所在原句", () => {
    expect(detect("韩立来到七玄门。韩立推开门！他回望七玄门。", ["韩立", "七玄门", "黄枫谷"])).toEqual([
      { noun: "韩立", count: 2, sampleQuotes: ["韩立来到七玄门。", "韩立推开门！"] },
      { noun: "七玄门", count: 2, sampleQuotes: ["韩立来到七玄门。", "他回望七玄门。"] },
    ]);
  });

  it("去除首尾空白、空词与单字，去重且不修改参数", () => {
    const nouns = Object.freeze([" 韩立 ", "韩立", "", " \n ", "韩", "七玄门"]);
    expect(detect("韩立在七玄门。", nouns)).toHaveLength(2);
    expect(nouns[0]).toBe(" 韩立 ");
  });

  it("本书已确认专名精确豁免，不按子串扩大白名单", () => {
    expect(detect("韩立见到小韩立与七玄门。", ["韩立", "七玄门"], [" 韩立 "])).toEqual([
      { noun: "七玄门", count: 1, sampleQuotes: ["韩立见到小韩立与七玄门。"] },
    ]);
    expect(detect("韩立来了。", ["韩立"], ["小韩立"])[0]?.noun).toBe("韩立");
  });

  it("每个命中最多取三个不同原句，但计数包含全部出现", () => {
    const [leak] = detect("韩立见韩立。韩立停步。韩立回头？韩立离开！韩立离开！", ["韩立"]);
    expect(leak).toEqual({ noun: "韩立", count: 6, sampleQuotes: ["韩立见韩立。", "韩立停步。", "韩立回头？"] });
  });

  it("相同原句只取一次，不把换行前后拼在一起", () => {
    expect(detect("韩立来了。韩立来了。\n七玄门已关闭\r\n韩立走了", ["韩立"])).toEqual([
      { noun: "韩立", count: 3, sampleQuotes: ["韩立来了。", "韩立走了"] },
    ]);
  });

  it("正则特殊字符与英文多词专名按字面匹配", () => {
    expect(detect("A+B来自 New York！A.B 也来了。", ["A+B", "A.B", " New York "])
      .map(({ noun, count }) => ({ noun, count }))).toEqual([
      { noun: "A+B", count: 1 }, { noun: "A.B", count: 1 }, { noun: "New York", count: 1 },
    ]);
  });

  it("空正文、空参考或全部白名单直接返回空列表", () => {
    expect(detect("", ["韩立"])).toEqual([]);
    expect(detect("韩立", [])).toEqual([]);
    expect(detect("韩立", ["韩立"], ["韩立"])).toEqual([]);
    expect(detect("李明", ["韩立"])).toEqual([]);
  });

  it("按完整 Unicode 字符计算最短词长", () => {
    expect(detect("𠮷和𠮷野", ["𠮷", "𠮷野"]).map((item) => item.noun)).toEqual(["𠮷野"]);
  });

  it("无标点长句只取命中附近片段，保留原始字词", () => {
    const text = `${"前".repeat(300)}韩立${"后".repeat(300)}`;
    const [leak] = detect(text, ["韩立"]);
    expect(leak?.sampleQuotes[0]).toContain("韩立");
    expect(leak?.sampleQuotes[0]?.length).toBeLessThanOrEqual(162);
    expect(text).toContain(leak!.sampleQuotes[0]!);
  });
});

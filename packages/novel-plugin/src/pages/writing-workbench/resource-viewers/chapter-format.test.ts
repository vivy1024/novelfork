import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "tiptap-markdown";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { formatChineseNovelProse as format, type ChapterMarkdownParser } from "./chapter-format";

describe("formatChineseNovelProse", () => {
  let editor: Editor;
  const formatChineseNovelProse = (raw: string) => format(raw, editor.storage.markdown.parser.md as ChapterMarkdownParser);
  beforeAll(() => { editor = new Editor({ extensions: [StarterKit, Markdown.configure({ html: false })] }); });
  afterAll(() => editor.destroy());
  it("统一正文段首、中文标点与空行，重复调用完全幂等", () => {
    const input = '\r\n 　韩立说:"来了..." \r\n\t\r\n\r\n　   夜深了!\r\n';
    const expected = "　　韩立说：“来了……”\n\n　　夜深了！";
    expect(formatChineseNovelProse(input)).toBe(expected);
    expect(formatChineseNovelProse(formatChineseNovelProse(expected))).toBe(expected);
    expect(formatChineseNovelProse(" \n　\t")).toBe("");
  });

  it("全角空行也分段，不需要第二次排版补缩进", () => {
    const expected = "　　上段！\n\n　　下段？";
    expect(formatChineseNovelProse("上段!\n　\n  下段?")).toBe(expected);
    expect(formatChineseNovelProse(expected)).toBe(expected);
  });

  it("跳过 Markdown 结构行和代码块全文", () => {
    const blocks = ["# 标题!", "  > 引文!  ", "- 列表!", "* 列表!", "+ 列表!", "  1. 列表!", "2) 列表!", "---", "***", "* * *", "````ts", "  中文!", "", "", "```", "    x++;  ", "````", "~~~", "原样!", "~~~"].join("\n");
    const formatted = formatChineseNovelProse(`${blocks}\n  最后一段?`);
    expect(formatted).toBe(`${blocks}\n　　最后一段？`);
    expect(formatChineseNovelProse(formatted)).toBe(formatted);
    expect(formatChineseNovelProse("```\n保留!\n")).toBe("```\n保留!\n");
  });

  it("只排普通正文；结构、行内语法和结构内的原始换行逐字保留", () => {
    const frontmatter = '---\r\n标题: "设定!"\r\n路径: ./设定.md\r\n---\r\n';
    const protectedBlocks = [
      '左! | 右?\r\n:--- | ---:\r\n列! | 列?  ',
      '    写入("代码!")\r\n\r\n    再写入("代码?")  ',
      '```md\r\n代码!  \r\n```',
      '[设定]: ./设定.md\r\n  "跳转?"',
      '看看[设定](./设定.md "路径?"), 再读 ``代码`例!``。\r\n还有![图](<./图(乙).png> "插图!")。',
      '标题!\r\n===',
      '> 引用!\r\n懒续行?',
      '- 清单!\r\n\r\n  列表续段?',
      '<div>\r\n原样!\r\n</div>',
      '<!--\r\n\r\n注释!\r\n\r\n-->',
      '硬换行!  \r\n下一行?',
    ].join("\r\n\r\n");
    const input = `${frontmatter}\r\n开场说:"来了..."\n\n${protectedBlocks}\r\n\r\n收尾?`;
    const formatted = formatChineseNovelProse(input);
    expect(formatted).toContain(frontmatter);
    expect(formatted).toContain(protectedBlocks);
    expect(formatted).toContain("　　开场说：“来了……”");
    expect(formatted.endsWith("　　收尾？")).toBe(true);
    expect(formatChineseNovelProse(formatted)).toBe(formatted);
  });
});

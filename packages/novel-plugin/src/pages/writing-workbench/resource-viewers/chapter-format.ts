export const CHINESE_PARAGRAPH_INDENT = "　　";

type MarkdownToken = {
  type: string;
  level: number;
  map: [number, number] | null;
  children: readonly { type: string }[] | null;
};

// 只消费编辑器现有 Markdown-it 的源码行范围；不从 token 或编辑器文档重新生成 Markdown。
export type ChapterMarkdownParser = {
  options: { html: boolean };
  parse(source: string, env: object): readonly MarkdownToken[];
};

const BLANK = /^[\t \u3000]*$/u;
const TRIM_SPACE = /^[\t \u3000]+|[\t \u3000]+$/gu;
// 解析器不一定认识未闭合的语法或其它 Markdown 扩展；不确定的段落宁可不处理。
const AMBIGUOUS_PROSE = /[`[\]<>\\|$]|^ *:{3}|^ {0,3}\t|^ {4}| {2,}$/u;

export function formatChineseNovelProse(raw: string, parser: ChapterMarkdownParser): string {
  const parts = raw.split(/(\r\n|\r|\n)/u);
  const lines = parts.filter((_, index) => index % 2 === 0);
  const headerEnd = /^\uFEFF?---[\t ]*$/u.test(lines[0] ?? "")
    ? lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)[\t ]*$/u.test(line)) + 1
    : 0;
  const body = lines.slice(headerEnd);
  // 识别 HTML 源码块但不改变稿纸渲染选项，也不渲染这份 HTML。
  const sourceParser: ChapterMarkdownParser = Object.assign(Object.create(parser), {
    options: { ...parser.options, html: true },
  });
  const tokens = sourceParser.parse(body.join("\n"), {});
  const prose = new Map<number, boolean>();
  const structure = new Set<number>();
  for (const [index, token] of tokens.entries()) {
    if (!token.map) continue;
    const [start, end] = token.map;
    const inline = tokens[index + 1];
    const isProse = token.level === 0 && token.type === "paragraph_open" && inline?.type === "inline" &&
      inline.children?.every(({ type }) => type === "text" || type === "softbreak") &&
      body.slice(start, end).every((line) => !AMBIGUOUS_PROSE.test(line));
    if (isProse) {
      for (let i = start; i < end; i++) {
        prose.set(i + headerEnd, i === start || BLANK.test(body[i - 1]!));
      }
    } else if (token.type !== "inline") {
      for (let i = start; i < end; i++) structure.add(i + headerEnd);
    }
  }
  // 前置元数据与结构内的空行也必须逐字保留。
  for (let i = 0; i < headerEnd; i++) structure.add(i);

  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const eol = parts[i * 2 + 1] ?? "";
    if (BLANK.test(line) && !structure.has(i)) {
      const start = i;
      while (i + 1 < lines.length && BLANK.test(lines[i + 1]!) && !structure.has(i + 1)) i++;
      const left = start - 1;
      const right = i + 1;
      if ((left >= 0 && !prose.has(left)) || (right < lines.length && !prose.has(right))) {
        out.push(...parts.slice(start * 2, right * 2));
      } else if (left >= 0 && right < lines.length) {
        out.push("\n");
      } else if (left >= 0) {
        out[out.length - 1] = "";
      }
    } else if (prose.has(i)) {
      const indented = prose.get(i) ? CHINESE_PARAGRAPH_INDENT : "";
      out.push(indented + normalizeChinesePunctuation(line.replace(TRIM_SPACE, "")), eol ? "\n" : "");
    } else {
      out.push(line, eol);
    }
  }
  return out.join("");
}

function normalizeChinesePunctuation(line: string): string {
  // 仅在紧邻汉字时转换半角标点，避免破坏英文/数字/小数点
  const text = line
    .replace(/([\u4e00-\u9fff]),/gu, "$1，")
    .replace(/([\u4e00-\u9fff])!/gu, "$1！")
    .replace(/([\u4e00-\u9fff])\?/gu, "$1？")
    .replace(/([\u4e00-\u9fff]);/gu, "$1；")
    .replace(/([\u4e00-\u9fff]):/gu, "$1：")
    .replace(/([\u4e00-\u9fff])\.{3,}/gu, "$1……")
    .replace(/([\u4e00-\u9fff])\.(?!\d)/gu, "$1。")
    .replace(/([\u4e00-\u9fff])--+(?=[\u4e00-\u9fff])/gu, "$1——");

  // 成对半角双引号 → 中文弯引号
  return text.replace(/"([^"]*)"/gu, "“$1”");
}

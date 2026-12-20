/**
 * 学习中心教程与实现的一致性。
 *
 * 教程会直接教作者和叙述者用某个工具、点某个入口。工具改名或下线、入口迁移后，
 * 文档若不同步，照着做就会撞上「工具不存在」或找不到按钮，而这类错误在纯文档评审里很难发现。
 */
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { toWireToolName } from "../engine/workflows/run-brief.js";
import { NOVEL_SESSION_TOOL_DEFINITIONS } from "./tool-registry.js";

const DOCS_ROOT = resolve(__dirname, "../../../../docs/learning");
const LINES = ["book", "craft"] as const;

function readDoc(relativePath: string): string {
  return readFileSync(resolve(DOCS_ROOT, relativePath), "utf8");
}

const ALL_DOCS = LINES.flatMap((line) =>
  readdirSync(resolve(DOCS_ROOT, line))
    .filter((file) => file.endsWith(".md"))
    .map((file) => `${line}/${file}`),
);

/**
 * 非领域引用：宿主能力或第三方工具，不由 novel-plugin 的 tool-registry 提供。
 * 领域工具一律不许进这里 —— 有测试盯着，进来了会报错。
 */
const NON_DOMAIN_REFERENCES = new Set<string>([]);

const registeredTools = new Set(NOVEL_SESSION_TOOL_DEFINITIONS.map((tool) => tool.name));
/**
 * 「Agent 查阅提示」一节会原样进模型上下文（学习中心 agentHints），写的是模型拿到的线上名
 * （点换下划线）。线上名一律折回目录名再查注册表。
 */
const wireToCanonical = new Map([...registeredTools].map((name) => [toWireToolName(name), name]));
const toolNamespaces = new Set([...registeredTools].map((name) => name.split(".")[0]!));

/** 抓形如 `foo.bar` / `foo_bar` 的工具引用（含反引号包裹与调用括号两种写法）。 */
function referencedTools(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(/`([a-z_-]+\.[a-z_.]+)(?:\([^`]*\))?`/gu)) {
    found.add(match[1]!);
  }
  // 正文里未加反引号的调用式引用，如 memory.settle_range(...)
  for (const match of text.matchAll(/\b([a-z]+\.[a-z_]+)\(/gu)) {
    found.add(match[1]!);
  }
  // 线上名：命名空间与现有工具相同的反引号下划线标识符；查不到就原样报出。
  for (const match of text.matchAll(/`([a-z]+)_([a-z_]+)(?:\([^`]*\))?`/gu)) {
    if (!toolNamespaces.has(match[1]!)) continue;
    const wire = `${match[1]}_${match[2]}`;
    found.add(wireToCanonical.get(wire) ?? wire);
  }
  return [...found];
}

describe("学习中心教程与实现一致性", () => {
  it("两条线都有教程", () => {
    expect(ALL_DOCS.filter((doc) => doc.startsWith("book/")).length).toBeGreaterThan(0);
    expect(ALL_DOCS.filter((doc) => doc.startsWith("craft/")).length).toBeGreaterThan(0);
  });

  it("registry 非空且包含教程依赖的工具", () => {
    for (const tool of ["chapter.preflight", "memory.settle", "chapter.discard_range", "chapter.audit", "style.manage", "character.inspect", "hooks.manage"]) {
      expect(registeredTools.has(tool), `${tool} 未注册`).toBe(true);
    }
  });

  it.each(ALL_DOCS)("%s 引用的工具都存在", (docName) => {
    const referenced = referencedTools(readDoc(docName));
    const missing = referenced.filter(
      (tool) => !registeredTools.has(tool) && !NON_DOMAIN_REFERENCES.has(tool),
    );
    expect(
      missing,
      `${docName} 引用了不存在的工具：${missing.join(", ")}。改名/下线工具时请同步文档。`,
    ).toEqual([]);
  });

  it("「写下一章」从目录进入事实核对，区分待确认事件与已生效事实", () => {
    // 与 IdeWorkbench 的目录入口和 LiteHealthAndFactsPanel 的行内操作一致。
    const doc = readDoc("book/04-write-next-chapter.md");
    expect(doc).toMatch(/「目录」[^。\n]*「事实核对」[^。\n]*「本章事实变动」/u);
    expect(doc).toContain("「回到稿纸」");
    expect(doc).toMatch(/待确认[^。\n]*「批准」[^。\n]*「驳回」/u);
    expect(doc).toMatch(/「撤销该条」[^。\n]*「确认撤销」/u);
    expect(doc).not.toMatch(/一键修|写前筹备台|全书质检|谋篇\s*›\s*章后事实/u);
  });

  it("「写下一章」教程讲到写前检查与废稿处理", () => {
    // 这两条是写章纪律：不讲清，作者不知道为什么被拦、写废了该怎么办
    const doc = readDoc("book/04-write-next-chapter.md");
    const [guide, hints] = doc.split("## Agent 查阅提示");
    expect(guide).toContain("## 写前检查");
    expect(guide).toContain("阻断项");
    expect(guide).toContain("确认后才执行");
    expect(hints).toContain("`chapter_preflight`");
    expect(hints).toContain("`chapter_discard_range`");
  });

  it("每节写作课末尾都链到练习它的功能教程", () => {
    for (const docName of ALL_DOCS.filter((doc) => doc.startsWith("craft/"))) {
      const text = readDoc(docName);
      expect(text, `${docName} 缺少「在 NovelFork 里练」`).toContain("## 在 NovelFork 里练");
      expect(text, `${docName} 没有链到任何功能教程`).toMatch(/\/next\/learn\?doc=book-/u);
    }
  });

  it("NON_DOMAIN_REFERENCES 不残留已注册工具", () => {
    const stale = [...NON_DOMAIN_REFERENCES].filter((tool) => registeredTools.has(tool));
    expect(stale, `这些已在 registry 中，请从豁免名单删除：${stale.join(", ")}`).toEqual([]);
  });
});

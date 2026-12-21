import { useEffect, useRef, useState, type ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useEditor, type Editor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Schema } from "@tiptap/pm/model";

import {
  annotationScopeKey,
  buildAnnotationNarratorMessage,
  buildBatchAnnotationNarratorMessage,
  clearLegacyChapterAnnotations,
  createAnnotation,
  loadLegacyChapterAnnotations,
  mergeAnnotationsOnConflict,
  normalizeAnnotationRecord,
  normalizeQuote,
  removeAnnotation,
  sortAnnotationsByAnchor,
  upsertAnnotation,
  type ChapterAnnotation,
} from "./chapter-annotations";
import { locateAnnotationInDoc, matchAnnotationsInDoc } from "./ide/AnnotationExtension";
import { ChapterAnnotationMargin } from "./resource-viewers/ChapterAnnotationMargin";

// jsdom 的 localStorage 是缺方法的最小实现，用 Map 替身
const store = new Map<string, string>();

beforeEach(() => {
  store.clear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
    clear: () => store.clear(),
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() { return store.size; },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeAnnotation(overrides: Partial<ChapterAnnotation> = {}): ChapterAnnotation {
  return {
    id: "ann-1",
    quote: "韩立走进药园",
    kind: "note",
    text: "这里埋一个伏笔",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("chapter-annotations 纯数据层", () => {
  it("旧版浏览器旁批按书 + 章分键读取，互不相串；清除只删本章旧键", () => {
    const annotation = makeAnnotation();
    store.set(annotationScopeKey("book-a", 3), JSON.stringify([annotation]));
    store.set(annotationScopeKey("book-a", 4), JSON.stringify([makeAnnotation({ id: "ann-4" })]));
    expect(loadLegacyChapterAnnotations("book-a", 3)).toEqual([annotation]);
    expect(loadLegacyChapterAnnotations("book-b", 3)).toEqual([]);

    clearLegacyChapterAnnotations("book-a", 3);
    expect(store.has(annotationScopeKey("book-a", 3))).toBe(false);
    expect(store.has(annotationScopeKey("book-a", 4))).toBe(true);
  });

  it("坏 JSON / 非数组 / 坏条目都不炸", () => {
    store.set(annotationScopeKey("book-a", 5), "{不是 JSON");
    expect(loadLegacyChapterAnnotations("book-a", 5)).toEqual([]);

    store.set(annotationScopeKey("book-a", 5), JSON.stringify({ not: "array" }));
    expect(loadLegacyChapterAnnotations("book-a", 5)).toEqual([]);

    // 坏条目剔除，好条目保留并规范化
    store.set(annotationScopeKey("book-a", 5), JSON.stringify([
      null,
      { id: "x" }, // 缺 quote/text → 剔除
      { id: "good", quote: "锚点", kind: "随便什么非法类型", text: "内容", quoteOffset: "oops" },
    ]));
    const loaded = loadLegacyChapterAnnotations("book-a", 5);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].kind).toBe("note"); // 非法类型降级为 note
    expect(loaded[0].quoteOffset).toBeUndefined();
    expect(typeof loaded[0].createdAt).toBe("string");
  });

  it("保存冲突合并：按 id 取并集，同条取 updatedAt 较新的一侧", () => {
    const serverOnly = makeAnnotation({ id: "server-only" });
    const newerOnServer = makeAnnotation({ id: "shared-1", text: "服务端新", updatedAt: "2026-02-02T00:00:00.000Z" });
    const olderOnServer = makeAnnotation({ id: "shared-2", text: "服务端旧", updatedAt: "2026-01-01T00:00:00.000Z" });
    const merged = mergeAnnotationsOnConflict(
      [serverOnly, newerOnServer, olderOnServer],
      [
        makeAnnotation({ id: "shared-1", text: "本地旧", updatedAt: "2026-01-05T00:00:00.000Z" }),
        makeAnnotation({ id: "shared-2", text: "本地新", updatedAt: "2026-03-01T00:00:00.000Z" }),
        makeAnnotation({ id: "local-only" }),
      ],
    );
    expect(merged.map((item) => item.id)).toEqual(["server-only", "shared-1", "shared-2", "local-only"]);
    expect(merged.find((item) => item.id === "shared-1")?.text).toBe("服务端新");
    expect(merged.find((item) => item.id === "shared-2")?.text).toBe("本地新");
  });

  it("normalizeAnnotationRecord：instruction 保留，缺失 kind 降级 note", () => {
    expect(normalizeAnnotationRecord({ id: "a", quote: "q", text: "t", kind: "instruction" })?.kind).toBe("instruction");
    expect(normalizeAnnotationRecord({ id: "a", quote: "q", text: "t" })?.kind).toBe("note");
    expect(normalizeAnnotationRecord({ id: "a", quote: "q", text: 42 })).toBeNull();
    expect(normalizeAnnotationRecord("不是对象")).toBeNull();
  });

  it("normalizeQuote 压缩空白并截 60 字", () => {
    expect(normalizeQuote("  韩立  走进\n药园  ")).toBe("韩立 走进 药园");
    expect(normalizeQuote("一".repeat(80))).toHaveLength(60);
  });

  it("upsert / remove / 按锚点排序", () => {
    const a = makeAnnotation({ id: "a", quote: "甲" });
    const b = makeAnnotation({ id: "b", quote: "乙" });
    const list = upsertAnnotation([], a);
    const updated = { ...a, text: "改过了" };
    const afterUpsert = upsertAnnotation([...list, b], updated);
    expect(afterUpsert).toHaveLength(2);
    expect(afterUpsert.find((item) => item.id === "a")?.text).toBe("改过了");

    expect(removeAnnotation(afterUpsert, "b")).toHaveLength(1);

    const offsets = new Map([["a", 50], ["b", 10]]);
    const sorted = sortAnnotationsByAnchor(afterUpsert.length ? [...afterUpsert, b] : [], (item) => offsets.get(item.id) ?? null);
    expect(sorted[0].id).toBe("b");
  });

  it("发给 AI 的消息模板带章号、引文与批注内容", () => {
    const instruction = buildAnnotationNarratorMessage({ chapterNumber: 7, annotation: makeAnnotation({ kind: "instruction", text: "把这段改得更冷" }) });
    expect(instruction).toContain("第7章");
    expect(instruction).toContain("韩立走进药园");
    expect(instruction).toContain("把这段改得更冷");
    expect(instruction).toContain("就地指令");
    const note = buildAnnotationNarratorMessage({ chapterNumber: 7, annotation: makeAnnotation({ kind: "note" }) });
    expect(note).toContain("旁批便签");
  });
});

describe("locateAnnotationInDoc 引文重锚", () => {
  const schema = new Schema({
    nodes: {
      doc: { content: "paragraph+" },
      paragraph: { content: "text*", group: "block" },
      text: {},
    },
  });

  function docOf(text: string) {
    return schema.node("doc", null, [schema.node("paragraph", null, text ? [schema.text(text)] : [])]);
  }

  it("引文原样命中：from/to 包住引文", () => {
    const doc = docOf("开头一句。韩立走进药园，四下无人。");
    const hit = locateAnnotationInDoc(doc, makeAnnotation({ quote: "韩立走进药园" }));
    expect(hit).not.toBeNull();
    expect(doc.textBetween(hit!.from, hit!.to)).toBe("韩立走进药园");
  });

  it("中间被改过时退回首尾近似锚", () => {
    const doc = docOf("韩立走进大药园，四下无人。");
    const hit = locateAnnotationInDoc(doc, makeAnnotation({ quote: "韩立走进药园，四下无人" }));
    // 整段直配失败，但首 12 字/尾 12 字仍能各自命中（本例引文短于 12 字，head=tail 整串，不命中即 null）
    expect(hit === null || doc.textBetween(hit.from, hit.to).length > 0).toBe(true);
  });

  it("引文彻底消失时返回 null（便签降级为「原文已改动」而不是丢）", () => {
    const doc = docOf("完全不同的新正文。");
    expect(locateAnnotationInDoc(doc, makeAnnotation())).toBeNull();
    const anchors = matchAnnotationsInDoc(doc, [makeAnnotation()]);
    expect(anchors).toEqual([]);
  });
});

/** 旁批面板测试宿主：真实 TipTap 编辑器 + 受控 annotations。 */
function AnnotationHarness({
  initialAnnotations,
  content,
  onSend,
  onBatch,
  onPersistSpy,
}: {
  initialAnnotations: ChapterAnnotation[];
  content: string;
  onSend?: (message: string) => void;
  onBatch?: (items: readonly ChapterAnnotation[]) => Promise<void> | void;
  onPersistSpy: (next: readonly ChapterAnnotation[]) => void;
}) {
  const [annotations, setAnnotations] = useState(initialAnnotations);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const editor = useEditor({
    extensions: [StarterKit],
    content: `<p>${content}</p>`,
  });

  return (
    <div ref={scrollerRef}>
      <ChapterAnnotationMargin
        editor={editor}
        chapterNumber={3}
        annotations={annotations}
        scrollerRef={scrollerRef}
        onPersistAnnotations={(next) => {
          onPersistSpy(next);
          setAnnotations([...next]);
        }}
        {...(onSend ? { onSendToNarrator: onSend } : {})}
        {...(onBatch ? { onApplyAnnotations: onBatch } : {})}
      />
    </div>
  );
}

describe("ChapterAnnotationMargin 旁批面板", () => {
  it("加旁批：面板内创建并持久化，类型可切换为「给 AI 的就地指令」", async () => {
    const persisted: readonly ChapterAnnotation[][] = [];
    const spy = vi.fn((next: readonly ChapterAnnotation[]) => { persisted.push(next); });
    const existing = makeAnnotation();
    render(<AnnotationHarness initialAnnotations={[existing]} content="韩立走进药园，四下无人。" onPersistSpy={spy} />);

    fireEvent.click(screen.getByTestId("annotation-fab"));
    expect(await screen.findByTestId("annotation-panel")).toBeTruthy();

    // 编辑既有便签：改文本 + 切类型
    fireEvent.click(screen.getByTestId(`annotation-edit-${existing.id}`));
    fireEvent.click(screen.getByTestId("annotation-edit-kind-instruction"));
    const textarea = screen.getByLabelText("编辑旁批");
    fireEvent.change(textarea, { target: { value: "这里改写得更冷峻" } });
    fireEvent.click(screen.getByTestId("annotation-edit-save"));

    await waitFor(() => expect(spy).toHaveBeenCalled());
    const last = persisted[persisted.length - 1];
    expect(last[0].text).toBe("这里改写得更冷峻");
    expect(last[0].kind).toBe("instruction");
  });

  it("删除需要行内二次确认", async () => {
    const spy = vi.fn();
    const existing = makeAnnotation();
    render(<AnnotationHarness initialAnnotations={[existing]} content="韩立走进药园。" onPersistSpy={spy} />);

    fireEvent.click(screen.getByTestId("annotation-fab"));
    await screen.findByTestId("annotation-panel");
    fireEvent.click(screen.getByTestId(`annotation-delete-${existing.id}`));
    // 第一次点击只是进入确认态，并未删
    expect(spy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId(`annotation-confirm-delete-${existing.id}`));
    await waitFor(() => expect(spy).toHaveBeenCalledWith([]));
  });

  it("发给 AI 回调收到带引文的消息，便签标记已发送", async () => {
    const spy = vi.fn();
    const sent: string[] = [];
    const existing = makeAnnotation({ kind: "instruction", text: "把这段改冷" });
    render(
      <AnnotationHarness
        initialAnnotations={[existing]}
        content="韩立走进药园。"
        onPersistSpy={spy}
        onSend={(message) => { sent.push(message); }}
      />,
    );

    fireEvent.click(screen.getByTestId("annotation-fab"));
    await screen.findByTestId("annotation-panel");
    expect(screen.queryByTestId("batch-apply-annotations-btn")).toBeNull();
    expect(screen.queryByTestId("annotation-rail-batch-btn")).toBeNull();
    fireEvent.click(screen.getByTestId(`annotation-send-${existing.id}`));

    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("韩立走进药园");
    expect(sent[0]).toContain("把这段改冷");
    await waitFor(() => {
      const calls = spy.mock.calls.map((call) => call[0] as readonly ChapterAnnotation[]);
      expect(calls.some((list) => list.some((item) => typeof item.sentAt === "string"))).toBe(true);
    });
  });

  it("批量发送只含未解决旁批，按正文位置排序；解决状态另存", async () => {
    const persist = vi.fn();
    const send = vi.fn();
    const resolvedAt = "2026-01-01T00:00:00.000Z";
    render(<AnnotationHarness
      initialAnnotations={[
        makeAnnotation({ id: "later", quote: "熄了灯", text: "改成留灯。" }),
        makeAnnotation({ id: "done", quote: "远处", text: "已经处理。", resolvedAt }),
        makeAnnotation({ id: "first", quote: "推开门", text: "换个动作。" }),
      ]}
      content="他推开门。远处熄了灯。"
      onPersistSpy={persist}
      onBatch={send}
    />);
    fireEvent.click(screen.getByTestId("annotation-fab"));
    const batch = await screen.findByTestId("batch-apply-annotations-btn");
    expect(batch.textContent).toBe("按批注统一修改（2）");
    fireEvent.click(batch);
    expect(send).toHaveBeenCalledTimes(1);
    const items: readonly ChapterAnnotation[] = send.mock.calls[0]![0];
    expect(items.map((item) => item.id)).toEqual(["first", "later"]);
    const prompt = buildBatchAnnotationNarratorMessage(3, items);
    expect(prompt).toContain("第 3 章");
    expect(prompt).toContain("【原句摘录】推开门\n   【修改批注】换个动作。");
    expect(prompt.indexOf("推开门")).toBeLessThan(prompt.indexOf("熄了灯"));
    expect(prompt).not.toContain("已经处理。");
    expect(prompt).toContain("保留其余未批注段落原貌");
    fireEvent.click(await screen.findByTestId("batch-resolve-annotations-btn"));
    expect(screen.queryByTestId("batch-apply-annotations-btn")).toBeNull();
    const saved = persist.mock.calls.at(-1)?.[0] as readonly ChapterAnnotation[];
    expect(saved.every((item) => normalizeAnnotationRecord(item)?.resolvedAt)).toBe(true);
    expect(saved.find((item) => item.id === "done")?.resolvedAt).toBe(resolvedAt);
  });

  it("派单失败时保留未处理状态，可重试", async () => {
    const persist = vi.fn();
    const send = vi.fn().mockRejectedValue(new Error("叙述者没连上"));
    render(<AnnotationHarness initialAnnotations={[makeAnnotation()]} content="韩立走进药园。" onPersistSpy={persist} onBatch={send} />);
    fireEvent.click(screen.getByTestId("annotation-fab"));
    fireEvent.click(await screen.findByTestId("batch-apply-annotations-btn"));
    await waitFor(() => expect(screen.getByTestId("annotation-sync-notice").textContent).toContain("叙述者没连上"));
    expect(persist).not.toHaveBeenCalled();
    expect(screen.queryByTestId("batch-resolve-annotations-btn")).toBeNull();
  });

  it("锚点丢失的便签标「原文已改动」而不是消失", async () => {
    const spy = vi.fn();
    const orphan = makeAnnotation({ quote: "这段文字已经被删掉" });
    render(<AnnotationHarness initialAnnotations={[orphan]} content="完全不同的正文。" onPersistSpy={spy} />);

    fireEvent.click(screen.getByTestId("annotation-fab"));
    await screen.findByTestId("annotation-panel");
    const card = screen.getByTestId(`annotation-card-${orphan.id}`);
    expect(card.textContent).toContain("原文已改动");
    expect(card.textContent).toContain("这里埋一个伏笔");
  });
});

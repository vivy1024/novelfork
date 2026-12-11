import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { annotationScopeKey, type ChapterAnnotation } from "./chapter-annotations";
import { useChapterAnnotations } from "./use-chapter-annotations";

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

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

interface RecordedCall {
  readonly method: string;
  readonly url: string;
  readonly body?: { annotations: ChapterAnnotation[]; revision: string };
}

/** 内存版旁批接口：GET/PUT + revision 乐观并发，与服务端语义一致。 */
function fakeAnnotationServer(initial: Record<number, ChapterAnnotation[]> = {}) {
  const chapters = new Map<number, { annotations: ChapterAnnotation[]; version: number }>();
  for (const [chapter, annotations] of Object.entries(initial)) chapters.set(Number(chapter), { annotations, version: 1 });
  const calls: RecordedCall[] = [];
  let putFailure: number | null = null;
  const revisionOf = (chapter: number) => {
    const entry = chapters.get(chapter);
    return entry && entry.annotations.length > 0 ? `rev-${entry.version}` : "missing";
  };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const chapter = Number(/\/chapters\/(\d+)\/annotations$/u.exec(url)?.[1]);
    const body = init?.body ? JSON.parse(String(init.body)) as RecordedCall["body"] : undefined;
    calls.push({ method, url, ...(body ? { body } : {}) });
    if (method === "GET") {
      return jsonResponse({ chapterNumber: chapter, version: 1, annotations: chapters.get(chapter)?.annotations ?? [], revision: revisionOf(chapter) });
    }
    if (putFailure !== null) return jsonResponse({ error: { code: "CHAPTER_ANNOTATIONS_UNREADABLE", message: "文件被占用" } }, putFailure);
    if (body?.revision !== revisionOf(chapter)) {
      return jsonResponse({ error: { code: "CHAPTER_ANNOTATIONS_REVISION_CONFLICT", message: "被别处改过" }, currentRevision: revisionOf(chapter) }, 409);
    }
    const previous = chapters.get(chapter);
    chapters.set(chapter, { annotations: body.annotations, version: (previous?.version ?? 0) + 1 });
    return jsonResponse({ chapterNumber: chapter, version: 1, annotations: body.annotations, revision: revisionOf(chapter) });
  });
  return {
    fetchMock,
    calls,
    puts: () => calls.filter((call) => call.method === "PUT"),
    annotationsOf: (chapter: number) => chapters.get(chapter)?.annotations ?? [],
    failPuts: (status: number | null) => { putFailure = status; },
    /** 模拟另一个窗口 / 设备先存了一版。 */
    externalWrite: (chapter: number, annotations: ChapterAnnotation[]) => {
      const previous = chapters.get(chapter);
      chapters.set(chapter, { annotations, version: (previous?.version ?? 0) + 1 });
    },
  };
}

describe("useChapterAnnotations 随书存储", () => {
  it("打开章节读接口；连续改动防抖后整章 PUT 一次（带 revision），不再写 localStorage", async () => {
    const existing = makeAnnotation();
    const server = fakeAnnotationServer({ 3: [existing] });
    vi.stubGlobal("fetch", server.fetchMock);

    const { result } = renderHook(() => useChapterAnnotations("book-a", 3));
    await waitFor(() => expect(result.current.annotations).toEqual([existing]));
    expect(server.calls[0]).toMatchObject({ method: "GET", url: "/api/books/book-a/chapters/3/annotations" });

    const second = makeAnnotation({ id: "ann-2", text: "第二条" });
    act(() => { result.current.persistAnnotations([existing, makeAnnotation({ id: "ann-2", text: "草稿" })]); });
    act(() => { result.current.persistAnnotations([existing, second]); });
    expect(result.current.annotations).toEqual([existing, second]);
    expect(server.puts()).toHaveLength(0); // 防抖中

    await waitFor(() => expect(server.puts()).toHaveLength(1), { timeout: 2000 });
    expect(server.puts()[0].body).toEqual({ annotations: [existing, second], revision: "rev-1" });
    expect(server.annotationsOf(3)).toEqual([existing, second]);
    expect(store.size).toBe(0);
    expect(result.current.syncNotice).toBeNull();
  });

  it("一次性迁移：服务端为空而浏览器有旧旁批时 PUT 上去，成功后删掉旧键", async () => {
    const legacy = [makeAnnotation({ id: "old-1" }), makeAnnotation({ id: "old-2", kind: "instruction" })];
    store.set(annotationScopeKey("book-a", 3), JSON.stringify(legacy));
    store.set(annotationScopeKey("book-a", 4), JSON.stringify([makeAnnotation({ id: "other-chapter" })]));
    const server = fakeAnnotationServer();
    vi.stubGlobal("fetch", server.fetchMock);

    const { result } = renderHook(() => useChapterAnnotations("book-a", 3));
    await waitFor(() => expect(result.current.annotations.map((item) => item.id)).toEqual(["old-1", "old-2"]));
    await waitFor(() => expect(store.has(annotationScopeKey("book-a", 3))).toBe(false));
    expect(server.puts()).toHaveLength(1);
    expect(server.puts()[0].body?.revision).toBe("missing");
    expect(server.annotationsOf(3).map((item) => item.id)).toEqual(["old-1", "old-2"]);
    // 只迁移当前章，别的章的旧键原样留着，等打开那一章时再迁
    expect(store.has(annotationScopeKey("book-a", 4))).toBe(true);
  });

  it("迁移失败保留 localStorage 并提示；下次打开再迁移成功后才清掉", async () => {
    const legacy = [makeAnnotation({ id: "old-1" })];
    store.set(annotationScopeKey("book-a", 3), JSON.stringify(legacy));
    const server = fakeAnnotationServer();
    server.failPuts(503);
    vi.stubGlobal("fetch", server.fetchMock);

    const first = renderHook(() => useChapterAnnotations("book-a", 3));
    await waitFor(() => expect(first.result.current.syncNotice).toContain("旧旁批没能迁进书目录"));
    expect(first.result.current.annotations).toEqual(legacy);
    expect(store.has(annotationScopeKey("book-a", 3))).toBe(true);
    first.unmount();

    server.failPuts(null);
    const second = renderHook(() => useChapterAnnotations("book-a", 3));
    await waitFor(() => expect(store.has(annotationScopeKey("book-a", 3))).toBe(false));
    expect(server.annotationsOf(3)).toEqual(legacy);
    expect(second.result.current.syncNotice).toBeNull();
  });

  it("服务端已有旁批时不迁移，浏览器旧键不动", async () => {
    const onServer = makeAnnotation({ id: "server" });
    store.set(annotationScopeKey("book-a", 3), JSON.stringify([makeAnnotation({ id: "old" })]));
    const server = fakeAnnotationServer({ 3: [onServer] });
    vi.stubGlobal("fetch", server.fetchMock);

    const { result } = renderHook(() => useChapterAnnotations("book-a", 3));
    await waitFor(() => expect(result.current.annotations).toEqual([onServer]));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.puts()).toHaveLength(0);
    expect(store.has(annotationScopeKey("book-a", 3))).toBe(true);
  });

  it("保存遇到 409：重新读取、按 id 合并两边后再存，别处的旁批不丢", async () => {
    const existing = makeAnnotation({ id: "base" });
    const server = fakeAnnotationServer({ 3: [existing] });
    vi.stubGlobal("fetch", server.fetchMock);

    const { result } = renderHook(() => useChapterAnnotations("book-a", 3));
    await waitFor(() => expect(result.current.annotations).toEqual([existing]));

    const remote = makeAnnotation({ id: "from-other-window", text: "另一个窗口加的" });
    server.externalWrite(3, [existing, remote]);
    const mine = makeAnnotation({ id: "mine", text: "我刚加的" });
    act(() => { result.current.persistAnnotations([existing, mine]); });

    await waitFor(() => expect(server.annotationsOf(3).map((item) => item.id).sort()).toEqual(["base", "from-other-window", "mine"]), { timeout: 2000 });
    expect(server.puts().length).toBe(2); // 第一次 409，合并后第二次成功
    expect(result.current.annotations.map((item) => item.id).sort()).toEqual(["base", "from-other-window", "mine"]);
    expect(result.current.syncNotice).toBeNull();
  });

  it("换章时立即写回上一章尚未保存的改动", async () => {
    const server = fakeAnnotationServer();
    vi.stubGlobal("fetch", server.fetchMock);

    const { result, rerender } = renderHook(({ chapter }) => useChapterAnnotations("book-a", chapter), { initialProps: { chapter: 3 } });
    await waitFor(() => expect(server.calls.some((call) => call.method === "GET")).toBe(true));
    await waitFor(() => expect(result.current.syncNotice).toBeNull());

    const added = makeAnnotation({ id: "added" });
    act(() => { result.current.persistAnnotations([added]); });
    rerender({ chapter: 4 });

    await waitFor(() => expect(server.annotationsOf(3)).toEqual([added]));
    expect(result.current.annotations).toEqual([]);
  });

  it("保存失败提示并保留改动；再改动一次时带着全部内容重试", async () => {
    const server = fakeAnnotationServer();
    vi.stubGlobal("fetch", server.fetchMock);
    const { result } = renderHook(() => useChapterAnnotations("book-a", 3));
    await waitFor(() => expect(server.calls.length).toBeGreaterThan(0));

    server.failPuts(503);
    const first = makeAnnotation({ id: "first" });
    act(() => { result.current.persistAnnotations([first]); });
    await waitFor(() => expect(result.current.syncNotice).toContain("旁批没能保存到书目录"), { timeout: 2000 });
    expect(store.size).toBe(0);

    server.failPuts(null);
    const second = makeAnnotation({ id: "second" });
    act(() => { result.current.persistAnnotations([first, second]); });
    await waitFor(() => expect(server.annotationsOf(3).map((item) => item.id)).toEqual(["first", "second"]), { timeout: 2000 });
    expect(result.current.syncNotice).toBeNull();
  });
});

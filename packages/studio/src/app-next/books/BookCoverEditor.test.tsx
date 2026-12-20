import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setRuntimeToken, clearRuntimeAuthentication } from "../runtime/auth";
import {
  clampCoverCrop,
  computeDefaultCoverCrop,
  MAX_THUMBNAIL_BYTES,
  panCoverCrop,
  renderCoverThumbnailDataUrl,
  setCoverCropZoomPercent,
  validateAndInspectUploadFile,
} from "./book-cover-crop";
import { BookCoverEditor } from "./BookCoverEditor";
import type { BookCoverVersion, BookMediaAssetItem, BookMediaJobItem } from "./book-cover-client";

/** 构造合法 24 字节 PNG 头（含 IHDR 宽高） */
function makePngBytes(width: number, height: number, extraBytes = 32): Uint8Array {
  const buf = new Uint8Array(24 + extraBytes);
  // PNG signature
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  // IHDR length = 13
  buf.set([0x00, 0x00, 0x00, 0x0d], 8);
  // "IHDR"
  buf.set([0x49, 0x48, 0x44, 0x52], 12);
  // width BE
  buf[16] = (width >>> 24) & 0xff;
  buf[17] = (width >>> 16) & 0xff;
  buf[18] = (width >>> 8) & 0xff;
  buf[19] = width & 0xff;
  // height BE
  buf[20] = (height >>> 24) & 0xff;
  buf[21] = (height >>> 16) & 0xff;
  buf[22] = (height >>> 8) & 0xff;
  buf[23] = height & 0xff;
  return buf;
}

/** 构造合法最小 JPEG 头（含 SOF0 宽高） */
function makeJpegBytes(width: number, height: number): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, // SOI
    0xff, 0xc0, // SOF0
    0x00, 0x0b, // length = 11
    0x08, // precision
    (height >>> 8) & 0xff, height & 0xff,
    (width >>> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9, // EOI
  ]);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function binaryImageResponse(width = 900, height = 1350): Response {
  return new Response(makePngBytes(width, height), {
    status: 200,
    headers: { "Content-Type": "image/png" },
  });
}

const SAMPLE_JPEG_DATA_URL = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAEBAQEBAQEBAQ==";

describe("book-cover-crop 纯函数与 Canvas 缩略图约束", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("按原图像素计算居中最大 2:3 裁切区域，并在缩放与平移时严守边界", () => {
    // 1200×1200 方形图 -> 最大 2:3 为 800×1200，水平居中 x=200
    expect(computeDefaultCoverCrop(1200, 1200)).toEqual({ x: 200, y: 0, width: 800, height: 1200 });
    // 1000×1800 细长图 -> 最大 2:3 为 1000×1500，垂直居中 y=150
    expect(computeDefaultCoverCrop(1000, 1800)).toEqual({ x: 0, y: 150, width: 1000, height: 1500 });
    // 1024×1024 -> 682×1023 严格保持 2:3 整数像素
    const odd = computeDefaultCoverCrop(1024, 1024);
    expect(odd).toEqual({ x: 171, y: 0, width: 682, height: 1023 });
    expect(odd.width / odd.height).toBeCloseTo(2 / 3, 6);

    // 放大至 200% 后宽高减半且围绕原中心保持 2:3
    const zoomed = setCoverCropZoomPercent({ x: 200, y: 0, width: 800, height: 1200 }, 200, 1200, 1200);
    expect(zoomed).toEqual({ x: 400, y: 300, width: 400, height: 600 });

    // 平移超出右下边界时自动钳制在原图内
    const panned = panCoverCrop(zoomed, 9999, 9999, 1200, 1200);
    expect(panned).toEqual({ x: 800, y: 600, width: 400, height: 600 });

    // 越界旧选区可被安全钳制
    expect(clampCoverCrop({ x: -30, y: 900, width: 400, height: 600 }, 1200, 1200)).toEqual({
      x: 0,
      y: 600,
      width: 400,
      height: 600,
    });
  });

  it("本地上传校验：识别 PNG/JPEG 魔数与尺寸，拦截超过 8 MiB、空文件及伪装成 PNG 的 SVG", async () => {
    const validPng = new File([makePngBytes(1080, 1620)], "cover.png", { type: "image/png" });
    await expect(validateAndInspectUploadFile(validPng)).resolves.toEqual({
      mimeType: "image/png",
      width: 1080,
      height: 1620,
    });

    const validJpegNoMime = new File([makeJpegBytes(800, 1200)], "cover.jpg", { type: "" });
    await expect(validateAndInspectUploadFile(validJpegNoMime)).resolves.toEqual({
      mimeType: "image/jpeg",
      width: 800,
      height: 1200,
    });

    const emptyFile = new File([], "empty.png", { type: "image/png" });
    await expect(validateAndInspectUploadFile(emptyFile)).rejects.toThrow(/为空/);

    const oversized = new File([new Uint8Array(8 * 1024 * 1024 + 1)], "huge.png", { type: "image/png" });
    await expect(validateAndInspectUploadFile(oversized)).rejects.toThrow(/8 MiB/);

    const disguisedSvg = new File(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'], "evil.png", {
      type: "image/png",
    });
    await expect(validateAndInspectUploadFile(disguisedSvg)).rejects.toThrow(/SVG/);
  });

  it("Canvas 缩略图编码：严格输出 ≤320×480 (2:3) 不叠字 JPEG dataURL，超 180 KiB 时自动降质压缩", () => {
    const drawImage = vi.fn();
    const fillText = vi.fn();
    const strokeText = vi.fn();
    const fillRect = vi.fn();

    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      () =>
        ({
          drawImage,
          fillText,
          strokeText,
          fillRect,
          fillStyle: "",
          imageSmoothingEnabled: true,
          imageSmoothingQuality: "high",
        }) as unknown as CanvasRenderingContext2D,
    );

    // 高质量档先模拟超过 180 KiB，低一档返回合规大小，验证降档兜底与不叠字
    const oversizedPayload = `data:image/jpeg;base64,${"A".repeat(MAX_THUMBNAIL_BYTES + 128)}`;
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation((_type?: string, quality?: unknown) => {
      if (typeof quality === "number" && quality > 0.8) {
        return oversizedPayload;
      }
      return SAMPLE_JPEG_DATA_URL;
    });

    const fakeImg = document.createElement("img");
    const rendered = renderCoverThumbnailDataUrl(
      fakeImg,
      1200,
      1800,
      { x: 100, y: 150, width: 1000, height: 1500 },
    );

    expect(rendered.width).toBe(320);
    expect(rendered.height).toBe(480);
    expect(rendered.width / rendered.height).toBeCloseTo(2 / 3, 6);
    expect(rendered.byteLength).toBeLessThanOrEqual(MAX_THUMBNAIL_BYTES);
    expect(rendered.dataUrl).toBe(SAMPLE_JPEG_DATA_URL);
    expect(drawImage).toHaveBeenCalledWith(fakeImg, 100, 150, 1000, 1500, 0, 0, 320, 480);
    expect(fillText).not.toHaveBeenCalled();
    expect(strokeText).not.toHaveBeenCalled();
  });
});

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();
  get length() {
    return this.values.size;
  }
  clear() {
    this.values.clear();
  }
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  key(index: number) {
    return [...this.values.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.values.delete(key);
  }
  setItem(key: string, value: string) {
    this.values.set(key, String(value));
  }
}

describe("BookCoverEditor 组件交互与契约测试", () => {
  const drawImageSpy = vi.fn();
  const fillTextSpy = vi.fn();
  let createdBlobCounter = 0;

  beforeEach(() => {
    createdBlobCounter = 0;
    drawImageSpy.mockReset();
    fillTextSpy.mockReset();
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: new MemoryStorage() });
    Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: new MemoryStorage() });
    setRuntimeToken("test-token-cover");

    vi.stubGlobal(
      "URL",
      Object.assign(URL, {
        createObjectURL: vi.fn(() => {
          createdBlobCounter += 1;
          return `blob:novelfork-cover-${createdBlobCounter}`;
        }),
        revokeObjectURL: vi.fn(),
      }),
    );

    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      () =>
        ({
          drawImage: drawImageSpy,
          fillText: fillTextSpy,
          strokeText: vi.fn(),
          fillRect: vi.fn(),
          fillStyle: "",
          imageSmoothingEnabled: true,
          imageSmoothingQuality: "high",
        }) as unknown as CanvasRenderingContext2D,
    );
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(SAMPLE_JPEG_DATA_URL);
  });

  afterEach(() => {
    cleanup();
    clearRuntimeAuthentication();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("挂载即打开对话框；本地上传携带原始图片二进制与 Content-Type，支持键盘微调裁切、关闭叠字、填写署名并 PUT 应用", async () => {
    let serverCurrent: BookCoverVersion | null = null;
    const serverHistory: BookCoverVersion[] = [];
    const uploadedRequests: Array<{ url: string; contentType: string | null; auth: string | null; byteLength: number }> = [];
    const putPayloads: Array<Record<string, unknown>> = [];
    const contentAuthHeaders: Array<string | null> = [];

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = new Headers(init?.headers);

      if (url === "/api/books/book-1/cover?history=1" && method === "GET") {
        return jsonResponse({ current: serverCurrent, history: serverHistory });
      }
      if (url === "/api/books/book-1/media-assets?kind=image" && method === "GET") {
        return jsonResponse({ assets: [] });
      }
      if (url === "/api/books/book-1/media-jobs" && method === "GET") {
        return jsonResponse({ jobs: [] });
      }
      if (url === "/api/media-providers" && method === "GET") {
        return jsonResponse({ providers: [] });
      }
      if (url === "/api/books/book-1/cover/upload" && method === "POST") {
        const rawBody = init?.body;
        const buf =
          rawBody && typeof (rawBody as Blob).slice === "function"
            ? await (rawBody as Blob).slice(0).arrayBuffer()
            : new ArrayBuffer(0);
        uploadedRequests.push({
          url,
          contentType: headers.get("content-type"),
          auth: headers.get("authorization"),
          byteLength: buf.byteLength,
        });
        return jsonResponse({ assetId: "ma_up_11112222" });
      }
      if (url === "/api/books/book-1/media-assets/ma_up_11112222/content" && method === "GET") {
        contentAuthHeaders.push(headers.get("authorization"));
        return binaryImageResponse(1200, 1200);
      }
      if (url === "/api/books/book-1/cover" && method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        putPayloads.push(body);
        const saved: BookCoverVersion = {
          id: `ver_${putPayloads.length}`,
          assetId: String(body.assetId),
          thumbnail: String(body.thumbnail),
          showText: Boolean(body.showText),
          author: String(body.author),
          crop: body.crop as BookCoverVersion["crop"],
        };
        serverCurrent = saved;
        serverHistory.unshift(saved);
        return jsonResponse({ current: saved });
      }
      return jsonResponse({ error: `未匹配的测试请求: ${method} ${url}` }, 404);
    });

    const onClose = vi.fn();
    const onApplied = vi.fn();

    render(
      <BookCoverEditor
        bookId="book-1"
        title="雾港巡夜人"
        onClose={onClose}
        onApplied={onApplied}
      />,
    );

    // 挂载即打开
    expect(await screen.findByRole("dialog")).not.toBeNull();
    expect(screen.getByText("《雾港巡夜人》")).not.toBeNull();
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());

    // 先上传一个超过 8 MiB 的文件：前端直接拦截，不发 POST
    const hugeFile = new File([new Uint8Array(8 * 1024 * 1024 + 10)], "too-big.png", { type: "image/png" });
    fireEvent.change(screen.getByLabelText("上传本地封面图片"), { target: { files: [hugeFile] } });
    expect(await screen.findByTestId("cover-upload-error")).not.toBeNull();
    expect(uploadedRequests).toHaveLength(0);

    // 上传合法 1200×1200 PNG 原图
    const pngBytes = makePngBytes(1200, 1200, 64);
    const validFile = new File([pngBytes], "harbor.png", { type: "image/png" });
    fireEvent.change(screen.getByLabelText("上传本地封面图片"), { target: { files: [validFile] } });

    await waitFor(() => expect(uploadedRequests).toHaveLength(1));
    expect(uploadedRequests[0]).toEqual({
      url: "/api/books/book-1/cover/upload",
      contentType: "image/png",
      auth: "Bearer test-token-cover",
      byteLength: pngBytes.byteLength,
    });

    // 原图通过 /media-assets/:id/content 携带 Bearer 身份读取
    const sourceImg = await screen.findByTestId("cover-source-image");
    expect(contentAuthHeaders).toContain("Bearer test-token-cover");
    Object.defineProperty(sourceImg, "naturalWidth", { value: 1200, configurable: true });
    Object.defineProperty(sourceImg, "naturalHeight", { value: 1200, configurable: true });
    fireEvent.load(sourceImg);

    // 默认居中 2:3 裁切为 800×1200 (200, 0)，用键盘方向键向右微调 +40px（Shift+ArrowRight）
    const cropBox = await screen.findByTestId("cover-crop-box");
    expect(screen.getByTestId("crop-pixel-readout").textContent).toContain("800×1200 px · (200, 0)");
    cropBox.focus();
    expect(document.activeElement).toBe(cropBox);
    fireEvent.keyDown(cropBox, { key: "ArrowRight", shiftKey: true });
    expect(screen.getByTestId("crop-pixel-readout").textContent).toContain("800×1200 px · (240, 0)");

    // 填写作者署名并关闭叠字（模拟成品有字封面）
    fireEvent.change(screen.getByLabelText("作者署名"), { target: { value: "苏晚" } });
    expect(screen.getByTestId("cover-preview-author").textContent).toContain("苏晚");
    fireEvent.click(screen.getByRole("switch", { name: "叠加书名与作者名" }));
    expect(screen.queryByTestId("cover-typography-overlay")).toBeNull();

    // 应用封面：初次 expectedId 为 null，缩略图为不叠字 JPEG dataURL
    fireEvent.click(screen.getByRole("button", { name: "应用为封面" }));
    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1));
    expect(fillTextSpy).not.toHaveBeenCalled();
    expect(putPayloads).toHaveLength(1);
    expect(putPayloads[0]).toEqual({
      assetId: "ma_up_11112222",
      thumbnail: SAMPLE_JPEG_DATA_URL,
      showText: false,
      author: "苏晚",
      crop: { x: 240, y: 0, width: 800, height: 1200 },
      expectedId: null,
    });

    // 再次开启叠字并保存：expectedId 自动推进为上一版 id "ver_1"
    fireEvent.click(screen.getByRole("switch", { name: "叠加书名与作者名" }));
    fireEvent.click(screen.getByRole("button", { name: "应用为封面" }));
    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(2));
    expect(putPayloads[1]?.expectedId).toBe("ver_1");
    expect(putPayloads[1]?.showText).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("生成候选：必须先展示外发提示词/参考图/张数确认单且聚焦确认按钮；生成中可关闭离开，重进后找回真实进度并支持失败重试", async () => {
    const existingCover: BookCoverVersion = {
      id: "ver_existing",
      assetId: "ma_old_00001111",
      thumbnail: SAMPLE_JPEG_DATA_URL,
      showText: true,
      author: "旧署名",
      crop: { x: 0, y: 0, width: 600, height: 900 },
    };
    const refAsset: BookMediaAssetItem = {
      assetId: "ma_ref_99998888",
      bookId: "book-1",
      kind: "image",
      title: "灯塔速写草图",
      status: "ready",
      revision: 1,
      width: 600,
      height: 900,
    };
    const otherBookLeakAsset: BookMediaAssetItem = {
      assetId: "ma_other_77776666",
      bookId: "book-2",
      kind: "image",
      title: "跨书资产不应显示",
      status: "ready",
      revision: 1,
    };

    const generateBodies: Array<Record<string, unknown>> = [];
    const serverCandidateAssets: BookMediaAssetItem[] = [];
    const serverJobs: BookMediaJobItem[] = [];
    let pollCount = 0;
    let retriedIds: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();

      if (url === "/api/books/book-1/cover?history=1") {
        return jsonResponse({ current: existingCover, history: [existingCover] });
      }
      if (url === "/api/books/book-1/media-assets?kind=image") {
        return jsonResponse({ assets: [refAsset, otherBookLeakAsset, ...serverCandidateAssets] });
      }
      if (url === "/api/books/book-1/media-jobs") {
        return jsonResponse({ jobs: serverJobs });
      }
      if (url === "/api/media-providers") {
        return jsonResponse({
          providers: [
            {
              id: "prov-1",
              name: "测试画室",
              protocol: "openai-image",
              enabled: true,
              baseUrl: "https://img.example.test",
              model: "cover-v1",
              capabilities: ["text-to-image", "image-to-image"],
              hasApiKey: true,
              apiKeyMasked: "********",
            },
          ],
        });
      }
      if (url.endsWith("/content")) {
        return binaryImageResponse(600, 900);
      }
      if (url === "/api/books/book-1/media-assets/generate" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        generateBodies.push(body);
        const idx = generateBodies.length;
        const assetId = `ma_cand_0000000${idx}`;
        const jobId = `job_cand_${idx}`;
        const isSecondFailure = idx === 2;
        const asset: BookMediaAssetItem = {
          assetId,
          bookId: "book-1",
          kind: "image",
          title: String(body.title),
          status: isSecondFailure ? "failed" : "running",
          revision: 1,
          prompt: String(body.prompt),
          jobId,
          boundEntityRef: body.boundEntityRef as BookMediaAssetItem["boundEntityRef"],
          ...(isSecondFailure
            ? {
                error: {
                  code: "UPSTREAM_TIMEOUT",
                  message: "上游生图超时",
                  retryable: true,
                  explanation: { suggestedAction: "点击重试即可恢复" },
                },
              }
            : {}),
          updatedAt: 1000 + idx,
        };
        const job: BookMediaJobItem = {
          id: jobId,
          bookId: "book-1",
          assetId,
          status: isSecondFailure ? "failed" : "running",
          progressPct: isSecondFailure ? 0 : 42,
          stageLabel: isSecondFailure ? "失败" : "正在渲染光影细节",
          request: {
            title: String(body.title),
            prompt: String(body.prompt),
            boundEntityRef: body.boundEntityRef as BookMediaAssetItem["boundEntityRef"],
          },
          updatedAt: 1000 + idx,
        };
        serverCandidateAssets.push(asset);
        serverJobs.push(job);
        return jsonResponse({ asset, job, receipt: { assetId, status: asset.status, revision: 1 } }, 202);
      }
      if (url === "/api/books/book-1/media-assets/ma_cand_00000001" && method === "GET") {
        pollCount += 1;
        const readyNow = pollCount >= 1;
        serverCandidateAssets[0] = {
          ...serverCandidateAssets[0]!,
          status: readyNow ? "ready" : "running",
        };
        return jsonResponse({
          asset: serverCandidateAssets[0],
          receipt: { assetId: "ma_cand_00000001", status: readyNow ? "ready" : "running", revision: 1 },
          job: { id: "job_cand_1", assetId: "ma_cand_00000001", status: readyNow ? "succeeded" : "running", progressPct: readyNow ? 100 : 80, stageLabel: readyNow ? "完成" : "后期合成" },
        });
      }
      if (url === "/api/books/book-1/media-assets/ma_cand_00000002/retry" && method === "POST") {
        retriedIds.push("ma_cand_00000002");
        serverCandidateAssets[1] = {
          ...serverCandidateAssets[1]!,
          status: "ready",
          revision: 2,
          error: undefined,
        };
        return jsonResponse({
          asset: serverCandidateAssets[1],
          receipt: { assetId: "ma_cand_00000002", status: "ready", revision: 2 },
          job: { id: "job_cand_2_retry", assetId: "ma_cand_00000002", status: "succeeded", progressPct: 100 },
        }, 202);
      }
      return jsonResponse({}, 404);
    });

    const onClose = vi.fn();
    const onApplied = vi.fn();
    const { unmount } = render(
      <BookCoverEditor bookId="book-1" title="雾港巡夜人" onClose={onClose} onApplied={onApplied} />,
    );

    // 切换到媒体库：确认跨书资产已被防御性过滤，从合法资产点击「作参考图」自动跳到生成候选页签
    const libraryTab = await screen.findByRole("tab", { name: /媒体库/ });
    fireEvent.mouseDown(libraryTab);
    fireEvent.click(libraryTab);
    expect(await screen.findByText("灯塔速写草图")).not.toBeNull();
    expect(screen.queryByText("跨书资产不应显示")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "作参考图" }));

    // 填写提示词（确认默认为空，未注入任何小说正文），选 2 张，点击「核对外发内容…」
    const promptInput = (await screen.findByLabelText("画面提示词")) as HTMLTextAreaElement;
    expect(promptInput.value).toBe("");
    fireEvent.change(promptInput, { target: { value: "雨夜深蓝港口与孤立灯塔，留白题签位" } });
    fireEvent.click(screen.getByRole("radio", { name: "2 张" }));
    fireEvent.click(screen.getByRole("button", { name: /核对外发内容/ }));

    // 确认单已展示提示词、参考图和张数，且此时绝未调用 /generate
    const confirmRegion = await screen.findByTestId("generate-authorization-confirm");
    expect(generateBodies).toHaveLength(0);
    expect(within(confirmRegion).getByTestId("confirm-prompt-preview").textContent).toBe("雨夜深蓝港口与孤立灯塔，留白题签位");
    expect(within(confirmRegion).getByTestId("confirm-reference-preview").textContent).toContain("灯塔速写草图");
    expect(within(confirmRegion).getByTestId("confirm-count-preview").textContent).toContain("2 张");

    // 焦点已自动移至「确认外发并生成」按钮；连点两次也只提交 1 批（2 张）
    const confirmBtn = within(confirmRegion).getByRole("button", { name: "确认外发并生成" });
    await waitFor(() => expect(document.activeElement).toBe(confirmBtn));
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);

    await waitFor(() => expect(generateBodies).toHaveLength(2));
    expect(generateBodies[0]).toMatchObject({
      kind: "image",
      capability: "image-to-image",
      prompt: "雨夜深蓝港口与孤立灯塔，留白题签位",
      referenceAssetId: "ma_ref_99998888",
      aspectRatio: "2:3",
      boundEntityRef: { scope: "free", entityId: "book-cover" },
    });

    // 候选 #1 正在生成（42%）、候选 #2 失败；此时点击关闭可以立刻离开，不影响旧封面
    expect(await screen.findByText(/42%/)).not.toBeNull();
    expect(screen.getByText(/正在渲染光影细节/)).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    unmount();

    // 重新挂载进入编辑器：自动从服务端找回进行中候选 #1（含 42% 真实进度）与失败候选 #2
    render(
      <BookCoverEditor bookId="book-1" title="雾港巡夜人" onClose={vi.fn()} onApplied={onApplied} />,
    );
    const genTabAgain = await screen.findByRole("tab", { name: /生成候选/ });
    fireEvent.mouseDown(genTabAgain);
    fireEvent.click(genTabAgain);

    expect(await screen.findByTestId("cover-candidate-ma_cand_00000001")).not.toBeNull();
    expect(screen.getByTestId("cover-candidate-ma_cand_00000002")).not.toBeNull();
    expect(screen.getByText(/上游生图超时/)).not.toBeNull();

    // 对失败候选 #2 点击「重试生成」，恢复为已就绪，旧封面全程未被误改
    fireEvent.click(
      within(screen.getByTestId("cover-candidate-ma_cand_00000002")).getByRole("button", { name: "重试生成" }),
    );
    await waitFor(() => expect(retriedIds).toEqual(["ma_cand_00000002"]));
    await waitFor(() =>
      expect(
        within(screen.getByTestId("cover-candidate-ma_cand_00000002")).getByRole("button", { name: "选用裁切" }),
      ).not.toBeNull(),
    );
    expect(onApplied).not.toHaveBeenCalled();
  });

  it("历史版本内联确认回退（PUT 提交历史项字段与当前 expectedId）、409 并发冲突保护、未保存关闭内联确认与失效原图兜底", async () => {
    const v2Current: BookCoverVersion = {
      id: "ver_2",
      assetId: "ma_broken_404",
      thumbnail: SAMPLE_JPEG_DATA_URL,
      showText: true,
      author: "第二版署名",
      crop: { x: 10, y: 20, width: 400, height: 600 },
    };
    const v1History: BookCoverVersion = {
      id: "ver_1",
      assetId: "ma_v1_good",
      thumbnail: SAMPLE_JPEG_DATA_URL,
      showText: false,
      author: "初版署名",
      crop: { x: 0, y: 0, width: 320, height: 480 },
    };

    let serverCurrent: BookCoverVersion = v2Current;
    const serverHistory: BookCoverVersion[] = [v2Current, v1History];
    let shouldConflictOnce = true;
    const putCalls: Array<Record<string, unknown>> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();

      if (url === "/api/books/book-1/cover?history=1") {
        return jsonResponse({ current: serverCurrent, history: serverHistory });
      }
      if (url === "/api/books/book-1/media-assets?kind=image") {
        return jsonResponse({ assets: [] });
      }
      if (url === "/api/books/book-1/media-jobs") {
        return jsonResponse({ jobs: [] });
      }
      if (url === "/api/media-providers") {
        return jsonResponse({ providers: [] });
      }
      // 当前封面的原图模拟已失效（404）
      if (url === "/api/books/book-1/media-assets/ma_broken_404/content") {
        return new Response("Not Found", { status: 404 });
      }
      if (url === "/api/books/book-1/media-assets/ma_v1_good/content") {
        return binaryImageResponse(320, 480);
      }
      if (url === "/api/books/book-1/cover" && method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        putCalls.push(body);
        if (shouldConflictOnce) {
          shouldConflictOnce = false;
          return jsonResponse({ error: "封面已被其他窗口更新", code: "COVER_VERSION_CONFLICT" }, 409);
        }
        const rolledBack: BookCoverVersion = {
          id: "ver_3",
          assetId: String(body.assetId),
          thumbnail: String(body.thumbnail),
          showText: Boolean(body.showText),
          author: String(body.author),
          crop: body.crop as BookCoverVersion["crop"],
        };
        serverCurrent = rolledBack;
        serverHistory.unshift(rolledBack);
        return jsonResponse({ current: rolledBack });
      }
      return jsonResponse({}, 404);
    });

    const confirmSpy = vi.spyOn(window, "confirm");
    const onClose = vi.fn();
    const onApplied = vi.fn();

    render(
      <BookCoverEditor bookId="book-1" title="长夜余火" onClose={onClose} onApplied={onApplied} />,
    );

    // 原图 404 时平滑展示失效提示，不崩溃
    expect(await screen.findByTestId("cover-original-unavailable")).not.toBeNull();

    // 修改作者署名制造未保存草稿，点关闭触发内联确认（绝不调 window.confirm），且焦点移到「继续编辑」
    fireEvent.change(screen.getByLabelText("作者署名"), { target: { value: "未保存的新笔名" } });
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(onClose).not.toHaveBeenCalled();
    expect(confirmSpy).not.toHaveBeenCalled();
    const discardDialog = await screen.findByTestId("cover-discard-confirm");
    const continueBtn = within(discardDialog).getByRole("button", { name: "继续编辑" });
    await waitFor(() => expect(document.activeElement).toBe(continueBtn));
    fireEvent.click(continueBtn);
    expect(screen.queryByTestId("cover-discard-confirm")).toBeNull();

    // 切换到历史版本页签回退到 v1：先触发 409 并发保护，再确认回退成功
    const historyTab = screen.getByRole("tab", { name: /历史版本/ });
    fireEvent.mouseDown(historyTab);
    fireEvent.click(historyTab);

    const v1Card = await screen.findByTestId("cover-history-item-ver_1");
    fireEvent.click(within(v1Card).getByRole("button", { name: "回退到此版" }));
    fireEvent.click(within(v1Card).getByRole("button", { name: "确认回退" }));

    // 第一次返回 409：不触发 onApplied，展示「重新读取最新封面」恢复入口
    expect(await screen.findByTestId("cover-save-error")).not.toBeNull();
    expect(screen.getByRole("button", { name: "重新读取最新封面" })).not.toBeNull();
    expect(onApplied).not.toHaveBeenCalled();

    // 再次点击确认回退：服务端返回 200，验证 PUT 载荷完整提交了历史项的字段与 expectedId="ver_2"
    fireEvent.click(within(screen.getByTestId("cover-history-item-ver_1")).getByRole("button", { name: "确认回退" }));
    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1));
    expect(putCalls.at(-1)).toEqual({
      assetId: "ma_v1_good",
      thumbnail: SAMPLE_JPEG_DATA_URL,
      showText: false,
      author: "初版署名",
      crop: { x: 0, y: 0, width: 320, height: 480 },
      expectedId: "ver_2",
    });

    // 回退完成后草稿已干净，点「关闭」直接调用 onClose
    await waitFor(() => expect(screen.getByTestId("cover-applied-notice")).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it("未配置生图模型时展示明确提示且禁用生成；长书名正常展示，切换 bookId 时重置跨书状态", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/books/book-a/cover?history=1") {
        return jsonResponse({
          current: {
            id: "ver_a1",
            assetId: "ma_a_1",
            thumbnail: SAMPLE_JPEG_DATA_URL,
            showText: true,
            author: "甲作者",
            crop: { x: 0, y: 0, width: 320, height: 480 },
          },
          history: [],
        });
      }
      if (url === "/api/books/book-b/cover?history=1") {
        return jsonResponse({ current: null, history: [] });
      }
      if (url.includes("/media-assets") && url.endsWith("/content")) {
        return binaryImageResponse(320, 480);
      }
      if (url.includes("/media-assets?kind=image")) {
        return jsonResponse({ assets: [] });
      }
      if (url.includes("/media-jobs")) {
        return jsonResponse({ jobs: [] });
      }
      if (url === "/api/media-providers") {
        return jsonResponse({ providers: [] });
      }
      return jsonResponse({}, 404);
    });

    const longTitle = "在第七次潮汐降临雾港之前我们决定重修那座被遗忘百年的铜钟灯塔";
    const { rerender } = render(
      <BookCoverEditor bookId="book-a" title={longTitle} onClose={vi.fn()} onApplied={vi.fn()} />,
    );

    expect(await screen.findByDisplayValue("甲作者")).not.toBeNull();
    expect(screen.getByText(`《${longTitle}》`)).not.toBeNull();

    // 切到生成候选页签：未配置 Provider 时提示清晰且按钮禁用
    const genTab = screen.getByRole("tab", { name: /生成候选/ });
    fireEvent.mouseDown(genTab);
    fireEvent.click(genTab);
    expect(await screen.findByTestId("no-media-provider-alert")).not.toBeNull();
    expect((screen.getByRole("button", { name: /核对外发内容/ }) as HTMLButtonElement).disabled).toBe(true);

    // 切换到空封面的 book-b：上一本书的作者署名与封面状态立即清空，无跨书残留
    await act(async () => {
      rerender(<BookCoverEditor bookId="book-b" title="新开短书" onClose={vi.fn()} onApplied={vi.fn()} />);
    });
    await waitFor(() => expect((screen.getByLabelText("作者署名") as HTMLInputElement).value).toBe(""));
    expect(screen.getByText("默认主题题签")).not.toBeNull();
  });
});

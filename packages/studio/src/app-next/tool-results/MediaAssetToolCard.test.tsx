import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const fetchBlob = vi.hoisted(() => vi.fn<(path: string, signal?: AbortSignal) => Promise<string | null>>());

vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-client")>();
  return { ...actual, fetchAuthorizedMediaBlobUrl: fetchBlob };
});

import { MediaAssetToolCard } from "./MediaAssetToolCard";

afterEach(() => {
  fetchBlob.mockReset();
});

describe("MediaAssetToolCard 列表缩略图", () => {
  it("经鉴权请求加载 /api 缩略图，不把受保护地址直接塞给 <img>", async () => {
    fetchBlob.mockImplementation(async (path) => `blob:${path}`);
    render(
      <>
        {MediaAssetToolCard({
          toolName: "media.list",
          result: {
            ok: true,
            data: {
              assets: [
                { assetId: "a1", kind: "image", status: "ready", revision: 2, title: "雪夜城楼", url: "/api/books/b1/media-assets/a1" },
                { assetId: "a2", kind: "image", status: "running", revision: 1, title: "未完成" },
              ],
            },
          },
        } as Parameters<typeof MediaAssetToolCard>[0])}
      </>,
    );

    expect(screen.getByTestId("media-asset-thumbnail-placeholder")).toBeTruthy();
    const img = await screen.findByAltText("雪夜城楼");
    expect(img.getAttribute("src")).toBe("blob:/api/books/b1/media-assets/a1?rev=2");
    expect(fetchBlob).toHaveBeenCalledTimes(1);
    expect(fetchBlob.mock.calls[0]![0]).toBe("/api/books/b1/media-assets/a1?rev=2");
    await waitFor(() => expect(screen.queryByTestId("media-asset-thumbnail-placeholder")).toBeNull());
    expect(screen.queryByAltText("未完成")).toBeNull();
  });

  it("鉴权加载失败时保持占位，不渲染裸 /api 地址", async () => {
    fetchBlob.mockResolvedValue(null);
    const { container } = render(
      <>
        {MediaAssetToolCard({
          toolName: "media.list",
          result: {
            ok: true,
            data: { assets: [{ assetId: "a1", kind: "image", status: "ready", revision: 1, title: "失败图", url: "/api/books/b1/media-assets/a1" }] },
          },
        } as Parameters<typeof MediaAssetToolCard>[0])}
      </>,
    );
    await waitFor(() => expect(fetchBlob).toHaveBeenCalled());
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByTestId("media-asset-thumbnail-placeholder")).toBeTruthy();
  });
});

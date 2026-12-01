import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const fetchBlob = vi.hoisted(() => vi.fn<(path: string, signal?: AbortSignal) => Promise<string | null>>());

vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-client")>();
  return { ...actual, fetchAuthorizedMediaBlobUrl: fetchBlob };
});

import { useAuthorizedMediaUrl } from "./use-api";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const revoke = vi.fn();

afterEach(() => {
  fetchBlob.mockReset();
  revoke.mockReset();
  vi.unstubAllGlobals();
});

describe("useAuthorizedMediaUrl", () => {
  it("外部地址直接透传，不发鉴权请求", () => {
    const { result } = renderHook(() => useAuthorizedMediaUrl("https://cdn.example.com/a.png"));
    expect(result.current).toBe("https://cdn.example.com/a.png");
    expect(fetchBlob).not.toHaveBeenCalled();
  });

  it("src 变化后在新 blob 就绪前返回 null，不返回已 revoke 的旧 URL", async () => {
    vi.stubGlobal("URL", Object.assign(URL, { revokeObjectURL: revoke }));
    const second = deferred<string | null>();
    fetchBlob.mockResolvedValueOnce("blob:first").mockReturnValueOnce(second.promise);

    const { result, rerender } = renderHook(({ src }) => useAuthorizedMediaUrl(src), {
      initialProps: { src: "/api/books/b/media-assets/a1?rev=1" },
    });
    await waitFor(() => expect(result.current).toBe("blob:first"));

    rerender({ src: "/api/books/b/media-assets/a1?rev=2" });
    // 旧 URL 已在清理时 revoke，且不再返回给调用方。
    expect(revoke).toHaveBeenCalledWith("blob:first");
    expect(result.current).toBeNull();

    await act(async () => {
      second.resolve("blob:second");
      await second.promise;
    });
    expect(result.current).toBe("blob:second");
  });

  it("切换为外部地址或空值时立即不再返回旧 blob", async () => {
    vi.stubGlobal("URL", Object.assign(URL, { revokeObjectURL: revoke }));
    fetchBlob.mockResolvedValueOnce("blob:first");
    const { result, rerender } = renderHook(({ src }: { src: string | null }) => useAuthorizedMediaUrl(src), {
      initialProps: { src: "/api/books/b/media-assets/a1" as string | null },
    });
    await waitFor(() => expect(result.current).toBe("blob:first"));
    rerender({ src: null });
    expect(result.current).toBeNull();
    expect(revoke).toHaveBeenCalledWith("blob:first");
  });
});

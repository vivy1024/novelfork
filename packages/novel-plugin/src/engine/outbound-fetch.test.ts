// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

import {
  ALLOW_PRIVATE_OUTBOUND_ENV,
  checkUserOutboundUrl,
  fetchWithManualRedirects,
  isPrivateOutboundAllowed,
} from "./outbound-fetch.js";

function redirect(location: string, status = 302): Response {
  return new Response(null, { status, headers: { Location: location } });
}

describe("isPrivateOutboundAllowed", () => {
  it("默认关闭，只认 1 / true", () => {
    expect(isPrivateOutboundAllowed({})).toBe(false);
    expect(isPrivateOutboundAllowed({ [ALLOW_PRIVATE_OUTBOUND_ENV]: "0" })).toBe(false);
    expect(isPrivateOutboundAllowed({ [ALLOW_PRIVATE_OUTBOUND_ENV]: "yes" })).toBe(false);
    expect(isPrivateOutboundAllowed({ [ALLOW_PRIVATE_OUTBOUND_ENV]: "1" })).toBe(true);
    expect(isPrivateOutboundAllowed({ [ALLOW_PRIVATE_OUTBOUND_ENV]: " TRUE " })).toBe(true);
  });
});

describe("checkUserOutboundUrl", () => {
  it("默认走公网校验：拒绝内网与解析到内网的域名", async () => {
    await expect(checkUserOutboundUrl("http://127.0.0.1/x", { allowPrivate: false })).resolves.toEqual({ ok: false, reason: "internal" });
    await expect(
      checkUserOutboundUrl("https://a.example.com/x", { allowPrivate: false, resolveHost: async () => ["192.168.0.2"] }),
    ).resolves.toEqual({ ok: false, reason: "resolves-internal" });
    await expect(
      checkUserOutboundUrl("https://a.example.com/x", { allowPrivate: false, resolveHost: async () => ["::ffff:10.0.0.1"] }),
    ).resolves.toEqual({ ok: false, reason: "resolves-internal" });
    await expect(
      checkUserOutboundUrl("https://a.example.com/x", { allowPrivate: false, resolveHost: async () => ["93.184.216.34"] }),
    ).resolves.toEqual({ ok: true });
  });

  it("逃生口开启时放行内网，但仍要求 http(s)", async () => {
    await expect(checkUserOutboundUrl("http://127.0.0.1:8188/x", { allowPrivate: true })).resolves.toEqual({ ok: true });
    await expect(checkUserOutboundUrl("file:///etc/hosts", { allowPrivate: true })).resolves.toEqual({ ok: false, reason: "protocol" });
  });
});

describe("fetchWithManualRedirects", () => {
  it("maxRedirects 为 0 时遇到 3xx 直接失败", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => redirect("https://other.example.com/"));
    await expect(fetchWithManualRedirects("https://a.example.com/", { method: "GET" }, { fetchImpl })).rejects.toMatchObject({
      code: "REDIRECT_NOT_ALLOWED",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]![1]?.redirect).toBe("manual");
  });

  it("跟随到其他 origin 时去掉 Authorization，同源时保留", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(redirect("/same-origin"))
      .mockResolvedValueOnce(redirect("https://cdn.example.net/file.png"))
      .mockResolvedValueOnce(new Response("ok"));
    const res = await fetchWithManualRedirects(
      "https://api.example.com/result",
      { method: "GET", headers: { Authorization: "Bearer sk-secret" } },
      { fetchImpl, maxRedirects: 3, authorizedOrigin: "https://api.example.com" },
    );
    expect(await res.text()).toBe("ok");
    const headersOf = (i: number) => fetchImpl.mock.calls[i]![1]?.headers as Record<string, string>;
    expect(fetchImpl.mock.calls[1]![0]).toBe("https://api.example.com/same-origin");
    expect(headersOf(0).Authorization).toBe("Bearer sk-secret");
    expect(headersOf(1).Authorization).toBe("Bearer sk-secret");
    expect(fetchImpl.mock.calls[2]![0]).toBe("https://cdn.example.net/file.png");
    expect(headersOf(2).Authorization).toBeUndefined();
  });

  it("超过跟随上限时失败", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => redirect("https://a.example.com/loop"));
    await expect(
      fetchWithManualRedirects("https://a.example.com/", { method: "GET" }, { fetchImpl, maxRedirects: 3 }),
    ).rejects.toMatchObject({ code: "TOO_MANY_REDIRECTS" });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it("重定向目标未通过校验或协议非法时停止跟随", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => redirect("http://169.254.169.254/"));
    await expect(
      fetchWithManualRedirects("https://a.example.com/", { method: "GET" }, {
        fetchImpl,
        maxRedirects: 3,
        validateHop: (url) => !url.includes("169.254"),
      }),
    ).rejects.toMatchObject({ code: "REDIRECT_TARGET_REJECTED" });
    const fileRedirect = vi.fn<typeof fetch>(async () => redirect("file:///etc/passwd"));
    await expect(
      fetchWithManualRedirects("https://a.example.com/", { method: "GET" }, { fetchImpl: fileRedirect, maxRedirects: 3 }),
    ).rejects.toMatchObject({ code: "REDIRECT_TARGET_REJECTED" });
    expect(fileRedirect).toHaveBeenCalledTimes(1);
  });
});

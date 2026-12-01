// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";

import { openaiImageAdapter, webhookAsyncAdapter, type DecryptedMediaProviderConfig } from "./index.js";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

type Call = { url: string; init: RequestInit | undefined };

function installFetch(handler: (url: string, init: RequestInit | undefined) => Response): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    return handler(url, init);
  }));
  return calls;
}

function authOf(call: Call | undefined): string | undefined {
  const headers = (call?.init?.headers ?? {}) as Record<string, string>;
  return headers.Authorization;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const webhookCfg: DecryptedMediaProviderConfig = {
  id: "wh",
  name: "Webhook",
  protocol: "webhook-async",
  enabled: true,
  baseUrl: "https://api.x.com/jobs",
  model: "m",
  capabilities: ["text-to-image"],
  apiKey: "sk-secret",
};

describe("Webhook 结果下载的 API Key 附带范围", () => {
  it("前缀相同但 origin 不同（api.x.com.evil.net）时不附带 Bearer Key", async () => {
    const calls = installFetch((url) => {
      if (url === "https://api.x.com/jobs") {
        return Response.json({ status: "succeeded", resultUrl: "https://api.x.com.evil.net/steal.png" });
      }
      return new Response(PNG, { headers: { "Content-Type": "image/png" } });
    });
    const receipt = await webhookAsyncAdapter.submit(webhookCfg, { jobId: "j", capability: "text-to-image", prompt: "p" }, new AbortController().signal);
    expect(receipt.mode).toBe("sync");
    const download = calls.find((c) => c.url.includes("evil.net"));
    expect(download).toBeDefined();
    expect(authOf(download)).toBeUndefined();
    expect(download?.init?.redirect).toBe("manual");
  });

  it("同 origin 结果地址附带 Key；重定向到其他 origin 时去掉 Key", async () => {
    const calls = installFetch((url) => {
      if (url === "https://api.x.com/jobs") {
        return Response.json({ status: "succeeded", resultUrl: "https://api.x.com/files/1" });
      }
      if (url === "https://api.x.com/files/1") {
        return new Response(null, { status: 302, headers: { Location: "https://cdn.other.net/1.png" } });
      }
      return new Response(PNG, { headers: { "Content-Type": "image/png" } });
    });
    const receipt = await webhookAsyncAdapter.submit(webhookCfg, { jobId: "j", capability: "text-to-image", prompt: "p" }, new AbortController().signal);
    expect(receipt.mode === "sync" && Buffer.from(receipt.bytes).equals(Buffer.from(PNG))).toBe(true);
    expect(authOf(calls.find((c) => c.url === "https://api.x.com/files/1"))).toBe("Bearer sk-secret");
    const cdn = calls.find((c) => c.url === "https://cdn.other.net/1.png");
    expect(cdn).toBeDefined();
    expect(authOf(cdn)).toBeUndefined();
  });

  it("重定向到非 http(s) 协议时下载失败", async () => {
    installFetch((url) => {
      if (url === "https://api.x.com/jobs") {
        return Response.json({ status: "succeeded", resultUrl: "https://api.x.com/files/1" });
      }
      return new Response(null, { status: 302, headers: { Location: "file:///etc/passwd" } });
    });
    await expect(
      webhookAsyncAdapter.submit(webhookCfg, { jobId: "j", capability: "text-to-image", prompt: "p" }, new AbortController().signal),
    ).rejects.toMatchObject({ code: "WEBHOOK_DOWNLOAD_FAILED" });
  });

  it("结果地址不是 http(s) 时直接拒绝", async () => {
    installFetch(() => Response.json({ status: "succeeded", resultUrl: "file:///etc/passwd" }));
    await expect(
      webhookAsyncAdapter.submit(webhookCfg, { jobId: "j", capability: "text-to-image", prompt: "p" }, new AbortController().signal),
    ).rejects.toMatchObject({ code: "INVALID_MEDIA_ENDPOINT" });
  });
});

describe("OpenAI 生图结果链接下载", () => {
  const cfg: DecryptedMediaProviderConfig = {
    id: "oai",
    name: "OpenAI",
    protocol: "openai-image",
    enabled: true,
    baseUrl: "https://api.x.com/v1",
    model: "gpt-image-1",
    capabilities: ["text-to-image"],
    apiKey: "sk-secret",
  };

  it("下载临时链接不附带 Key，并手动跟随重定向", async () => {
    const calls = installFetch((url) => {
      if (url === "https://api.x.com/v1/images/generations") {
        return Response.json({ data: [{ url: "https://api.x.com.evil.net/tmp.png" }] });
      }
      if (url === "https://api.x.com.evil.net/tmp.png") {
        return new Response(null, { status: 302, headers: { Location: "https://cdn.other.net/tmp.png" } });
      }
      return new Response(PNG, { headers: { "Content-Type": "image/png" } });
    });
    const receipt = await openaiImageAdapter.submit(cfg, { jobId: "j", capability: "text-to-image", prompt: "p" }, new AbortController().signal);
    expect(receipt.mode === "sync" && receipt.mimeType === "image/png").toBe(true);
    const downloads = calls.filter((c) => !c.url.endsWith("/images/generations"));
    expect(downloads.map((c) => c.url)).toEqual(["https://api.x.com.evil.net/tmp.png", "https://cdn.other.net/tmp.png"]);
    for (const call of downloads) {
      expect(authOf(call)).toBeUndefined();
      expect(call.init?.redirect).toBe("manual");
    }
  });

  it("重定向超过 3 次时失败", async () => {
    installFetch((url) => {
      if (url.endsWith("/images/generations")) return Response.json({ data: [{ url: "https://cdn.other.net/a" }] });
      return new Response(null, { status: 302, headers: { Location: "https://cdn.other.net/a" } });
    });
    await expect(
      openaiImageAdapter.submit(cfg, { jobId: "j", capability: "text-to-image", prompt: "p" }, new AbortController().signal),
    ).rejects.toMatchObject({ code: "MEDIA_DOWNLOAD_FAILED" });
  });
});

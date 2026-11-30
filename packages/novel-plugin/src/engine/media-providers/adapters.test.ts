// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { createHmac } from "node:crypto";

import {
  comfyuiAdapter,
  geminiImageAdapter,
  openaiImageAdapter,
  webhookAsyncAdapter,
  type DecryptedMediaProviderConfig,
} from "./index.js";

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

const servers: Server[] = [];

async function startMockServer(
  handler: (req: { method: string; url: string; headers: Record<string, string | string[] | undefined>; body: Buffer }) => Promise<{
    status?: number;
    headers?: Record<string, string>;
    body: string | Buffer;
  }>,
): Promise<string> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      void handler({
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body: Buffer.concat(chunks),
      }).then((out) => {
        res.writeHead(out.status ?? 200, out.headers ?? { "Content-Type": "application/json" });
        res.end(out.body);
      });
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("failed to bind");
  return `http://127.0.0.1:${addr.port}`;
}

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

describe("media-providers adapters (Slice 2A)", () => {
  it("supports OpenAI-compatible probe, submit (b64_json), and classifies 401 auth failure", async () => {
    const baseUrl = await startMockServer(async (req) => {
      if (req.url === "/v1/models") {
        return { body: JSON.stringify({ data: [{ id: "gpt-image-1" }] }) };
      }
      if (req.url === "/v1/images/generations") {
        if (req.headers.authorization !== "Bearer sk-ok") {
          return { status: 401, body: JSON.stringify({ error: "unauthorized" }) };
        }
        return {
          body: JSON.stringify({
            data: [{ b64_json: VALID_PNG.toString("base64"), revised_prompt: "refined prompt" }],
          }),
        };
      }
      return { status: 404, body: "not found" };
    });

    const cfg: DecryptedMediaProviderConfig = {
      id: "oai",
      name: "OpenAI Test",
      protocol: "openai-image",
      enabled: true,
      baseUrl: `${baseUrl}/v1`,
      model: "gpt-image-1",
      capabilities: ["text-to-image"],
      apiKey: "sk-ok",
    };
    const ac = new AbortController();
    const probe = await openaiImageAdapter.probe(cfg, ac.signal);
    expect(probe.ok).toBe(true);
    expect(probe.detail).toContain("gpt-image-1");

    const receipt = await openaiImageAdapter.submit(cfg, { jobId: "j1", capability: "text-to-image", prompt: "castle" }, ac.signal);
    expect(receipt.mode).toBe("sync");
    if (receipt.mode === "sync") {
      expect(Buffer.from(receipt.bytes)).toEqual(VALID_PNG);
      expect(receipt.revisedPrompt).toBe("refined prompt");
    }

    await expect(
      openaiImageAdapter.submit({ ...cfg, apiKey: "sk-bad" }, { jobId: "j2", capability: "text-to-image", prompt: "castle" }, ac.signal),
    ).rejects.toMatchObject({ code: "MEDIA_PROVIDER_AUTH_FAILED", retryable: false });
  });

  it("supports Gemini generateContent and Imagen predict protocols", async () => {
    const baseUrl = await startMockServer(async (req) => {
      if (req.url.endsWith(":generateContent")) {
        return {
          body: JSON.stringify({
            candidates: [{
              content: {
                parts: [{ inlineData: { mimeType: "image/png", data: VALID_PNG.toString("base64") } }],
              },
            }],
          }),
        };
      }
      if (req.url.endsWith(":predict")) {
        return {
          body: JSON.stringify({
            predictions: [{ bytesBase64Encoded: VALID_PNG.toString("base64"), mimeType: "image/png" }],
          }),
        };
      }
      return { body: JSON.stringify({ name: "models/gemini-2.5-flash-image" }) };
    });

    const baseCfg: DecryptedMediaProviderConfig = {
      id: "gem",
      name: "Gemini Test",
      protocol: "gemini-image",
      enabled: true,
      baseUrl: `${baseUrl}/v1beta`,
      model: "gemini-2.5-flash-image",
      capabilities: ["text-to-image"],
      apiKey: "gk-test",
      apiStyle: "generateContent",
    };
    const ac = new AbortController();
    expect((await geminiImageAdapter.probe(baseCfg, ac.signal)).ok).toBe(true);

    const r1 = await geminiImageAdapter.submit(baseCfg, { jobId: "j1", capability: "text-to-image", prompt: "forest" }, ac.signal);
    expect(r1.mode === "sync" && Buffer.from(r1.bytes).equals(VALID_PNG)).toBe(true);

    const r2 = await geminiImageAdapter.submit(
      { ...baseCfg, model: "imagen-3.0-generate-002", apiStyle: "imagen" },
      { jobId: "j2", capability: "text-to-image", prompt: "mountain" },
      ac.signal,
    );
    expect(r2.mode === "sync" && Buffer.from(r2.bytes).equals(VALID_PNG)).toBe(true);
  });

  it("supports ComfyUI placeholder replacement, async history poll, /view download, and /interrupt cancel", async () => {
    let pollCount = 0;
    let interrupted = false;
    let receivedPromptText = "";
    let receivedWidth = 0;
    const baseUrl = await startMockServer(async (req) => {
      if (req.url === "/system_stats") {
        return { body: JSON.stringify({ system: { comfyui_version: "0.3.1" }, devices: [{ name: "RTX 4090" }] }) };
      }
      if (req.url === "/prompt") {
        const parsed = JSON.parse(req.body.toString("utf8")) as { prompt: Record<string, { inputs: Record<string, unknown> }> };
        receivedPromptText = String(parsed.prompt["1"]?.inputs.text ?? "");
        receivedWidth = Number(parsed.prompt["2"]?.inputs.width ?? 0);
        return { body: JSON.stringify({ prompt_id: "comfy-p-123" }) };
      }
      if (req.url === "/history/comfy-p-123") {
        pollCount += 1;
        if (pollCount === 1) return { body: JSON.stringify({}) };
        return {
          body: JSON.stringify({
            "comfy-p-123": {
              status: { completed: true, status_str: "success" },
              outputs: { "9": { images: [{ filename: "out.png", subfolder: "", type: "output" }] } },
            },
          }),
        };
      }
      if (req.url.startsWith("/view?")) {
        return { headers: { "Content-Type": "image/png" }, body: VALID_PNG };
      }
      if (req.url === "/interrupt") {
        interrupted = true;
        return { body: JSON.stringify({ ok: true }) };
      }
      return { status: 404, body: "not found" };
    });

    const cfg: DecryptedMediaProviderConfig = {
      id: "comfy",
      name: "Local ComfyUI",
      protocol: "comfyui",
      enabled: true,
      baseUrl,
      model: "",
      capabilities: ["text-to-image", "image-to-video"],
      apiKey: "",
      comfyWorkflowTemplate: JSON.stringify({
        "1": { inputs: { text: "{{PROMPT}}" } },
        "2": { inputs: { width: "{{WIDTH}}", height: "{{HEIGHT}}", seed: "{{SEED}}" } },
      }),
    };
    const ac = new AbortController();
    expect((await comfyuiAdapter.probe(cfg, ac.signal)).ok).toBe(true);

    const submitted = await comfyuiAdapter.submit(
      cfg,
      { jobId: "jc1", capability: "text-to-image", prompt: "墨色古塔", size: "768x512", seed: 42 },
      ac.signal,
    );
    expect(submitted).toMatchObject({ mode: "async", externalJobId: "comfy-p-123" });
    expect(receivedPromptText).toBe("墨色古塔");
    expect(receivedWidth).toBe(768);

    const p1 = await comfyuiAdapter.poll!(cfg, "comfy-p-123", ac.signal);
    expect(p1.state).toBe("running");
    const p2 = await comfyuiAdapter.poll!(cfg, "comfy-p-123", ac.signal);
    expect(p2.state).toBe("succeeded");
    if (p2.state === "succeeded") {
      expect(Buffer.from(p2.bytes)).toEqual(VALID_PNG);
    }

    await comfyuiAdapter.cancel!(cfg, "comfy-p-123", ac.signal);
    expect(interrupted).toBe(true);
  });

  it("supports Webhook async submit with HMAC-SHA256 signature, poll progress, result download, and cancel", async () => {
    const secret = "wh-secret-xyz";
    let verifiedSig = false;
    let cancelled = false;
    let pollStep = 0;

    const baseUrl = await startMockServer(async (req) => {
      if (req.url === "/jobs" && req.method === "POST") {
        const expected = `sha256=${createHmac("sha256", secret).update(req.body.toString("utf8"), "utf8").digest("hex")}`;
        verifiedSig = req.headers["x-novelfork-signature"] === expected;
        return { body: JSON.stringify({ externalJobId: "ext-99", pollAfterMs: 500 }) };
      }
      if (req.url === "/jobs/ext-99" && req.method === "GET") {
        pollStep += 1;
        if (pollStep === 1) {
          return { body: JSON.stringify({ status: "running", progressPct: 55, stage: "渲染关键帧" }) };
        }
        return { body: JSON.stringify({ status: "succeeded", resultBase64: VALID_PNG.toString("base64"), mimeType: "image/png" }) };
      }
      if (req.url === "/jobs/ext-99/cancel" && req.method === "POST") {
        cancelled = true;
        return { body: JSON.stringify({ ok: true }) };
      }
      return { body: JSON.stringify({ ok: true }) };
    });

    const cfg: DecryptedMediaProviderConfig = {
      id: "wh",
      name: "Kling Webhook",
      protocol: "webhook-async",
      enabled: true,
      baseUrl: `${baseUrl}/jobs`,
      model: "kling-v2",
      capabilities: ["image-to-video", "text-to-image"],
      apiKey: "tok-1",
      webhookPollUrlTemplate: `${baseUrl}/jobs/{jobId}`,
      webhookCancelUrlTemplate: `${baseUrl}/jobs/{jobId}/cancel`,
      webhookSecret: secret,
    };
    const ac = new AbortController();
    const sub = await webhookAsyncAdapter.submit(cfg, { jobId: "jw1", capability: "text-to-image", prompt: "cloud sea" }, ac.signal);
    expect(verifiedSig).toBe(true);
    expect(sub).toMatchObject({ mode: "async", externalJobId: "ext-99" });

    const r1 = await webhookAsyncAdapter.poll!(cfg, "ext-99", ac.signal);
    expect(r1).toMatchObject({ state: "running", progressPct: 55, stage: "渲染关键帧" });
    const r2 = await webhookAsyncAdapter.poll!(cfg, "ext-99", ac.signal);
    expect(r2.state === "succeeded" && Buffer.from(r2.bytes).equals(VALID_PNG)).toBe(true);

    await webhookAsyncAdapter.cancel!(cfg, "ext-99", ac.signal);
    expect(cancelled).toBe(true);
  });
});

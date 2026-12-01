// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";

import type { MediaJobManager } from "../media-jobs/index.js";
import { createWorkflowRunnerExecutor } from "./runner-executor.js";
import type { WorkflowRunnerExecutionInput } from "./server-driver.js";

const servers: Server[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

function webhookInput(url: string): WorkflowRunnerExecutionInput {
  return {
    run: { id: "run-1", chapterNumber: 3, recipe: { nodes: [] } },
    step: { stepId: "hook", label: "外部通知", runnerKind: "webhook", commandOrTool: url, attempt: 1 },
    bookId: "book-1",
    bookRoot: "/tmp/book-1",
    candidatesByStep: {},
  } as unknown as WorkflowRunnerExecutionInput;
}

function createExecutor(overrides: Partial<Parameters<typeof createWorkflowRunnerExecutor>[0]> = {}) {
  return createWorkflowRunnerExecutor({
    storage: () => {
      throw new Error("webhook 执行器不应访问存储");
    },
    mediaJobManager: {} as MediaJobManager,
    allowPrivateOutbound: false,
    ...overrides,
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("webhook 执行器出站地址校验（SSRF）", () => {
  it.each([
    "http://127.0.0.1:8080/hook",
    "http://localhost/hook",
    "http://169.254.169.254/latest/meta-data",
    "http://10.1.2.3/hook",
    "http://172.16.0.9/hook",
    "http://192.168.1.1/hook",
    "http://0.0.0.0/hook",
    "http://[::1]/hook",
    "http://[fc00::1]/hook",
    "http://[fe80::1]/hook",
    "http://[::ffff:127.0.0.1]/hook",
    "file:///etc/passwd",
    "",
  ])("拒绝内网/非 http 地址 %s，且不发请求", async (url) => {
    const fetchImpl = vi.fn<typeof fetch>();
    const resolveHost = vi.fn(async () => ["93.184.216.34"]);
    const exec = createExecutor({ fetchImpl, resolveHost });
    await expect(exec(webhookInput(url))).rejects.toMatchObject({ code: "INVALID_WEBHOOK_RUNNER_URL" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("域名解析到内网地址时拒绝（防 DNS 指向内网）", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const resolveHost = vi.fn(async () => ["93.184.216.34", "10.0.0.5"]);
    const exec = createExecutor({ fetchImpl, resolveHost });
    await expect(exec(webhookInput("https://hooks.example.com/run"))).rejects.toMatchObject({
      code: "INVALID_WEBHOOK_RUNNER_URL",
      explanation: { suggestedAction: expect.stringContaining("NOVELFORK_ALLOW_PRIVATE_OUTBOUND") },
    });
    expect(resolveHost).toHaveBeenCalledWith("hooks.example.com");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("域名无法解析时按不可用处理", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const resolveHost = vi.fn(async () => {
      throw new Error("ENOTFOUND");
    });
    const exec = createExecutor({ fetchImpl, resolveHost });
    await expect(exec(webhookInput("https://nowhere.example.com/run"))).rejects.toMatchObject({ code: "INVALID_WEBHOOK_RUNNER_URL" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("公网地址正常调用，并以 redirect: manual 发出", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ summary: "已通知", outcome: "ok" }));
    const exec = createExecutor({ fetchImpl, resolveHost: async () => ["93.184.216.34"] });
    const result = await exec(webhookInput("https://hooks.example.com/run"));
    expect(result).toMatchObject({ mode: "sync", outcome: "ok", payload: { summary: "已通知" } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fetchImpl.mock.calls[0]!;
    expect(calledUrl).toBe("https://hooks.example.com/run");
    expect(init?.redirect).toBe("manual");
    expect(init?.method).toBe("POST");
  });

  it("3xx 重定向一律按失败处理，不跟随", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      new Response(null, { status: 302, headers: { Location: "http://169.254.169.254/latest/meta-data" } }),
    );
    const exec = createExecutor({ fetchImpl, resolveHost: async () => ["93.184.216.34"] });
    await expect(exec(webhookInput("https://hooks.example.com/run"))).rejects.toMatchObject({ code: "WEBHOOK_RUNNER_REDIRECT" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("逃生口开启时允许本机 Webhook 服务", async () => {
    let received = "";
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        received = Buffer.concat(chunks).toString("utf8");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ summary: "本机已收到" }));
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("bind failed");

    const exec = createExecutor({ allowPrivateOutbound: true });
    const result = await exec(webhookInput(`http://127.0.0.1:${addr.port}/hook`));
    expect(result).toMatchObject({ mode: "sync", payload: { summary: "本机已收到" } });
    expect(JSON.parse(received)).toMatchObject({ runId: "run-1", bookId: "book-1", stepId: "hook" });
  });

  it("逃生口开启时仍拒绝非 http 协议", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const exec = createExecutor({ allowPrivateOutbound: true, fetchImpl });
    await expect(exec(webhookInput("file:///etc/passwd"))).rejects.toMatchObject({ code: "INVALID_WEBHOOK_RUNNER_URL" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

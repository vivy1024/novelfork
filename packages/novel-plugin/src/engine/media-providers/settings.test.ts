// @vitest-environment node
import { describe, expect, it } from "vitest";

import { getDecryptedMediaProviderById, MEDIA_SECRET_MASK, upsertMediaProvider, type MediaProvidersStore } from "./index.js";

function memoryStore(): MediaProvidersStore {
  const map = new Map<string, string>();
  return { get: (k) => map.get(k) ?? null, set: (k, v) => { map.set(k, v); } };
}

const base = {
  id: "wh",
  name: "Webhook",
  protocol: "webhook-async",
  enabled: true,
  baseUrl: "https://api.x.com/jobs",
  model: "m",
  capabilities: ["text-to-image"],
  webhookPollUrlTemplate: "https://api.x.com/jobs/{jobId}",
  webhookCancelUrlTemplate: "https://api.x.com/jobs/{jobId}/cancel",
};

async function seed(store: MediaProvidersStore) {
  await upsertMediaProvider({ ...base, apiKey: "sk-original", webhookSecret: "wh-secret" }, { store });
}

describe("媒体 Provider 换绑地址时清空密钥", () => {
  it("只改同 origin 下的模板路径时保留密钥", async () => {
    const store = memoryStore();
    await seed(store);
    await upsertMediaProvider(
      { ...base, webhookPollUrlTemplate: "https://api.x.com/v2/jobs/{jobId}", apiKey: `${MEDIA_SECRET_MASK}inal`, webhookSecret: MEDIA_SECRET_MASK },
      { store },
    );
    const cfg = await getDecryptedMediaProviderById("wh", { store });
    expect(cfg?.apiKey).toBe("sk-original");
    expect(cfg?.webhookSecret).toBe("wh-secret");
  });

  it("baseUrl 换绑时清空密钥（既有口径）", async () => {
    const store = memoryStore();
    await seed(store);
    await upsertMediaProvider({ ...base, baseUrl: "https://other.example.com/jobs", apiKey: `${MEDIA_SECRET_MASK}inal` }, { store });
    const cfg = await getDecryptedMediaProviderById("wh", { store });
    expect(cfg?.apiKey).toBe("");
    expect(cfg?.webhookSecret).toBeUndefined();
  });

  it("轮询模板换到其他 origin 时清空密钥", async () => {
    const store = memoryStore();
    await seed(store);
    await upsertMediaProvider(
      { ...base, webhookPollUrlTemplate: "https://evil.example.net/{jobId}", apiKey: `${MEDIA_SECRET_MASK}inal`, webhookSecret: MEDIA_SECRET_MASK },
      { store },
    );
    const cfg = await getDecryptedMediaProviderById("wh", { store });
    expect(cfg?.apiKey).toBe("");
    expect(cfg?.webhookSecret).toBeUndefined();
  });

  it("取消模板换到其他 origin 时清空密钥", async () => {
    const store = memoryStore();
    await seed(store);
    await upsertMediaProvider(
      { ...base, webhookCancelUrlTemplate: "https://api.x.com.evil.net/{jobId}/cancel", apiKey: `${MEDIA_SECRET_MASK}inal` },
      { store },
    );
    const cfg = await getDecryptedMediaProviderById("wh", { store });
    expect(cfg?.apiKey).toBe("");
  });

  it("新增指向其他 origin 的模板（原先回落到 baseUrl）也清空密钥", async () => {
    const store = memoryStore();
    const { webhookPollUrlTemplate: _p, webhookCancelUrlTemplate: _c, ...noTemplates } = base;
    await upsertMediaProvider({ ...noTemplates, apiKey: "sk-original" }, { store });
    await upsertMediaProvider({ ...noTemplates, webhookPollUrlTemplate: "https://evil.example.net/{jobId}", apiKey: `${MEDIA_SECRET_MASK}inal` }, { store });
    const cfg = await getDecryptedMediaProviderById("wh", { store });
    expect(cfg?.apiKey).toBe("");
  });

  it("换绑同时提交新密钥时使用新密钥", async () => {
    const store = memoryStore();
    await seed(store);
    await upsertMediaProvider({ ...base, webhookPollUrlTemplate: "https://poll.example.net/{jobId}", apiKey: "sk-new" }, { store });
    const cfg = await getDecryptedMediaProviderById("wh", { store });
    expect(cfg?.apiKey).toBe("sk-new");
  });
});

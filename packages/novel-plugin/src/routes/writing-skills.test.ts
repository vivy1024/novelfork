import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";

import { authorWritingSkillsDir } from "../engine/writing-skills/loader.js";
import { createWritingSkillsRouter } from "./writing-skills.js";

const tempHomes: string[] = [];

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "novelfork-writing-skills-route-"));
  tempHomes.push(home);
  const app = new Hono().route("/", createWritingSkillsRouter({ home }));
  return { home, app };
}

afterEach(async () => {
  await Promise.all(tempHomes.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const skillContent = (name: string): string => `---
name: ${name}
description: 路由回归测试
kind: workflow
mode: manual
---

# ${name}

正文。
`;

const enc = (segment: string): string => encodeURIComponent(segment);

describe("writing-skills 路由：单段与嵌套 slug", () => {
  it("单段 slug 的 CRUD 与 fork 照常工作", async () => {
    const { app } = await fixture();

    const created = await app.request("/api/writing-skills/nf-golden-opening", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: skillContent("作者版黄金三章") }),
    });
    expect(created.status).toBe(200);

    const detail = await app.request("/api/writing-skills/nf-golden-opening");
    expect(detail.status).toBe(200);
    const body = await detail.json() as { skill: { slug: string; name: string; editable: boolean; content?: string } };
    expect(body.skill).toMatchObject({ slug: "nf-golden-opening", name: "作者版黄金三章", editable: true });
    expect(body.skill.content).toContain("作者版黄金三章");

    const forked = await app.request("/api/writing-skills/nf-lore/fork", { method: "POST" });
    expect(forked.status).toBe(200);
    const forkBody = await forked.json() as { path?: string };
    expect(forkBody.path).toContain("nf-lore");

    const removed = await app.request("/api/writing-skills/nf-golden-opening", { method: "DELETE" });
    expect(removed.status).toBe(200);
  });

  it("嵌套 slug（玄幻/打斗）支持 GET/PUT/DELETE 与 fork", async () => {
    const { home, app } = await fixture();
    const nestedPath = `/api/writing-skills/${enc("玄幻")}/${enc("打斗")}`;

    // 先在作者目录放一个嵌套技能。
    const nestedDir = join(authorWritingSkillsDir(home), "玄幻", "打斗");
    await mkdir(nestedDir, { recursive: true });
    await writeFile(join(nestedDir, "SKILL.md"), skillContent("玄幻打斗节奏"), "utf8");

    const detail = await app.request(nestedPath);
    expect(detail.status).toBe(200);
    const body = await detail.json() as { skill: { slug: string; name: string } };
    expect(body.skill).toMatchObject({ slug: "玄幻/打斗", name: "玄幻打斗节奏" });

    const updated = await app.request(nestedPath, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: skillContent("玄幻打斗节奏（已更新）") }),
    });
    expect(updated.status).toBe(200);
    const afterUpdate = await app.request(nestedPath);
    const afterBody = await afterUpdate.json() as { skill: { name: string } };
    expect(afterBody.skill.name).toBe("玄幻打斗节奏（已更新）");

    const forked = await app.request(`${nestedPath}/fork`, { method: "POST" });
    expect(forked.status).toBe(200);
    const forkBody = await forked.json() as { path?: string };
    expect(forkBody.path ?? "").toContain("打斗");

    const removed = await app.request(nestedPath, { method: "DELETE" });
    expect(removed.status).toBe(200);
    const afterDelete = await app.request(nestedPath);
    expect(afterDelete.status).toBe(404);
  });

  it("URL 编码的越界 slug（%2F 还原后的 ../）被 400 硬拒，不落盘", async () => {
    const { app } = await fixture();
    // %2F 会被 Hono 解码成 /，组合出 ../ 越界路径，必须被 isSafeWritingSkillSlug 拦住。
    for (const method of ["GET", "PUT", "DELETE"] as const) {
      const response = await app.request("/api/writing-skills/..%2F..%2Fevil", {
        method,
        headers: { "content-type": "application/json" },
        ...(method === "PUT" ? { body: JSON.stringify({ content: skillContent("邪恶") }) } : {}),
      });
      expect(response.status, method).toBe(400);
      const body = await response.json() as { error?: string };
      expect(body.error).toContain("不合法");
    }
    // fork 同样校验。
    const forked = await app.request("/api/writing-skills/..%2Fevil/fork", { method: "POST" });
    expect(forked.status).toBe(400);
  });

  it("POST /api/writing-skills/import 仍命中导入路由而不是被吞进嵌套 slug", async () => {
    const { app } = await fixture();
    const response = await app.request("/api/writing-skills/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: "imported-skill", content: skillContent("导入技能") }),
    });
    expect(response.status).toBe(201);
  });
});

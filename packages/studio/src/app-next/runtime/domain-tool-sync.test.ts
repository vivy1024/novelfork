import { describe, expect, it } from "vitest";

import { normalizeNovelToolName, resolveCompletedDomainToolSync } from "./domain-tool-sync";

describe("normalizeNovelToolName", () => {
  it("线上下划线名与规范点号名解析到同一规范名", () => {
    expect(normalizeNovelToolName("jingwei_write")).toBe("jingwei.write");
    expect(normalizeNovelToolName("jingwei.write")).toBe("jingwei.write");
    expect(normalizeNovelToolName("chapter_discard_range")).toBe("chapter.discard_range");
    expect(normalizeNovelToolName("memory_events")).toBe("memory.events");
    expect(normalizeNovelToolName("hooks_manage")).toBe("hooks.manage");
    expect(normalizeNovelToolName("style_manage")).toBe("style.manage");
    expect(normalizeNovelToolName("mechanism_distill")).toBe("mechanism.distill");
    expect(normalizeNovelToolName("writing_method")).toBe("writing.method");
  });

  it("非字符串与空串返回 null，未知工具原样返回", () => {
    expect(normalizeNovelToolName(undefined)).toBeNull();
    expect(normalizeNovelToolName(null)).toBeNull();
    expect(normalizeNovelToolName("  ")).toBeNull();
    expect(normalizeNovelToolName("read")).toBe("read");
    expect(normalizeNovelToolName("Bash")).toBe("Bash");
  });
});

describe("resolveCompletedDomainToolSync", () => {
  it("jingwei.write 波及经纬/世界地图/大纲/伏笔域", () => {
    const event = resolveCompletedDomainToolSync("jingwei_write", "tool-1");
    expect(event).not.toBeNull();
    expect(event!.canonicalToolName).toBe("jingwei.write");
    expect(event!.scopes).toEqual(["jingwei", "world-map", "outline", "hooks"]);
    expect(event!.reloadWorkspace).toBe(false);
  });

  it("memory.events 的配置动作派发 memory/hooks/jingwei", () => {
    const event = resolveCompletedDomainToolSync("memory.events", "tool-2");
    expect(event).not.toBeNull();
    expect(event!.scopes).toEqual(["memory", "hooks", "jingwei"]);
  });

  it("mechanism.distill 派发 mechanism/dissect/prep，机制面板能收到", () => {
    const event = resolveCompletedDomainToolSync("mechanism_distill", "tool-3");
    expect(event).not.toBeNull();
    expect(event!.scopes).toContain("mechanism");
    expect(event!.scopes).toContain("dissect");
  });

  it("style.manage 派发 style/prep，文风预设与筹备台能收到", () => {
    const event = resolveCompletedDomainToolSync("style_manage", "tool-4");
    expect(event).not.toBeNull();
    expect(event!.scopes).toContain("style");
    expect(event!.scopes).toContain("prep");
  });

  it("chapter.commit / discard_range 要求重拉工作区资源", () => {
    for (const toolName of ["chapter.commit", "chapter_discard_range"]) {
      const event = resolveCompletedDomainToolSync(toolName, "tool-5");
      expect(event).not.toBeNull();
      expect(event!.reloadWorkspace).toBe(true);
    }
  });

  it("只读查询类工具与缺 toolUseId 不派发", () => {
    expect(resolveCompletedDomainToolSync("read", "tool-6")).toBeNull();
    expect(resolveCompletedDomainToolSync("jingwei.read", "tool-7")).toBeNull();
    expect(resolveCompletedDomainToolSync("memory.read", "tool-8")).toBeNull();
    expect(resolveCompletedDomainToolSync("jingwei_write", "")).toBeNull();
    expect(resolveCompletedDomainToolSync("jingwei_write", undefined)).toBeNull();
  });
});

describe("映射表与计划的一致性（T2.2）", () => {
  it("jingwei.write 同时派发 jingwei 与 world-map", () => {
    const event = resolveCompletedDomainToolSync("jingwei_write", "t-1");
    expect(event!.scopes).toContain("jingwei");
    expect(event!.scopes).toContain("world-map");
  });

  it("outline.volume 派发 outline", () => {
    expect(resolveCompletedDomainToolSync("outline_volume", "t-2")!.scopes).toContain("outline");
  });

  it("hooks.manage 派发 hooks 与 jingwei", () => {
    const scopes = resolveCompletedDomainToolSync("hooks_manage", "t-3")!.scopes;
    expect(scopes).toContain("hooks");
    expect(scopes).toContain("jingwei");
  });

  it("chapter.commit / discard_range 派发 chapter、memory、outline 并重拉工作区", () => {
    for (const toolName of ["chapter_commit", "chapter_discard_range"]) {
      const event = resolveCompletedDomainToolSync(toolName, "t-4");
      for (const scope of ["chapter", "memory", "outline"]) expect(event!.scopes).toContain(scope);
      expect(event!.reloadWorkspace).toBe(true);
    }
  });

  it("memory.settle 派发 memory、hooks、world-map", () => {
    const scopes = resolveCompletedDomainToolSync("memory_settle", "t-5")!.scopes;
    for (const scope of ["memory", "hooks", "world-map"]) expect(scopes).toContain(scope);
  });

  it("character.inspect 派发 jingwei 与 memory", () => {
    const scopes = resolveCompletedDomainToolSync("character_inspect", "t-6")!.scopes;
    expect(scopes).toContain("jingwei");
    expect(scopes).toContain("memory");
  });

  it("style/manage、mechanism、skills、writing.method 都派发 style 或 settings", () => {
    expect(resolveCompletedDomainToolSync("style_manage", "t-7")!.scopes).toContain("style");
    expect(resolveCompletedDomainToolSync("mechanism_distill", "t-8")!.scopes).toContain("mechanism");
    expect(resolveCompletedDomainToolSync("skills_manage", "t-9")!.scopes).toContain("settings");
    expect(resolveCompletedDomainToolSync("writing_method", "t-10")!.scopes).toContain("settings");
  });

  it("book.import 与 media.manage 派发 dissect/media、world-map 等", () => {
    const importScopes = resolveCompletedDomainToolSync("book_import", "t-11")!.scopes;
    for (const scope of ["dissect", "jingwei", "outline", "world-map"]) expect(importScopes).toContain(scope);
    const mediaScopes = resolveCompletedDomainToolSync("media_manage", "t-12")!.scopes;
    for (const scope of ["media", "world-map", "jingwei"]) expect(mediaScopes).toContain(scope);
  });

  it("workflow.manage / workflow.step 派发 workflow", () => {
    expect(resolveCompletedDomainToolSync("workflow_manage", "t-13")!.scopes).toContain("workflow");
    expect(resolveCompletedDomainToolSync("workflow_step", "t-14")!.scopes).toContain("workflow");
  });
});

describe("memory.events 按 action 细分派发", () => {
  it("事实写操作（approve/undo_fact/reject_suggestion 等）派发 memory/hooks/jingwei", () => {
    for (const action of ["create", "approve", "reject", "bulk_approve", "undo_fact", "reject_suggestion"]) {
      const event = resolveCompletedDomainToolSync("memory_events", "t-20", { input: { action } });
      expect(event, action).not.toBeNull();
      expect(event!.scopes).toEqual(["memory", "hooks", "jingwei"]);
      expect(event!.action).toBe(action);
    }
  });

  it("config_update / config_rollback 派发 memory（注入配置影响召回预算）", () => {
    for (const action of ["config_update", "config_rollback"]) {
      const event = resolveCompletedDomainToolSync("memory_events", "t-21", { input: { action } });
      expect(event, action).not.toBeNull();
      expect(event!.scopes).toEqual(["memory"]);
    }
  });

  it("list / config_read / config_history 只读动作不派发", () => {
    for (const action of ["list", "config_read", "config_history"]) {
      expect(resolveCompletedDomainToolSync("memory_events", "t-22", { input: { action } }), action).toBeNull();
    }
  });

  it("帧里拿不到 action 时保守派发写操作域（宁多刷不漏刷）", () => {
    const event = resolveCompletedDomainToolSync("memory_events", "t-23");
    expect(event).not.toBeNull();
    expect(event!.scopes).toEqual(["memory", "hooks", "jingwei"]);
    expect(event!.action).toBeUndefined();
  });
});

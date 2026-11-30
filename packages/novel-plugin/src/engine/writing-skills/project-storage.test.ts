import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { loadWritingSkills } from "./loader.js";
import {
  extractGeneralSkillReferences,
  legacyProjectWritingSkillsDir,
  loadProjectWritingSkills,
  projectWritingSkillFile,
  projectWritingSkillsDir,
  readProjectWritingSkillSelection,
  removeProjectWritingSkill,
  syncProjectWritingSkills,
  writeProjectWritingSkillRaw,
} from "./project-storage.js";

const skillContent = (id: string, name = "测试技能"): string => `---
id: ${id}
name: ${name}
description: 用于项目物化回归测试
kind: workflow
mode: manual
---

# ${name}

项目级正文。
`;

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

describe("project writing skill storage", () => {
  it("启用时递归复制 SKILL.md 与附件，取消时删除项目副本", async () => {
    const root = await mkdtemp(join(tmpdir(), "novelfork-project-skills-"));
    const home = join(root, "home");
    const bookRoot = join(root, "book");
    const sourceDir = join(home, ".novelfork", "skills", "project-recursive");
    try {
      await mkdir(join(sourceDir, "references", "templates"), { recursive: true });
      await writeFile(join(sourceDir, "SKILL.md"), skillContent("project-recursive"), "utf8");
      await writeFile(join(sourceDir, "references", "templates", "chapter.md"), "模板附件\n", "utf8");

      const skill = (await loadWritingSkills(home)).find((candidate) => candidate.slug === "project-recursive");
      expect(skill).toMatchObject({ id: "project-recursive", source: "user" });
      if (!skill) throw new Error("test skill was not loaded");

      const enabled = await syncProjectWritingSkills(bookRoot, [skill], { addSkillIds: [skill.id] }, { home });
      expect(enabled.createdSlugs).toEqual(["project-recursive"]);
      expect(await readFile(join(bookRoot, ".novelfork", "skills", "project-recursive", "references", "templates", "chapter.md"), "utf8"))
        .toBe("模板附件\n");

      const disabled = await syncProjectWritingSkills(bookRoot, [skill], { removeSkillIds: [skill.id] }, { home });
      expect(disabled.removedSlugs).toEqual(["project-recursive"]);
      expect(await exists(projectWritingSkillFile(bookRoot, skill.slug)!)).toBe(false);
      // 取消项目启用不能删除作者级覆盖；重新启用仍可恢复作者版本。
      expect(await exists(join(sourceDir, "SKILL.md"))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("项目独有技能可原地更新与删除且保留附件", async () => {
    const root = await mkdtemp(join(tmpdir(), "novelfork-project-only-skill-"));
    const bookRoot = join(root, "book");
    const slug = "project-only";
    const skillDir = join(projectWritingSkillsDir(bookRoot), slug);
    try {
      await mkdir(join(skillDir, "references"), { recursive: true });
      await writeFile(join(skillDir, "SKILL.md"), skillContent(slug, "项目独有技能"), "utf8");
      await writeFile(join(skillDir, "references", "note.md"), "附件\n", "utf8");

      const updatedContent = skillContent(slug, "项目独有技能（已更新）").replace("项目级正文。", "只影响当前作品。");
      const updated = await writeProjectWritingSkillRaw(bookRoot, slug, updatedContent);
      expect(updated).toMatchObject({ slug, source: "project", name: "项目独有技能（已更新）" });
      expect(await readFile(join(skillDir, "SKILL.md"), "utf8")).toBe(updatedContent);
      expect(await readFile(join(skillDir, "references", "note.md"), "utf8")).toBe("附件\n");

      expect(await removeProjectWritingSkill(bookRoot, slug)).toBe(true);
      expect(await exists(skillDir)).toBe(false);
      expect(await removeProjectWritingSkill(bookRoot, slug)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("物化题材包装层技能时自动带全「通用-X」依赖技能", async () => {
    const root = await mkdtemp(join(tmpdir(), "novelfork-project-skills-dep-"));
    const home = join(root, "home");
    const bookRoot = join(root, "book");
    try {
      await mkdir(join(home, ".novelfork", "skills", "topic-layer"), { recursive: true });
      await writeFile(
        join(home, ".novelfork", "skills", "topic-layer", "SKILL.md"),
        `---
id: topic-layer
name: AI科幻-去AI味重写
description: 题材包装层，路由到通用层
kind: revision
mode: manual
---

# AI科幻-去AI味重写

对应通用 Skill：\`通用-去AI味重写\`。必须优先强制加载。
`,
        "utf8",
      );
      await mkdir(join(home, ".novelfork", "skills", "general-layer"), { recursive: true });
      await writeFile(
        join(home, ".novelfork", "skills", "general-layer", "SKILL.md"),
        `---
id: general-layer
name: 通用-去AI味重写
description: 通用去AI味方法论
kind: revision
mode: manual
---

# 通用-去AI味重写

四维病灶诊断。
`,
        "utf8",
      );
      await writeFile(join(home, ".novelfork", "skills", "general-layer", "checklist.md"), "执行清单\n", "utf8");

      const skills = await loadWritingSkills(home);
      const topic = skills.find((skill) => skill.slug === "topic-layer");
      const general = skills.find((skill) => skill.slug === "general-layer");
      expect(topic).toBeDefined();
      expect(general).toBeDefined();
      if (!topic || !general) throw new Error("test skills not loaded");

      const enabled = await syncProjectWritingSkills(bookRoot, [topic, general], { addSkillIds: [topic.id] }, { home });
      expect(enabled.createdSlugs).toEqual(["topic-layer"]);
      // 依赖的通用技能也被自动物化（连同附件）。
      expect(await exists(join(projectWritingSkillsDir(bookRoot), "general-layer", "SKILL.md"))).toBe(true);
      expect(await readFile(join(projectWritingSkillsDir(bookRoot), "general-layer", "checklist.md"), "utf8")).toBe("执行清单\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("把旧误写的 .narrafork/skills 迁移到 canonical .novelfork/skills 并清理旧目录", async () => {
    const root = await mkdtemp(join(tmpdir(), "novelfork-project-skills-legacy-"));
    const bookRoot = join(root, "book");
    const skill = {
      id: "legacy-project-skill",
      slug: "legacy-project-skill",
      name: "旧路径技能",
      description: "旧路径迁移测试",
      kind: "workflow" as const,
      body: "正文。",
      source: "builtin" as const,
      mode: "manual" as const,
    };
    try {
      const legacyDir = join(legacyProjectWritingSkillsDir(bookRoot), skill.slug);
      await mkdir(legacyDir, { recursive: true });
      await writeFile(join(legacyDir, "SKILL.md"), skillContent(skill.id, skill.name), "utf8");

      const before = await readProjectWritingSkillSelection(bookRoot, [skill]);
      expect(before.legacyWritingSkillSlugs).toEqual([skill.slug]);
      const result = await syncProjectWritingSkills(bookRoot, [skill], { addSkillIds: [skill.id] });
      expect(result.migratedSlugs).toEqual([skill.slug]);
      expect(await exists(projectWritingSkillFile(bookRoot, skill.slug)!)).toBe(true);
      expect(await exists(join(legacyDir, "SKILL.md"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("已移出内置的第三方技能：书内副本保留可用，来源补回，旧路径照常迁移，不被静默删除", async () => {
    const root = await mkdtemp(join(tmpdir(), "novelfork-retired-skills-"));
    const home = join(root, "home");
    const bookRoot = join(root, "book");
    try {
      // 开发态物化的副本：带 _source.json。
      const withSource = join(projectWritingSkillsDir(bookRoot), "nf-worldwonderer--story-review");
      await mkdir(withSource, { recursive: true });
      await writeFile(join(withSource, "SKILL.md"), skillContent("nf-worldwonderer--story-review", "长篇审阅"), "utf8");
      await writeFile(join(withSource, "_source.json"), JSON.stringify({
        repo: "https://github.com/worldwonderer/oh-story-claudecode",
        license: "MIT",
      }), "utf8");
      // 编译态物化的副本：没有 _source.json，只能按历史来源登记表认出。
      const withoutSource = join(projectWritingSkillsDir(bookRoot), "nf-lornshrimp--通用-去ai味重写");
      await mkdir(join(withoutSource, "references"), { recursive: true });
      await writeFile(join(withoutSource, "SKILL.md"), skillContent("nf-lornshrimp--通用-去ai味重写", "通用-去AI味重写"), "utf8");
      await writeFile(join(withoutSource, "references", "patterns.md"), "附件\n", "utf8");
      // 更早的物化路径 `.narrafork/skills`。
      const legacy = join(legacyProjectWritingSkillsDir(bookRoot), "nf-goink--emotional-arc");
      await mkdir(legacy, { recursive: true });
      await writeFile(join(legacy, "SKILL.md"), skillContent("nf-goink--emotional-arc", "情感弧"), "utf8");

      const catalog = await loadWritingSkills(home);
      expect(catalog.some((skill) => skill.slug.includes("--"))).toBe(false);

      const loaded = await loadProjectWritingSkills(bookRoot, catalog);
      const bySlug = new Map(loaded.skills.map((skill) => [skill.slug, skill]));
      expect(loaded.migratedSlugs).toEqual(["nf-goink--emotional-arc"]);
      expect(bySlug.get("nf-worldwonderer--story-review")).toMatchObject({
        source: "project",
        name: "长篇审阅",
        provenance: { repo: "https://github.com/worldwonderer/oh-story-claudecode", license: "MIT" },
      });
      expect(bySlug.get("nf-lornshrimp--通用-去ai味重写")).toMatchObject({
        source: "project",
        body: expect.stringContaining("项目级正文"),
        provenance: { repo: "https://github.com/lornshrimp/Lorn.NovelWriteSkills", license: "UNSPECIFIED" },
      });
      expect(bySlug.get("nf-goink--emotional-arc")).toMatchObject({
        provenance: { repo: "https://github.com/sigpanic/goink-skills", license: "CC-BY-SA-4.0" },
      });

      // 启用 / 移除其它技能时，这些副本与附件原样保留。
      const added = await syncProjectWritingSkills(bookRoot, catalog, { addSkillIds: ["nf-lore"] }, { home });
      expect(added.createdSlugs).toEqual(["nf-lore"]);
      const removed = await syncProjectWritingSkills(bookRoot, catalog, { removeSkillIds: ["nf-lore"] }, { home });
      expect(removed.projectSkillSlugs.sort()).toEqual([
        "nf-goink--emotional-arc",
        "nf-lornshrimp--通用-去ai味重写",
        "nf-worldwonderer--story-review",
      ]);
      expect(await readFile(join(withoutSource, "references", "patterns.md"), "utf8")).toBe("附件\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("extractGeneralSkillReferences 提取正文中的「通用-X」引用", () => {
    const names = extractGeneralSkillReferences(
      "对应通用 Skill：`通用-去AI味重写`、`通用-创建小说正文`。必须优先强制加载 `通用-去AI味重写`。",
    );
    expect(names).toEqual(["通用-去AI味重写", "通用-创建小说正文"]);
    expect(extractGeneralSkillReferences("没有引用")).toEqual([]);
  });

  it("递归发现嵌套子目录、跟随根内软链、跳过根外软链、识别 SKILL.md.disabled 并暴露解析失败诊断", async () => {
    const root = await mkdtemp(join(tmpdir(), "novelfork-project-skills-discover-"));
    const bookRoot = join(root, "book");
    const skillsRoot = projectWritingSkillsDir(bookRoot);
    const externalDir = join(root, "external-linked-skill");
    try {
      // 1. 嵌套子目录分组 + 附件子目录（不应把 references 当子技能）
      const nestedDir = join(skillsRoot, "玄幻", "打斗节奏");
      await mkdir(join(nestedDir, "references", "extra"), { recursive: true });
      await writeFile(join(nestedDir, "SKILL.md"), skillContent("xuanhuan-combat", "玄幻打斗节奏"), "utf8");
      await writeFile(join(nestedDir, "references", "extra", "SKILL.md"), skillContent("should-not-recurse", "附件不应递归"), "utf8");

      // 2. 指向扫描根之外的符号链接（Windows 用 junction 避免管理员权限要求）：防御要求整支跳过。
      await mkdir(externalDir, { recursive: true });
      await writeFile(join(externalDir, "SKILL.md"), skillContent("linked-skill", "软链外部技能"), "utf8");
      await symlink(externalDir, join(skillsRoot, "linked-skill"), process.platform === "win32" ? "junction" : "dir");

      // 2b. 指向根内目录的链接没有越界，照常生效。
      const innerDir = join(skillsRoot, "inner-real-skill");
      await mkdir(innerDir, { recursive: true });
      await writeFile(join(innerDir, "SKILL.md"), skillContent("inner-real-skill", "根内软链目标"), "utf8");
      await symlink(innerDir, join(skillsRoot, "inner-linked"), process.platform === "win32" ? "junction" : "dir");

      // 3. SKILL.md.disabled 禁用态
      const disabledDir = join(skillsRoot, "paused-skill");
      await mkdir(disabledDir, { recursive: true });
      await writeFile(join(disabledDir, "SKILL.md.disabled"), skillContent("paused-skill", "已禁用技能"), "utf8");

      // 4. 格式损坏的 SKILL.md
      const brokenDir = join(skillsRoot, "broken-skill");
      await mkdir(brokenDir, { recursive: true });
      await writeFile(join(brokenDir, "SKILL.md"), "---\nname: 缺描述技能\n---\n\n正文。\n", "utf8");

      const loaded = await loadProjectWritingSkills(bookRoot, []);
      expect(loaded.projectSkillSlugs.sort()).toEqual(["inner-linked", "玄幻/打斗节奏"]);
      expect(loaded.skills.map((skill) => skill.name).sort()).toEqual(["根内软链目标", "玄幻打斗节奏"]);
      expect(loaded.diagnostics.disabledSlugs).toEqual(["paused-skill"]);
      expect(loaded.diagnostics.invalidSkills).toEqual([
        expect.objectContaining({
          slug: "broken-skill",
          relativePath: ".novelfork/skills/broken-skill/SKILL.md",
          reason: expect.stringContaining("description"),
        }),
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("物化复制跳过源目录里的符号链接，不把宿主机外部目录复制进书籍", async () => {
    const root = await mkdtemp(join(tmpdir(), "novelfork-project-skills-copy-defense-"));
    const home = join(root, "home");
    const bookRoot = join(root, "book");
    const sourceDir = join(home, ".novelfork", "skills", "copy-defense");
    const hostSecretDir = join(root, "host-secret");
    try {
      await mkdir(join(sourceDir, "references"), { recursive: true });
      await writeFile(join(sourceDir, "SKILL.md"), skillContent("copy-defense"), "utf8");
      await writeFile(join(sourceDir, "references", "note.md"), "真实附件\n", "utf8");
      // 源技能目录里混进一个指向宿主机外部目录的链接：复制时必须跳过，不能把外面内容物化进书。
      await mkdir(hostSecretDir, { recursive: true });
      await writeFile(join(hostSecretDir, "secret.md"), "宿主机私密内容\n", "utf8");
      await symlink(hostSecretDir, join(sourceDir, "references", "linked-out"), process.platform === "win32" ? "junction" : "dir");

      const skill = (await loadWritingSkills(home)).find((candidate) => candidate.slug === "copy-defense");
      if (!skill) throw new Error("test skill was not loaded");
      const enabled = await syncProjectWritingSkills(bookRoot, [skill], { addSkillIds: [skill.id] }, { home });
      expect(enabled.createdSlugs).toEqual(["copy-defense"]);

      const materialized = join(projectWritingSkillsDir(bookRoot), "copy-defense");
      expect(await readFile(join(materialized, "references", "note.md"), "utf8")).toBe("真实附件\n");
      expect(await exists(join(materialized, "references", "linked-out"))).toBe(false);
      // 宿主机的真实内容仍在原地，没被移动或复制。
      expect(await readFile(join(hostSecretDir, "secret.md"), "utf8")).toBe("宿主机私密内容\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("删除技能目录遇到符号链接时只解除链接本身，不递归删除链接指向的外部目录", async () => {
    const root = await mkdtemp(join(tmpdir(), "novelfork-project-skills-rm-defense-"));
    const bookRoot = join(root, "book");
    const hostDir = join(root, "host-important");
    try {
      // 宿主机重要目录被软链进了项目技能目录（历史遗留或人为放置）。
      await mkdir(hostDir, { recursive: true });
      await writeFile(join(hostDir, "keep.md"), "绝不能被删\n", "utf8");
      await mkdir(projectWritingSkillsDir(bookRoot), { recursive: true });
      const linkPath = join(projectWritingSkillsDir(bookRoot), "linked-evil");
      await symlink(hostDir, linkPath, process.platform === "win32" ? "junction" : "dir");

      const skill = {
        id: "linked-evil", slug: "linked-evil", name: "链接技能", description: "删除防御测试",
        kind: "workflow" as const, body: "正文。", source: "builtin" as const, mode: "manual" as const,
      };
      // 该 slug 在 canonical 里没有 SKILL.md，removeSkillIds 走不到；直接用 delete 入口等价路径——
      // 先在链接目标里放 SKILL.md 让清理路径生效。
      await writeFile(join(hostDir, "SKILL.md"), skillContent("linked-evil", "链接技能"), "utf8");
      await syncProjectWritingSkills(bookRoot, [skill], { removeSkillIds: [skill.id] });

      // 链接本身被移除，但宿主机目录与其内容原样还在。
      expect(await exists(linkPath)).toBe(false);
      expect(await readFile(join(hostDir, "keep.md"), "utf8")).toBe("绝不能被删\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

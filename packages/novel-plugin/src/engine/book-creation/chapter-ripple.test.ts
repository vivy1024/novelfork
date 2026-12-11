import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { calculateChapterEditRipple, previewChapterEditRipple } from "./chapter-ripple.js";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "chapter-ripple-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("只匹配改动句，已写章按真实引用计数，未改句和无关章纲不算", () => {
  expect(calculateChapterEditRipple({
    editedChapter: 2,
    previousText: "林霜摔碎铜镜。赵宁坐在庭院。",
    updatedText: "林霜藏起铜镜。赵宁坐在庭院。",
    knownEntities: ["林霜", "赵宁", "铜镜"],
    blueprints: [
      { chapterNumber: 3, title: "铜镜失踪", text: "林霜去找铜镜。" },
      { chapterNumber: 4, title: "余波", text: "叛军找到铜镜。" },
      { chapterNumber: 5, title: "庭院", text: "赵宁去庭院赏花。" },
      { chapterNumber: 7, title: "冰窟", text: "商队遭遇雪崩。" },
    ],
    writtenChapters: new Map([[3, "林霜端着铜镜。"], [6, "商人登船。"]]),
  })).toEqual({
    affectedBlueprints: [{ chapterNumber: 4, title: "余波", blueprintSummary: "叛军找到铜镜。", sharedEntities: ["铜镜"] }],
    writtenLaterChaptersCount: 1,
  });
});

it("兼容分卷正文和旧卷纲导出；预览不创建索引、不改正文和章纲", async () => {
  await mkdir(join(root, "chapters", "卷01"), { recursive: true });
  await mkdir(join(root, "story"));
  const oldText = "# 回廊\n\n她把铜镜藏进了石匣。";
  const writtenText = "# 追索\n\n他们找到了铜镜。";
  const outline = "# 卷纲\n\n## 第 3 章 追索\n铜镜被找到。\n\n## 第 4 章 破局\n铜镜映出另一张脸。\n\n## 第 5 章 遥途\n商队抵达边城。";
  const edited = join(root, "chapters", "卷01", "0002_回廊.md");
  const later = join(root, "chapters", "卷01", "0003_追索.md");
  const outlineFile = join(root, "story", "volume_outline.md");
  await Promise.all([writeFile(edited, oldText), writeFile(later, writtenText), writeFile(outlineFile, outline)]);
  expect(await previewChapterEditRipple({ bookRoot: root, editedChapter: 2, updatedText: "# 回廊\n\n她摔碎了铜镜。" })).toEqual({
    affectedBlueprints: [{ chapterNumber: 4, title: "破局", blueprintSummary: "铜镜映出另一张脸。", sharedEntities: ["铜镜"] }],
    writtenLaterChaptersCount: 1,
  });
  expect(await readdir(join(root, "chapters"))).toEqual(["卷01"]);
  expect(await Promise.all([readFile(edited, "utf8"), readFile(later, "utf8"), readFile(outlineFile, "utf8")])).toEqual([oldText, writtenText, outline]);
});

it("排版和标点调整不触发提示", () => {
  expect(calculateChapterEditRipple({
    editedChapter: 1,
    previousText: "# 旧标题\n她摔碎了铜镜。",
    updatedText: "# 新标题\n\n她摔碎了铜镜！",
    blueprints: [{ chapterNumber: 2, title: "铜镜", text: "铜镜。" }],
    writtenChapters: new Map(),
  })).toEqual({ affectedBlueprints: [], writtenLaterChaptersCount: 0 });
});

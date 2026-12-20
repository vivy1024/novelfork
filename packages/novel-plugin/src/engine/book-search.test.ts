import { createStorageDatabase } from "@vivy1024/novelfork-core/storage";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { searchBook } from "./book-search.js";

it("检索按章号、片段定位，修改与删除不再命中；分页不丢章", async () => {
  const bookRoot = await mkdtemp(join(tmpdir(), "nf-lookup-"));
  const storage = createStorageDatabase({ databasePath: join(bookRoot, "test.db") });
  const dir = join(bookRoot, "chapters");
  const path = (n: number) => join(dir, `${String(n).padStart(4, "0")}_夜航.md`);
  const search = (q: string, offset = 0) => searchBook({ bookId: "test", bookRoot, storage, q, offset, limit: 1 });
  try {
    await mkdir(dir);
    const size = process.env.NF_LOOKUP_BENCH === "1" ? 3000 : 3;
    for (let n = 1; n <= size; n += 32) {
      await Promise.all(Array.from({ length: Math.min(32, size - n + 1) }, (_, i) => writeFile(path(n + i),
        `# 夜航\n\n${n + i === 2 ? "苏晚听见煤铲撞了炉门" : "苏晚站在雾港灯塔旁"}\n${"夜里灯亮着。".repeat(120)}`)));
    }
    const start = performance.now();
    const result = await search("煤铲撞了炉门");
    const cold = performance.now() - start;
    expect(result.items[0]).toMatchObject({ kind: "chapter", chapterNumber: 2, offset: 10 });
    const second = performance.now();
    expect((await search("雾港灯塔")).items[0]?.chapterNumber).toBe(1);
    if (size === 3000) console.info("3000章检索，首次/二次毫秒", cold, performance.now() - second);
    expect((await search("苏晚")).nextOffset).toBe(1);
    expect((await search("苏晚", 1)).items[0]?.chapterNumber).toBe(2);
    expect((await search("第2章")).items[0]?.chapterNumber).toBe(2);
    await writeFile(path(2), "# 夜航\n\n风停了");
    expect((await search("煤铲撞了炉门")).items).toHaveLength(0);
    expect((await search("风停")).items[0]?.chapterNumber).toBe(2);
    await rm(path(2));
    expect((await search("风停")).items).toHaveLength(0);
  } finally {
    storage.close();
    await rm(bookRoot, { recursive: true, force: true });
  }
}, 60_000);

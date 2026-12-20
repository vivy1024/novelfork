import { afterEach, describe, expect, it, vi } from "vitest";

import { downloadWorldMapSvg, sanitizeSvgFileName } from "./map-svg-download";
import { createEmptyWorldAtlas } from "../../../engine/world-map/types";

afterEach(() => vi.restoreAllMocks());

describe("sanitizeSvgFileName", () => {
  it("去掉路径与保留字符、补后缀、空名回退", () => {
    expect(sanitizeSvgFileName("中州/全图:第3章?")).toBe("中州 全图 第3章.svg");
    expect(sanitizeSvgFileName("  ..地图.svg  ")).toBe("地图.svg");
    expect(sanitizeSvgFileName("")).toBe("世界地图.svg");
    expect(sanitizeSvgFileName("CON")).toBe("CON_.svg");
    expect(sanitizeSvgFileName("长".repeat(120))).toBe(`${"长".repeat(80)}.svg`);
  });
});

describe("downloadWorldMapSvg", () => {
  it("生成 SVG Blob 并通过 a[download] 触发下载", async () => {
    const created: Blob[] = [];
    const createObjectURL = vi.fn((blob: Blob) => {
      created.push(blob);
      return "blob:mock";
    });
    const revokeObjectURL = vi.fn();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.download).toBe("世界-第4章.svg");
      expect(this.href).toBe("blob:mock");
    });

    const result = downloadWorldMapSvg(createEmptyWorldAtlas(), "map-root", undefined, { asOfChapter: 4 });
    expect(result).toMatchObject({ ok: true, fileName: "世界-第4章.svg" });
    expect(click).toHaveBeenCalledTimes(1);
    expect(created[0]!.type).toBe("image/svg+xml;charset=utf-8");
    expect(await created[0]!.text()).toContain("<svg xmlns=\"http://www.w3.org/2000/svg\"");
    expect(document.querySelector("a[download]")).toBeNull();
  });

  it("3D 图种不触发下载，原样返回说明", () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click");
    const doc = createEmptyWorldAtlas();
    doc.maps = [{ ...doc.maps[0]!, kind: "star-map-3d", frame: { kind: "space", unit: "AU", extent: 10 } }];
    const result = downloadWorldMapSvg(doc, "map-root");
    expect(result.ok).toBe(false);
    expect(click).not.toHaveBeenCalled();
  });
});

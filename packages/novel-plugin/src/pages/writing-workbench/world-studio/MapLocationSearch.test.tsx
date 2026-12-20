import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MapLocationSearch } from "./MapLocationSearch";
import { searchMapLocations } from "../../../engine/world-map/location-search";
import type { MapNode, WorldAtlasDocument, WorldLocationNode } from "./world-map-client-types";

afterEach(() => cleanup());

const map = (id: string, name: string): MapNode => ({
  id, name, scaleTier: "region", kind: "sketch-2d", frame: { kind: "2d", aspect: 2, northUp: true }, versions: [],
});

const at = (mapId: string) => ({ mapId, pos: { u: 0.5, v: 0.5 } });

const locations: WorldLocationNode[] = [
  { id: "l-baidi-gate", name: "白帝城门", kind: "landmark", placement: at("map-root") },
  { id: "l-baidi", name: "白帝城", kind: "capital", placement: at("map-root") },
  { id: "l-old-baidi", name: "旧白帝城遗址", kind: "landmark", placement: at("map-root") },
  { id: "l-tag", name: "江心洲", kind: "wilderness", tags: ["白帝城"], placement: at("map-root") },
  { id: "l-summary", name: "渡口", kind: "port", summary: "可乘船去白帝城", placement: at("map-root") },
  { id: "l-east", name: "东市", kind: "city", parentLocationId: "l-baidi", placement: at("map-city") },
  { id: "l-east-2", name: "东市", kind: "city", parentLocationId: "l-river-town" },
  { id: "l-river-town", name: "临江镇", kind: "city", placement: at("map-root") },
];

const doc: Pick<WorldAtlasDocument, "locations" | "maps"> = {
  maps: [map("map-root", "中州"), map("map-city", "白帝城内")],
  locations,
};

describe("searchMapLocations", () => {
  it("排序：名称精确 > 前缀 > 包含 > 标签 > 简介", () => {
    expect(searchMapLocations(doc, "白帝城").map((r) => r.locationId)).toEqual([
      "l-baidi", "l-baidi-gate", "l-old-baidi", "l-tag", "l-summary",
    ]);
  });

  it("空查询返回空；大小写与全角不敏感", () => {
    expect(searchMapLocations(doc, "   ")).toEqual([]);
    const latin = searchMapLocations({ maps: doc.maps, locations: [{ id: "x", name: "Neo Tokyo", kind: "city" }] }, "ｎｅｏ");
    expect(latin.map((r) => r.locationId)).toEqual(["x"]);
  });

  it("同档内当前图优先；显示所在图名或「待放置」；同名用父级区分", () => {
    const results = searchMapLocations(doc, "东市", { currentMapId: "map-city" });
    expect(results).toEqual([
      expect.objectContaining({ locationId: "l-east", mapId: "map-city", placeLabel: "白帝城内", disambiguation: "白帝城" }),
      expect.objectContaining({ locationId: "l-east-2", placeLabel: "待放置", disambiguation: "临江镇" }),
    ]);
    expect(results[1]!.mapId).toBeUndefined();
    const unique = searchMapLocations(doc, "临江镇")[0]!;
    expect(unique.disambiguation).toBeUndefined();
  });

  it("标签命中会标出命中的标签；遵守 limit", () => {
    expect(searchMapLocations(doc, "白帝城").find((r) => r.locationId === "l-tag")).toMatchObject({ matchField: "tag", matchedTag: "白帝城" });
    expect(searchMapLocations(doc, "白帝", { limit: 2 })).toHaveLength(2);
  });
});

describe("MapLocationSearch", () => {
  const setup = () => {
    const onPick = vi.fn();
    const onClose = vi.fn();
    render(<MapLocationSearch doc={doc} currentMapId="map-root" onPick={onPick} onClose={onClose} />);
    const input = screen.getByRole("combobox", { name: "搜索地点" });
    return { onPick, onClose, input };
  };

  it("输入后列出结果，↓↑ 循环选择，Enter 确认", () => {
    const { onPick, onClose, input } = setup();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "白帝城" } });
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(5);
    expect(options[0]!.getAttribute("aria-selected")).toBe("true");
    expect(input.getAttribute("aria-activedescendant")).toBe(options[0]!.id);

    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getAllByRole("option")[1]!.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(input, { key: "ArrowUp" });
    fireEvent.keyDown(input, { key: "ArrowUp" });
    // 从第一项向上循环到最后一项
    expect(screen.getAllByRole("option")[4]!.getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(input, { key: "Enter" });
    expect(onPick).toHaveBeenCalledWith("l-summary", "map-root");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect((input as HTMLInputElement).value).toBe("");
  });

  it("托盘地点回调 mapId 为 undefined；鼠标点击也能选中", () => {
    const { onPick, input } = setup();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "东市" } });
    const tray = screen.getAllByRole("option").find((el) => el.textContent?.includes("待放置"))!;
    fireEvent.click(tray);
    expect(onPick).toHaveBeenCalledWith("l-east-2", undefined);
  });

  it("Esc 先收起结果，再按一次才交给宿主关闭", () => {
    const { onClose, input } = setup();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "白" } });
    expect(screen.getByRole("listbox")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("无匹配时给出空态，Enter 不触发选择", () => {
    const { onPick, input } = setup();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "不存在的地方" } });
    expect(screen.getByText("没有匹配的地点")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onPick).not.toHaveBeenCalled();
  });
});

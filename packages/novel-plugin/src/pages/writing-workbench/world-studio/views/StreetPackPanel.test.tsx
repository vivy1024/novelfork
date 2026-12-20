import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Map as MapLibreMap } from "maplibre-gl";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  STREET_TILE_LIMIT, streetAction, streetRegion, streetTileCount,
  type StreetAction, type StreetFile, type StreetStatus,
} from "../../../../engine/world-map/street-contract";
import StreetPackPanel from "./StreetPackPanel";
import { streetPresets } from "./street-presets";

const latest = { key: "20261201.pmtiles", version: "4.2.0", size: 142_523_456_789, b3sum: "a".repeat(64) };
const older = { ...latest, key: "20261101.pmtiles" };
const shanghai = streetPresets[0].region;
const file: StreetFile = { id: "a".repeat(24), region: shanghai, bytes: 24_000_000, build: older, sha256: "c".repeat(64) };
const base: StreetStatus = {
  location: "home", reserve: 2_000_000_000, installed: [],
  locations: [{ id: "home", label: "默认位置", free: 200_000_000_000 }, { id: "custom", label: "自定义目录", free: latest.size }],
};

function panel(status: Partial<StreetStatus> = {}, map?: MapLibreMap) {
  const onAction = vi.fn((action: StreetAction) => { streetAction.parse(action); });
  const view = (next: Partial<StreetStatus>, busy = false, error?: string) => (
    <StreetPackPanel status={{ ...base, ...next }} busy={busy} error={error} map={map} onAction={onAction} />
  );
  const { rerender } = render(view(status));
  return { onAction, update: (...args: Parameters<typeof view>) => rerender(view(...args)) };
}
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const click = (name: string | RegExp) => fireEvent.click(button(name));
const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
async function select(label: string, option: string | RegExp) {
  fireEvent.click(screen.getByRole("combobox", { name: label }));
  fireEvent.click(await screen.findByRole("option", { name: option }));
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("离线地球 · 街道资源", () => {
  it("本地读取和搜索不联网，显式检查版本后才允许安装，保留已选区域", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const { onAction, update } = panel();
    expect(screen.getByText(/仅检查版本.*Protomaps.*文件分段/)).toBeTruthy();
    expect(screen.getByText(/全球包 约 140 GB/)).toBeTruthy();
    change("搜索常用地名", "Tokyo");
    click(/东京中心/);
    click("安装区域包");
    expect(onAction).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    click("检查版本");
    expect(onAction).toHaveBeenCalledWith({ action: "check" });
    update({}, true);
    expect(button("检查版本").disabled).toBe(true);
    update({ latest });
    click("安装区域包");
    expect(onAction).toHaveBeenLastCalledWith({ action: "install", key: latest.key,
      region: { name: "东京中心", bounds: [139.65, 35.6, 139.85, 35.76], maxZoom: 15 } });
  });

  it("仅空库可切换位置，全球包按实际大小和预留判断空间，须行内确认", async () => {
    const { onAction, update } = panel({ latest });
    expect(screen.getByText(/NOVELFORK_MAPS_DIR.*重启/)).toBeTruthy();
    expect(screen.getByText(/可用 200 GB.*预留 2 GB/)).toBeTruthy();
    expect(screen.getByText(/全球包 142.52 GB/)).toBeTruthy();
    await select("存储位置", "自定义目录");
    expect(onAction).toHaveBeenCalledWith({ action: "storage", location: "custom" });
    update({ latest, location: "custom" });
    expect(button("安装全球包").disabled).toBe(true);
    expect(button("安装区域包").disabled).toBe(false);
    update({ latest });
    click("安装全球包");
    expect(screen.getByText(/142,523,456,789 字节/)).toBeTruthy();
    click("取消");
    expect(onAction).toHaveBeenCalledOnce();
    click("安装全球包");
    click("确认安装全球包");
    expect(onAction).toHaveBeenLastCalledWith({ action: "install", key: latest.key });
  });

  it("各预设符合契约；选择国家和省份时采用低精度，不把未匹配的搜索词发给服务端", () => {
    for (const { region } of streetPresets) {
      expect(streetRegion.parse(region)).toEqual(region);
      expect(streetTileCount(region)).toBeLessThanOrEqual(STREET_TILE_LIMIT);
    }
    const { onAction } = panel({ latest });
    click("安装区域包");
    expect(onAction).toHaveBeenCalledWith({ action: "install", key: latest.key, region: { ...shanghai, name: "上海中心", maxZoom: 15 } });
    change("搜索常用地名", "未公开角色的落点");
    click("安装区域包");
    expect(onAction).toHaveBeenCalledOnce();
    for (const place of ["中国", "广东省"]) {
      change("搜索常用地名", place);
      click(new RegExp(place));
      click("安装区域包");
      expect(onAction).toHaveBeenLastCalledWith({ action: "install", key: latest.key,
        region: expect.objectContaining({ name: place, maxZoom: place === "中国" ? 7 : 10 }) });
    }
  });

  it("手填空值、倒置矩形、越界纬度与超限精度均拦截，降低精度后按西南东北提交", async () => {
    const { onAction } = panel({ latest });
    for (const [label, value] of [["西界经度", ""], ["西界经度", "130"], ["北界纬度", "90"], ["西界经度", "75"]]) {
      change(label, value);
      expect(button("安装区域包").disabled).toBe(true);
    }
    change("北界纬度", "50");
    expect(screen.getByRole("alert").textContent).toContain("超过 1,000,000 块瓦片上限");
    click("安装区域包");
    expect(onAction).not.toHaveBeenCalled();
    await select("最高精度", /Z7 /);
    click("安装区域包");
    expect(onAction).toHaveBeenCalledWith({ action: "install", key: latest.key,
      region: { name: expect.stringContaining("自选区域"), bounds: [75, 31.15, 121.58, 50], maxZoom: 7 } });
  });

  it("只有显式选取才读取视野，处理世界副本，拒绝跨日界线，支持定位预览", () => {
    let west = 170;
    const getBounds = vi.fn(() => ({ getWest: () => west, getEast: () => 190, getNorth: () => 30, getSouth: () => 25 }));
    const fitBounds = vi.fn();
    const { onAction } = panel({ latest }, { getBounds, fitBounds } as unknown as MapLibreMap);
    expect(getBounds).not.toHaveBeenCalled();
    click("使用当前视野");
    expect(screen.getByRole("alert").textContent).toContain("跨日界线");
    expect(button("安装区域包").disabled).toBe(true);
    west = 185;
    click("使用当前视野");
    click("预览范围");
    expect(fitBounds).toHaveBeenCalledWith([-175, 25, -170, 30], expect.objectContaining({ duration: 0 }));
    expect(onAction).not.toHaveBeenCalled();
    click("安装区域包");
    expect(onAction).toHaveBeenCalledWith({ action: "install", key: latest.key,
      region: { name: "当前视野", bounds: [-175, 25, -170, 30], maxZoom: expect.any(Number) } });
  });

  it("单任务独占：准备和下载可暂停，校验只读，暂停和失败可续传或确认放弃", () => {
    const state = (phase: NonNullable<StreetStatus["job"]>["phase"]): StreetStatus => ({
      ...base, latest, installed: [file], job: { id: "planet", build: latest, downloaded: 25, bytes: 100, phase,
        error: phase === "failed" ? "网络中断，请重试。" : undefined },
    });
    const { onAction, update } = panel(state("planning"));
    for (const phase of ["planning", "downloading"] as const) {
      update(state(phase));
      expect(screen.getAllByRole("button")).toHaveLength(1);
      expect(screen.queryByRole("combobox")).toBeNull();
      expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("25");
      click("暂停");
      expect(onAction).toHaveBeenLastCalledWith({ action: "pause", id: "planet" });
    }
    update(state("verifying"));
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByRole("progressbar", { name: "校验进度" })).toBeTruthy();
    update(state("paused"));
    click("续传");
    expect(onAction).toHaveBeenLastCalledWith({ action: "resume", id: "planet" });
    update(state("failed"));
    expect(screen.getByRole("alert").textContent).toContain("网络中断");
    expect(button("续传").disabled).toBe(false);
    click("放弃下载");
    expect(onAction).toHaveBeenCalledTimes(3);
    click("确认放弃下载");
    expect(onAction).toHaveBeenLastCalledWith({ action: "discard", id: "planet" });
  });

  it("已装区域可定位、校验、原范围更新和确认卸载，显示校验结果和请求错误", () => {
    const fitBounds = vi.fn();
    const { onAction, update } = panel({ latest, installed: [file] }, { fitBounds } as unknown as MapLibreMap);
    expect(screen.queryByRole("combobox", { name: "存储位置" })).toBeNull();
    expect(button("安装区域包").disabled).toBe(true);
    click("定位");
    expect(fitBounds).toHaveBeenCalledWith(shanghai.bounds, expect.objectContaining({ maxZoom: 15 }));
    click("校验");
    expect(onAction).toHaveBeenCalledWith({ action: "verify", id: file.id });
    update({ latest, installed: [file], message: "上海中心 · SHA-256 校验通过。" });
    expect(screen.getByText("上海中心 · SHA-256 校验通过。").getAttribute("role")).toBe("status");
    click("更新");
    expect(onAction).toHaveBeenLastCalledWith({ action: "install", key: latest.key, region: shanghai });
    update({ latest, installed: [{ ...file, build: latest }] }, false, "读取失败，请重试。");
    expect(screen.getByRole("alert").textContent).toContain("读取失败");
    expect(screen.queryByRole("button", { name: "更新" })).toBeNull();
    click("卸载");
    expect(onAction).toHaveBeenCalledTimes(2);
    click("确认卸载");
    expect(onAction).toHaveBeenLastCalledWith({ action: "remove", id: file.id });
  });

  it("全球更新也须确认，版本变化时不沿用旧授权", () => {
    const planet = { ...file, id: "planet", region: undefined, bytes: older.size };
    const { onAction, update } = panel({ latest, installed: [planet] });
    click("更新全球包");
    const next = { ...latest, key: "20261202.pmtiles" };
    update({ latest: next, installed: [planet] });
    expect(screen.queryByRole("button", { name: "确认更新全球包" })).toBeNull();
    expect(onAction).not.toHaveBeenCalled();
    click("更新全球包");
    click("确认更新全球包");
    expect(onAction).toHaveBeenCalledWith({ action: "install", key: next.key });
  });
});

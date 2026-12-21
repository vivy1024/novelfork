import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Map as MapLibreMap } from "maplibre-gl";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  STREET_TILE_LIMIT, streetAction, streetRegion, streetTileCount,
  type StreetAction, type StreetFile, type StreetStatus,
} from "../../../../engine/world-map/street-contract";
import { CBDB_BYTES, CBDB_OFFICIAL_URL } from "../../../../engine/world-map/cbdb-release.js";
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

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("离线地球 · CBDB 古地名", () => {
  const path = "/api/books/book%201/world-map/streets";
  const url = "/api/books/book%201/world-map/cbdb";
  const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(1500); });

  it("安装、失败解释和重试独立于街道包，校验结束前不接受重复安装", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ cbdb: { status: "missing", bytes: 0, total: 0 } }))
      .mockResolvedValueOnce(Response.json({ cbdb: { status: "downloading", bytes: 1e6, total: 0 } }))
      .mockResolvedValueOnce(Response.json({ cbdb: { status: "failed", bytes: 0, total: 0,
        explanation: { what: "下载中断", why: "连接断开", next: "检查网络" } } }))
      .mockResolvedValueOnce(Response.json({ cbdb: { status: "verifying", bytes: 10, total: 10 } }))
      .mockResolvedValueOnce(Response.json({ cbdb: { status: "ready", bytes: 10, total: 10 } }));
    vi.stubGlobal("fetch", fetch);
    await act(async () => { render(<StreetPackPanel path={path} busy={false} onAction={vi.fn()} />); });
    expect(screen.getByText(/CBDB 古地名 · 仅限非商用，约134 MB/)).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({ cache: "no-store" }));
    await act(async () => { click("安装 CBDB 古地名"); });
    const install = expect.objectContaining({ method: "POST", body: JSON.stringify({ action: "install" }) });
    expect(fetch).toHaveBeenLastCalledWith(url, install);
    expect(fetch.mock.calls[1][1].headers.get("Content-Type")).toBe("application/json");
    expect(screen.getByText("已下载 1 MB")).toBeTruthy();
    expect(screen.queryByRole("progressbar")).toBeNull();
    await tick();
    expect(screen.getByRole("alert").textContent).toContain("下载中断连接断开检查网络");
    await act(async () => { click("重试安装 CBDB 古地名"); });
    expect(fetch).toHaveBeenLastCalledWith(url, install);
    expect(screen.getByText("正在校验")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    await tick();
    expect(screen.getByText("已安装")).toBeTruthy();
  });

  it("官方与镜像切换时显示来源，自动安装未完成时隐藏本地导入", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ cbdb: { status: "downloading", source: "official", bytes: 0, total: CBDB_BYTES } }))
      .mockResolvedValueOnce(Response.json({ cbdb: { status: "downloading", source: "mirror", bytes: 2e6, total: CBDB_BYTES } }));
    vi.stubGlobal("fetch", fetch);
    await act(async () => { render(<StreetPackPanel path={path} busy={false} onAction={vi.fn()} />); });
    expect(screen.getByText("正在下载 · Hugging Face 官方源")).toBeTruthy();
    await tick();
    expect(screen.getByText("正在下载 · hf-mirror.com 镜像")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "从本地文件导入" })).toBeNull();
  });

  it("选择 ZIP 之前提供固定版本直链，拦截不完整文件，直接提交原始 File，失败可重选并轮询至就绪", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let finish!: (response: Response) => void;
    const upload = new Promise<Response>((resolve) => { finish = resolve; });
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ cbdb: { status: "missing", bytes: 0, total: 0 } }))
      .mockReturnValueOnce(upload)
      .mockResolvedValueOnce(Response.json({ cbdb: { status: "verifying", source: "local", bytes: CBDB_BYTES, total: CBDB_BYTES } }))
      .mockResolvedValueOnce(Response.json({ cbdb: { status: "ready", source: "local", bytes: CBDB_BYTES, total: CBDB_BYTES } }));
    vi.stubGlobal("fetch", fetch);
    await act(async () => { render(<StreetPackPanel path={path} busy={false} onAction={vi.fn()} />); });
    expect(screen.getByRole("link", { name: "官方下载链接" }).getAttribute("href")).toBe(CBDB_OFFICIAL_URL);
    expect(screen.getByText(/保存 latest.zip，无需解压/)).toBeTruthy();
    const input = screen.getByLabelText<HTMLInputElement>("选择 CBDB ZIP 文件");
    const choose = vi.spyOn(input, "click");
    click("从本地文件导入");
    expect(choose).toHaveBeenCalledOnce();
    const file = new File(["PK"], "latest.zip", { type: "application/octet-stream" });
    const selectZip = () => fireEvent.change(input, { target: { files: [file] } });
    selectZip();
    expect(screen.getByRole("alert").textContent).toContain("134,170,695 字节");
    expect(fetch).toHaveBeenCalledOnce();
    // 只模拟文件大小；请求体必须是所选 File 本身，不构造 134 MB 缓冲区。
    Object.defineProperty(file, "size", { value: CBDB_BYTES });
    selectZip();
    expect(button("从本地文件导入").disabled).toBe(true);
    expect(button("安装 CBDB 古地名").disabled).toBe(true);
    expect(screen.getByText("正在导入并校验本地文件…")).toBeTruthy();
    await tick();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1][0]).toBe(`${url}/import`);
    const init = fetch.mock.calls[1][1];
    expect(init.method).toBe("POST");
    expect(init.headers.get("Content-Type")).toBe("application/zip");
    expect(init.body).toBe(file);
    await act(async () => { finish(Response.json({ cbdb: { status: "failed", source: "local", bytes: 0, total: CBDB_BYTES,
      explanation: { what: "未能导入", why: "摘要不匹配", next: "请重新下载" } } })); });
    expect(screen.getByRole("alert").textContent).toContain("未能导入摘要不匹配请重新下载");
    await act(async () => { selectZip(); });
    expect(screen.getByText("正在校验 · 本地文件")).toBeTruthy();
    await tick();
    expect(fetch).toHaveBeenLastCalledWith(url, expect.objectContaining({ cache: "no-store" }));
    expect(screen.getByText("已安装 · 本地文件")).toBeTruthy();
  });

  it("面板内可发现叙述者发起的下载，关闭后停止轮询", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ cbdb: { status: "missing", bytes: 0, total: 0 } }))
      .mockResolvedValueOnce(Response.json({ cbdb: { status: "downloading", bytes: 2e6, total: 8e6 } }));
    vi.stubGlobal("fetch", fetch);
    const { unmount } = render(<StreetPackPanel path={path} status={base} busy={false} onAction={vi.fn()} />);
    await tick();
    expect(screen.getByRole("progressbar", { name: "CBDB 下载进度" }).getAttribute("aria-valuenow")).toBe("25");
    expect(button("检查版本").disabled).toBe(false);
    expect(fetch.mock.calls.every(([request, init]) => request === url && !init.method)).toBe(true);
    unmount();
    await tick();
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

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

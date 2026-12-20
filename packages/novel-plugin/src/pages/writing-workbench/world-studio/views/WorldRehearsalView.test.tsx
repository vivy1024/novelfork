// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RehearsalRequest, RehearsalScene } from "../../../../engine/world-map/rehearsal-contract";
import { mountStillPhaser } from "./phaser-still";
import WorldRehearsalView from "./WorldRehearsalView";

vi.mock("./phaser-still", () => ({ mountStillPhaser: vi.fn() }));
const http = vi.fn<typeof fetch>();
const destroy = vi.fn();
const start = { povCharacter: "许穗", asOfChapter: 13, locationId: "south", branch: "a" } as const;
const props = { bookId: "书/甲", povCharacter: " 许穗 ", asOfChapter: 13, locationId: "south", onExit: vi.fn() };
const move = { id: "choice-1", kind: "move", label: "走石桥", hint: "来信提到的路" } as const;
const observe = { id: "choice-2", kind: "observe", label: "留意周围", hint: "" } as const;

function response(changes: Partial<RehearsalScene> = {}) {
  const scene: RehearsalScene = {
    ...start, baseRevision: "draft", version: 0, characterName: "许穗", location: { id: "south", name: "南岸" },
    environment: "在南岸试演。", cast: ["许穗"], dialogue: "信上说可以过桥。", choices: [move, observe],
    outcome: null, step: 0, stale: false, canUndo: false, canLoad: false, ...changes,
  };
  return Response.json({ ok: true, scene });
}

function deferResponse() {
  let resolve!: (response: Response) => void;
  http.mockReturnValueOnce(new Promise<Response>((done) => { resolve = done; }));
  return (scene: Partial<RehearsalScene>) => act(async () => resolve(response(scene)));
}

function request(index: number): RehearsalRequest {
  const [path, init] = http.mock.calls[index]!;
  expect(path).toBe("/api/books/%E4%B9%A6%2F%E7%94%B2/world-map/rehearsal");
  expect(init?.method).toBe("POST");
  expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
  return JSON.parse(String(init?.body));
}

function click(name: string | RegExp) {
  fireEvent.click(screen.getByRole("button", { name }));
}

beforeEach(() => {
  vi.stubGlobal("fetch", http);
  vi.mocked(mountStillPhaser).mockImplementation((_node, options) => {
    options.onError();
    return { render: vi.fn(), destroy };
  });
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe("角色试演", () => {
  it("仅向试演接口发送白名单字段；画布失败仍可选择，判定到达前不泄露结果", async () => {
    http.mockResolvedValueOnce(response());
    const finish = deferResponse();
    render(<WorldRehearsalView {...props} />);
    expect(await screen.findByText(/已切换到文字试演/)).toBeTruthy();
    expect(screen.getByText(/假定角色/)).toBeTruthy();
    expect(screen.getByText("信上说可以过桥。")).toBeTruthy();
    expect(request(0)).toEqual({ ...start, action: "open" });
    click(/走石桥/);
    click(/走石桥/);
    expect(document.body.innerHTML).not.toMatch(/断桥|已断|误信|受阻/);
    expect(http).toHaveBeenCalledTimes(2);
    expect(request(1)).toEqual({ ...start, action: "choose", choiceId: move.id, baseRevision: "draft", version: 0 });
    await finish({ step: 1, version: 1, canUndo: true, outcome: { kind: "blocked", text: "走到桥头，发现桥已断。" } });
    expect(document.activeElement).toBe(screen.getByText(/桥已断/).parentElement);
    click("返回地图");
    expect(props.onExit).toHaveBeenCalledOnce();
  });

  it("移动后存档、撤回和读档仍绑定起点及最新版本，切分支只重新打开", async () => {
    const arrival = { location: { id: "north", name: "北岸" }, canUndo: true, step: 1 };
    http.mockResolvedValueOnce(response())
      .mockResolvedValueOnce(response({ ...arrival, version: 1 }))
      .mockResolvedValueOnce(response({ ...arrival, version: 2, canLoad: true }))
      .mockResolvedValueOnce(response({ version: 3, canLoad: true }))
      .mockResolvedValueOnce(response({ ...arrival, version: 4, canLoad: true }))
      .mockResolvedValueOnce(response({ branch: "b", choices: [observe] }));
    render(<WorldRehearsalView {...props} />);
    await screen.findByText("南岸");
    click(/走石桥/);
    await screen.findByText("北岸");
    click("存档");
    await screen.findByText(/已存档/);
    click("回到选择前");
    await screen.findByText("南岸");
    click("读档");
    await screen.findByText("北岸");
    click("分支二");
    await screen.findByText("南岸");
    expect(screen.queryByText("走石桥")).toBeNull();
    expect(screen.getByRole("button", { name: "读档" }).hasAttribute("disabled")).toBe(true);
    for (const [i, action] of ["save", "undo", "load"].entries()) {
      expect(request(i + 2)).toEqual({ ...start, action, baseRevision: "draft", version: i + 1 });
    }
    expect(request(5)).toEqual({ ...start, branch: "b", action: "open" });
    expect(http).toHaveBeenCalledTimes(6);
    expect(destroy).toHaveBeenCalledOnce();
  });

  it("原著改动时不渲染旧场景，清空本分支前可取消且须主动确认", async () => {
    http.mockResolvedValueOnce(response({ stale: true, step: 2, version: 8, baseRevision: "new",
      outcome: { kind: "blocked", text: "不能显示的旧结果" }, notice: "试演依据已变更。" }))
      .mockResolvedValueOnce(response({ version: 9, baseRevision: "new" }));
    render(<WorldRehearsalView {...props} />);
    expect(await screen.findByText("试演依据已变更。")).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/南岸|走石桥|信上|旧结果/);
    expect(mountStillPhaser).not.toHaveBeenCalled();
    click("按新稿重新开始");
    click("取消");
    expect(http).toHaveBeenCalledOnce();
    click("按新稿重新开始");
    click("清空并重新开始");
    await screen.findByText("南岸");
    expect(request(1)).toEqual({ ...start, action: "restart", baseRevision: "new", version: 8 });
  });

  it("改稿后无权从原地点入景时，不显示重开、存档或旧选择", async () => {
    http.mockResolvedValueOnce(response({ stale: true, canRestart: false, notice: "请返回地图选择其他地点。" }));
    render(<WorldRehearsalView {...props} />);
    await screen.findByText("请返回地图选择其他地点。");
    expect(screen.queryByRole("button", { name: /重新开始|存档|走石桥/ })).toBeNull();
    click("返回地图");
    expect(props.onExit).toHaveBeenCalledOnce();
    expect(http).toHaveBeenCalledOnce();
  });

  it("视角、作品、截止章或地点改变即卸载旧画布，迟到响应不能覆盖新分支", async () => {
    http.mockResolvedValueOnce(response());
    const oldActor = deferResponse();
    const oldBranch = deferResponse();
    const other = { povCharacter: "沈掌柜", characterName: "沈掌柜", cast: ["沈掌柜"], asOfChapter: 14, locationId: "inn" };
    http.mockResolvedValueOnce(response({ ...other, branch: "b", dialogue: "我亲眼见到。", choices: [observe],
      location: { id: "inn", name: "客栈" }, environment: "客栈试演。" }));
    const { rerender } = render(<WorldRehearsalView {...props} />);
    await screen.findByText("南岸");
    click("留意周围");
    rerender(<WorldRehearsalView {...props} {...other} bookId="乙" />);
    expect(document.body.textContent).not.toMatch(/许穗|南岸|石桥/);
    expect(destroy).toHaveBeenCalledOnce();
    expect(http.mock.calls[1]![1]?.signal?.aborted).toBe(true);
    click("分支二");
    await screen.findByText("客栈");
    expect(http.mock.calls[2]![1]?.signal?.aborted).toBe(true);
    await oldActor({ dialogue: "旧角色的秘密" });
    await oldBranch({ ...other, dialogue: "旧分支的秘密" });
    expect(document.body.textContent).not.toMatch(/秘密|许穗|石桥/);
    expect(screen.getByText("我亲眼见到。")).toBeTruthy();
    expect(screen.getByText("沈掌柜视角")).toBeTruthy();
  });

  it("版本冲突后显示受限说明并重新读取，不重复上一次写入", async () => {
    http.mockResolvedValueOnce(response())
      .mockResolvedValueOnce(Response.json({ code: "WORLD_MAP_REVISION_CONFLICT", error: "进度已变化。",
        explanation: { whatHappened: "不能覆盖新进度。", suggestedAction: "请重新核对。" } }, { status: 409 }))
      .mockResolvedValueOnce(response({ version: 2 }));
    render(<WorldRehearsalView {...props} />);
    await screen.findByText("南岸");
    click("留意周围");
    expect((await screen.findByRole("alert")).textContent).toContain("请重新核对。");
    expect(screen.queryByText("南岸")).toBeNull();
    click("重新加载");
    await screen.findByText("南岸");
    expect([0, 1, 2].map((i) => request(i).action)).toEqual(["open", "choose", "open"]);
  });

  it("错误、响应串场均关闭旧内容；重新加载只读分支，退出取消在途请求", async () => {
    http.mockRejectedValueOnce(new Error("不能展示的书稿细节"))
      .mockResolvedValueOnce(response({ povCharacter: "他人", dialogue: "不能展示的他人信息" }));
    const finish = deferResponse();
    render(<WorldRehearsalView {...props} />);
    await screen.findByRole("alert");
    expect(document.body.textContent).not.toContain("不能展示");
    click("重新加载");
    await screen.findByRole("alert");
    expect(document.body.textContent).not.toContain("不能展示");
    click("重新加载");
    click("返回地图");
    expect(props.onExit).toHaveBeenCalledOnce();
    expect(http.mock.calls[2]![1]?.signal?.aborted).toBe(true);
    await finish({});
    expect(mountStillPhaser).not.toHaveBeenCalled();
    expect([0, 1, 2].map((i) => request(i).action)).toEqual(["open", "open", "open"]);
  });
});

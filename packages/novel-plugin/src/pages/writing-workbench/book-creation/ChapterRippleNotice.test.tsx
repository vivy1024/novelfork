import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { ChapterRippleNotice } from "./ChapterRippleNotice";

afterEach(cleanup);

it("只发后续未写章纲检查请求，提示可忽略", async () => {
  const onAsk = vi.fn().mockRejectedValueOnce(new Error("网络不可用"));
  const onDismiss = vi.fn();
  render(<ChapterRippleNotice bookId="book-1" editedChapter={2} affectedBlueprints={[
    { chapterNumber: 4, title: "破局", blueprintSummary: "铜镜映出另一张脸。", sharedEntities: ["铜镜"] },
  ]} onAskNarratorCheckBlueprints={onAsk} onDismiss={onDismiss} />);
  expect(screen.getByRole("status").textContent).toContain("第 2 章已修改，后续有 1 章未写章纲涉及相同人物/线索。");
  fireEvent.click(screen.getByRole("button", { name: "让 AI 检查后续章纲（不改已写正文）" }));
  expect((await screen.findByRole("alert")).textContent).toContain("未能发送检查请求");
  expect(onAsk.mock.calls[0]?.[0]).toContain("第 4 章 破局");
  expect(onAsk.mock.calls[0]?.[0]).toContain("不要写入或修改任何文件、章纲或已写正文");
  expect(onAsk.mock.calls[0]?.[0]).toContain("铜镜映出另一张脸。");
  fireEvent.click(screen.getByRole("button", { name: "忽略" }));
  expect(onDismiss).toHaveBeenCalledOnce();
});

it("没有受影响章纲时不占界面空间", () => {
  const { container } = render(<ChapterRippleNotice bookId="book-1" editedChapter={2} affectedBlueprints={[]}
    onAskNarratorCheckBlueprints={vi.fn()} onDismiss={vi.fn()} />);
  expect(container.childElementCount).toBe(0);
});

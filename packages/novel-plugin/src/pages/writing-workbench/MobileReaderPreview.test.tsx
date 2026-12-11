import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  analyzeMobileReadability,
  DENSE_WALL_LINES,
  MobileReaderPreview,
  visualLength,
  wrappedLineCount,
} from "./MobileReaderPreview";

afterEach(() => {
  cleanup();
});

describe("visualLength 视觉字宽", () => {
  it("中文全角计 1，英文数字等半角计 0.5", () => {
    expect(visualLength("天地玄黄")).toBe(4);
    expect(visualLength("abcd")).toBe(2);
    expect(visualLength("1234")).toBe(2);
    // 全角标点按 1 字
    expect(visualLength("「来了。」")).toBe(5);
    // 混排
    expect(visualLength("战力9999点")).toBe(5);
  });
});

describe("wrappedLineCount 17 字满行换行", () => {
  it("17 个全角字一行放不下第 18 个，计入第二行；段首缩进挤占首行", () => {
    // 段首缩进 2 字，首行容量 15：15 字正好 1 行，16 字溢出到 2 行
    expect(wrappedLineCount("一".repeat(15))).toBe(1);
    expect(wrappedLineCount("一".repeat(16))).toBe(2);
    // 首行 15 字后，第二行满行 17：总共 32 字正好 2 行，33 字要 3 行
    expect(wrappedLineCount("一".repeat(32))).toBe(2);
    expect(wrappedLineCount("一".repeat(33))).toBe(3);
  });

  it("半角字符按 0.5 折算，17 字宽可放 34 个英文半角", () => {
    // 首行容量 15 全角 = 30 半角，31 个半角溢出
    expect(wrappedLineCount("a".repeat(30))).toBe(1);
    expect(wrappedLineCount("a".repeat(31))).toBe(2);
  });

  it("空段保底 1 行", () => {
    expect(wrappedLineCount("")).toBe(1);
  });
});

describe("analyzeMobileReadability 密字墙检测", () => {
  it("恰好 5 行不算字墙，第 6 行起算（阈值 > 5 行）", () => {
    // 5 行需要 15 + 17×4 = 83 字；83 字不密，84 字密
    const justFive = "一".repeat(83);
    const sixLines = "一".repeat(84);
    expect(analyzeMobileReadability(justFive).paragraphs[0].dense).toBe(false);
    expect(analyzeMobileReadability(justFive).denseCount).toBe(0);
    expect(analyzeMobileReadability(sixLines).paragraphs[0].dense).toBe(true);
    expect(analyzeMobileReadability(sixLines).denseCount).toBe(1);
    expect(DENSE_WALL_LINES).toBe(5);
  });

  it("按空行拆段，行间换行重新计行", () => {
    const report = analyzeMobileReadability("短段一。\n\n短段二。");
    expect(report.paragraphs).toHaveLength(2);
    expect(report.paragraphs.every((item) => item.lines === 1)).toBe(true);
  });

  it("章节首行的 Markdown 标题按标题文字显示，不把井号排进手机屏", () => {
    const report = analyzeMobileReadability("# 第一章 起笔\n\n正文一段。");
    expect(report.paragraphs.map((item) => item.text)).toEqual(["第一章 起笔", "正文一段。"]);
  });
});

describe("MobileReaderPreview 组件", () => {
  it("渲染段落带段首缩进，密字墙出现定位按钮且点击回调 onLocateParagraph", () => {
    const wall = "一".repeat(90);
    const onLocate = vi.fn();
    render(<MobileReaderPreview content={`${wall}\n\n短段。`} chapterNumber={3} onLocateParagraph={onLocate} />);

    // 段首缩进两格
    const first = screen.getByTestId("mobile-paragraph-0");
    expect(first.style.textIndent).toBe("2em");
    expect(first.dataset.dense).toBe("true");

    const locate = screen.getByTestId("dense-locate-0");
    expect(locate.textContent).toContain("第 1 段");
    fireEvent.click(locate);
    expect(onLocate).toHaveBeenCalledWith(0);
  });

  it("分段健康时给出安抚提示，没有密字墙定位按钮", () => {
    render(<MobileReaderPreview content="风很轻。\n\n云很淡。" />);
    expect(screen.getByText(/分段节奏健康/)).toBeTruthy();
    expect(screen.queryByTestId("dense-locate-0")).toBeNull();
  });

  it("空正文渲染空状态", () => {
    render(<MobileReaderPreview content={"   \n\n  "} />);
    expect(screen.getByTestId("mobile-reader-empty").textContent).toContain("这一章还没有正文");
    expect(screen.queryByText(/分段节奏健康/)).toBeNull();
    expect(screen.queryByText(/字墙/)).toBeNull();
  });

  it("17 字满行标识与行数统计用等宽数字", () => {
    render(<MobileReaderPreview content={"一".repeat(40)} />);
    expect(screen.getByText(/17 字满行/)).toBeTruthy();
  });
});

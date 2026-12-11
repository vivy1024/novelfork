import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 雪花法分层开书向导测试：
 * 1. 四层递进流转、写作法切换与「我的立书小卡」实时沉淀；
 * 2. 轻量/重度题材对世界观与力量体系的自适应展开；
 * 3. 扫榜热门题材一键填入；
 * 4. 提交到 guided-setup 完整携带标准字段 + writingMethod；
 * 5. 提交后的推荐技能摘要屏行为。
 */

const postCalls: Array<{ path: string; body: unknown }> = [];
const fetchJsonCalls: Array<{ path: string; init?: RequestInit }> = [];
let postResult: unknown = {};
let fetchResult: unknown = {};

vi.mock("@/hooks/use-api", () => ({
  postApi: (path: string, body: unknown) => {
    postCalls.push({ path, body });
    return Promise.resolve(postResult);
  },
  fetchJson: (path: string, init?: RequestInit) => {
    fetchJsonCalls.push({ path, init });
    return Promise.resolve(fetchResult);
  },
}));

beforeEach(async () => {
  postCalls.length = 0;
  fetchJsonCalls.length = 0;
  postResult = {};
  fetchResult = {};
  const { cleanup } = await import("@testing-library/react");
  cleanup();
});

describe("NewBookGuide 雪花法四层立书向导", () => {
  it("默认选中雪花写作法，支持切换写作法并同步更新说明与骨架引导", async () => {
    const { fireEvent, render, screen } = await import("@testing-library/react");
    const { NewBookGuide } = await import("./NewBookGuide");

    render(<NewBookGuide bookId="book-m" bookTitle="测试作品" onComplete={() => {}} />);

    const snowflakeBtn = screen.getByTestId("writing-method-option-snowflake");
    expect(snowflakeBtn.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("writing-method-summary").textContent).toContain("像雪花一样一层层展开");

    // 切换到起点网文写作法
    const qidianBtn = screen.getByTestId("writing-method-option-webnovel-qidian");
    fireEvent.click(qidianBtn);
    expect(qidianBtn.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("writing-method-summary").textContent).toContain("前三章立住主角");

    // 切到第 3 层，检查引导随所选写作法变化
    fireEvent.click(screen.getByTestId("guide-layer-tab-3"));
    expect(screen.getByTestId("guide-skeleton-guidance").textContent).toContain("起点网文");
  });

  it("支持四层递进填写并在右侧立书小卡实时呈现，最终提交完整字段与写作法", async () => {
    const { fireEvent, render, screen, waitFor } = await import("@testing-library/react");
    const { NewBookGuide } = await import("./NewBookGuide");

    const onComplete = vi.fn();
    render(<NewBookGuide bookId="book-flow" bookTitle="债账长生" onComplete={onComplete} />);

    // 第 1 层：选择题材 + 输入一句话立意
    fireEvent.click(screen.getByRole("button", { name: "仙侠" }));
    fireEvent.change(screen.getByTestId("guide-premise-textarea"), {
      target: { value: "寒门账房发现宗门欠条能改写命数，被迫卷入千年债局。" },
    });
    expect(screen.getByTestId("new-book-guide-card-preview").textContent).toContain("仙侠");
    expect(screen.getByTestId("new-book-guide-card-preview").textContent).toContain("寒门账房发现宗门欠条能改写命数");

    // 进入第 2 层（仙侠为重度题材，世界观与力量体系自动展开）
    fireEvent.click(screen.getByTestId("guide-next-layer-btn"));
    expect(screen.getByTestId("guide-layer-panel-2")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "隐忍型天才" }));
    fireEvent.click(screen.getByRole("button", { name: "前世记忆" }));
    fireEvent.click(screen.getByRole("button", { name: "冷峻质朴" }));
    fireEvent.click(screen.getByRole("button", { name: "九州大陆修真界" }));
    fireEvent.click(screen.getByRole("button", { name: "练气→筑基→金丹→元婴" }));

    // 进入第 3 层：故事骨架
    fireEvent.click(screen.getByTestId("guide-next-layer-btn"));
    expect(screen.getByTestId("guide-layer-panel-3")).toBeTruthy();
    fireEvent.click(screen.getByTestId("guide-skeleton-template-btn"));
    expect((screen.getByTestId("guide-skeleton-textarea") as HTMLTextAreaElement).value).toContain("第一次灾难");

    // 进入第 4 层：出版与协作偏好
    fireEvent.click(screen.getByTestId("guide-next-layer-btn"));
    expect(screen.getByTestId("guide-layer-panel-4")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "起点中文网" }));
    fireEvent.click(screen.getByRole("button", { name: "3000字（标准）" }));
    fireEvent.click(screen.getByRole("button", { name: "建筑师派（先大纲后写作）" }));
    fireEvent.click(screen.getByRole("button", { name: "零容忍（明显模板腔均需人工复核）" }));

    // 提交
    fireEvent.click(screen.getByTestId("guide-submit-btn"));
    await waitFor(() => expect(postCalls.length).toBe(1));
    expect(postCalls[0]?.path).toBe("/books/book-flow/guided-setup");

    const answers = (postCalls[0]?.body as { answers: Record<string, { mode: string; value: string }> }).answers;
    expect(answers.genre).toEqual({ mode: "preset", value: "仙侠" });
    expect(answers.premise).toEqual({
      mode: "custom",
      value: "寒门账房发现宗门欠条能改写命数，被迫卷入千年债局。",
    });
    expect(answers.protagonist).toEqual({ mode: "preset", value: "隐忍型天才" });
    expect(answers.goldenFinger).toEqual({ mode: "preset", value: "前世记忆" });
    expect(answers.worldModel).toEqual({ mode: "preset", value: "九州大陆修真界" });
    expect(answers.powerSystem).toEqual({ mode: "preset", value: "练气→筑基→金丹→元婴" });
    expect(answers.tone).toEqual({ mode: "preset", value: "冷峻质朴" });
    expect(answers.writingPhilosophy).toEqual({ mode: "preset", value: "建筑师派（先大纲后写作）" });
    expect(answers.platform).toEqual({ mode: "preset", value: "起点中文网" });
    expect(answers.chapterWordCount).toEqual({ mode: "preset", value: "3000字（标准）" });
    expect(answers.aiTasteLevel).toEqual({ mode: "preset", value: "零容忍（明显模板腔均需人工复核）" });
    expect(answers.writingMethod).toEqual({ mode: "preset", value: "snowflake" });
    expect(answers.storySkeleton?.value).toContain("第一次灾难");
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));

    // 保存成功后按五步标脏：填过的层标脏自己，下游步同步待对齐
    const editCalls = fetchJsonCalls.filter((call) => call.path.includes("/book-creation/steps/") && call.path.endsWith("/edits"));
    const editSteps = editCalls.map((call) => call.path.split("/steps/")[1]?.replace("/edits", ""));
    expect(editSteps).toContain("story-core");
    expect(editSteps).toContain("protagonist");
    expect(editSteps).toContain("volume-beats");
    expect(editSteps).not.toContain("chapter-scenes");
    for (const call of editCalls) {
      expect(call.init?.method).toBe("POST");
    }
  });

  it("轻量题材在第 2 层默认折叠世界观与力量体系，可按需展开", async () => {
    const { fireEvent, render, screen } = await import("@testing-library/react");
    const { NewBookGuide } = await import("./NewBookGuide");

    render(<NewBookGuide bookId="book-light" bookTitle="都市轻喜剧" onComplete={() => {}} />);

    fireEvent.click(screen.getByRole("button", { name: "都市" }));
    fireEvent.click(screen.getByTestId("guide-next-layer-btn"));

    expect(screen.queryByLabelText("故事发生在什么样的世界？")).toBeNull();
    fireEvent.click(screen.getByTestId("guide-world-optional-toggle"));
    expect(screen.getByLabelText("故事发生在什么样的世界？")).toBeTruthy();
  });

  it("有推荐时展示摘要屏，并在点确认后把 outcome 上抛", async () => {
    const { fireEvent, render, screen, waitFor } = await import("@testing-library/react");
    const { NewBookGuide } = await import("./NewBookGuide");
    postResult = {
      recommendedWritingSkills: [
        { name: "异能志怪-强化章节开头", reason: "新书前三章决定留存，先把开篇钩子立住" },
        { name: "异能志怪-输出番茄版", reason: "平台选了「番茄」" },
      ],
      matchedGenreCluster: "异能志怪",
    };
    const onComplete = vi.fn();

    render(<NewBookGuide bookId="book-1" bookTitle="灵潮纪元" onComplete={onComplete} />);
    fireEvent.click(screen.getByRole("button", { name: /全部跳过/ }));

    const summary = await waitFor(() => screen.getByTestId("new-book-guide-summary"));
    expect(summary.textContent).toContain("已按你的回答挑好 2 个写作技能");
    expect(summary.textContent).toContain("异能志怪-强化章节开头");
    expect(summary.textContent).toContain("新书前三章决定留存");
    expect(summary.textContent).toContain("还没有启用");
    expect(onComplete).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("new-book-guide-continue"));
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(onComplete.mock.calls[0]?.[0]).toMatchObject({ matchedGenreCluster: "异能志怪" });
  });

  it("没有推荐时不多一屏，直接完成", async () => {
    const { fireEvent, render, screen, waitFor } = await import("@testing-library/react");
    const { NewBookGuide } = await import("./NewBookGuide");
    postResult = { recommendedWritingSkills: [] };
    const onComplete = vi.fn();

    render(<NewBookGuide bookId="book-2" bookTitle="无名作品" onComplete={onComplete} />);
    fireEvent.click(screen.getByRole("button", { name: /全部跳过/ }));

    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("new-book-guide-summary")).toBeNull();
  });

  it("提交到 guided-setup 且带全部标准字段与 writingMethod", async () => {
    const { fireEvent, render, screen, waitFor } = await import("@testing-library/react");
    const { NewBookGuide } = await import("./NewBookGuide");
    render(<NewBookGuide bookId="book-3" bookTitle="测试书" onComplete={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /全部跳过/ }));

    await waitFor(() => expect(postCalls.length).toBe(1));
    expect(postCalls[0]?.path).toBe("/books/book-3/guided-setup");
    const answers = (postCalls[0]?.body as { answers: Record<string, unknown> }).answers;
    for (const field of [
      "genre",
      "premise",
      "protagonist",
      "goldenFinger",
      "worldModel",
      "powerSystem",
      "tone",
      "writingPhilosophy",
      "platform",
      "chapterWordCount",
      "aiTasteLevel",
      "writingMethod",
    ]) {
      expect(Object.keys(answers)).toContain(field);
    }
  });

  it("没有可用模型时只在建书向导提示本次发送失败", async () => {
    const { fireEvent, render, screen } = await import("@testing-library/react");
    const { NewBookGuide } = await import("./NewBookGuide");
    const onSendToNarrator = vi.fn().mockRejectedValue(new Error("还没有配置写作模型，请去设置配置。"));
    render(<NewBookGuide bookId="book-no-model" bookTitle="三方向测试" onComplete={vi.fn()} onSendToNarrator={onSendToNarrator} />);

    fireEvent.click(screen.getByTestId("guide-three-directions-1"));
    expect((await screen.findByRole("alert")).textContent).toBe("还没有配置写作模型，请去设置配置。");
    expect(onSendToNarrator).toHaveBeenCalledOnce();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("每层有「让叙述者帮我想 3 个方向」，发送的是求候选不代写的中文指令", async () => {
    const { fireEvent, render, screen } = await import("@testing-library/react");
    const { NewBookGuide } = await import("./NewBookGuide");

    const onSendToNarrator = vi.fn();
    render(<NewBookGuide bookId="book-5" bookTitle="三方向测试" onComplete={() => {}} onSendToNarrator={onSendToNarrator} />);

    // 第 1 层：先写点内容，再点三方向
    fireEvent.click(screen.getByRole("button", { name: "仙侠" }));
    fireEvent.change(screen.getByTestId("guide-premise-textarea"), {
      target: { value: "账房发现欠条能改命数。" },
    });
    fireEvent.click(screen.getByTestId("guide-three-directions-1"));

    expect(onSendToNarrator).toHaveBeenCalledTimes(1);
    const message = String(onSendToNarrator.mock.calls[0]?.[0] ?? "");
    expect(message).toContain("3 个差异化方向");
    expect(message).toContain("不要替我定稿");
    expect(message).toContain("账房发现欠条能改命数");

    // 切到第 2、3、4 层，三方向按钮都在
    fireEvent.click(screen.getByTestId("guide-layer-tab-2"));
    expect(screen.getByTestId("guide-three-directions-2")).toBeTruthy();
    fireEvent.click(screen.getByTestId("guide-layer-tab-3"));
    expect(screen.getByTestId("guide-three-directions-3")).toBeTruthy();
    fireEvent.click(screen.getByTestId("guide-layer-tab-4"));
    expect(screen.getByTestId("guide-three-directions-4")).toBeTruthy();
  });

  it("没传叙述者回调时不出现三方向按钮", async () => {
    const { render, screen } = await import("@testing-library/react");
    const { NewBookGuide } = await import("./NewBookGuide");

    render(<NewBookGuide bookId="book-6" bookTitle="无回调" onComplete={() => {}} />);
    expect(screen.queryByTestId("guide-three-directions-1")).toBeNull();
  });

  it("支持在题材页拉取最新扫榜热门题材并一键填入", async () => {
    const { fireEvent, render, screen, waitFor } = await import("@testing-library/react");
    const { NewBookGuide } = await import("./NewBookGuide");
    fetchResult = {
      analysis: {
        summary: {
          total_books: 36,
          top_categories: ["诡秘悬疑", "都市脑洞"],
        },
      },
    };
    render(<NewBookGuide bookId="book-4" bookTitle="测试扫榜" onComplete={() => {}} />);
    fireEvent.click(screen.getByTestId("new-book-guide-market-scan"));
    const hint = await waitFor(() => screen.getByTestId("new-book-guide-market-hint"));
    expect(hint.textContent).toContain("36 本在榜样本");
    fireEvent.click(screen.getByRole("button", { name: "诡秘悬疑" }));
    expect((screen.getByPlaceholderText(/输入你想写的类型/) as HTMLInputElement).value).toBe("诡秘悬疑");
  });
});

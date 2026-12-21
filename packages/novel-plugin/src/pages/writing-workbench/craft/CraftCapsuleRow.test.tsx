import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 规律胶囊行测试：
 * 1. 默认只露一行标题，点开就地展开「为什么 + 自查三问」；
 * 2. 「和叙述者讨论」把胶囊提问指令 + 当前输入预填到对话框（只追问不代写）；
 * 3. 没有该阶段胶囊或没有 bookId 时整块不渲染。
 */

import type { CraftCapsuleLite } from "./craft-capsule-client";

const capsuleFixture: CraftCapsuleLite = {
  id: "core-one-sentence",
  stage: "story-core",
  title: "一句话说清这本书讲什么",
  whyItBreaks: "一句话说不出来的故事核，后面每一步都是悬空的。",
  selfCheckQuestions: ["问一？", "问二？", "问三？"],
  aiCoachPrompt: "让作者用一句话说出这本书讲什么。只追问，不要替他写。",
};

const fetchJsonCalls: Array<{ path: string }> = [];
let capsulesResponse: unknown = { capsules: [capsuleFixture] };

vi.mock("@/hooks/use-api", () => ({
  fetchJson: (path: string) => {
    fetchJsonCalls.push({ path });
    return Promise.resolve(capsulesResponse);
  },
}));

beforeEach(async () => {
  fetchJsonCalls.length = 0;
  capsulesResponse = { capsules: [capsuleFixture] };
  const { cleanup } = await import("@testing-library/react");
  cleanup();
  const { resetCraftCapsuleCache } = await import("./craft-capsule-client");
  resetCraftCapsuleCache();
});

describe("CraftCapsuleRow 单行胶囊", () => {
  it("默认只露标题，点开才展开为什么与自查三问", async () => {
    const { fireEvent, render, screen } = await import("@testing-library/react");
    const { CraftCapsuleRow } = await import("./CraftCapsuleRow");

    render(<CraftCapsuleRow capsule={capsuleFixture} />);

    expect(screen.getByText("一句话说清这本书讲什么")).toBeTruthy();
    expect(screen.queryByText(/后面每一步都是悬空的/)).toBeNull();
    expect(screen.queryByText(/问一？/)).toBeNull();

    fireEvent.click(screen.getByText("一句话说清这本书讲什么"));
    expect(screen.getByText(/后面每一步都是悬空的/)).toBeTruthy();
    expect(screen.getByText(/问一？/)).toBeTruthy();
    expect(screen.getByText(/问三？/)).toBeTruthy();
  });

  it("「和叙述者讨论」把提问指令与当前输入一起预填到对话框", async () => {
    const { fireEvent, render, screen } = await import("@testing-library/react");
    const { CraftCapsuleRow } = await import("./CraftCapsuleRow");

    const onPrefillNarrator = vi.fn();
    render(
      <CraftCapsuleRow capsule={capsuleFixture} currentContent="账房发现欠条能改命数" onPrefillNarrator={onPrefillNarrator} />,
    );

    fireEvent.click(screen.getByTestId("craft-capsule-ask-core-one-sentence"));
    expect(onPrefillNarrator).toHaveBeenCalledTimes(1);
    const message = String(onPrefillNarrator.mock.calls[0]?.[0] ?? "");
    expect(message).toContain("只追问");
    expect(message).toContain("让作者用一句话说出这本书讲什么");
    expect(message).toContain("账房发现欠条能改命数");
  });

  it("没传叙述者回调时不出现讨论按钮", async () => {
    const { render, screen } = await import("@testing-library/react");
    const { CraftCapsuleRow } = await import("./CraftCapsuleRow");

    render(<CraftCapsuleRow capsule={capsuleFixture} />);
    expect(screen.queryByTestId("craft-capsule-ask-core-one-sentence")).toBeNull();
  });
});

describe("CraftCapsuleSection 按阶段分发", () => {
  it("只渲染对应 stage 的胶囊，其它阶段不出现", async () => {
    const { render, screen, waitFor } = await import("@testing-library/react");
    capsulesResponse = {
      capsules: [
        capsuleFixture,
        { ...capsuleFixture, id: "beats-value-flip", stage: "volume-beats", title: "卷末要有价值翻转" },
      ],
    };
    const { CraftCapsuleSection } = await import("./CraftCapsuleRow");

    render(<CraftCapsuleSection bookId="book-1" stage="volume-beats" />);

    await waitFor(() => expect(screen.getByText("卷末要有价值翻转")).toBeTruthy());
    expect(screen.queryByText("一句话说清这本书讲什么")).toBeNull();
    expect(fetchJsonCalls.some((call) => call.path.includes("/api/books/book-1/craft-capsules"))).toBe(true);
  });

  it("没有该阶段胶囊时整块不渲染", async () => {
    const { render, screen, waitFor } = await import("@testing-library/react");
    capsulesResponse = { capsules: [capsuleFixture] };
    const { CraftCapsuleSection } = await import("./CraftCapsuleRow");

    render(<CraftCapsuleSection bookId="book-1" stage="chapter-scenes" />);

    await waitFor(() => expect(fetchJsonCalls.length).toBeGreaterThan(0));
    expect(screen.queryByTestId("craft-capsule-section-chapter-scenes")).toBeNull();
  });
});

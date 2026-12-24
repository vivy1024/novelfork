import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkflowGraphRecipe } from "../../engine/workflows/workflow-graph";

const requestMock = vi.fn();

vi.mock("../workflows/workflow-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../workflows/workflow-api")>();
  return {
    ...actual,
    workflowRequest: (...args: unknown[]) => requestMock(...args),
  };
});

vi.mock("./workflow-canvas/WorkflowRecipeEditor", () => ({
  WorkflowRecipeEditor: ({ recipe, narratorId }: { recipe: WorkflowGraphRecipe; narratorId?: string }) => (
    <div data-testid="mock-recipe-editor" data-narrator-id={narratorId ?? ""}>{recipe.name}</div>
  ),
}));

vi.mock("./WorkflowTimelinePanel", () => ({
  buildWorkflowKickoffMessage: (name: string, ch: number) => `run ${name} #${ch}`,
  WorkflowTimelinePanel: () => <div data-testid="mock-timeline">日志</div>,
}));

vi.mock("../workflows/WorkflowSubagentRoster", () => ({
  WorkflowSubagentRoster: () => <div data-testid="mock-roster">帮手</div>,
}));

import { BookWorkflowStudio } from "./BookWorkflowStudio";

const sampleRecipe: WorkflowGraphRecipe = {
  schemaVersion: 2,
  id: "fanqie-xuanhuan-serial",
  name: "番茄玄幻连载",
  commandId: "/novel:fanqie-xuanhuan-serial",
  description: "标准写章流程",
  status: "published",
  revision: 0,
  resultStrategy: "formal-chapter",
  maxRetries: 1,
  nodes: [
    { id: "start", type: "start", label: "开始" },
    { id: "write", type: "step", label: "写正文", kind: "writer-generate", enabled: true },
    { id: "end", type: "end", label: "完成" },
  ],
  edges: [
    { id: "e1", source: "start", target: "write", kind: "next" },
    { id: "e2", source: "write", target: "end", kind: "next" },
  ],
};

beforeEach(() => {
  requestMock.mockReset();
  requestMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/workflow-recipes") && !init) {
      return {
        recipes: [sampleRecipe],
        ledgers: {
          [sampleRecipe.id]: {
            id: sampleRecipe.id,
            isBuiltin: true,
            head: 0,
            customized: false,
            ledgerRevision: 0,
            current: sampleRecipe,
            versions: [],
          },
        },
      };
    }
    if (url.endsWith("/workflow-default")) {
      return { recipeId: sampleRecipe.id, recipeName: sampleRecipe.name, storedRecipeId: null };
    }
    if (url.endsWith(`/workflow-recipes/${sampleRecipe.id}/export`)) {
      return {
        format: "novelfork-workflow-recipe",
        schemaVersion: 1,
        exportedAt: 1717000000000,
        recipe: sampleRecipe,
      };
    }
    if (url.endsWith("/workflow-recipes/import") && init?.method === "POST") {
      const imported: WorkflowGraphRecipe = {
        ...sampleRecipe,
        id: "fanqie-xuanhuan-serial-import",
        name: "番茄玄幻连载（导入）",
        revision: 1,
      };
      return {
        ok: true,
        renamed: true,
        recipe: imported,
        ledger: {
          id: imported.id,
          isBuiltin: false,
          head: 1,
          customized: true,
          ledgerRevision: 1,
          current: imported,
          versions: [],
        },
      };
    }
    return {};
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("BookWorkflowStudio 工作流方案", () => {
  it("画布只保留运行此方案，启动后切到日志并唤醒一次叙述者", async () => {
    const onSendToNarrator = vi.fn();
    render(<BookWorkflowStudio bookId="book-1" currentChapter={3} narratorId="nar-1" onSendToNarrator={onSendToNarrator} />);
    const run = await screen.findByRole("button", { name: /运行此方案/ });
    expect(screen.queryByTestId("wf-distill-from-session")).toBeNull();
    expect(screen.queryByTestId("mock-timeline")).toBeNull();
    fireEvent.click(run);
    await screen.findByTestId("mock-timeline");
    expect(screen.queryByRole("button", { name: /运行此方案/ })).toBeNull();
    expect(requestMock).toHaveBeenCalledWith("/api/books/book-1/workflow-runs", expect.objectContaining({ method: "POST" }));
    expect(onSendToNarrator).toHaveBeenCalledTimes(1);
    expect(onSendToNarrator).toHaveBeenCalledWith(`run ${sampleRecipe.name} #3`);
  });

  it("点击导出 JSON 调用 export 接口并触发下载提示", async () => {
    const createObjectURL = vi.fn(() => "blob:workflow-export");
    const revokeObjectURL = vi.fn();
    const prevCreate = URL.createObjectURL;
    const prevRevoke = URL.revokeObjectURL;
    Object.defineProperty(URL, "createObjectURL", { configurable: true, writable: true, value: createObjectURL });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, writable: true, value: revokeObjectURL });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);

    try {
      render(<BookWorkflowStudio bookId="book-1" currentChapter={3} narratorId="nar-1" />);
      await screen.findByTestId("mock-recipe-editor");

      fireEvent.click(screen.getByTestId("wf-studio-export-json"));

      await waitFor(() => expect(screen.getByTestId("wf-studio-notice").textContent).toContain("已导出方案"));
      expect(requestMock).toHaveBeenCalledWith("/api/books/book-1/workflow-recipes/fanqie-xuanhuan-serial/export");
      expect(createObjectURL).toHaveBeenCalled();
      expect(clickSpy).toHaveBeenCalled();
      expect(revokeObjectURL).toHaveBeenCalled();
    } finally {
      Object.defineProperty(URL, "createObjectURL", { configurable: true, writable: true, value: prevCreate });
      Object.defineProperty(URL, "revokeObjectURL", { configurable: true, writable: true, value: prevRevoke });
    }
  });

  it("选择 JSON 文件导入调用 import 接口并自动切到导入后的方案", async () => {
    render(<BookWorkflowStudio bookId="book-1" currentChapter={3} narratorId="nar-1" />);
    await screen.findByTestId("mock-recipe-editor");

    const fileInput = screen.getByTestId("wf-import-file-input") as HTMLInputElement;
    const pkgText = JSON.stringify({
      format: "novelfork-workflow-recipe",
      schemaVersion: 1,
      exportedAt: 1717000000000,
      recipe: sampleRecipe,
    });
    const file = new File([pkgText], "workflow.json", { type: "application/json" });
    Object.defineProperty(file, "text", { value: async () => pkgText });

    fireEvent.change(fileInput, { target: { files: [file] } });

    await waitFor(() =>
      expect(screen.getByTestId("wf-studio-notice").textContent).toContain("已自动重命名为 fanqie-xuanhuan-serial-import"),
    );
    expect(screen.getByTestId("mock-recipe-editor").textContent).toBe("番茄玄幻连载（导入）");
  });

  it("渲染工作流定位副标题并向编辑器透传 narratorId", async () => {
    render(<BookWorkflowStudio bookId="book-1" currentChapter={3} narratorId="nar-9" />);
    const editor = await screen.findByTestId("mock-recipe-editor");
    expect(screen.getByTestId("wf-studio-subtitle").textContent).toContain("把写作方法、改编剧本、漫剧制作做成可复用的工作流");
    expect(editor.getAttribute("data-narrator-id")).toBe("nar-9");
  });
});

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { renderToolResult } from "./registry";

const loreArtifact = {
  kind: "lore-update",
  id: "lore-1",
  bookId: "book-1",
  entryId: "entry-1",
  entryTitle: "林舟",
  category: "characters",
  reason: "突破筑基",
  fieldsPatch: { cultivation: "筑基" },
  before: { cultivation: "练气" },
};

vi.mock("@/hooks/use-api", () => ({
  fetchJson: vi.fn(async () => ({ ok: true })),
}));

import { fetchJson } from "@/hooks/use-api";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("设定改动候选卡", () => {
  it("按字段显示改前/改后，「采用」走 PUT fieldsPatch 不重写条目", async () => {
    render(<>{renderToolResult({
      toolName: "jingwei_write",
      result: { renderer: "jingwei.write", data: { artifact: loreArtifact } },
    })}</>);

    expect(screen.getByTestId("lore-update-reason").textContent).toContain("突破筑基");
    const fields = screen.getByTestId("lore-update-fields");
    expect(fields.textContent).toContain("cultivation");
    expect(fields.textContent).toContain("改前：练气");
    expect(fields.textContent).toContain("改后：筑基");

    fireEvent.click(screen.getByTestId("lore-update-apply"));
    await waitFor(() => expect(vi.mocked(fetchJson)).toHaveBeenCalledTimes(1));
    const [url, init] = vi.mocked(fetchJson).mock.calls[0]!;
    expect(url).toBe("/api/books/book-1/jingwei/entries/entry-1");
    expect((init as RequestInit).method).toBe("PUT");
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ fieldsPatch: { cultivation: "筑基" } });
    await waitFor(() => expect(screen.getByTestId("lore-update-applied")).toBeTruthy());
  });
});

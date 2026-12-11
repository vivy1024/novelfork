import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useIdeKeybindings, type IdeKeybindingActions } from "./use-ide-keybindings";

function actions(): IdeKeybindingActions & { save: ReturnType<typeof vi.fn>; toggleSidebar: ReturnType<typeof vi.fn> } {
  return {
    save: vi.fn(),
    closeTab: vi.fn(),
    toggleSidebar: vi.fn(),
    toggleChat: vi.fn(),
    nextTab: vi.fn(),
    prevTab: vi.fn(),
    switchView: vi.fn(),
  };
}

function pressInEditor(init: KeyboardEventInit): KeyboardEvent {
  const editor = document.createElement("div");
  editor.setAttribute("contenteditable", "true");
  document.body.appendChild(editor);
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  editor.dispatchEvent(event);
  return event;
}

describe("useIdeKeybindings", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("稿纸（contenteditable）里按 Ctrl+S 也保存，并拦下浏览器的另存网页", () => {
    const bound = actions();
    renderHook(() => useIdeKeybindings(bound));
    const event = pressInEditor({ key: "s", code: "KeyS", ctrlKey: true });
    expect(bound.save).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it("稿纸里的 Ctrl+B 留给编辑器加粗，不顺带收起侧栏", () => {
    const bound = actions();
    renderHook(() => useIdeKeybindings(bound));
    pressInEditor({ key: "b", code: "KeyB", ctrlKey: true });
    expect(bound.toggleSidebar).not.toHaveBeenCalled();
  });
});

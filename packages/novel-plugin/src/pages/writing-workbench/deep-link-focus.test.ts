import { afterEach, describe, expect, it } from "vitest";

import {
  DEEP_LINK_FOCUS_EVENT,
  emitDeepLinkFocus,
  takePendingDeepLinkFocus,
} from "./deep-link-focus";

describe("深链定位焦点（T2.3）", () => {
  afterEach(() => {
    // 清理可能残留的待办焦点
    for (const type of ["outline-volume", "foreshadow", "memory-chapter", "style-preset", "mechanism"] as const) {
      takePendingDeepLinkFocus(type);
    }
  });

  it("emit 同时广播窗口事件并缓住待办焦点", () => {
    const received: unknown[] = [];
    const listener = (event: Event) => received.push((event as CustomEvent).detail);
    window.addEventListener(DEEP_LINK_FOCUS_EVENT, listener);
    try {
      emitDeepLinkFocus({ type: "outline-volume", volumeIndex: 3 });
      expect(received).toEqual([{ type: "outline-volume", volumeIndex: 3 }]);
      // 面板晚挂载也能领取（懒挂载场景）
      expect(takePendingDeepLinkFocus("outline-volume")).toEqual({ type: "outline-volume", volumeIndex: 3 });
    } finally {
      window.removeEventListener(DEEP_LINK_FOCUS_EVENT, listener);
    }
  });

  it("领取按类型匹配：类型不符不取走，领取后即清除", () => {
    emitDeepLinkFocus({ type: "foreshadow", entryId: "hook-1" });
    // 其他类型的面板领取不到
    expect(takePendingDeepLinkFocus("memory-chapter")).toBeNull();
    // 匹配的类型领取成功
    expect(takePendingDeepLinkFocus("foreshadow")).toEqual({ type: "foreshadow", entryId: "hook-1" });
    // 领取后即清除，不会重复定位
    expect(takePendingDeepLinkFocus("foreshadow")).toBeNull();
  });

  it("新的焦点覆盖旧的待办焦点", () => {
    emitDeepLinkFocus({ type: "outline-volume", volumeIndex: 1 });
    emitDeepLinkFocus({ type: "memory-chapter", chapterNumber: 12 });
    expect(takePendingDeepLinkFocus("outline-volume")).toBeNull();
    expect(takePendingDeepLinkFocus("memory-chapter")).toEqual({ type: "memory-chapter", chapterNumber: 12 });
  });

  it("九类深链目标的五类定位焦点类型齐全", () => {
    // chapter / world-map / jingwei-entry / dissect-doc 走各自已有通道（页签+条目定位+文档事件）；
    // outline-volume / foreshadow / memory-chapter / style-preset / mechanism 经本模块送达。
    const types = ["outline-volume", "foreshadow", "memory-chapter", "style-preset", "mechanism"] as const;
    for (const type of types) {
      emitDeepLinkFocus({ type });
      expect(takePendingDeepLinkFocus(type), type).not.toBeNull();
    }
  });
});

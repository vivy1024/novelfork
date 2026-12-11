import { describe, expect, it } from "vitest";

import { narratorCannotSend } from "./model-availability";

describe("model-availability", () => {
  it("只有服务端明确给出 send=false 才算发不出去", () => {
    expect(narratorCannotSend({ capabilities: { read: true, send: false } })).toBe(true);
    expect(narratorCannotSend({ capabilities: { read: true, send: true } })).toBe(false);
    // 缺字段不猜，交给 Runtime 自己判。
    expect(narratorCannotSend({ capabilities: { read: true } })).toBe(false);
    expect(narratorCannotSend(null)).toBe(false);
  });

});

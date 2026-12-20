import { createStorageDatabase, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { persistNarrativeEvents } from "../narrative-memory/events.js";
import { chapterContentFingerprint, recordChapterSettlement } from "../narrative-memory/settlement-idempotency.js";
import {
  createWorldBeliefEvent, currentWorldBeliefsAt, readWorldBeliefs, WORLD_BELIEF_PREDICATE, WorldBeliefInputSchema,
  type WorldBeliefInput, type WorldBeliefObserver,
} from "./world-beliefs.js";

let storage: StorageDatabase;
beforeEach(() => { storage = createStorageDatabase({ databasePath: ":memory:" }); });
afterEach(() => storage.close());

const shen = { characterId: "ent:book:shen" };
const xu = { characterId: "ent:book:xu" };
const blocked = { routeId: "bridge", passable: false };
const open = { routeId: "bridge", passable: true };
const observed: WorldBeliefInput = {
  observer: shen, chapterNumber: 12, claim: blocked,
  source: "witness", action: "learn", evidenceText: "沈掌柜亲眼看见桥面坍塌。",
};

function event(id: string, changes: Partial<WorldBeliefInput> = {}) {
  return createWorldBeliefEvent({ id, bookId: "book", now: new Date(0), ...observed, ...changes });
}

function query(observer: WorldBeliefObserver, asOfChapter?: number, staleChapters?: number[], bookId = "book") {
  return readWorldBeliefs({ storage, bookId, observer, asOfChapter, staleChapters });
}

function bridgeStory() {
  persistNarrativeEvents(storage, [
    event("collapse", { observer: "objective", source: "narration", evidenceText: "桥已断。" }),
    event("saw"),
    event("误信旧信", {
      observer: xu, chapterNumber: 13, occurredChapter: 9, source: "letter", claim: open, action: "misbelief",
      sourceCharacterId: "秘密寄信人", evidenceText: "信说石桥能过。殊不知桥已断，埋伏已就绪。",
    }),
    event("revealed", {
      observer: "reader", chapterNumber: 14, occurredChapter: 12, source: "narration",
      evidenceText: "读者看见断桥，幕后黑手尚未披露。",
    }),
    event("corrected", {
      observer: xu, chapterNumber: 16, action: "correct", replacesEventId: "误信旧信",
      evidenceText: "许穗亲见断桥。她尚不知谁在埋伏。",
    }),
  ]);
}

describe("断桥：各自只知道自己在截止章能知道的事", () => {
  beforeEach(bridgeStory);

  it("作者并看客观状态和两人的独立依据，角色和读者原始响应不夹带真相标识、原文或引用", () => {
    storage.sqlite.exec("PRAGMA query_only = ON");
    expect(query("objective", 13).current).toEqual([expect.objectContaining({ eventId: "collapse", claim: blocked })]);
    expect(query("author", 13).current).toMatchObject([
      { observer: "objective", eventId: "collapse", claim: blocked, evidenceText: "桥已断。" },
      { observer: shen, eventId: "saw", source: "witness", claim: blocked },
      { observer: xu, eventId: "误信旧信", source: "letter", action: "misbelief", claim: open, occurredChapter: 9 },
    ]);
    expect(query(shen, 13).current).toEqual([{
      observer: shen, chapterNumber: 12, action: "learn", claim: blocked, source: "witness", summary: expect.stringContaining("亲眼所见"),
    }]);
    expect(JSON.stringify(query(shen, 13))).not.toMatch(/来信|许穗|letter|objective/);
    const letter = { observer: xu, chapterNumber: 13, source: "letter", action: "learn", claim: open, summary: expect.stringContaining("来信") };
    expect(query(xu, 13)).toEqual({ current: [letter], history: [letter] });
    expect(query(xu, 15)).toEqual(query(xu, 13));
    expect(JSON.stringify(query(xu, 15))).not.toMatch(/断|误信|埋伏|秘密|misbelief|false|objective|correct|不可通行/);
    expect(query("reader", 13)).toEqual({ current: [], history: [] });
    expect(query("reader", 14).current).toMatchObject([{ observer: "reader", chapterNumber: 14, claim: blocked }]);
    expect(JSON.stringify(query("reader", 14))).not.toMatch(/黑手|revealed|occurredChapter|evidenceText|objective|misbelief/);
  });

  it("写第 16 章前仍按来信，章末亲见，旧认知保留在历史里", () => {
    expect(query(xu, 15).current[0].claim).toEqual(open);
    const after = query(xu, 16);
    expect(after.current).toMatchObject([{ chapterNumber: 16, source: "witness", claim: blocked }]);
    expect(after.history.map((item) => item.claim)).toEqual([open, blocked]);
    expect(JSON.stringify(after)).not.toMatch(/埋伏|correct|misbelief|误信|纠正|replacesEventId|eventId/);
    expect(query("author").history.at(-1)).toMatchObject({
      eventId: "corrected", replacesEventId: "误信旧信", action: "correct", evidenceText: expect.stringContaining("许穗亲见"),
    });
  });

  it("旧稿失效不连坐后来独立证据；撤去纠正章时回到当时的依据", () => {
    expect(query("objective", 16, [12]).current).toEqual([]);
    expect(query(shen, 16, [12]).current).toEqual([]);
    expect(query("author", 16, [12]).history.map((v) => v.eventId)).toEqual(["误信旧信", "revealed", "corrected"]);
    expect(query(xu, 13, [12]).current[0].claim).toEqual(open);
    expect(query("reader", 14, [12]).current[0].claim).toEqual(blocked);
    expect(query(xu, 16, [12, 13]).current[0].claim).toEqual(blocked);
    expect(query(xu, 16, [16])).toEqual(query(xu, 15));
    expect(query("objective", 16).current[0].claim).toEqual(blocked);
  });
});

describe("认知事件校验与只读回放", () => {
  it("同章同人独立证据不去重；撤回仅影响指定记录，同名道路和地点不串槽", () => {
    const first = createWorldBeliefEvent({ bookId: "book", ...observed, now: new Date(0) });
    const second = createWorldBeliefEvent({ bookId: "book", ...observed, now: new Date(0), evidenceText: "沈掌柜又看到断裂处。" });
    expect(first.id).not.toEqual(second.id);
    expect(first).toMatchObject({ status: "applied", eventType: "world_fact_introduced", predicate: WORLD_BELIEF_PREDICATE });
    expect(first.object).not.toContain(first.evidenceText);
    const place = { locationId: "bridge", state: "戒严" };
    persistNarrativeEvents(storage, [first, second,
      event("place", { claim: place }),
      event("retract", { action: "retract", replacesEventId: second.id, chapterNumber: 13 }),
      event("doubt", { action: "doubt", claim: place, chapterNumber: 14, source: "inference" }),
    ]);
    expect(query("author", 12).current.map((v) => v.eventId)).toEqual([second.id, "place"]);
    expect(query("author", 13).current.map((v) => v.eventId)).toEqual([first.id, "place"]);
    expect(query("author", 14, [13]).current.map((v) => v.eventId)).toEqual([second.id, "doubt"]);
    expect(query(shen, 14).current).toMatchObject([{ claim: blocked }, { action: "doubt", claim: place }]);
    expect(query(shen, 14).history.map((v) => v.action)).toEqual(["learn", "learn", "learn", "retract", "doubt"]);
  });

  it("角色转述需要接收人自己的记录，转述不共享原话、发送者视角或后续判断", () => {
    persistNarrativeEvents(storage, [
      event("saw"),
      event("relay", {
        observer: xu, source: "hearsay", sourceCharacterId: shen.characterId, action: "relay", chapterNumber: 13,
        evidenceText: "沈掌柜说桥已断，没提他藏起的信。",
      }),
      event("reopened", { claim: open, chapterNumber: 13 }),
    ]);
    expect(query(xu, 12).current).toEqual([]);
    expect(query(xu, 13).current).toMatchObject([{ source: "hearsay", action: "relay", claim: blocked }]);
    expect(query(shen, 13).current).toMatchObject([{ claim: open }]);
    expect(query("author", 13).history[1].sourceCharacterId).toBe(shen.characterId);
    expect(JSON.stringify(query(xu, 13))).not.toMatch(/藏起|shen|亲眼所见/);
    expect(query("reader", 13).current).toEqual([]);
  });

  it("跨角色、跨对象、指向未来或说法不符的撤回不能改变任何人的认知", () => {
    persistNarrativeEvents(storage, [
      event("first"),
      event("wrong-person", { observer: xu, action: "retract", replacesEventId: "first" }),
      event("wrong-route", { claim: { ...blocked, routeId: "river" }, action: "retract", replacesEventId: "first" }),
      event("wrong-value", { claim: open, action: "retract", replacesEventId: "first" }),
      event("early", { action: "retract", replacesEventId: "later" }),
      event("later", { chapterNumber: 13, observer: "reader" }),
    ]);
    expect(query("author", 13).history.map((v) => v.eventId)).toEqual(["first", "later"]);
    expect(query(xu, 13)).toEqual({ current: [], history: [] });
  });

  it("倒叙不会提前获悉，后来披露的旧事不覆盖更新的客观状态", () => {
    persistNarrativeEvents(storage, [
      event("new", { observer: "objective" }),
      event("old", { observer: "objective", claim: open, occurredChapter: 9, chapterNumber: 13 }),
      event("told", { observer: "reader", claim: open, occurredChapter: 9, chapterNumber: 13 }),
    ]);
    expect(query("reader", 12).current).toEqual([]);
    expect(query("reader", 13).current[0].claim).toEqual(open);
    expect(query("objective", 13).current[0].claim).toEqual(blocked);
    expect(query("objective", 13).history.map((v) => v.eventId)).toEqual(["new", "old"]);
  });

  it("只取本书、可用时点、指定角色 ID、有效且已应用的显式记录", () => {
    const malformed = event("bad");
    persistNarrativeEvents(storage, [
      event("valid"),
      { ...event("other", { claim: open }), bookId: "other-book" },
      { ...event("pending"), status: "pending" }, { ...event("rejected"), status: "rejected" },
      { ...event("old"), predicate: "听说", object: "桥已断" },
      { ...event("other-type"), eventType: "location_changed" },
      { ...event("spoof-agent"), source: "agent" }, { ...event("spoof-settle"), source: "settle" },
      { ...malformed, object: "{坏数据" },
      { ...event("extra"), object: JSON.stringify({ ...JSON.parse(malformed.object), summary: "真相" }) },
      { ...event("forged"), object: JSON.stringify({ ...JSON.parse(malformed.object), observer: xu }) },
    ]);
    expect(query("author").history.map((v) => v.eventId)).toEqual(["valid"]);
    expect(query(shen, 12, [], "other-book").current[0].claim).toEqual(open);
    expect(query(shen, 12).current[0].claim).toEqual(blocked);
    expect(query({ characterId: "沈掌柜" }, 12).current).toEqual([]);
    expect(query("author", 0).history).toEqual([]);
    expect(query(shen).history).toEqual([]);
    expect(query(shen, Number.NaN).history).toEqual([]);
    expect(query(shen, 11).history).toEqual([]);
  });

  it("客观历史按到达章纯回放，与逐章查询的替代、撤回及独立证据一致", () => {
    persistNarrativeEvents(storage, [
      event("closed", { observer: "objective" }),
      event("again", { observer: "objective", chapterNumber: 13 }),
      event("correct", { observer: "objective", chapterNumber: 14, action: "correct", replacesEventId: "again", claim: open }),
      event("undo", { observer: "objective", chapterNumber: 15, action: "retract", replacesEventId: "correct", claim: open }),
      event("undo-first", { observer: "objective", chapterNumber: 16, action: "retract", replacesEventId: "closed" }),
    ]);
    const history = query("author").history;
    const objective = query("objective").history;
    expect(history[0].observerName).toBe("客观记录");
    expect(objective[0]).not.toHaveProperty("observerName");
    for (const chapter of [0, 11, 12, 13, 14, 15, 16]) {
      expect(currentWorldBeliefsAt(history, chapter)).toEqual(query("author", chapter).current);
      expect(currentWorldBeliefsAt(objective, chapter)).toEqual(query("objective", chapter).current);
    }
    expect(currentWorldBeliefsAt(history, 14)[0].claim).toEqual(open);
    expect(currentWorldBeliefsAt(history, 15)[0].eventId).toBe("closed");
    expect(currentWorldBeliefsAt(history, 16)).toEqual([]);
    expect(currentWorldBeliefsAt(history, Number.NaN)).toEqual([]);
  });

  it("结算指纹绑定本书和获悉章，旧章重结算不会让旧依据复活或牵连独立证据", () => {
    const before = chapterContentFingerprint("第十二章，桥断了。");
    const after = chapterContentFingerprint("第十二章，桥安然无恙。");
    const settle = (bookId: string, contentFingerprint: string) => recordChapterSettlement(storage, {
      bookId, chapterNumber: 12, contentFingerprint, eventIds: [], settledAt: new Date(0).toISOString(),
    });
    const input = { ...observed, bookId: "book", contentFingerprint: before };
    persistNarrativeEvents(storage, [
      createWorldBeliefEvent(input),
      event("later", { observer: "reader", chapterNumber: 14, occurredChapter: 12 }),
    ]);
    expect(query(shen, 12).current).toEqual([]);
    settle("book", before);
    expect(query(shen, 12).current[0].claim).toEqual(blocked);
    expect(JSON.stringify(query("author"))).not.toContain(before);
    expect(query(shen, 12, [12]).current).toEqual([]);
    settle("other-book", before);
    settle("book", after);
    expect(query(shen, 12).current).toEqual([]);
    expect(query("author").history.map((view) => view.eventId)).toEqual(["later"]);
    persistNarrativeEvents(storage, [createWorldBeliefEvent({ ...input, contentFingerprint: after, claim: open, evidenceText: "桥安然无恙。" })]);
    expect(query(shen, 12).current[0].claim).toEqual(open);
    expect(query("reader", 14).current[0].claim).toEqual(blocked);
    expect(WorldBeliefInputSchema.safeParse({ ...observed, contentFingerprint: before }).success).toBe(false);
  });

  it("旧书无表不建表；输入拒绝混合目标、缺失证据、越时和无目标撤回", () => {
    storage.sqlite.exec("PRAGMA query_only = ON");
    expect(query("author")).toEqual({ current: [], history: [] });
    expect(storage.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name = 'narrative_event'").get()).toBeUndefined();
    for (const change of [
      { claim: { ...open, locationId: "x", state: "戒严" } }, { claim: { ...open, passable: "是" } },
      { evidenceText: "  " }, { observer: "author" }, { observer: { characterId: "" } },
      { occurredChapter: 13 }, { chapterNumber: 0 }, { action: "retract" }, { observer: "objective", action: "misbelief" },
    ]) expect(WorldBeliefInputSchema.safeParse({ ...observed, ...change }).success).toBe(false);
  });
});

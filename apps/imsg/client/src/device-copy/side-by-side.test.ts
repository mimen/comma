import { describe, expect, test } from "bun:test";
import { fakeClock } from "./clock.fixture";
import {
  canonicalCompareJson,
  compareKeys,
  createSideBySide,
  hashConversationId,
  LONG_DIFF_MS,
  normalizeForCompare,
  SIDE_BY_SIDE_KEY,
  type SideBySideRecord,
  type SideBySideStore,
} from "./side-by-side";

function memoryStore(): SideBySideStore & { raw(): string | null } {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
    raw: () => data.get(SIDE_BY_SIDE_KEY) ?? null,
  };
}

describe("side-by-side comparator", () => {
  test("clean matches record counts, platforms, and hashed IDs without leaking raw text, names, or IDs, and ignore gmail.historyId", () => {
    const store = memoryStore();
    const clock = fakeClock();
    const sbs = createSideBySide({ store, now: clock.now, after: clock.after, flushAfterMs: 0 });

    const secretText = "SUPER_SECRET_MESSAGE_TEXT_42";
    const secretName = "Secret Person Name";
    const rawConvId = "conv-raw-secret-id-99";

    const copyRow = {
      _id: rawConvId,
      platform: "gmail",
      displayName: secretName,
      lastMessage: { text: secretText, dateCreated: 1000 },
      gmail: { subject: "Confidential", historyId: "11111" },
    };
    const liveRow = {
      gmail: { historyId: "99999", subject: "Confidential" },
      lastMessage: { dateCreated: 1000, text: secretText },
      displayName: secretName,
      platform: "gmail",
      _id: rawConvId,
    };

    expect(normalizeForCompare(copyRow)).toEqual(normalizeForCompare(liveRow));

    const first = sbs.compare({
      key: `messages:${rawConvId}:50`,
      conversationIds: [rawConvId],
      platforms: ["gmail"],
      copyValue: [copyRow],
      liveValue: [liveRow],
      ready: true,
    });
    expect(first).toEqual({ useCopy: true, differed: false, fallenBack: false });

    // Re-comparing the identical pair on an unrelated render does not inflate comparison counts.
    sbs.compare({
      key: `messages:${rawConvId}:50`,
      conversationIds: [rawConvId],
      platforms: ["gmail"],
      copyValue: [copyRow],
      liveValue: [liveRow],
      ready: true,
    });

    // A second platform conversation increments totals cleanly.
    const second = sbs.compare({
      key: "messages:conv-imsg-1:50",
      conversationIds: ["conv-imsg-1", "conv-slack-1"],
      platforms: ["imessage", "slack"],
      copyValue: [{ _id: "m1", text: "hi" }],
      liveValue: [{ _id: "m1", text: "hi" }],
      ready: true,
    });
    expect(second.useCopy).toBe(true);

    const serialized = store.raw()!;
    expect(serialized).not.toContain(secretText);
    expect(serialized).not.toContain(secretName);
    expect(serialized).not.toContain(rawConvId);
    expect(serialized).not.toContain("conv-imsg-1");

    const parsed = JSON.parse(serialized) as SideBySideRecord;
    const day = Object.values(parsed.days)[0]!;
    expect(day.comparisons).toBe(2);
    expect(day.conversations).toContain(hashConversationId(rawConvId));
    expect(day.conversations).toHaveLength(3);
    expect(day.platforms).toEqual({ imessage: 1, slack: 1, gmail: 1 });
    expect(day.shortDiffs).toBe(0);
    expect(day.longDiffs).toBe(0);
    expect(parsed.fallenBackAt).toBeUndefined();
  });

  test("transient difference under 10 s corrects screen to live value and counts shortDiffs without tripping fallback", () => {
    const store = memoryStore();
    const clock = fakeClock();
    const sbs = createSideBySide({ store, now: clock.now, after: clock.after, flushAfterMs: 0 });
    let notified = 0;
    sbs.subscribe(() => { notified++; });

    const diff = sbs.compare({
      key: "conversations",
      conversationIds: ["c1"],
      platforms: ["imessage"],
      copyValue: [{ _id: "c1", unreadCount: 1 }],
      liveValue: [{ _id: "c1", unreadCount: 0 }],
      ready: true,
    });
    expect(diff).toEqual({ useCopy: false, differed: true, fallenBack: false });
    expect(sbs.isFallenBack()).toBe(false);

    // 4 seconds later, copy catches up — resolves as a shortDiff, no fallback.
    clock.advance(4_000);
    const healed = sbs.compare({
      key: "conversations",
      conversationIds: ["c1"],
      platforms: ["imessage"],
      copyValue: [{ _id: "c1", unreadCount: 0 }],
      liveValue: [{ _id: "c1", unreadCount: 0 }],
      ready: true,
    });
    expect(healed).toEqual({ useCopy: true, differed: false, fallenBack: false });
    expect(sbs.isFallenBack()).toBe(false);
    expect(notified).toBe(0);

    // Advancing past 10 s after healing must NOT fire a stale timer.
    clock.advance(LONG_DIFF_MS + 5_000);
    expect(sbs.isFallenBack()).toBe(false);

    const day = Object.values(sbs.readRecord().days)[0]!;
    expect(day.shortDiffs).toBe(1);
    expect(day.longDiffs).toBe(0);
  });

  test("planted difference lasting over 10 s while connected automatically trips fallback and persists fallenBackAt", () => {
    const store = memoryStore();
    const clock = fakeClock();
    const sbs = createSideBySide({ store, now: clock.now, after: clock.after, flushAfterMs: 0 });
    let fallbackEvents = 0;
    sbs.subscribe(() => {
      if (sbs.isFallenBack()) fallbackEvents++;
    });

    // Plant a mismatch on "conversations" even though copy and live payloads are identical.
    sbs.plantDifference("conversations");
    const duringDiff = sbs.compare({
      key: "conversations",
      conversationIds: ["c1"],
      platforms: ["imessage"],
      copyValue: [{ _id: "c1", text: "same" }],
      liveValue: [{ _id: "c1", text: "same" }],
      ready: true,
    });
    expect(duringDiff).toEqual({ useCopy: false, differed: true, fallenBack: false });

    // At 9.9 s, still not fallen back.
    clock.advance(LONG_DIFF_MS - 100);
    expect(sbs.isFallenBack()).toBe(false);

    // Crossing 10 s trips automatic fallback even with no further compare() calls.
    clock.advance(200);
    expect(sbs.isFallenBack()).toBe(true);
    expect(fallbackEvents).toBe(1);

    const persisted = JSON.parse(store.raw()!) as SideBySideRecord;
    expect(persisted.fallenBackAt).toBeTypeOf("number");
    const day = Object.values(persisted.days)[0]!;
    expect(day.longDiffs).toBe(1);
    expect(day.fallenBackAt).toBe(persisted.fallenBackAt);

    // Subsequent sessions reading the same storage remain fallen back until cleared.
    const reloaded = createSideBySide({ store, now: clock.now, after: clock.after, flushAfterMs: 0 });
    expect(reloaded.isFallenBack()).toBe(true);
    expect(reloaded.compare({
      key: "conversations",
      copyValue: [],
      liveValue: [],
      ready: true,
    })).toEqual({ useCopy: false, differed: false, fallenBack: true });
  });

  test("a list compared again at every draw reads nothing twice, counts once, and still falls back after 10 s", () => {
    const clock = fakeClock();
    const sbs = createSideBySide({ store: null, now: clock.now, after: clock.after, flushAfterMs: 0 });
    let read = 0;
    let listed = 0;
    const row = (id: number, text: string) => ({ _id: `c${id}`, get text() { read++; return text; } });
    const shared = Array.from({ length: 100 }, (_, id) => row(id, "same"));
    const liveValue = [...shared, row(100, "new")];
    const draw = (copyValue: unknown[]) => sbs.compare({
      key: "conversations", conversationIds: () => { listed++; return shared.map(({ _id }) => _id); }, platforms: ["imessage"], copyValue, liveValue, ready: true,
    });
    const copyValue = [...shared, row(100, "old")];
    expect(draw(copyValue)).toEqual({ useCopy: false, differed: true, fallenBack: false });
    expect(read).toBe(102);
    expect(listed).toBe(1);
    for (let second = 0; second < 9; second++) {
      clock.advance(1000);
      expect(draw(copyValue)).toEqual({ useCopy: false, differed: true, fallenBack: false });
    }
    expect({ read, listed }).toEqual({ read: 102, listed: 1 });
    clock.advance(1100);
    expect(sbs.isFallenBack()).toBe(true);
    expect(sbs.readRecord().days["2026-12-23"]).toMatchObject({ comparisons: 1, longDiffs: 1, conversations: shared.map(({ _id }) => hashConversationId(_id)) });
  });

  test("a value that changed is read again, whichever side it came from", () => {
    const sbs = createSideBySide({ store: null, flushAfterMs: 0 });
    const says = (text: string) => [{ _id: "c1", text }];
    const compare = (copyValue: unknown, liveValue: unknown) => sbs.compare({ key: "conversations", copyValue, liveValue, ready: true }).useCopy;
    const [copy, live] = [says("hi"), says("hi")];
    expect(compare(copy, live)).toBe(true);
    expect(compare(copy, says("edited"))).toBe(false);
    expect(compare(says("edited"), says("edited"))).toBe(true);
    expect(compare(says("older"), says("edited"))).toBe(false);
    expect(compare(copy, live)).toBe(true);
  });

  test("disconnecting cancels active diff timers so offline gaps never trip fallback", () => {
    const store = memoryStore();
    const clock = fakeClock();
    const sbs = createSideBySide({ store, now: clock.now, after: clock.after, flushAfterMs: 0 });

    sbs.compare({
      key: "conversations",
      copyValue: [{ _id: "c1", unreadCount: 1 }],
      liveValue: [{ _id: "c1", unreadCount: 0 }],
      ready: true,
    });
    clock.advance(5_000);
    // Network drops.
    sbs.setReady(false);
    clock.advance(20_000);
    expect(sbs.isFallenBack()).toBe(false);
  });

  const differ = { key: "conversations", copyValue: [{ _id: "c1", unreadCount: 1 }], liveValue: [{ _id: "c1", unreadCount: 0 }], ready: true };

  test("a machine that falls asleep between the server's answer and the copy's has found no lasting difference", () => {
    for (const asleep of [30_000, 3_600_000]) {
      const clock = fakeClock();
      const sbs = createSideBySide({ store: null, now: clock.now, after: clock.after, flushAfterMs: 0 });
      const compare = (copyValue: string) => sbs.compare({ key: "conversations", copyValue: [copyValue], liveValue: ["new"], ready: true });
      compare("old");
      clock.sleep(asleep);
      expect(compare("new")).toMatchObject({ useCopy: true });
      expect(sbs.isFallenBack()).toBe(false);

      // One that is still there after waking has its ten seconds from then on, whether a screen or the timer notices first.
      for (const first of ["screen", "timer"]) {
        sbs.clearFallback();
        compare("old");
        clock.sleep(asleep);
        if (first === "screen") compare("old"); else clock.advance(0);
        clock.advance(9_000);
        expect(sbs.isFallenBack()).toBe(false);
        clock.advance(1_100);
        expect(sbs.isFallenBack()).toBe(true);
      }
    }
  });

  test("a timer that goes off half a second late is no sleep", () => {
    const clock = fakeClock();
    const sbs = createSideBySide({ store: null, now: clock.now, after: clock.after, flushAfterMs: 0 });
    sbs.compare(differ);
    clock.sleep(10_500);
    clock.advance(0);
    expect(sbs.isFallenBack()).toBe(true);
  });

  /** A copy that has not had everything for a moment until the test says so, and what a screen makes of it. */
  function unsettled() {
    const clock = fakeClock();
    let looks = 0;
    const after: typeof clock.after = (ms, run) => clock.after(ms, () => { looks++; run(); });
    const sbs = createSideBySide({ store: memoryStore(), now: clock.now, after, flushAfterMs: 0 });
    let settled = false;
    sbs.countWhile(() => settled);
    return {
      clock, sbs,
      looks: () => looks,
      settle: (next: boolean) => { settled = next; },
      draw: (copyValue: string, liveValue: string, key = "conversations") => sbs.compare({ key, copyValue: [copyValue], liveValue: [liveValue], ready: true }).useCopy,
      state: () => {
        const { gaveWay = 0, longDiffs = 0 } = Object.values(sbs.readRecord().days)[0] ?? {};
        return { aside: sbs.isLeftBehind(), forGood: sbs.isFallenBack(), gaveWay, longDiffs };
      },
    };
  }

  test("a copy that differs for ten seconds and still lacks something is set aside, and used again once it is level and agrees", () => {
    const { clock, settle, draw, state } = unsettled();
    draw("old", "new");
    clock.advance(4_000);
    draw("another", "one", "conversation:c1");
    clock.advance(5_999);
    expect(state()).toEqual({ aside: false, forGood: false, gaveWay: 0, longDiffs: 0 });
    draw("one", "one", "conversation:c1");
    clock.advance(1);
    expect(state()).toEqual({ aside: true, forGood: false, gaveWay: 1, longDiffs: 0 });
    expect(draw("same", "same", "conversation:c2"), "the server's answer is shown wherever there is one").toBe(false);
    clock.advance(50_000);
    expect(draw("new", "new")).toBe(false);
    clock.advance(5_000);
    expect(state().aside, "it agrees and still lacks something").toBe(true);
    settle(true);
    clock.advance(1_000);
    expect(draw("new", "new")).toBe(true);
    clock.advance(60_000);
    expect(state()).toEqual({ aside: false, forGood: false, gaveWay: 1, longDiffs: 0 });
  });

  test("the screens are told once that a copy is set aside and once that it is used again, though they compare again at every word", () => {
    const { clock, sbs, looks, settle, draw } = unsettled();
    const heard: boolean[] = [];
    let copy = "old";
    sbs.subscribe(() => {
      heard.push(sbs.isLeftBehind());
      for (let i = 0; i < 3; i++) draw(copy, "new");
    });
    draw(copy, "new");
    clock.advance(70_000);
    expect({ heard, looks: looks() }, "and it is looked at once a second").toEqual({ heard: [true], looks: 61 });
    copy = "new";
    draw(copy, "new");
    settle(true);
    clock.advance(70_000);
    expect({ heard, looks: looks() }, "and no longer once there is nothing to look at").toEqual({ heard: [true, false], looks: 62 });
  });

  test("a copy that is level and still differs is given up for good right away, and a new difference gets ten seconds of its own", () => {
    const wrong = unsettled();
    wrong.draw("wrong", "right");
    wrong.clock.advance(15_000);
    wrong.settle(true);
    wrong.clock.advance(1_000);
    expect(wrong.state()).toEqual({ aside: false, forGood: true, gaveWay: 1, longDiffs: 1 });

    const { clock, settle, draw, state } = unsettled();
    draw("old", "new");
    clock.advance(15_000);
    draw("new", "new");
    // Settled here at once, and on the server a moment later.
    draw("new, settled", "new");
    settle(true);
    clock.advance(9_000);
    expect(state()).toMatchObject({ aside: true, forGood: false });
    draw("new, settled", "new, settled");
    clock.advance(1_000);
    expect(state()).toEqual({ aside: false, forGood: false, gaveWay: 1, longDiffs: 0 });
  });

  test("of several differences the oldest one still there decides", () => {
    const { clock, settle, draw, state } = unsettled();
    settle(true);
    for (const key of ["first", "second", "third"]) {
      draw("wrong", "right", key);
      clock.advance(3_000);
    }
    draw("right", "right", "first");
    clock.advance(3_999);
    expect(state().forGood, "12.999 s after the first, 9.999 s after the second").toBe(false);
    clock.advance(1);
    expect(state().forGood).toBe(true);
  });

  test("a copy set aside stays so while the machine sleeps or the connection is gone, and neither says that it is wrong", () => {
    for (const gap of ["sleep", "connection"]) for (const right of [true, false]) {
      const { clock, sbs, settle, draw, state } = unsettled();
      draw("old", "new");
      clock.advance(11_000);
      // Level just before, and its rows have not come yet.
      settle(true);
      if (gap === "sleep") clock.sleep(3_600_000);
      else {
        sbs.setReady(false);
        clock.advance(3_600_000);
        sbs.caughtUp();
      }
      clock.advance(0);
      expect(state()).toEqual({ aside: true, forGood: false, gaveWay: 1, longDiffs: 0 });
      draw(right ? "new" : "old", "new");
      clock.advance(9_000);
      expect(state()).toEqual({ aside: !right, forGood: false, gaveWay: 1, longDiffs: 0 });
      clock.advance(2_000);
      expect(state()).toEqual({ aside: false, forGood: !right, gaveWay: 1, longDiffs: right ? 0 : 1 });
    }
  });

  test("after a lost connection a copy set aside is looked at again, whether a screen or the copy itself says that it is back", () => {
    for (const back of ["screen", "copy"]) {
      const { clock, sbs, settle, draw, state } = unsettled();
      draw("old", "new");
      clock.advance(11_000);
      sbs.setReady(false);
      settle(true);
      clock.advance(60_000);
      expect(state().aside).toBe(true);
      if (back === "screen") draw("new", "new"); else sbs.caughtUp();
      clock.advance(1_000);
      expect(state()).toEqual({ aside: false, forGood: false, gaveWay: 1, longDiffs: 0 });
    }
  });

  test("a copy set aside is used again when the conversation that differed is closed, since nothing can compare it any more, and compared anew when it is opened again", () => {
    const { clock, sbs, settle, draw, state } = unsettled();
    draw("wrong", "right", "messages:c1:50");
    clock.advance(11_000);
    sbs.clearKey("messages:c1:50");
    clock.advance(5_000);
    expect(state().aside).toBe(true);
    settle(true);
    clock.advance(1_000);
    expect(state()).toEqual({ aside: false, forGood: false, gaveWay: 1, longDiffs: 0 });
    clock.advance(60_000);
    // The very same two answers as before it was closed.
    expect(draw("wrong", "right", "messages:c1:50"), "the server's answer is shown at once").toBe(false);
    clock.advance(9_999);
    expect(state().forGood, "it gets ten seconds of its own").toBe(false);
    clock.advance(1);
    expect(state()).toEqual({ aside: false, forGood: true, gaveWay: 1, longDiffs: 1 });
  });

  test("a copy that first differs and then falls behind has given way once", () => {
    const { clock, sbs, draw, state } = unsettled();
    draw("old", "new");
    clock.advance(11_000);
    sbs.setReady(false);
    sbs.behind(() => true);
    clock.advance(20_000);
    expect(state()).toEqual({ aside: true, forGood: false, gaveWay: 1, longDiffs: 0 });
  });

  test("a copy is left behind after ten seconds with a connection, and not after two with a gap between them", () => {
    const clock = fakeClock();
    const sbs = createSideBySide({ store: null, now: clock.now, after: clock.after, flushAfterMs: 0 });
    let online = true;
    const pass = (seconds: number) => { for (let i = 0; i < seconds; i++) clock.advance(1_000); };
    sbs.behind(() => online);
    pass(1);
    online = false;
    pass(8);
    online = true;
    sbs.behind(() => online);
    pass(9);
    expect(sbs.isLeftBehind()).toBe(false);
    pass(1);
    expect(sbs.isLeftBehind()).toBe(true);
    sbs.caughtUp();
    expect(sbs.isLeftBehind()).toBe(false);
  });

  test("a server running other view code is corrected on screen but never counted or taken for a fault", () => {
    const store = memoryStore();
    const clock = fakeClock();
    const sbs = createSideBySide({ store, now: clock.now, after: clock.after, flushAfterMs: 0, views: "page" });
    sbs.setServer({ views: "page", version: 3 });
    // Convex is pushed first: its rows arrive, and then the word that it changed.
    expect(sbs.compare(differ)).toMatchObject({ useCopy: false, differed: true });
    sbs.setServer({ views: "newer", version: 3 });
    const before = store.raw();
    clock.advance(LONG_DIFF_MS * 60);
    expect(sbs.compare(differ)).toEqual({ useCopy: false, differed: true, fallenBack: false });
    expect(sbs.compare({ ...differ, liveValue: differ.copyValue })).toEqual({ useCopy: true, differed: false, fallenBack: false });
    expect(sbs.isFallenBack()).toBe(false);
    expect(store.raw()).toBe(before);

    // An older server that cannot say what it runs is treated the same way.
    sbs.setServer(null);
    sbs.compare(differ);
    clock.advance(LONG_DIFF_MS * 2);
    expect(sbs.isFallenBack()).toBe(false);

    // On the same code again, a lasting difference is a fault again.
    sbs.setServer({ views: "page", version: 3 });
    sbs.compare(differ);
    clock.advance(LONG_DIFF_MS + 100);
    expect(sbs.isFallenBack()).toBe(true);
  });

  test("before the server has said anything, a lasting difference still ends the use of the copy", () => {
    const clock = fakeClock();
    const sbs = createSideBySide({ store: null, now: clock.now, after: clock.after, flushAfterMs: 0 });
    sbs.compare(differ);
    clock.advance(LONG_DIFF_MS + 100);
    expect(sbs.isFallenBack()).toBe(true);
  });

  test("a fallen back device reads its copy again only when the copy version is raised, reloads included", () => {
    const store = memoryStore();
    const clock = fakeClock();
    const open = () => createSideBySide({ store, now: clock.now, after: clock.after, flushAfterMs: 0, views: "page" });
    const first = open();
    first.setServer({ views: "page", version: 3 });
    first.compare(differ);
    clock.advance(LONG_DIFF_MS + 100);
    expect(first.isFallenBack()).toBe(true);
    first.setServer({ views: "page", version: 3 });
    expect(first.isFallenBack()).toBe(true);

    const second = open();
    second.setServer({ views: "newer", version: 3 });
    expect(second.isFallenBack()).toBe(true);
    let told = 0;
    second.subscribe(() => { told++; });
    second.setServer({ views: "newer", version: 4 });
    expect(second.isFallenBack()).toBe(false);
    expect(told).toBe(1);
    expect(open().isFallenBack()).toBe(false);
    const day = Object.values((JSON.parse(store.raw()!) as SideBySideRecord).days)[0]!;
    expect(day.longDiffs, "the day it fell back stays on record").toBe(1);
    expect(day.fallenBackAt).toBeTypeOf("number");
  });

  test("a device that fell back before hearing the version waits for the next raise", () => {
    const store = memoryStore();
    const clock = fakeClock();
    const sbs = createSideBySide({ store, now: clock.now, after: clock.after, flushAfterMs: 0, views: "page" });
    sbs.compare(differ);
    clock.advance(LONG_DIFF_MS + 100);
    sbs.setServer({ views: "page", version: 7 });
    expect(sbs.isFallenBack()).toBe(true);
    sbs.setServer({ views: "page", version: 8 });
    expect(sbs.isFallenBack()).toBe(false);
  });
});

describe("compareKeys", () => {
  const row = (id: number, text = "hi") => ({ _id: `c${id}`, lastMessage: { text, dateCreated: id }, gmail: { historyId: `${Math.random()}`, subject: "s" }, gone: undefined });
  const equal = (a: unknown, b: unknown) => { const [x, y] = compareKeys(a, b); return x === y; };

  test("says two answers are equal exactly when their canonical JSON is", () => {
    const rows = [row(1), row(2), row(3)];
    const cases: [unknown, unknown][] = [
      [rows, [row(1), row(2), row(3)]],
      [rows, [row(1), row(2, "edited"), row(3)]],
      [rows, [row(2), row(1), row(3)]],
      [rows, [row(1), row(2)]],
      [rows, []],
      [{ rows, done: true }, { done: true, rows: [row(1), row(2), row(3)] }],
      [{ rows, done: true }, { rows, done: false }],
      [{ rows, done: true }, { rows }],
      [{ rows: [], done: true }, []],
      [row(1), row(1)],
      [null, row(1)],
      [null, null],
    ];
    for (const [a, b] of cases) expect(equal(a, b), JSON.stringify([a, b])).toBe(canonicalCompareJson(a) === canonicalCompareJson(b));
  });

  test("reads only the rows that changed since the last time", () => {
    let read = 0;
    const counted = (id: number) => ({ _id: `r${id}`, get text() { read++; return "hi"; } });
    const rows = Array.from({ length: 500 }, (_, id) => counted(id));
    compareKeys(rows, rows);
    expect(read).toBe(500);
    compareKeys([...rows.slice(0, 499), counted(999)], rows);
    expect(read).toBe(501);
  });
});

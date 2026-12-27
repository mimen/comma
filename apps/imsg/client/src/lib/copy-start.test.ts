import { afterEach, describe, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createCopyRuntime } from "@/device-copy/boot";
import { fakeClock } from "@/device-copy/clock.fixture";
import type { CopyLink } from "@/device-copy/link";
import type { Answer, CopyStatus, Question } from "@/device-copy/port";
import { createSideBySide } from "@/device-copy/side-by-side";
import {
  getCopyLink,
  resetCopyForTests,
  setCopyRuntimeForTests,
  useCopyFollow,
  useCopyLink,
  useCopyStatus,
  useSideBySideFallenBack,
} from "./copy-start";

function makeFakeLink(now = Date.now) {
  let status: CopyStatus = { loaded: true, filled: false, caughtUp: false };
  const statusListeners = new Set<() => void>();
  const followers = new Map<string, (answer: Answer) => void>();
  let unfollowed = 0;
  let told: number | null = null;
  let taken = 0;
  let arriving = false;
  let triaged: string | null = null;
  let takenAt = now() - 60_000;

  const link: CopyLink = {
    ask: async () => ({ value: [], complete: true }),
    act: async () => null,
    follow: (question, onAnswer) => {
      const key = JSON.stringify(question);
      followers.set(key, onAnswer);
      return () => {
        followers.delete(key);
        unfollowed++;
      };
    },
    status: () => status,
    told: () => told === null ? null : [told],
    hasTaken: ([seq]) => taken >= seq!,
    concerns: (conversationId) => told !== null && taken < told && (triaged === null || triaged === conversationId),
    isArriving: () => arriving && told !== null && taken < told,
    levelFor: () => told !== null && taken < told ? 0 : now() - takenAt,
    onStatus: (run) => {
      statusListeners.add(run);
      return () => { statusListeners.delete(run); };
    },
  };

  return {
    link,
    emitStatus(next: CopyStatus) {
      status = next;
      for (const listener of statusListeners) listener();
    },
    /** A change reaches the page, and a moment later the copy has taken it in. */
    tell(seq: number, whole = false, triageOf: string | null = null) {
      told = seq;
      triaged = triageOf;
      arriving = whole;
    },
    /** Two seconds later it still hasn't. */
    giveUp() {
      arriving = false;
      for (const listener of statusListeners) listener();
    },
    take(seq: number) {
      taken = seq;
      takenAt = now();
      for (const listener of statusListeners) listener();
    },
    /** The connection came or went, which the link also tells. */
    tellConnection() {
      for (const listener of statusListeners) listener();
    },
    emitAnswer(question: Question, answer: Answer) {
      followers.get(JSON.stringify(question))?.(answer);
    },
    followerCount: () => followers.size,
    unfollowedCount: () => unfollowed,
  };
}

afterEach(() => {
  resetCopyForTests();
});

describe("copy-start reactive singleton", () => {
  test("exposes link, status, follow updates, and side-by-side fallback reactively without useEffect", async () => {
    const dom = new JSDOM("<div id='root'></div>");
    const globals = { window: globalThis.window, document: globalThis.document };
    Object.assign(globalThis, { window: dom.window, document: dom.window.document });
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

    const fake = makeFakeLink();
    const sbs = createSideBySide({ store: null, flushAfterMs: 0 });
    setCopyRuntimeForTests(createCopyRuntime(fake.link, sbs));

    expect(getCopyLink()).toBe(fake.link);

    const question: Question = { ask: "conversations" };
    let seen: { link: CopyLink | null; status: CopyStatus; answer: Answer | null; fallenBack: boolean } | null = null;

    function Probe() {
      const link = useCopyLink();
      const status = useCopyStatus();
      const answer = useCopyFollow(question);
      const fallenBack = useSideBySideFallenBack();
      seen = { link, status, answer, fallenBack };
      return null;
    }

    const root = createRoot(globalThis.document.getElementById("root")!);
    try {
      await act(async () => { root.render(createElement(Probe)); });
      expect(seen!.link).toBe(fake.link);
      expect(seen!.status).toEqual({ loaded: true, filled: false, caughtUp: false });
      expect(seen!.answer).toBeNull();
      expect(fake.followerCount()).toBe(1);

      await act(async () => {
        fake.emitStatus({ loaded: true, filled: true, caughtUp: true });
        fake.emitAnswer(question, { value: [{ _id: "c1" }], complete: true });
      });
      expect(seen!.status).toEqual({ loaded: true, filled: true, caughtUp: true });
      expect(seen!.answer).toEqual({ value: [{ _id: "c1" }], complete: true });

      await act(async () => {
        sbs.plantDifference("conversations");
        sbs.compare({ key: "conversations", copyValue: [1], liveValue: [1], ready: true });
      });
      expect(seen!.fallenBack).toBe(false);
    } finally {
      await act(async () => { root.unmount(); });
      expect(fake.unfollowedCount()).toBe(1);
      Object.assign(globalThis, globals);
      dom.window.close();
    }
  });

  test("after a fall back, raising the copy version follows again what the screens still ask", () => {
    const clock = fakeClock();
    const sbs = createSideBySide({ store: null, now: clock.now, after: clock.after, flushAfterMs: 0, views: "page" });
    const fake = makeFakeLink();
    const runtime = createCopyRuntime(fake.link, sbs);
    const question: Question = { ask: "conversations" };
    const key = JSON.stringify(question);
    const stop = runtime.subscribeFollow(key, () => undefined);
    sbs.setServer({ views: "page", version: 1 });
    sbs.compare({ key: "conversations", copyValue: [1], liveValue: [2], ready: true });
    clock.advance(11_000);
    expect(runtime.isFallenBack()).toBe(true);
    expect(fake.followerCount()).toBe(0);

    sbs.setServer({ views: "page", version: 2 });
    expect(runtime.isFallenBack()).toBe(false);
    expect(fake.followerCount()).toBe(1);
    fake.emitAnswer(question, { value: [2], complete: true });
    expect(runtime.getFollow(key)).toEqual({ value: [2], complete: true });
    stop();
    expect(fake.followerCount()).toBe(0);
    runtime.dispose();
  });

  test("a copy that stays behind is still there to show, and gives way wherever the server has answered", () => {
    let online = false;
    const fake = makeFakeLink();
    fake.emitStatus({ loaded: true, filled: true, caughtUp: false });
    const runtime = createCopyRuntime(fake.link, createSideBySide({ store: null, flushAfterMs: 0 }), () => online);
    const question: Question = { ask: "conversations" };
    const key = JSON.stringify(question);
    runtime.subscribeFollow(key, () => undefined);
    fake.emitAnswer(question, { value: ["old"], complete: true });
    const answered = { key: "conversations", copyValue: ["old"], liveValue: ["new"] };
    expect(runtime.shouldUseCopy(answered), "offline, what the server said last is no newer").toBe(true);

    online = true;
    expect(runtime.shouldUseCopy(answered)).toBe(false);
    expect(runtime.getFollow(key), "for a question the server has not answered yet").toEqual({ value: ["old"], complete: true });
    expect(runtime.isFallenBack()).toBe(false);
    runtime.dispose();
  });

  test("a difference seen just before the copy falls behind is not timed on while nothing compares", () => {
    const clock = fakeClock();
    const sbs = createSideBySide({ store: null, now: clock.now, after: clock.after, flushAfterMs: 0, views: "page" });
    const fake = makeFakeLink();
    fake.emitStatus({ loaded: true, filled: true, caughtUp: true });
    const runtime = createCopyRuntime(fake.link, sbs);
    sbs.setServer({ views: "page", version: 1 });
    expect(runtime.shouldUseCopy({ key: "conversations", copyValue: [1], liveValue: [2] })).toBe(false);
    clock.advance(5_000);
    fake.emitStatus({ loaded: true, filled: true, caughtUp: false });
    clock.advance(11_000);
    expect(runtime.isFallenBack()).toBe(false);
    runtime.dispose();
  });

  /** A copy that is behind a server which has answered, with a clock and a connection the test moves. */
  function behindTheServer() {
    let online = true;
    const clock = fakeClock();
    const sbs = createSideBySide({ store: null, now: clock.now, after: clock.after, flushAfterMs: 0, views: "page" });
    sbs.setServer({ views: "page", version: 1 });
    const fake = makeFakeLink(clock.now);
    const level = { loaded: true, filled: true, caughtUp: true };
    fake.emitStatus({ ...level, caughtUp: false });
    const runtime = createCopyRuntime(fake.link, sbs, () => online);
    /** A conversation the server hasn't answered yet, opened now. */
    const open = (conversationId: string) => {
      const question: Question = { ask: "messages", conversationId, count: 50 };
      const key = JSON.stringify(question);
      runtime.subscribeFollow(key, () => undefined);
      const says = (text: string) => fake.emitAnswer(question, { value: [text], complete: true });
      says("old");
      return { says, shown: () => (runtime.getFollow(key)?.value as string[] | undefined)?.[0] ?? null };
    };
    return {
      runtime, fake, level, open,
      serverAnswers: () => runtime.shouldUseCopy({ key: "conversations", copyValue: ["old"], liveValue: ["new"] }),
      connect: (next: boolean) => {
        online = next;
        fake.tellConnection();
      },
      list: (copyValue: unknown[], liveValue: unknown[]) => runtime.shouldUseCopy({ key: "conversations", copyValue, liveValue }),
      /** `asleep`: the timers stand still, and all that are due go off at the end. */
      pass: (seconds: number, asleep = false) => {
        if (asleep) clock.sleep(seconds * 1_000);
        clock.advance(asleep ? 0 : seconds * 1_000);
      },
      record: () => Object.values(sbs.readRecord().days).reduce((sum, day) => ({ longDiffs: sum.longDiffs + day.longDiffs, gaveWay: sum.gaveWay + (day.gaveWay ?? 0) }), { longDiffs: 0, gaveWay: 0 }),
      forGood: () => sbs.readRecord().fallenBackAt !== undefined,
    };
  }

  test("a copy still behind ten seconds after the server answered shows nothing more, until it has caught up", () => {
    const { runtime, fake, level, open, serverAnswers, connect, pass, record, forGood } = behindTheServer();
    const before = open("before the server answered");
    expect(serverAnswers()).toBe(false);
    pass(9);
    expect(record().gaveWay).toBe(0);
    pass(1);
    const late = open("after ten seconds");
    expect({ late: late.shown(), before: before.shown() }, "what is on screen stays until the server has answered it").toEqual({ late: null, before: "old" });
    // Nor is it asked again when the connection goes, after so long.
    connect(false);
    fake.emitStatus({ ...level, caughtUp: false });
    expect(open("without a connection").shown()).toBeNull();
    connect(true);
    pass(60);
    fake.emitStatus(level);
    late.says("new");
    expect(late.shown()).toBe("new");
    expect(open("after it caught up").shown()).toBe("old");
    // A copy that needs long after a week asleep has done nothing wrong.
    expect({ ...record(), forGood: forGood(), fallenBack: runtime.isFallenBack() }).toEqual({ longDiffs: 0, gaveWay: 1, forGood: false, fallenBack: false });
    runtime.dispose();
  });

  test("once the server has answered, a conversation opened while the copy is behind gets nothing from it until it has caught up", () => {
    const { runtime, fake, level, open, serverAnswers, pass, record } = behindTheServer();
    const before = open("before the server's first answer");
    expect(before.shown(), "right after a start the copy opens at once").toBe("old");
    serverAnswers();
    const held = open("right after it");
    expect({ held: held.shown(), before: before.shown() }, "what is on screen stays").toEqual({ held: null, before: "old" });
    pass(2);
    fake.emitStatus(level);
    held.says("new");
    expect(held.shown()).toBe("new");
    expect(open("level again").shown()).toBe("old");
    expect(record()).toEqual({ longDiffs: 0, gaveWay: 0 });
    runtime.dispose();
  });

  test("nor does one opened a moment after a change, which the copy has yet to take in, and later changes don't keep it waiting", () => {
    const { runtime, fake, level, open, record } = behindTheServer();
    fake.emitStatus(level);
    const before = open("before the change");
    fake.tell(1);
    const held = open("a moment after it");
    expect({ held: held.shown(), before: before.shown() }).toEqual({ held: null, before: "old" });
    fake.tell(2);
    fake.take(1);
    held.says("new");
    expect(held.shown(), "the copy has what the server had told by then").toBe("new");
    expect(open("after the second change").shown()).toBeNull();
    expect(record()).toEqual({ longDiffs: 0, gaveWay: 0 });
    runtime.dispose();
  });

  test("a conversation opened while the copy has yet to hear that another one was read shows at once, also without a connection", () => {
    const { runtime, fake, level, open, connect } = behindTheServer();
    fake.emitStatus(level);
    fake.tell(1, true, "read");
    expect([open("another").shown(), open("read").shown()]).toEqual(["old", null]);
    connect(false);
    expect([open("a third").shown(), open("read").shown()]).toEqual(["old", null]);
    connect(true);
    // The list shows that it was read, so it waits like the conversation itself.
    const list = JSON.stringify({ ask: "conversations" });
    runtime.subscribeFollow(list, () => undefined);
    fake.emitAnswer({ ask: "conversations" }, { value: ["old"], complete: true });
    expect(runtime.getFollow(list)).toBeNull();
    fake.tell(2, true);
    expect(open("after a change of another kind").shown()).toBeNull();
    runtime.dispose();
  });

  test("a difference that lasts still ends the use of the copy after ten seconds, with a new message every second", () => {
    const { runtime, fake, level, pass, record, forGood } = behindTheServer();
    fake.emitStatus(level);
    for (let second = 1; second <= 11; second++) {
      fake.tell(second);
      expect(runtime.shouldUseCopy({ key: "conversations", copyValue: ["wrong", second - 1], liveValue: ["right", second] })).toBe(false);
      fake.take(second);
      runtime.shouldUseCopy({ key: "conversations", copyValue: ["wrong", second], liveValue: ["right", second] });
      pass(1);
    }
    expect({ ...record(), forGood: forGood(), fallenBack: runtime.isFallenBack() }).toEqual({ longDiffs: 1, gaveWay: 0, forGood: true, fallenBack: true });
    runtime.dispose();
  });

  test("a wrong copy with ten changes a second is set aside after ten seconds, and given up for good at the first quiet moment", () => {
    for (const asleep of [false, true]) {
      const { runtime, fake, level, open, list, pass, record, forGood } = behindTheServer();
      fake.emitStatus(level);
      const before = open("before the changes");
      let seq = 0;
      /** Each is taken in within a twentieth of a second. */
      const changes = (seconds: number) => {
        for (let i = 0; i < seconds * 10; i++) {
          fake.tell(++seq);
          expect(list(["wrong", seq - 1], ["right", seq])).toBe(false);
          pass(0.05);
          fake.take(seq);
          expect(list(["wrong", seq], ["right", seq])).toBe(false);
          pass(0.05);
        }
      };
      changes(9);
      if (asleep) {
        pass(3_600, true);
        changes(9);
      }
      expect({ ...record(), forGood: forGood() }).toEqual({ longDiffs: 0, gaveWay: 0, forGood: false });
      changes(2);
      const late = open("after ten seconds");
      expect({ late: late.shown(), before: before.shown() }).toEqual({ late: null, before: "old" });
      changes(20);
      if (asleep) pass(3_600, true);
      expect(open("after the sleep").shown()).toBeNull();
      changes(29);
      expect({ ...record(), forGood: forGood() }).toEqual({ longDiffs: 0, gaveWay: 1, forGood: false });
      pass(1);
      expect({ ...record(), forGood: forGood(), late: late.shown() }).toEqual({ longDiffs: 1, gaveWay: 1, forGood: true, late: null });
      runtime.dispose();
    }
  });

  test("a copy whose disk needs a minute for one change is set aside after ten seconds, and used again once it has it", () => {
    for (const asleep of [false, true]) {
      const { runtime, fake, level, open, list, pass, record, forGood } = behindTheServer();
      fake.emitStatus(level);
      fake.tell(1);
      // A screen that draws again whenever it is told something.
      let [words, rows] = [0, ["old"]];
      runtime.subscribeState(() => {
        words++;
        list(rows, ["new"]);
      });
      expect(list(rows, ["new"]), "the server's list is on screen").toBe(false);
      pass(9);
      expect(record().gaveWay).toBe(0);
      pass(1);
      const held = open("while it is set aside");
      expect({ held: held.shown(), ...record() }).toEqual({ held: null, longDiffs: 0, gaveWay: 1 });
      pass(50);
      expect(words, "told once in all that time").toBe(1);
      fake.take(1);
      if (asleep) pass(3_600, true);
      expect({ again: open("before its rows have come").shown(), forGood: forGood() }).toEqual({ again: null, forGood: false });
      rows = ["new"];
      expect(list(rows, ["new"]), "until it has been level for a moment").toBe(false);
      pass(1);
      expect(list(["new"], ["new"])).toBe(true);
      held.says("new");
      expect({ held: held.shown(), next: open("level again").shown() }).toEqual({ held: "new", next: "old" });
      pass(60);
      expect({ ...record(), forGood: forGood(), words }).toEqual({ longDiffs: 0, gaveWay: 1, forGood: false, words: 2 });
      runtime.dispose();
    }
  });

  test("a copy that is always one message late in a burst is set aside, not given up, and a lost connection doesn't bring it back", () => {
    const { runtime, fake, level, open, list, connect, pass, record, forGood } = behindTheServer();
    fake.emitStatus(level);
    for (let i = 1; i <= 60; i++) {
      fake.tell(i);
      expect(list([i - 1], [i])).toBe(false);
      pass(1);
      if (i < 60) fake.take(i);
    }
    expect({ ...record(), forGood: forGood() }).toEqual({ longDiffs: 0, gaveWay: 1, forGood: false });
    connect(false);
    fake.emitStatus({ ...level, caughtUp: false });
    expect({ list: list([59], [60]), opened: open("without a connection").shown() }).toEqual({ list: false, opened: null });
    pass(60);
    connect(true);
    fake.take(60);
    fake.emitStatus(level);
    expect(list([60], [60])).toBe(false);
    pass(1);
    expect({ list: list([60], [60]), opened: open("level again").shown(), ...record(), forGood: forGood() }).toEqual({ list: true, opened: "old", longDiffs: 0, gaveWay: 1, forGood: false });
    runtime.dispose();
  });

  test("a link that can say no more than its status and its answers holds nothing back", async () => {
    const status = { loaded: true, filled: true, caughtUp: true };
    for (const connected of [undefined, () => true]) {
      const followed: string[] = [];
      const link = { status: () => ({ ...status }), onStatus: () => () => {}, follow: (question: Question, onAnswer: (answer: Answer) => void) => {
        followed.push(question.ask);
        onAnswer({ value: ["held"], complete: true });
        return () => {};
      } } as unknown as CopyLink;
      const runtime = createCopyRuntime(link, createSideBySide({ store: null, flushAfterMs: 0 }), connected);
      const key = JSON.stringify({ ask: "conversations" });
      runtime.subscribeFollow(key, () => {});
      expect({ followed, answer: runtime.getFollow(key), mayAsk: await runtime.mayAsk() }).toEqual({ followed: ["conversations"], answer: { value: ["held"], complete: true }, mayAsk: true });
      runtime.dispose();
    }
  });

  test("a lost connection starts the ten seconds anew, without a screen that draws again", () => {
    const { runtime, serverAnswers, connect, pass, record } = behindTheServer();
    serverAnswers();
    pass(6);
    connect(false);
    pass(3);
    connect(true);
    pass(9);
    expect(record().gaveWay).toBe(0);
    pass(1);
    expect(record().gaveWay).toBe(1);
    runtime.dispose();
  });

  test("without a connection the copy answers again what was held back, and what is opened then", () => {
    const { runtime, fake, open, serverAnswers, connect } = behindTheServer();
    serverAnswers();
    fake.tell(1);
    const held = open("while connected");
    expect(held.shown()).toBeNull();
    connect(false);
    held.says("old");
    expect(held.shown()).toBe("old");
    expect(open("without a connection").shown()).toBe("old");
    connect(true);
    expect(open("connected again, and still behind").shown()).toBeNull();
    runtime.dispose();
  });

  test("a connection lost in the moment of a change shows nothing older: what the copy was told by then is waited for", async () => {
    const { runtime, fake, level, open, connect } = behindTheServer();
    fake.emitStatus(level);
    fake.tell(1, true);
    const before = open("while connected");
    connect(false);
    const after = open("just after it was lost");
    const asked: boolean[] = [];
    void runtime.mayAsk().then((may) => { asked.push(may); });
    await Promise.resolve();
    expect({ shown: [before.shown(), after.shown()], asked }).toEqual({ shown: [null, null], asked: [] });
    fake.take(1);
    for (const one of [before, after]) one.says("new");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect({ shown: [before.shown(), after.shown()], asked }).toEqual({ shown: ["new", "new"], asked: [true] });
    expect(open("later").shown()).toBe("old");
    runtime.dispose();
  });

  test("without a connection nobody waits longer than two seconds for a disk that refuses, and nobody for a change that isn't whole", async () => {
    const { runtime, fake, level, open, connect } = behindTheServer();
    fake.emitStatus(level);
    fake.tell(1, true);
    connect(false);
    const held = open("while it is taken in");
    expect(held.shown()).toBeNull();
    fake.giveUp();
    held.says("old");
    expect([held.shown(), open("the next one").shown(), await runtime.mayAsk()]).toEqual(["old", "old", true]);
    connect(true);
    expect([open("connected again").shown(), await runtime.mayAsk()]).toEqual([null, false]);
    fake.tell(2, false);
    connect(false);
    expect(open("further pages never came").shown()).toBe("old");
    runtime.dispose();
  });

  test("a copy that is behind is still asked while the server hasn't answered, without a connection, and after sleep", () => {
    const { runtime, open, serverAnswers, connect, pass, record } = behindTheServer();
    pass(60);
    expect(open("a").shown(), "the server hasn't answered").toBe("old");
    serverAnswers();
    pass(5);
    connect(false);
    pass(60);
    expect(open("b").shown(), "the connection was lost before the ten seconds were over").toBe("old");
    connect(true);
    serverAnswers();
    pass(3_600, true);
    expect(record().gaveWay, "asleep, the copy couldn't catch up either").toBe(0);
    connect(false);
    expect(open("c").shown()).toBe("old");
    connect(true);
    pass(10);
    expect(record().gaveWay).toBe(1);
    connect(false);
    expect(open("d").shown()).toBeNull();
    runtime.dispose();
  });

  test("a connection that is lost again doesn't bring back the copy's older rows where the server has answered", () => {
    const { runtime, fake, level, serverAnswers, connect } = behindTheServer();
    connect(false);
    expect(serverAnswers(), "nothing has come from the server since the copy was level with it").toBe(true);
    connect(true);
    expect(serverAnswers()).toBe(false);
    connect(false);
    expect(serverAnswers()).toBe(false);
    connect(true);
    fake.emitStatus(level);
    connect(false);
    fake.emitStatus({ ...level, caughtUp: false });
    expect(serverAnswers()).toBe(true);
    runtime.dispose();
  });
});

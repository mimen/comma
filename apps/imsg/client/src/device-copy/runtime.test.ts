import { describe, expect, test } from "bun:test";
import { BEHIND, FILLING, WHOLE, fakeRuntime, fakeClock, fakeConnection, fakeCopy, fakeServer } from "./fakes";
import { createSideBySide, LONG_DIFF_MS } from "./side-by-side";
import { VIEWS_VERSION } from "../../../shared/views-version";
import type { FollowedQuestion } from "./from-server";
import { COPY_GRACE_MS, COPY_PATIENCE_MS, COPY_PING_MS, createCopyRuntime } from "./runtime";

const LIST: FollowedQuestion = { ask: "conversations" };
const THREAD: FollowedQuestion = { ask: "messages", conversationId: "c1", count: 50 };
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

/** An app following the list from its first moment, and every value it has shown. */
function app() {
  const server = fakeServer();
  const clock = fakeClock();
  const net = fakeConnection();
  const runtime = createCopyRuntime({ server: server.answers, connection: net.connection, after: clock.after });
  const shown: unknown[] = [];
  const watch = (question: FollowedQuestion, into: unknown[] = []) => {
    const key = JSON.stringify(question);
    const stop = runtime.subscribeFollow(key, () => {
      try {
        into.push(runtime.getFollow(key)?.value ?? null);
      } catch {
        // React reads it again while rendering, and that is where a refusal surfaces.
      }
    });
    return { into, stop, now: () => runtime.getFollow(key)?.value ?? null };
  };
  return { server, clock, net, runtime, shown, watch, list: watch(LIST, shown), isOld: (question = LIST) => runtime.isOld(JSON.stringify(question)) };
}

describe("a Mac with a whole copy", () => {
  test("shows what is stored at once, connected or not, and never asks the server", async () => {
    const { server, clock, runtime, shown } = app();
    const copy = fakeCopy(BEHIND);
    copy.answer(LIST, "stored");
    runtime.attach(copy.link);
    await flush();
    expect(shown).toEqual(["stored"]);
    expect(runtime.isCopyReady()).toBe(true);
    copy.become(WHOLE);
    copy.answer(LIST, "caught up");
    clock.pass(60_000);
    expect(shown).toEqual(["stored", "caught up"]);
    expect(server.everFollowed).toEqual([]);
  });

  test("losing the connection changes nothing on screen but the word that it may be old", async () => {
    const { server, clock, net, runtime, shown, watch, isOld } = app();
    const copy = fakeCopy(WHOLE);
    copy.answer(LIST, "list");
    copy.answer(THREAD, "thread");
    runtime.attach(copy.link);
    await flush();
    net.set(false);
    copy.become(BEHIND);
    clock.pass(COPY_PATIENCE_MS - 1);
    expect(isOld()).toBe(false);
    clock.pass(1);
    expect(isOld()).toBe(true);
    clock.pass(60_000);
    const thread = watch(THREAD);
    await flush();
    expect(thread.now()).toBe("thread");
    expect(isOld(THREAD)).toBe(true);
    expect(shown).toEqual(["list"]);
    expect(server.everFollowed).toEqual([]);

    // Connected again, it still says so, until the copy has caught up. The server isn't asked for that.
    net.set(true);
    expect(isOld()).toBe(true);
    copy.answer(LIST, "new list");
    copy.become(WHOLE);
    expect([isOld(), isOld(THREAD)]).toEqual([false, false]);
    expect(server.everFollowed).toEqual([]);
  });

  test("a start without a network says that the list may be old", async () => {
    const { clock, net, runtime, list, isOld } = app();
    net.set(false);
    const copy = fakeCopy(BEHIND);
    copy.answer(LIST, "yesterday");
    runtime.attach(copy.link);
    await flush();
    clock.pass(COPY_PATIENCE_MS);
    expect([list.now(), isOld()]).toEqual(["yesterday", true]);
  });
});

describe("a browser tab, which has no key", () => {
  test("is answered by the server from the first moment", async () => {
    const { server, runtime, list, watch } = app();
    runtime.attach(null);
    expect(server.following()).toEqual([LIST]);
    server.say(LIST, "from the server");
    expect(list.now()).toBe("from the server");
    const thread = watch(THREAD);
    server.say(THREAD, "messages");
    expect(thread.now()).toBe("messages");
    expect(runtime.isCopyReady()).toBe(false);
    await runtime.settled();
  });

  test("cut off, it keeps what it shows and says that it may be old, until the server has answered again", () => {
    const { server, clock, net, runtime, list, isOld } = app();
    runtime.attach(null);
    server.say(LIST, "from the server");
    net.set(false);
    clock.pass(COPY_PATIENCE_MS);
    expect([list.now(), isOld()]).toEqual(["from the server", true]);
    net.set(true);
    expect(isOld()).toBe(false);
  });

  test("searches on the server", async () => {
    const { server, runtime } = app();
    runtime.attach(null);
    server.finds({ rows: ["r"], total: 1, conversationIds: ["c1"] });
    expect((await runtime.search({ ask: "search", query: "lemon", count: 5 })).value).toEqual({ rows: ["r"], total: 1, conversationIds: ["c1"] });
  });

  test("what the server refuses reaches the screen, as Convex's own hooks do it", () => {
    const { server, runtime, list } = app();
    runtime.attach(null);
    server.refuse(LIST, new Error("Unauthorized"));
    expect(() => list.now()).toThrow("Unauthorized");
  });
});

describe("a Mac whose shell is slow with the key", () => {
  test("the server answers after a short wait, and the copy takes over only once it has caught up", async () => {
    const { server, clock, runtime, shown } = app();
    clock.pass(COPY_GRACE_MS - 1);
    expect(server.everFollowed).toEqual([]);
    clock.pass(1);
    server.say(LIST, "server 2");
    // The key arrived after all. What is stored is from yesterday.
    const copy = fakeCopy(BEHIND);
    copy.answer(LIST, "stored 1");
    runtime.attach(copy.link);
    await flush();
    server.say(LIST, "server 3");
    expect(shown).toEqual(["server 2", "server 3"]);
    copy.answer(LIST, "copy 3");
    copy.become(WHOLE);
    await flush();
    expect(shown).toEqual(["server 2", "server 3", "copy 3"]);
    expect(server.following()).toEqual([]);
  });

  test("offline, where the server says nothing, the stored copy shows as soon as it is there", async () => {
    const { clock, runtime, shown } = app();
    clock.pass(COPY_GRACE_MS);
    const copy = fakeCopy(BEHIND);
    copy.answer(LIST, "stored");
    clock.pass(4_000);
    runtime.attach(copy.link);
    await flush();
    expect(shown).toEqual(["stored"]);
  });

  test("cut off after the server superseded the copy, newly opened conversations wait for current rows", async () => {
    const { server, clock, net, runtime, list, watch } = app();
    clock.pass(COPY_GRACE_MS);
    server.say(LIST, "server 2");
    const waiting = watch(THREAD);
    const copy = fakeCopy(BEHIND);
    copy.answer(LIST, "copy 1");
    copy.answer(THREAD, "stored messages");
    const other: FollowedQuestion = { ask: "messages", conversationId: "c2", count: 50 };
    copy.answer(other, "stored, of another");
    const search = { ask: "search", query: "lemon", count: 5 } as const;
    copy.answer(search, { rows: ["r"], total: 1, conversationIds: ["c1"] });
    // The network is gone from here on, so the copy can't catch up.
    server.cutOff();
    net.set(false);
    runtime.attach(copy.link);
    const opened = watch(other);
    await flush();
    expect(waiting.now()).toBeNull();
    expect(opened.now()).toBeNull();
    const searching = runtime.search(search);
    clock.pass(COPY_PATIENCE_MS);
    expect((await searching).value).toBeNull();
    expect(list.now(), "what the server said stays").toBe("server 2");
    // It is back. The server's word replaces the copy's, which may not return.
    net.set(true);
    server.back();
    server.say(THREAD, "server messages");
    copy.answer(THREAD, "stored messages, still behind");
    expect(waiting.now()).toBe("server messages");
    copy.answer(THREAD, "current messages");
    copy.become(WHOLE);
    await flush();
    expect(waiting.now()).toBe("current messages");
    expect(server.following()).toEqual([]);
  });

  test("a change the page heard and the copy hasn't applied yet never drops off the screen in between", async () => {
    const { server, clock, runtime, shown } = app();
    clock.pass(COPY_GRACE_MS);
    server.say(LIST, "server 2");
    const copy = fakeCopy(BEHIND);
    copy.answer(LIST, "copy 1");
    runtime.attach(copy.link);
    const caughtUp = copy.lag();
    copy.become(WHOLE);
    await flush();
    expect(shown).toEqual(["server 2"]);
    copy.answer(LIST, "copy 2");
    caughtUp();
    await flush();
    expect(shown).toEqual(["server 2", "copy 2"]);
  });
});

describe("cut off before the copy has caught up", () => {
  const rows = (...ids: string[]) => ids.map((_id) => ({ _id }));

  /** The server has been answering for a moment when a copy from yesterday arrives. */
  function lateCopy() {
    const all = app();
    all.clock.pass(COPY_GRACE_MS);
    const copy = fakeCopy(BEHIND);
    return { ...all, copy };
  }

  test("a conversation opened again shows what the server said last, never an older copy with a deleted message back in it", async () => {
    const { server, clock, runtime, copy, watch } = lateCopy();
    copy.answer(THREAD, "with the deleted message");
    const first = watch(THREAD);
    server.say(THREAD, "without it");
    runtime.attach(copy.link);
    first.stop();
    clock.pass(0);
    server.cutOff();
    const again = watch(THREAD);
    await flush();
    expect(again.now()).toBe("without it");
    copy.answer(THREAD, "with the deleted message, still behind");
    expect(again.now()).toBe("without it");
    expect(again.into).not.toContain("with the deleted message");
  });

  test("a list that got only its first page is filled up from the copy, each conversation once", async () => {
    const { server, runtime, copy, list, shown } = lateCopy();
    copy.answer(LIST, rows("a", "b", "c"));
    server.say(LIST, rows("new", "b"), false);
    runtime.attach(copy.link);
    await flush();
    expect(list.now()).toEqual(rows("new", "b", "a", "c"));
    server.say(LIST, rows("newer", "new"), false);
    expect(list.now()).toEqual(rows("newer", "new", "a", "b", "c"));
    // The server got through after all: "c" is gone there.
    server.say(LIST, rows("newer", "new", "a", "b"));
    copy.answer(LIST, rows("a", "b", "c"));
    expect(list.now()).toEqual(rows("newer", "new", "a", "b"));
    expect(shown).toHaveLength(4);
  });
});

describe("a whole copy that stays behind while connected", () => {
  /** Connected, with yesterday's copy on screen. */
  async function behind() {
    const all = app();
    const copy = fakeCopy(BEHIND);
    copy.answer(LIST, "yesterday");
    copy.answer(THREAD, "old thread");
    all.runtime.attach(copy.link);
    await flush();
    return { ...all, copy };
  }

  test("is shown for a moment, then the server's answers are, and it says the rows may be old until they are there", async () => {
    const { server, clock, runtime, copy, list, watch, isOld } = await behind();
    const thread = watch(THREAD);
    await flush();
    clock.pass(COPY_PATIENCE_MS - 1);
    expect(server.everFollowed).toEqual([]);
    clock.pass(1);
    expect([list.now(), isOld(), isOld(THREAD)]).toEqual(["yesterday", true, true]);
    server.say(LIST, "today", false);
    expect(isOld(), "only a part of it").toBe(true);
    server.say(LIST, "today");
    expect([list.now(), isOld(), isOld(THREAD)]).toEqual(["today", false, true]);
    server.say(THREAD, "new thread");
    expect([thread.now(), isOld(THREAD)]).toEqual(["new thread", false]);
    // The copy goes on telling what it has, and that may not come back on screen.
    copy.answer(LIST, "yesterday, still");
    expect(list.now()).toBe("today");

    copy.answer(LIST, "current");
    copy.answer(THREAD, "current thread");
    copy.become(WHOLE);
    await flush();
    expect([list.now(), thread.now(), isOld()]).toEqual(["current", "current thread", false]);
    expect(server.following()).toEqual([]);
    expect(runtime.isCopyReady()).toBe(true);
  });

  test("time without a connection doesn't count, so waking up doesn't ask the server for everything", async () => {
    const { server, clock, net, copy } = await behind();
    net.set(false);
    clock.pass(3_600_000);
    net.set(true);
    clock.pass(COPY_PATIENCE_MS - 1);
    copy.become(WHOLE);
    clock.pass(COPY_PATIENCE_MS);
    expect(server.everFollowed).toEqual([]);
  });

  test("may be read once the server's own answers are on screen, not before", async () => {
    const { server, clock, runtime, watch } = await behind();
    watch(THREAD);
    let told = 0;
    runtime.subscribeState(() => { told++; });
    clock.pass(COPY_PATIENCE_MS);
    server.say(LIST, "today");
    expect(runtime.isCopyBehind(() => true)).toBe(true);
    told = 0;
    server.say(THREAD, "new thread");
    expect(runtime.isCopyBehind(() => true)).toBe(false);
    expect(told, "a read that waits hears of it").toBe(1);
    expect(runtime.isCopyBehind(() => false)).toBe(true);
  });

  test("goes on being shown if the server refuses, marked as old, and is an error once it is erased", async () => {
    const { server, clock, copy, list, isOld } = await behind();
    clock.pass(COPY_PATIENCE_MS);
    server.refuse(LIST, new Error("Unauthorized"));
    expect([list.now(), isOld()]).toEqual(["yesterday", true]);
    copy.become(FILLING);
    expect(() => list.now()).toThrow("Unauthorized");
    server.say(LIST, "allowed again");
    expect(list.now()).toBe("allowed again");
  });
});

test("a copy that dies without a word is noticed though nobody asks it anything", async () => {
  const { server, clock, runtime, list } = app();
  const copy = fakeCopy(WHOLE);
  copy.answer(LIST, "list");
  runtime.attach(copy.link);
  await flush();
  clock.pass(COPY_PING_MS);
  await flush();
  clock.pass(COPY_PATIENCE_MS);
  await flush();
  expect(server.everFollowed, "alive and quiet is fine").toEqual([]);
  copy.hang();
  clock.pass(COPY_PING_MS);
  await flush();
  clock.pass(COPY_PATIENCE_MS);
  await flush();
  expect(server.everFollowed, "one miss can be a machine that just woke up").toEqual([]);
  clock.pass(COPY_PATIENCE_MS);
  await flush();
  server.say(LIST, "server list");
  expect(list.now()).toBe("server list");

  // It was only slow, and says so when asked again.
  copy.recover();
  copy.answer(LIST, "copy list");
  clock.pass(COPY_PING_MS);
  for (let i = 0; i < 4; i++) await flush();
  expect(list.now()).toBe("copy list");
  expect(server.following()).toEqual([]);
});

describe("a copy that says it is ready and then answers nothing", () => {
  test("the server is asked for the unanswered question, and the copy is used again once it answers", async () => {
    const { server, clock, runtime, list, watch } = app();
    const copy = fakeCopy(WHOLE);
    copy.answer(LIST, "list");
    runtime.attach(copy.link);
    await flush();
    copy.hang();
    const thread = watch(THREAD);
    clock.pass(COPY_PATIENCE_MS - 1);
    expect(server.everFollowed).toEqual([]);
    clock.pass(1);
    expect(list.now(), "the list stays meanwhile").toBe("list");
    server.say(LIST, "server list");
    server.say(THREAD, "server thread");
    expect([list.now(), thread.now()]).toEqual(["list", "server thread"]);

    copy.recover();
    copy.answer({ ask: "conversation", conversationId: "" }, null);
    clock.pass(COPY_PING_MS);
    copy.answer(LIST, "copy list");
    copy.answer(THREAD, "copy thread");
    copy.become(WHOLE);
    await flush();
    expect([list.now(), thread.now()]).toEqual(["copy list", "copy thread"]);
    expect(server.following()).toEqual([]);
  });

  test("a search and an accepted change don't wait for it for ever", async () => {
    const { server, clock, runtime } = app();
    const copy = fakeCopy(WHOLE);
    runtime.attach(copy.link);
    copy.hang();
    copy.lag();
    server.finds({ rows: ["r"], total: 1, conversationIds: ["c1"] });
    const search = runtime.search({ ask: "search", query: "lemon", count: 5 });
    const settled = runtime.settled();
    await flush();
    clock.pass(COPY_PATIENCE_MS);
    expect((await search).value).toMatchObject({ total: 1 });
    await settled;
  });

  test("a take-over that never finishes is called off, and the server goes on", async () => {
    const { server, clock, runtime, list, watch } = app();
    clock.pass(COPY_GRACE_MS);
    server.say(LIST, "server 1");
    const copy = fakeCopy(BEHIND);
    runtime.attach(copy.link);
    copy.lag();
    copy.hang();
    copy.become(WHOLE);
    const thread = watch(THREAD);
    expect(server.following()).toEqual([LIST]);
    const released = runtime.settled();
    await flush();
    clock.pass(COPY_PATIENCE_MS);
    await flush();
    clock.pass(COPY_PATIENCE_MS);
    await released;
    server.say(LIST, "server 2");
    server.say(THREAD, "server thread");
    expect([list.now(), thread.now()]).toEqual(["server 2", "server thread"]);
  });
});

test("an accepted change is held until the copy that is taking over shows it", async () => {
  const { server, runtime, list, clock } = app();
  clock.pass(COPY_GRACE_MS);
  server.say(LIST, "server");
  const copy = fakeCopy(BEHIND);
  runtime.attach(copy.link);
  const caughtUp = copy.lag();
  copy.become(WHOLE);
  copy.answer(LIST, "with the change");
  let shownWhenReleased: unknown;
  const released = runtime.settled().then(() => { shownWhenReleased = list.now(); });
  await flush();
  expect(shownWhenReleased).toBeUndefined();
  caughtUp();
  await released;
  expect(shownWhenReleased).toBe("with the change");
});

describe("a copy that isn't whole", () => {
  test("during its first fill the server answers, and then the copy does", async () => {
    const { server, runtime, shown } = app();
    const copy = fakeCopy(FILLING);
    copy.answer(LIST, "a quarter of it", false);
    runtime.attach(copy.link);
    await flush();
    server.say(LIST, "all of it");
    copy.answer(LIST, "half of it", false);
    expect(shown).toEqual(["all of it"]);
    // Filled, but not yet told what changed meanwhile.
    copy.answer(LIST, "filled");
    copy.become(BEHIND);
    await flush();
    expect(shown).toEqual(["all of it"]);
    copy.answer(LIST, "current");
    copy.become(WHOLE);
    await flush();
    expect(shown).toEqual(["all of it", "current"]);
  });

  test("an erased copy clears its answer, and a thread opened meanwhile comes from the server", async () => {
    const { server, runtime, shown, list, watch } = app();
    const copy = fakeCopy(WHOLE);
    copy.answer(LIST, "wrong");
    runtime.attach(copy.link);
    await flush();
    copy.answer(LIST, [], false);
    copy.become(FILLING);
    expect(list.now()).toBeNull();
    expect(copy.following()).toEqual([]);
    server.say(LIST, "right");
    const thread = watch(THREAD);
    server.say(THREAD, "messages");
    expect(thread.now()).toBe("messages");
    copy.answer(LIST, "right, refilled");
    copy.answer(THREAD, "messages, refilled");
    copy.become(WHOLE);
    await flush();
    expect(shown).toEqual(["wrong", null, "right", "right, refilled"]);
    expect(thread.now()).toBe("messages, refilled");
    expect(server.following()).toEqual([]);
  });

  test("erased again while it was taking over, the server goes on answering", async () => {
    const { server, runtime, list } = app();
    const copy = fakeCopy(FILLING);
    runtime.attach(copy.link);
    server.say(LIST, "server 1");
    const caughtUp = copy.lag();
    copy.answer(LIST, "copy 1");
    copy.become(WHOLE);
    copy.become(FILLING);
    caughtUp();
    await flush();
    expect(server.following()).toEqual([LIST]);
    server.say(LIST, "server 2");
    expect(list.now()).toBe("server 2");
  });

  test("a copy that never says anything counts as none", () => {
    const { server, clock, runtime } = app();
    runtime.attach(fakeCopy({ loaded: false, filled: false, caughtUp: false }).link);
    expect(server.following()).toEqual([]);
    clock.pass(COPY_GRACE_MS);
    expect(server.following()).toEqual([LIST]);
  });
});

describe("what is followed", () => {
  test("a question asked again in the same moment keeps its answer, and one nobody wants stops", () => {
    const { server, clock, runtime, list, watch } = app();
    runtime.attach(null);
    server.say(LIST, "list");
    list.stop();
    const again = watch(LIST);
    clock.pass(0);
    expect(again.now()).toBe("list");
    expect(server.everFollowed).toHaveLength(1);
    again.stop();
    clock.pass(0);
    expect(server.following()).toEqual([]);
  });

  test("disposing stops everything", () => {
    const { server, runtime } = app();
    runtime.attach(null);
    runtime.dispose();
    expect(server.following()).toEqual([]);
  });
});

const q = (count: number) => ({ ask: "messages", conversationId: "c", count }) as const;
const rows = (count: number, omit = -1) => ({
  rows: Array.from({ length: count + 1 }, (_, n) => ({ _id: String(101 - n), dateCreated: 101 - n }))
    .filter((r) => r.dateCreated !== omit)
    .slice(0, count),
  done: false,
});
const task = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const has = (value: unknown, n: number) =>
  (value as ReturnType<typeof rows> | null)?.rows.some((x) => x.dateCreated === n) ?? false;
test("an edit or deletion visible on a longer server page survives reopening at 50 while the first fill is still running", () => {
  const copy = fakeCopy(FILLING);
  const { runtime, server, clock, net } = fakeRuntime({ copy });
  const watch = (n: number) => runtime.subscribeFollow(JSON.stringify(q(n)), () => {});
  const done50 = watch(50);
  server.say(q(50), rows(50));
  const done100 = watch(100);
  done50();
  clock.pass(0);
  server.say(q(100), rows(100, 56));
  expect(has(runtime.getFollow(JSON.stringify(q(100)))?.value, 56)).toBe(false);
  done100();
  clock.pass(0);
  server.cutOff();
  net.set(false);
  watch(50);
  const stale = has(runtime.getFollow(JSON.stringify(q(50)))?.value, 56);
  runtime.dispose();
  expect(stale).toBe(false);
});
test("while offline, a larger copy page does not undo a deletion the server showed on the smaller one", async () => {
  const copy = fakeCopy(BEHIND);
  const { runtime, server, clock, net } = fakeRuntime({ copy });
  copy.answer(q(50), rows(50));
  copy.answer(q(100), rows(100));
  const stop = runtime.subscribeFollow(JSON.stringify(q(50)), () => {});
  await task();
  clock.pass(3100);
  await task();
  server.say(q(50), rows(50, 56));
  expect(has(runtime.getFollow(JSON.stringify(q(50)))?.value, 56)).toBe(false);
  server.cutOff();
  net.set(false);
  runtime.subscribeFollow(JSON.stringify(q(100)), () => {});
  stop();
  clock.pass(0);
  await task();
  const resurrected = has(runtime.getFollow(JSON.stringify(q(100)))?.value, 56);
  runtime.dispose();
  expect(resurrected).toBe(false);
});
test("server answer for a closed conversation cannot be replayed after erasure", () => {
  const copy = fakeCopy(FILLING);
  let erase = () => {};
  copy.link.onErase = (run) => {
    erase = run;
    return () => {};
  };
  const { runtime, clock, net, server } = fakeRuntime({ copy });
  const key = JSON.stringify(q(50));
  const stop = runtime.subscribeFollow(key, () => {});
  server.say(q(50), rows(50));
  stop();
  clock.pass(0);
  erase();
  copy.become(FILLING);
  server.cutOff();
  net.set(false);
  runtime.subscribeFollow(key, () => {});
  const shown = runtime.getFollow(key)?.complete ?? false;
  runtime.dispose();
  expect(shown).toBe(false);
});
test("an open thread whose subsequent reads fail cannot stay silently stale despite a responsive ping", async () => {
  const copy = fakeCopy(WHOLE);
  const { runtime, clock, server } = fakeRuntime({ copy });
  const key = JSON.stringify(q(50));
  runtime.subscribeFollow(key, () => {});
  copy.take(0);
  copy.answer(q(50), rows(50));
  server.say(q(50), rows(50, 56));
  copy.take(1);
  copy.tell(1); // commit seen but fetching the answer fails
  for (let i = 0; i < 10; i++) {
    clock.pass(60000);
    await task();
  }
  const state = [has(runtime.getFollow(key)?.value, 56), runtime.isOld(), server.everFollowed.length];
  runtime.dispose();
  expect(state).toEqual([false, false, 1]);
});

test("repeating a search offline does not return a deleted hit after sustained lag", async () => {
  const copy = fakeCopy(BEHIND),
    { runtime, clock, net, server } = fakeRuntime({ copy });
  const list = { ask: "conversations" } as const;
  const q = { ask: "search", query: "fixture", count: 50 } as const;
  const stale = { rows: [{ guid: "deleted" }], total: 1, conversationIds: ["c"] };
  copy.answer(q, stale);
  runtime.subscribeFollow(JSON.stringify(list), () => {});
  clock.pass(3_100);
  server.say(list, []);
  expect((await runtime.search(q)).value).toMatchObject({ total: 0 });
  server.cutOff();
  net.set(false);
  const offline = await runtime.search(q);
  runtime.dispose();
  expect(offline.value).not.toMatchObject({ total: 1 });
});

test("a planted mismatch in the new reader persists its fallback and switches the whole device", async () => {
  const copy = fakeCopy(WHOLE);
  const { runtime, clock, server, net } = fakeRuntime({ copy });
  let now = Date.UTC(2026, 11, 28);
  const persisted = new Map<string, string>();
  const comparison = createSideBySide({
    store: { getItem: (key) => persisted.get(key) ?? null, setItem: (key, value) => { persisted.set(key, value); } },
    now: () => now, after: clock.after,
  });
  comparison.setServer({ views: VIEWS_VERSION, version: 3 });
  runtime.compareWith(comparison);
  copy.answer(LIST, []);
  copy.answer(THREAD, { rows: [], done: true });
  runtime.subscribeFollow(JSON.stringify(LIST), () => {});
  runtime.subscribeFollow(JSON.stringify(THREAD), () => {});
  server.say(LIST, []);
  server.say(THREAD, { rows: [], done: true });
  await flush();
  const temporary = [{ _id: "checked live" }];
  server.say(LIST, temporary);
  expect(runtime.getFollow(JSON.stringify(LIST))?.value).toEqual(temporary);
  net.set(false);
  copy.answer(LIST, []);
  expect(runtime.getFollow(JSON.stringify(LIST))?.value).toEqual(temporary);
  net.set(true);
  copy.answer(LIST, temporary);
  comparison.plantDifference("conversations");
  for (let waited = 0; waited <= LONG_DIFF_MS; waited += 1_000) {
    now += 1_000;
    clock.pass(1_000);
  }
  expect(comparison.isFallenBack()).toBe(true);
  expect(runtime.isCopyReady()).toBe(false);
  const corrected = [{ _id: "server" }];
  server.say(LIST, corrected);
  expect(runtime.getFollow(JSON.stringify(LIST))?.value).toEqual(corrected);
  comparison.flush();
  expect(JSON.parse(persisted.get("comma.sideBySide.v1")!)).toMatchObject({ fallenBackVersion: 3, days: { "2026-12-28": { shortDiffs: 1, longDiffs: 1 } } });
  runtime.dispose();
});

test("fixed-seed reader history never rewinds and all open questions converge", async () => {
  type Row = { _id: string; dateCreated: number; version: number; text: string; reactions: string[] };
  type Page = { rows: Row[]; done: boolean };
  const seed = 0x5eedc011;
  let random = seed;
  const pick = (length: number) => {
    random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
    return Math.floor(random / 0x100000000 * length);
  };
  const conversationIds = ["north", "south"];
  const questions = conversationIds.flatMap((conversationId) => [37, 64, 93].map((count) =>
    ({ ask: "messages", conversationId, count } as const)));
  const [short, medium, long, other] = questions;
  const newest = new Map(conversationIds.map((id) => [id, Array.from({ length: 110 }, (_, n): Row => ({
    _id: `${id}:${110 - n}`, dateCreated: 110 - n, version: 0, text: "original", reactions: [],
  }))]));
  const copy = fakeCopy(FILLING);
  let erase = () => {};
  copy.link.onErase = (run) => { erase = run; return () => {}; };
  const { runtime, server, clock, net } = fakeRuntime({ copy });
  const active = new Map<typeof questions[number], () => void>();
  const seen = new Map<string, number>();
  const deleted = new Set<string>();
  let revision = 0;
  let online = true;
  let copyBlocked = false;
  let snapshot = new Map(newest);
  const order = () => {
    const left = [...questions];
    return questions.map(() => left.splice(pick(left.length), 1)[0]!);
  };
  const page = (q: typeof questions[number], rows = newest): Page => {
    const all = rows.get(q.conversationId)!;
    return { rows: all.slice(0, q.count), done: all.length <= q.count };
  };
  const shown = (q: typeof questions[number]) => runtime.getFollow(JSON.stringify(q))?.value as Page | null | undefined;
  const open = (q: typeof questions[number]) => {
    if (!active.has(q)) active.set(q, runtime.subscribeFollow(JSON.stringify(q), () => {}));
  };
  const close = (q: typeof questions[number]) => {
    active.get(q)?.();
    active.delete(q);
    clock.pass(0);
  };
  const disconnect = () => { online = false; server.cutOff(); net.set(false); };
  const connect = () => { online = true; server.back(); net.set(true); };
  const tellServer = () => {
    if (online) for (const q of order()) server.say(q, page(q), true, [revision]);
  };
  const tellCopy = () => {
    for (const q of order()) {
      if (copyBlocked && q.conversationId === "north") continue;
      copy.answer(q, page(q, snapshot));
    }
  };
  const check = (step: string) => {
    for (const q of active.keys()) {
      for (const row of shown(q)?.rows ?? []) {
        const label = `seed ${seed}, ${step}, ${q.conversationId}/${q.count}, ${row._id}`;
        expect(deleted.has(row._id), label).toBe(false);
        expect(row.version, label).toBeGreaterThanOrEqual(seen.get(row._id) ?? 0);
        seen.set(row._id, row.version);
      }
    }
  };
  const edit = (q: typeof questions[number], at: number, remove = false) => {
    revision++;
    const all = newest.get(q.conversationId)!;
    const row = all[at]!;
    newest.set(q.conversationId, all.flatMap((item) => item !== row ? [item] : remove ? [] : [{
      ...row, version: revision, text: `edit ${revision}`, reactions: [pick(2) ? "love" : "like"],
    }]));
    return row._id;
  };

  try {
    // Seeded edits and a historical deletion occur while the app is reading the first fill from the server.
    open(short!);
    tellServer();
    check("initial");
    close(short!);
    open(long!);
    edit(short!, pick(20));
    const missing = edit(short!, 28 + pick(4), true);
    tellServer();
    deleted.add(missing);
    check("long server page corrected");
    close(long!);
    disconnect();
    open(short!);
    check("short page reopened after correction");

    // Establish a known-good copy, then make one thread miss a refresh while its neighbour stays healthy.
    connect();
    open(other!);
    tellServer();
    snapshot = new Map(newest);
    copy.take(revision);
    copy.tell(revision);
    tellCopy();
    copy.become(WHOLE);
    await flush();
    copyBlocked = true;
    const quiet = edit(short!, pick(12));
    copy.take(revision);
    copy.tell(revision);
    for (const q of order()) if (q !== short) server.say(q, page(q), true, [revision]);
    tellCopy();
    clock.pass(3_100 + pick(500));
    await flush();
    copy.answer(other!, page(other!, snapshot));
    clock.pass(200 + pick(400));
    expect(server.following()).toContainEqual(short!);
    server.say(short!, page(short!), true, [revision]);
    expect(shown(short!)?.rows.find((r) => r._id === quiet)?.version).toBe(revision);
    check("per-thread fallback");
    disconnect();
    open(medium!);
    check("grew page on second disconnect");

    // A stale callback, remembered answer and one-shot search all span an erasure.
    connect();
    tellServer();
    const searchQ = { ask: "search", query: "fixture", count: 50 } as const;
    server.finds({ rows: [], total: 0, conversationIds: [] });
    copy.become(BEHIND);
    clock.pass(3_100 + pick(500));
    tellServer();
    expect((await runtime.search(searchQ)).value).toMatchObject({ total: 0 });
    copy.answer(searchQ, { rows: [{ _id: missing }], total: 1, conversationIds: ["north"] });
    disconnect();
    expect((await runtime.search(searchQ)).value).toMatchObject({ total: 0 });
    close(short!);
    erase();
    copy.become(FILLING);
    open(short!);
    expect(shown(short!) ?? null).toBeNull();
    expect((await runtime.search(searchQ)).value).toBeNull();

    for (let step = 0; step < 180; step++) {
      const q = questions[pick(questions.length)]!;
      switch (pick(11)) {
        case 0: open(q); break;
        case 1: close(q); break;
        case 2: edit(q, pick(30)); break;
        case 3: tellServer(); break;
        case 4: disconnect(); break;
        case 5: connect(); break;
        case 6: clock.pass(pick(2) ? 3_100 : 12 * 60 * 60 * 1_000); break;
        case 7:
          copy.tell(revision);
          copy.become(BEHIND);
          break;
        case 8:
          snapshot = new Map(newest);
          copy.take(revision);
          copy.tell(revision);
          tellCopy();
          copy.become(WHOLE);
          break;
        case 9:
          copyBlocked = !copyBlocked;
          if (!copyBlocked) tellCopy();
          break;
        case 10:
          if (pick(5) === 0) { erase(); copy.become(FILLING); }
          break;
      }
      await flush();
      check(String(step));
    }

    connect();
    for (const q of questions) open(q);
    copyBlocked = false;
    snapshot = new Map(newest);
    copy.take(revision);
    copy.tell(revision);
    tellCopy();
    copy.become(WHOLE);
    tellServer();
    clock.pass(3_100);
    await flush();
    tellServer();
    check("converged");
    for (const q of questions) expect(shown(q), JSON.stringify(q)).toEqual(page(q));
  } finally {
    runtime.dispose();
  }
});

test("a burst that stays one revision ahead keeps its deadline through wake, and a later disconnect cannot revive rows", async () => {
  const copy = fakeCopy(WHOLE);
  const { runtime, server, clock, net } = fakeRuntime({ copy });
  const key = JSON.stringify(q(50));
  copy.take(0);
  copy.answer(q(50), rows(50));
  runtime.subscribeFollow(key, () => {});
  await flush();
  net.set(false);
  clock.pass(12 * 60 * 60 * 1_000);
  net.set(true);
  for (let revision = 1; revision <= 4; revision++) {
    copy.tell(revision);
    copy.take(revision - 1);
    copy.answer(q(50), rows(50));
    clock.pass(1_000);
  }
  server.say(q(50), rows(50, 56), true, [4]);
  expect(has(runtime.getFollow(key)?.value, 56)).toBe(false);
  net.set(false);
  clock.pass(12 * 60 * 60 * 1_000);
  runtime.subscribeFollow(JSON.stringify(q(100)), () => {});
  expect(has(runtime.getFollow(JSON.stringify(q(100)))?.value, 56)).toBe(false);
  runtime.dispose();
});

test("an anchored window and newest page correct the part of history both already show", () => {
  const { runtime, server } = fakeRuntime({ copy: fakeCopy(FILLING) });
  const page = q(50);
  const anchor = { ask: "window", conversationId: "c", around: 78 } as const;
  const recent = rows(50);
  const history = recent.rows.filter(({ dateCreated }) => dateCreated <= 95).reverse();
  runtime.subscribeFollow(JSON.stringify(page), () => {});
  runtime.subscribeFollow(JSON.stringify(anchor), () => {});
  server.say(page, recent, true, [0]);
  server.say(anchor, history, true, [0]);

  server.say(page, rows(50, 85), true, [1]);
  expect(runtime.getFollow(JSON.stringify(anchor))?.value).toEqual(history.filter(({ dateCreated }) => dateCreated !== 85));
  const edited = { ...history.find(({ dateCreated }) => dateCreated === 78), _id: "78", dateCreated: 78, text: "edited", reactions: ["like"] };
  server.say(anchor, history.filter(({ dateCreated }) => dateCreated !== 85).map((row) => row._id === "78" ? edited : row), true, [2]);
  const corrected = runtime.getFollow(JSON.stringify(page))?.value as ReturnType<typeof rows>;
  expect(corrected.rows.find(({ _id }) => _id === "78")).toEqual(edited);

  server.say(page, recent, true, [0]);
  expect(has(runtime.getFollow(JSON.stringify(page))?.value, 85)).toBe(false);
  runtime.dispose();
});

/** The page's end of the copy: what it tells the worker, what it knows of how far the worker is, and what a locked keychain starts. */
import { afterEach, expect, test } from "bun:test";
import type { ConvexReactClient } from "convex/react";
import type { ChatSummary } from "@shared/types";
import { saveChatSnapshot } from "@/lib/chat-snapshot";
import { resetSignInForTests, signIn } from "@/lib/sign-in";
import { startCopy } from "./link";
import type { FromWorker, ToWorker } from "./wire";

const replaced = new Map<string, PropertyDescriptor | undefined>();
function replaceGlobal(name: string, value: unknown): void {
  if (!replaced.has(name)) replaced.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
afterEach(() => {
  for (const [name, was] of replaced) if (was) Object.defineProperty(globalThis, name, was); else Reflect.deleteProperty(globalThis, name);
  replaced.clear();
  resetSignInForTests();
});

test("a read refused before anyone has answered the sign-in is not passed on as a refusal, and one after it is", async () => {
  resetSignInForTests();
  replaceGlobal("window", { __TAURI__: { core: { invoke: async () => btoa("k".repeat(32)) } }, localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined } });
  replaceGlobal("document", { querySelector: () => ({ content: "/copy-worker.js" }) });
  let handle!: PageWorker;
  const told: string[] = [];
  class PageWorker {
    onmessage: ((event: { data: FromWorker }) => void) | null = null;
    constructor() { handle = this; }
    postMessage(message: ToWorker) { if (message.type === "error") told.push(message.message); }
  }
  // Convex says the same to a read without a sign-in as to one by somebody who may not read.
  const refusal = new Error("[CONVEX Q(comma/copy:follow)] Server Error Uncaught ConvexError: Unauthorized");
  const client = {
    query: async () => { throw refusal; },
    watchQuery: () => ({ localQueryResult: () => { throw refusal; }, onUpdate: () => () => undefined }),
    connectionState: () => ({ isWebSocketConnected: true, connectionRetries: 0 }),
    subscribeToConnectionState: () => () => undefined,
  } as unknown as ConvexReactClient;
  await startCopy(client, PageWorker as unknown as typeof Worker);
  const ask = async () => {
    told.length = 0;
    handle.onmessage!({ data: { type: "query", id: 1, name: "comma/copy:follow", args: {} } });
    handle.onmessage!({ data: { type: "watch_log", id: 2, name: "comma/copy:follow", args: {} } });
    await new Promise((resolve) => setTimeout(resolve, 5));
    return [...told];
  };

  for (const state of ["asking", "unreachable"] as const) {
    signIn.set(state);
    for (const message of await ask()) expect(message).not.toMatch(/unauthorized/i);
    expect(told).toHaveLength(2);
  }
  signIn.set("answered");
  for (const message of await ask()) expect(message).toMatch(/unauthorized/i);
  expect(told).toHaveLength(2);
});

test("the page knows what the server has told it and the copy has not taken in, also while the copy asks for its next live read", async () => {
  replaceGlobal("window", { __TAURI__: { core: { invoke: async () => btoa("k".repeat(32)) } }, localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined } });
  replaceGlobal("document", { querySelector: () => ({ content: "/copy-worker.js" }) });
  signIn.set("answered");
  let handle!: PageWorker;
  const sent: ToWorker[] = [];
  class PageWorker {
    onmessage: ((event: { data: FromWorker }) => void) | null = null;
    constructor() { handle = this; }
    postMessage(message: ToWorker) { sent.push(message); }
  }
  /** Live reads by the place they were asked from. The server's log is at `now` for all that have answered. */
  const reads = new Map<number, { run: () => void; answered: boolean }>();
  let now = 4;
  let more = false;
  let within: { shard: number; rows: number } | undefined;
  let rows: { table: string; id: string; row: Record<string, unknown> | null }[] = [];
  const connection = { isWebSocketConnected: true, connectionRetries: 0 };
  let connectionChanged = () => {};
  const client = {
    watchQuery: (_ref: unknown, { after: [from] }: { after: [number] }) => ({
      localQueryResult: () => reads.get(from)?.answered ? { version: 1, place: [now], rows, urls: {}, ...(within ? { within } : {}), more, refill: false } : undefined,
      onUpdate: (run: () => void) => { reads.set(from, { run, answered: false }); return () => { reads.delete(from); }; },
    }),
    connectionState: () => connection,
    subscribeToConnectionState: (run: () => void) => { connectionChanged = run; return () => undefined; },
  } as unknown as ConvexReactClient;
  const link = (await startCopy(client, PageWorker as unknown as typeof Worker))!;
  const says = (data: FromWorker) => handle.onmessage!({ data });
  const status = { loaded: true, filled: true, caughtUp: true };
  const answer = (from: number) => { reads.get(from)!.answered = true; reads.get(from)!.run(); };
  const change = (to: number) => { now = to; for (const { run, answered } of [...reads.values()]) if (answered) run(); };
  const isLevel = () => link.hasTaken!(link.told!()!);
  let calls = 0;
  link.onStatus(() => { calls++; });

  says({ type: "status", status, place: [4] });
  const shown = link.status();
  says({ type: "watch_log", id: 1, name: "comma/copy:follow", args: { after: [4] } });
  expect(link.told!(), "nothing has come from the server").toBeNull();
  answer(4);
  expect(isLevel()).toBe(true);
  change(5);
  expect(isLevel()).toBe(false);

  // It takes that in and asks again from there. A change that comes before the new read has answered is still heard of.
  says({ type: "status", status: { ...status }, place: [5] });
  expect(isLevel()).toBe(true);
  expect(link.status(), "a screen that shows it isn't drawn again").toBe(shown);
  says({ type: "unwatch", id: 1 });
  says({ type: "watch_log", id: 2, name: "comma/copy:follow", args: { after: [5] } });
  const before = sent.length;
  change(6);
  expect(isLevel()).toBe(false);
  expect(sent.length, "the old read tells only the page").toBe(before);
  answer(5);
  expect([...reads.keys()], "and is let go once the new one has answered").toEqual([5]);
  expect(sent.at(-1)).toMatchObject({ type: "value", id: 2 });
  says({ type: "status", status: { ...status }, place: [6] });
  expect(isLevel()).toBe(true);

  // A place of a log with another number of shards can't be waited for.
  expect([link.hasTaken!([7]), link.hasTaken!([7, 0])]).toEqual([false, true]);

  // Without a connection the copy goes on with what it was told whole, and is given two seconds for it.
  const clock = { now: 1_000_000, timers: [] as { at: number; run: () => void }[] };
  const pass = (ms: number) => {
    clock.now += ms;
    for (const timer of clock.timers.splice(0)) if (timer.at <= clock.now) timer.run(); else clock.timers.push(timer);
  };
  const real = { now: Date.now, setTimeout: globalThis.setTimeout };
  Date.now = () => clock.now;
  globalThis.setTimeout = ((run: () => void, ms = 0) => { clock.timers.push({ at: clock.now + ms, run }); return 0; }) as unknown as typeof setTimeout;
  const online = (up: boolean) => {
    connection.isWebSocketConnected = up;
    connectionChanged();
  };
  try {
    change(7);
    expect(link.isArriving!()).toBe(true);
    pass(500);
    online(false);
    let ended = calls;
    pass(1_400);
    expect([link.isArriving!(), calls]).toEqual([true, ended]);
    pass(200);
    expect([link.isArriving!(), calls]).toEqual([false, ended + 1]);
    online(true);
    pass(5_000);
    expect(link.levelFor!()).toBe(0);
    says({ type: "status", status: { ...status }, place: [7] });
    pass(400);
    expect(link.levelFor!(), "since it has taken in what the server told").toBe(400);
    more = true;
    change(8);
    expect([isLevel(), link.isArriving!()], "its further pages need the connection").toEqual([false, false]);
    expect(link.levelFor!()).toBe(0);
    ended = calls;
    online(false);
    expect([clock.timers.length, calls]).toEqual([0, ended + 1]);
    online(true);
    says({ type: "status", status: { ...status }, place: [8] });
    // Of a change with too many rows for one answer, the first part ends where the copy already is.
    within = { shard: 0, rows: 400 };
    change(8);
    expect([isLevel(), link.isArriving!()]).toEqual([false, false]);
    says({ type: "status", status: { ...status, caughtUp: false }, place: [8] });
    expect(isLevel(), "the copy says that it is behind, from where it was").toBe(false);
    pass(300);
    expect(link.levelFor!(), "one part of a change is not all of it").toBe(0);
    says({ type: "status", status: { ...status }, place: [9] });
    expect(isLevel()).toBe(true);
    pass(300);
    expect(link.levelFor!()).toBe(300);
    [more, within] = [false, undefined];
  } finally {
    Date.now = real.now;
    globalThis.setTimeout = real.setTimeout;
  }

  // Which conversations what it lacks may show in. Another one's triage shows in none but its own.
  now = 9;
  const lacks = (...changed: typeof rows) => {
    rows = changed;
    change(now + 1);
    const about = ["a", "b"].filter((id) => link.concerns!(id));
    says({ type: "status", status: { ...status }, place: [now] });
    expect(["a", "b"].filter((id) => link.concerns!(id)), "nothing, once it is in").toEqual([]);
    return about;
  };
  const triage = { table: "comma_conversation_state", id: "s", row: { conversationId: "a", readAt: 1 } };
  expect(lacks(triage)).toEqual(["a"]);
  expect(lacks(triage, { table: "comma_messages", id: "m", row: { conversationId: "a" } }), "a message may have moved").toEqual(["a", "b"]);
  expect(lacks({ ...triage, row: null }), "a row that is gone doesn't say whose it was").toEqual(["a", "b"]);
  expect(lacks({ table: "comma_conversations", id: "a", row: { conversationId: "a" } })).toEqual(["a", "b"]);
  rows = [triage];
  more = true;
  change(now + 1);
  expect(link.concerns!("b"), "the rest may be about anything").toBe(true);
  more = false;
  says({ type: "status", status: { ...status }, place: [now] });
  // A copy that is not yet where the answer was asked from may lack more than the answer tells of.
  change(now + 1);
  expect(link.concerns!("b")).toBe(false);
  says({ type: "status", status: { ...status }, place: [4] });
  expect(link.concerns!("b")).toBe(true);
  says({ type: "status", status: { ...status }, place: [now] });
  rows = [];

  // One that nothing follows is let go when the connection or the copy ends, or it would stay open as long as the page.
  const heard = calls;
  says({ type: "unwatch", id: 2 });
  expect([...reads.keys()]).toEqual([5]);
  online(false);
  expect({ reads: reads.size, told: calls }).toEqual({ reads: 0, told: heard + 1 });
  online(true);
  says({ type: "watch_log", id: 3, name: "comma/copy:follow", args: { after: [6] } });
  says({ type: "unwatch", id: 3 });
  expect([...reads.keys()]).toEqual([6]);
  const { warn } = console;
  console.warn = () => undefined;
  try { says({ type: "unavailable", message: "no database" }); } finally { console.warn = warn; }
  expect(reads.size).toBe(0);
});

test("a locked keychain starts no copy, touches none that is stored, and writes nothing readable", async () => {
  const touched: string[] = [];
  const store = { getItem: () => null, setItem: (name: string) => { touched.push(`localStorage ${name}`); }, removeItem: () => undefined };
  replaceGlobal("window", { __TAURI__: { core: { invoke: () => Promise.reject("the keychain is locked") } }, localStorage: store });
  replaceGlobal("localStorage", store);
  replaceGlobal("document", { querySelector: () => ({ content: "/copy-worker.js" }) });
  replaceGlobal("indexedDB", { open: () => { touched.push("indexedDB"); throw new Error("not while the keychain is locked"); } });
  class NoWorker { constructor() { touched.push("worker"); } }
  const client = { connectionState: () => { touched.push("server"); return {}; } } as unknown as ConvexReactClient;

  expect(await startCopy(client, NoWorker as unknown as typeof Worker)).toBeNull();
  saveChatSnapshot([{ displayName: "Dana" }] as unknown as ChatSummary[]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(touched).toEqual([]);
});

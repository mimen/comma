/** Waiting sends on the device when its database fails: WebKit closes it, and can end it again while it is opened anew. */
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { getFunctionName, type FunctionReference } from "convex/server";
import type { ConversationId } from "@shared/types";
import { fakeClock } from "@/device-copy/clock.fixture";
import { fakeIndexedDb } from "@/device-copy/indexed-db.fixture";
import { openDatabase, webCipher, webSecrets } from "@/device-copy/web-storage";
import type { SendClient } from "./pending-sends";

/** Plain storage, which goes on when the database doesn't. */
const plain = new Map<string, string>();
let plainIsFull = false;
mock.module("@react-native-async-storage/async-storage", () => ({ default: {
  getItem: async (name: string) => plain.get(name) ?? null, setItem: async (name: string, value: string) => { if (plainIsFull) throw new Error("QuotaExceededError"); plain.set(name, value); },
  removeItem: async (name: string) => { plain.delete(name); }, getAllKeys: async () => [...plain.keys()],
} }));

/** Starts of Comma whose sending code is still loading the store it keeps sends in. That is real time too. */
let loading = 0;
const sealedItems = await import("./sealed-items");
const { sealedItems: open } = sealedItems;
mock.module("./sealed-items", () => ({ ...sealedItems, sealedItems: (...args: Parameters<typeof open>) => { loading--; return open(...args); } }));

const KEY = Uint8Array.from({ length: 32 }, (_, i) => i);
const ALEX = "conv-alex" as ConversationId;
const alex = { conversationId: ALEX, isGroup: false, route: { platform: "imessage" as const, accountId: null, imessage: { chatGuid: "iMessage;-;+16195550101" } } };
const before = new Map(["indexedDB", "window", "document", "navigator", "setTimeout", "clearTimeout"].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
const setGlobal = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

const { setTimeout: realTimeout, clearTimeout: realClear } = globalThis;
const { now: realNow } = Date;
/** Not Bun's: 1.3 fakes a `setTimeout` kept from before too, and one moved on by more than the machine has been running, as on GitHub, never rests again. */
let clock = fakeClock();
let idb = fakeIndexedDb();
let sent: string[] = [];
beforeEach(() => {
  clock = fakeClock();
  Date.now = () => clock.now();
  setGlobal("setTimeout", (run: () => void, ms = 0) => clock.after(ms, run));
  // Another file can have left a Convex client running, which clears timers it set before this clock was there.
  setGlobal("clearTimeout", (timer?: (() => void) | ReturnType<typeof setTimeout>) => { if (typeof timer === "function") timer(); else realClear(timer); });
  idb = fakeIndexedDb();
  sent = [];
  loading = 0;
  plain.clear();
  plainIsFull = false;
  setGlobal("indexedDB", idb.api);
  setGlobal("window", { __TAURI__: { core: { invoke: async () => btoa(String.fromCharCode(...KEY)) } } });
  setGlobal("document", { querySelector: () => null });
});
afterEach(() => {
  Date.now = realNow;
  for (const [name, was] of before) if (was) Object.defineProperty(globalThis, name, was); else Reflect.deleteProperty(globalThis, name);
});

let starts = 0;
/** Another window beside the ones there are. Every test has it keep or restore a send, which is when it loads its store. */
async function openWindow() {
  loading++;
  return (await import(`./pending-sends?start=${++starts}`) as typeof import("./pending-sends")).pendingSends;
}
/** Comma as it starts. Whatever an earlier one still had to do is gone with it. */
async function start() {
  clock = fakeClock(clock.now());
  return openWindow();
}
const client = (isWebSocketConnected: boolean) => ({
  connectionState: () => ({ isWebSocketConnected }), subscribeToConnectionState: () => () => undefined,
  mutation: async (ref: FunctionReference<"mutation">, args: { payload?: { text: string } }) => { sent.push(`${getFunctionName(ref)} ${args.payload?.text}`); return "a command"; },
  watchQuery: () => ({ localQueryResult: () => null, onUpdate: () => () => undefined }),
}) as unknown as SendClient;
/** Sealing takes the engine real time, and on a busy machine more than any pause here allows for, so what is under way is counted. */
let sealing = 0;
const { subtle } = crypto;
const sealers = ["encrypt", "decrypt", "importKey"] as const;
for (const name of sealers) {
  const run = subtle[name].bind(subtle) as (...args: unknown[]) => Promise<unknown>;
  Object.defineProperty(subtle, name, { configurable: true, value: (...args: unknown[]) => { sealing++; return run(...args).finally(() => { sealing--; }); } });
}
afterAll(() => { for (const name of sealers) Reflect.deleteProperty(subtle, name); });
/** Until everything has run that waits for no clock. */
const settled = async () => {
  const seen = () => JSON.stringify([...idb.disk.get("comma-copy")?.get("secrets")?.keys() ?? [], ...plain.keys(), ...sent, idb.opened(), clock.waiting()]);
  for (let before = seen(), still = 0; still < 20; still++) {
    await new Promise((resolve) => realTimeout(resolve, 2));
    if (loading > 0 || sealing > 0 || before !== seen()) [before, still] = [seen(), 0];
  }
};
const pass = async (ms: number) => { clock.advance(ms); await settled(); };
/** Whether anything is tried again, however seldom. Counting timers would count those that other tests left in this process. */
const triesAgain = async () => {
  const before = idb.asked();
  for (let minutes = 0; minutes < 3; minutes++) await pass(60_000);
  return idb.asked() !== before;
};
/** The records the database holds, whatever the page thinks. */
const records = () => [...idb.disk.get("comma-copy")?.get("secrets")?.keys() ?? []].filter((name) => name.startsWith("imsg.pendingSend.v1:")).length;
const marks = () => [...plain.keys()].filter((name) => name.startsWith("imsg.endedSend.v1:"));
const waits = async (sends: Awaited<ReturnType<typeof start>>, text: string) => {
  sends.send(alex, { text }, client(false)).catch(() => undefined);
  await settled();
  expect(records()).toBe(1);
};
/** The process ends, and once more while the database is opened again. */
const endTwice = () => { idb.closeAll(); idb.refuseOpens(1); };

test("a cancelled send never goes out after a restart, though deleting it had failed until then", async () => {
  const sends = await start();
  await waits(sends, "taken back");
  endTwice();
  expect(await sends.cancel(ALEX, sends.read(ALEX)[0]!, client(false))).toBe(true);
  await settled();
  expect({ records: records(), marks: marks().length }).toEqual({ records: 1, marks: 1 });

  const next = await start();
  await next.restore(client(true));
  await settled();
  expect({ sent, shown: next.read(ALEX), records: records(), marks: marks() }).toEqual({ sent: [], shown: [], records: 0, marks: [] });
});

test("a delete that failed is tried again until it is done, and only then the lock is let go", async () => {
  const held = new Set<string>();
  setGlobal("navigator", { locks: { request: async (name: string, hold: () => Promise<void>) => { held.add(name); try { await hold(); } finally { held.delete(name); } } } });
  const sends = await start();
  await waits(sends, "taken back");
  idb.closeAll();
  idb.refuseOpens(3);
  await sends.cancel(ALEX, sends.read(ALEX)[0]!, client(false));
  await settled();
  for (const seconds of [1, 2]) {
    await pass(seconds * 1_000);
    expect({ records: records(), held: held.size }, `after ${seconds} s more`).toEqual({ records: 1, held: 1 });
  }
  await pass(4_000);
  expect({ records: records(), marks: marks(), held: held.size, triesAgain: await triesAgain() }).toEqual({ records: 0, marks: [], held: 0, triesAgain: false });
});

test("a window that waited behind the one that cancelled doesn't send either, when that one closes before the delete is done", async () => {
  const waiting: (() => void)[] = [];
  let taken = false;
  setGlobal("navigator", { locks: { request: async (_name: string, hold: () => Promise<void>) => {
    if (taken) await new Promise<void>((resolve) => { waiting.push(resolve); });
    taken = true;
    await hold();
  } } });
  const first = await start();
  await waits(first, "taken back");
  const second = await openWindow();
  await second.restore(client(true));
  await settled();
  expect(waiting).toHaveLength(1);
  endTwice();
  await first.cancel(ALEX, first.read(ALEX)[0]!, client(false));
  await settled();
  // The browser frees the locks of a window that closed.
  waiting[0]!();
  await settled();
  expect({ sent, shown: second.read(ALEX) }).toEqual({ sent: [], shown: [] });
});

test("the mark holds the send's key and a time and nothing else, and is gone after a day also when the database never opens again", async () => {
  const sends = await start();
  await waits(sends, "a private text");
  const { clientKey } = sends.read(ALEX)[0]!;
  idb.closeAll();
  idb.refuseOpens(1_000_000);
  await sends.cancel(ALEX, sends.read(ALEX)[0]!, client(false));
  await settled();
  expect([...plain]).toEqual([[`imsg.endedSend.v1:${clientKey}`, String(Date.now())]]);
  await pass(60_000);
  expect(marks()).toHaveLength(1);
  clock.sleep(24 * 60 * 60_000);
  await pass(60_000);
  await pass(60_000);
  expect({ marks: marks(), triesAgain: await triesAgain() }).toEqual({ marks: [], triesAgain: false });
});

test("a cancelled send is deleted although there is no room for its mark", async () => {
  const sends = await start();
  await waits(sends, "taken back");
  plainIsFull = true;
  await sends.cancel(ALEX, sends.read(ALEX)[0]!, client(false));
  await settled();
  expect(records()).toBe(0);
  expect(await triesAgain(), "nothing is left to try").toBe(false);
});

test("a waiting send is picked up though the database couldn't be read at first", async () => {
  await waits(await start(), "still wanted");
  const next = await start();
  idb.refuseOpens(2);
  const restored = next.restore(client(true));
  await settled();
  expect(next.read(ALEX)).toEqual([]);
  await pass(1_000);
  await pass(2_000);
  await restored;
  await settled();
  expect(sent).toEqual(["comma/outbox:enqueue still wanted"]);
});

test("a send is kept though the database failed twice when it was made, and one made meanwhile doesn't wait for it", async () => {
  // Opened before, and closed since.
  await (await webSecrets(await openDatabase(), await webCipher(KEY))).setItem("something", "else");
  const sends = await start();
  idb.refuseOpens(1);
  sends.send(alex, { text: "one" }, client(false)).catch(() => undefined);
  await settled();
  expect(records()).toBe(0);
  sends.send(alex, { text: "two" }, client(false)).catch(() => undefined);
  await settled();
  expect(records()).toBe(1);
  await pass(1_000);
  expect(records()).toBe(2);
});

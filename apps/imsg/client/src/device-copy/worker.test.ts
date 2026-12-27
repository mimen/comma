/** The copy's worker, started over a database that doesn't open at first. */
import { afterEach, expect, spyOn, test } from "bun:test";
import type { ConvexReactClient } from "convex/react";
import { getFunctionName, type FunctionReference } from "convex/server";
import { SHARDS } from "../../../../../convex/comma/followed";
import { fakeIndexedDb } from "./indexed-db.fixture";
import { startCopy } from "./link";
import type { Answer } from "./port";
import { neverOpens, openDatabase, replaceDatabase, webCipher, webSecrets } from "./web-storage";
import type { FromWorker, ToWorker } from "./wire";

const replaced = new Map<string, PropertyDescriptor | undefined>();
function replaceGlobal(name: string, value: unknown): void {
  if (!replaced.has(name)) replaced.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
afterEach(() => {
  for (const [name, was] of replaced) if (was) Object.defineProperty(globalThis, name, was); else Reflect.deleteProperty(globalThis, name);
  replaced.clear();
});

function oneAtATime() {
  let tail: Promise<unknown> = Promise.resolve();
  return { request: (_name: string, hold: () => Promise<unknown>) => {
    const next = tail.then(hold);
    tail = next.catch(() => undefined);
    return next;
  } };
}

let starts = 0;
/** The page and the worker over one database, with a server that has nothing. A second passes in ten milliseconds. */
async function start(idb: ReturnType<typeof fakeIndexedDb>) {
  replaceGlobal("indexedDB", idb.api);
  replaceGlobal("window", { __TAURI__: { core: { invoke: async () => btoa("k".repeat(32)) } }, localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined } });
  replaceGlobal("document", { querySelector: () => ({ content: "/copy-worker.js" }) });
  replaceGlobal("navigator", { locks: oneAtATime() });
  const waits: number[] = [];
  const real = globalThis.setTimeout;
  replaceGlobal("setTimeout", (run: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    if (ms >= 1_000 && ms < 60_000 && !(ms === 5_000)) waits.push(ms);
    return real(run, ms >= 1_000 ? ms / 100 : ms, ...args);
  });
  const said: string[] = [];
  const warn = spyOn(console, "warn").mockImplementation((message: string) => { said.push(message.replace("[comma] no device copy: ", "")); });

  const scope: { onmessage: ((event: { data: ToWorker }) => void) | null; postMessage(message: FromWorker): void } = {
    onmessage: null,
    postMessage: (message) => { queueMicrotask(() => handle?.onmessage?.({ data: message })); },
  };
  let handle: PageWorker | null = null;
  class PageWorker {
    onmessage: ((event: { data: FromWorker }) => void) | null = null;
    constructor() { handle = this; }
    postMessage(message: ToWorker) { queueMicrotask(() => scope.onmessage?.({ data: message })); }
  }
  const realSelf = globalThis.self;
  replaceGlobal("self", scope);
  // One of its own, or it would be the one an earlier test has started.
  await import(`./worker?start=${++starts}`);
  replaceGlobal("self", realSelf);

  const log = { version: 1, place: Array<number>(SHARDS).fill(0), rows: [], urls: {}, more: false, refill: false };
  const client = {
    query: async (reference: FunctionReference<"query">) => getFunctionName(reference) === "comma/copy:fill" ? { rows: [], urls: {}, cursor: "", done: true } : log,
    watchQuery: () => ({ localQueryResult: () => log, onUpdate: () => () => undefined }),
    connectionState: () => ({ isWebSocketConnected: true, connectionRetries: 0 }),
    subscribeToConnectionState: () => () => undefined,
  } as unknown as ConvexReactClient;
  const link = (await startCopy(client, PageWorker as unknown as typeof Worker))!;
  const answers: Answer[] = [];
  link.follow({ ask: "conversations" }, (answer) => { answers.push(answer); });
  return {
    link, waits, said, answers,
    until: async (done: () => boolean) => { for (let i = 0; i < 800 && !done(); i++) await new Promise((resolve) => real(resolve, 5)); warn.mockRestore(); },
  };
}

test("a database that can't be opened at first is tried again, and what was asked meanwhile is answered from the copy", async () => {
  const idb = fakeIndexedDb();
  idb.refuseOpens(4);
  const { link, waits, said, answers, until } = await start(idb);
  await until(() => answers.at(-1)?.complete === true);
  expect(answers.at(-1)).toEqual({ value: [], complete: true });
  expect(link.status()).toEqual({ loaded: true, filled: true, caughtUp: true });
  expect(waits.slice(0, 4)).toEqual([1_000, 2_000, 4_000, 8_000]);
  expect(said).toEqual(["The database could not be opened"]);
  expect([...idb.disk.keys()], "it may open the next time").toEqual(["comma-copy"]);
});

const WORDS = ["Database metadata version on disk () cannot be converted to unsigned 64-bit integer", "Stored database version () is not valid integer", "Stored database name does not match requested name"];

/** A database with a draft in it that Comma can no longer read, and what the page keeps in the one it finds. */
function damaged(words = WORDS[1]!) {
  const idb = fakeIndexedDb();
  replaceGlobal("indexedDB", idb.api);
  replaceGlobal("navigator", { locks: oneAtATime() });
  const old = new Map([["secrets", new Map<string, unknown>([["imsg.drafts.v2", "sealed long ago"]])]]);
  idb.disk.set("comma-copy", old);
  idb.breakForGood(words);
  return {
    idb,
    items: async () => webSecrets(await openDatabase(), await webCipher(Uint8Array.from({ length: 32 }, (_, i) => i))),
    names: () => [...idb.disk.keys()],
    untouched: () => idb.disk.get("comma-copy") === old && JSON.stringify([...old].map(([store, rows]) => [store, [...rows]])) === '[["secrets",[["imsg.drafts.v2","sealed long ago"]]]]',
  };
}

for (const words of WORDS) {
  test(`beside a database that never opens again a new one is made after the third try, and the old one stays as it is: ${words}`, async () => {
    const { idb, names, untouched } = damaged(words);
    const { link, waits, said, answers, until } = await start(idb);
    await until(() => answers.at(-1)?.complete === true);
    expect(link.status()).toEqual({ loaded: true, filled: true, caughtUp: true });
    expect({ waits: waits.slice(0, 2), said }).toEqual({ waits: [1_000, 2_000], said: [words, "A new database was made beside one that never opens again"] });
    expect(names()).toEqual(["comma-copy", expect.stringMatching(/^comma-copy-\d{13}$/)]);
    expect(untouched()).toBe(true);
  });
}

test("of two windows that find the same broken database one makes a new one, and both keep what they store in it", async () => {
  const { items, names, untouched } = damaged();
  // Both have tried three times.
  const [one, other] = [replaceDatabase(), replaceDatabase()];
  expect(await one).toBe(true);
  await (await items()).setItem("imsg.drafts.v2", "half a sentence");
  expect(await other).toBe(false);
  expect(await (await items()).getItem("imsg.drafts.v2")).toBe("half a sentence");
  expect(names()).toHaveLength(2);
  expect(untouched()).toBe(true);
});

test("a new database stays in use though the first one opens again, and gets one beside it when it breaks as well", async () => {
  const { idb, items, names, untouched } = damaged();
  await replaceDatabase();
  await (await items()).setItem("imsg.drafts.v2", "half a sentence");
  idb.breakForGood(null);
  expect(await (await items()).getItem("imsg.drafts.v2")).toBe("half a sentence");
  expect(idb.inUse("comma-copy")).toBe(0);
  expect(await replaceDatabase(), "nothing is broken").toBe(false);

  idb.breakForGood(WORDS[0]!);
  idb.breakForGood(WORDS[0]!, names()[1]);
  await expect(items()).rejects.toThrow(WORDS[0]);
  await new Promise((resolve) => setTimeout(resolve, 2));
  expect(await replaceDatabase()).toBe(true);
  await (await items()).setItem("imsg.drafts.v2", "another one");
  // The one in the middle opens again too.
  idb.breakForGood(null, names()[1]);
  expect(await (await items()).getItem("imsg.drafts.v2")).toBe("another one");
  expect(names()).toHaveLength(3);
  expect(untouched()).toBe(true);
});

test("a database that fails in any other way gets none beside it, and neither does one whose list can't be had", async () => {
  const { idb, names } = damaged();
  const { databases } = idb.api;
  idb.api.databases = async () => { throw new DOMException("Connection to Indexed Database server lost", "UnknownError"); };
  await expect(replaceDatabase()).rejects.toThrow("server lost");
  idb.breakForGood(null);
  expect(await replaceDatabase(), "it opens, with or without the list").toBe(false);
  idb.api.databases = databases;
  idb.refuseOpens(1);
  await expect(replaceDatabase()).rejects.toThrow("could not be opened");
  expect(names()).toEqual(["comma-copy"]);
  for (const other of ["An internal error was encountered in the Indexed Database server", "Attempt to open database with version 1 (2)", "Stored database version (3) is not valid integer", "Unable to open database file on disk"]) expect(neverOpens(new DOMException(other, "UnknownError")), other).toBe(false);
});

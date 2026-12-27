/** The copy's storage and the sealed items when the browser closes the database under them, as WebKit does. */
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { getFunctionName, type FunctionReference } from "convex/server";
import type { ConversationId } from "@shared/types";
import { createOwnSession, OWN_SESSION_KEY } from "@/lib/own-session";
import { pendingSends, resetPendingSendsForTests, type SendClient } from "@/lib/pending-sends";
import { sealedItems } from "@/lib/sealed-items";
import { fakeIndexedDb, type Told } from "./indexed-db.fixture";
import type { StoredWrite } from "./port";
import { SAVED_LIST } from "./saved-list";
import { openDatabase, webCipher, webSecrets, webStorage } from "./web-storage";

mock.module("@react-native-async-storage/async-storage", () => ({ default: { getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined, getAllKeys: async () => [] } }));

const KEY = Uint8Array.from({ length: 32 }, (_, i) => i);
const DRAFTS = "imsg.drafts.v2";
const bytes = (text: string) => new TextEncoder().encode(text);
const text = (value: Uint8Array | null) => value && new TextDecoder().decode(value);
const meta = (value: string | null): StoredWrite => ({ store: "meta", key: "meta", value: value === null ? null : bytes(value) });
const message = (value: string): StoredWrite => ({ store: "messages", key: "a conversation", value: bytes(value) });

let idb = fakeIndexedDb();
const before = new Map(["indexedDB", "window", "document"].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
const setGlobal = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
beforeEach(() => {
  idb = fakeIndexedDb();
  setGlobal("indexedDB", idb.api);
});
afterEach(() => {
  for (const [name, was] of before) if (was) Object.defineProperty(globalThis, name, was); else Reflect.deleteProperty(globalThis, name);
});

/** Closes every connection at the moment the next write has only its answer left to come. */
const closeAtNextWrite = (landed: boolean) => idb.onLanding(() => {
  idb.onLanding(null);
  idb.closeAll(landed);
});
const secrets = async () => webSecrets(await openDatabase(), await webCipher(KEY));

test("whatever was asked of a closed database is done over one new connection", async () => {
  const storage = webStorage(await openDatabase());
  await storage.commit([message("hello"), meta("1")]);
  const onItsWay = storage.get("messages", "a conversation");
  idb.closeAll();
  const [first, later, all, written] = await Promise.all([onItsWay, storage.get("meta", "meta"), storage.entries("messages"), storage.commit([meta("2")], meta("1"))]);
  expect([text(first), text(later), all.map(([key]) => key), written]).toEqual(["hello", "1", ["a conversation"], true]);
  expect(text(await storage.get("meta", "meta"))).toBe("2");
  expect(idb.opened()).toBe(2);
});

for (const told of ["at once", "late", "never"] satisfies Told[]) for (const landed of [false, true]) {
  test(`what was asked last is what stays, when a write that had ${landed ? "" : "not "}landed hears of the closing ${told}`, async () => {
    const items = webSecrets(await openDatabase(), { seal: async (value) => value, open: async (value) => value });
    let later: Promise<unknown>[] = [];
    idb.onLanding(() => {
      idb.onLanding(null);
      idb.closeAll(landed, told);
      later = [items.setItem(DRAFTS, "newer"), items.removeItem("a waiting send")];
    });
    await Promise.all([items.setItem(DRAFTS, "older"), items.setItem("a waiting send", "one")]);
    await Promise.all(later);
    expect([later.length, await items.getItem(DRAFTS), await items.getItem("a waiting send"), idb.opened()]).toEqual([2, "newer", null, 2]);
  });
}

test("a database that closes again under the second try is told, and the next to ask gets a new one", async () => {
  const items = await secrets();
  let closings = 0;
  idb.onLanding(() => { closings++; idb.closeAll(false, "never"); });
  await expect(items.setItem(DRAFTS, "one")).rejects.toThrow("closed twice");
  idb.onLanding(null);
  await items.setItem(DRAFTS, "two");
  expect([closings, await items.getItem(DRAFTS)]).toEqual([2, "two"]);
});

test("a commit whose answer was lost is on the disk once, whether it had landed or not", async () => {
  const storage = webStorage(await openDatabase());
  await storage.commit([message("one"), meta("1")]);
  closeAtNextWrite(false);
  expect(await storage.commit([message("two"), meta("2")], meta("1"))).toBe(true);
  closeAtNextWrite(true);
  // The copy takes this for another window's write, and finds its own place there (deviceCopy.test.ts).
  expect(await storage.commit([message("three"), meta("3")], meta("2"))).toBe(false);
  expect([text(await storage.get("messages", "a conversation")), text(await storage.get("meta", "meta"))]).toEqual(["three", "3"]);
});

test("a commit done again never writes over what another window stored meanwhile", async () => {
  const [mine, theirs] = [webStorage(await openDatabase()), webStorage(await openDatabase())];
  await mine.commit([message("one"), meta("1")]);
  closeAtNextWrite(false);
  const late = mine.commit([message("mine"), meta("mine")], meta("1"));
  const first = theirs.commit([message("theirs"), meta("theirs")], meta("1"));
  const done = await Promise.all([late, first]);
  expect(done.filter(Boolean)).toHaveLength(1);
  const winner = done[0] ? "mine" : "theirs";
  expect([text(await mine.get("messages", "a conversation")), text(await mine.get("meta", "meta"))]).toEqual([winner, winner]);
});

for (const landed of [false, true]) test(`an erase that was under way when the database closed is finished, though it had ${landed ? "" : "not "}landed`, async () => {
  const items = await secrets();
  for (const name of [SAVED_LIST, DRAFTS]) await items.setItem(name, name);
  const storage = webStorage(await openDatabase());
  await storage.commit([message("one"), meta("1")]);
  closeAtNextWrite(landed);
  await storage.clear();
  expect([await storage.entries("messages"), await storage.get("meta", "meta"), await items.getAllKeys()]).toEqual([[], null, [DRAFTS]]);
});

test("what an open database refuses is told, and not tried again", async () => {
  const database = await openDatabase();
  let tries = 0;
  await expect(database(async () => { tries++; throw new Error("no space left"); })).rejects.toThrow("no space left");
  expect({ tries, opened: idb.opened() }).toEqual({ tries: 1, opened: 1 });
});

test("a sealed item that can't be read is an error and never reads as absent, and the next to ask gets it", async () => {
  idb.refuseOpens(1);
  const items = sealedItems({ getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined }, async () => KEY);
  await expect(items.getItem(DRAFTS)).rejects.toThrow("could not be opened");
  await items.setItem(DRAFTS, "half a sentence");
  idb.closeAll();
  idb.refuseOpens(1);
  await expect(items.getItem(DRAFTS)).rejects.toThrow("could not be opened");
  expect(await items.getItem(DRAFTS)).toBe("half a sentence");
});

test("a sign-in that can't be read is not taken for none: no new one is asked for, and the stored one stays", async () => {
  const items = await secrets();
  await items.setItem(OWN_SESSION_KEY, JSON.stringify({ refreshToken: "stored", mintedAt: 1_000 }));
  let minted = 0;
  const renewedWith: string[] = [];
  const session = createOwnSession({
    storage: items, now: () => 2_000,
    mint: async () => { minted++; return { token: "minted", refreshToken: "minted" }; },
    refresh: async (refreshToken) => { renewedWith.push(refreshToken); return { token: "renewed", refreshToken: "next" }; },
  });
  idb.closeAll();
  idb.refuseOpens(2);
  await session.keepFresh();
  // Undefined: it could not be asked. Null would say that Convex refused the session, and would sign this device out.
  expect(await session.renew()).toBeUndefined();
  expect({ minted, renewedWith }).toEqual({ minted: 0, renewedWith: [] });
  expect(await session.renew()).toBe("renewed");
  expect({ minted, renewedWith }).toEqual({ minted: 0, renewedWith: ["stored"] });
});

for (const when of ["while Convex renewed it", "while it was being stored"]) test(`a sign-in that Convex has just renewed is stored though the database closed ${when}`, async () => {
  const items = await secrets();
  // Convex ends the whole session when a device comes back with a token it has used.
  await items.setItem(OWN_SESSION_KEY, JSON.stringify({ refreshToken: "used", mintedAt: 1_000 }));
  const session = createOwnSession({
    storage: items, now: () => 2_000, mint: async () => null,
    refresh: async () => {
      if (when === "while Convex renewed it") idb.closeAll(); else closeAtNextWrite(false);
      return { token: "renewed", refreshToken: "next" };
    },
  });
  expect(await session.renew()).toBe("renewed");
  expect(JSON.parse((await items.getItem(OWN_SESSION_KEY))!)).toMatchObject({ refreshToken: "next" });
});

test("a waiting send that was cancelled after the database closed does not go out after a restart", async () => {
  setGlobal("window", { __TAURI__: { core: { invoke: async () => btoa(String.fromCharCode(...KEY)) } }, localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined } });
  setGlobal("document", { querySelector: () => null });
  const [kept, cancelled] = ["still wanted", "taken back"];
  const conversationId = "conv-alex" as ConversationId;
  const chat = { conversationId, isGroup: false, route: { platform: "imessage" as const, accountId: null, imessage: { chatGuid: "iMessage;-;+16195550101" } } };
  const sent: unknown[] = [];
  const client = (isWebSocketConnected: boolean) => ({
    connectionState: () => ({ isWebSocketConnected }),
    subscribeToConnectionState: () => () => undefined,
    mutation: async (ref: FunctionReference<"mutation">, args: { payload?: { text: string } }) => { sent.push([getFunctionName(ref), args.payload?.text]); return "a command"; },
    watchQuery: () => ({ localQueryResult: () => null, onUpdate: () => () => undefined }),
  }) as unknown as SendClient;
  const waiting = async () => (await (await secrets()).getAllKeys()).filter((name) => name.startsWith("imsg.pendingSend.v1:")).length;
  const until = async (done: () => Promise<boolean>) => { for (let i = 0; i < 100 && !await done(); i++) await new Promise((resolve) => setTimeout(resolve, 2)); };
  try {
    resetPendingSendsForTests();
    for (const draft of [kept, cancelled]) pendingSends.send(chat, { text: draft }, client(false)).catch(() => undefined);
    await until(async () => await waiting() === 2);
    expect(await waiting()).toBe(2);
    idb.closeAll();
    expect(await pendingSends.cancel(conversationId, pendingSends.read(conversationId).find(({ text }) => text === cancelled)!, client(false))).toBe(true);
    await until(async () => await waiting() === 1);

    resetPendingSendsForTests();
    await pendingSends.restore(client(true));
    await until(async () => sent.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent).toEqual([["comma/outbox:enqueue", kept]]);
    expect(pendingSends.read(conversationId).map(({ text }) => text)).toEqual([kept]);
  } finally {
    resetPendingSendsForTests();
  }
});

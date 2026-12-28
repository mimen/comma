/** The copy's worker, started over a database that doesn't open at first. */
import { afterEach, expect, spyOn, test } from "bun:test";
import type { ConvexReactClient } from "convex/react";
import { getFunctionName, type FunctionReference } from "convex/server";
import { SHARDS } from "../../../../../convex/comma/followed";
import { fakeIndexedDb } from "./indexed-db.fixture";
import { startCopy } from "./link";
import type { Answer } from "./port";
import { sharedSideBySide } from "./side-by-side";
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

/** What the day's record says, which is not kept in the database. */
const neverOpened = () => Object.values(sharedSideBySide().readRecord().days).reduce((sum, day) => sum + (day.neverOpens ?? 0), 0);

const METADATA = "Database metadata version on disk () cannot be converted to unsigned 64-bit integer", VERSION = "Stored database version () is not valid integer", NAME = "Stored database name does not match requested name";
const OTHER = "An internal error was encountered in the Indexed Database server", NUMBERS = "Stored database version (3) is not valid integer";

let starts = 0;
for (const { refused, counted } of [
  { refused: [OTHER, NUMBERS, NUMBERS, NUMBERS], counted: 0 },
  { refused: [METADATA, METADATA, OTHER, VERSION, NAME], counted: 0 },
  { refused: [METADATA, VERSION, NAME, METADATA], counted: 1 },
]) test(`a database that can't be opened at first is tried again, what was asked meanwhile is answered from the copy, and only three times never in a row is counted: ${counted} of ${refused.length}`, async () => {
  const idb = fakeIndexedDb();
  idb.refuseOpens([...refused]);
  const already = neverOpened();
  replaceGlobal("indexedDB", idb.api);
  replaceGlobal("window", { __TAURI__: { core: { invoke: async () => btoa("k".repeat(32)) } }, localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined } });
  replaceGlobal("document", { querySelector: () => ({ content: "/copy-worker.js" }) });
  // A second passes in ten milliseconds.
  const waits: number[] = [];
  const real = globalThis.setTimeout;
  replaceGlobal("setTimeout", (run: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    if (ms >= 1_000 && ms < 5_000) waits.push(ms);
    return real(run, ms >= 1_000 ? ms / 100 : ms, ...args);
  });
  const warned = spyOn(console, "warn").mockImplementation(() => undefined);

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
  // One of its own: other tests have started more in this process.
  await import(`./worker?opens late ${++starts}`);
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
  for (let i = 0; i < 2_000 && !(answers.at(-1)?.complete && link.status().caughtUp); i++) await new Promise((resolve) => real(resolve, 5));

  expect(answers.at(-1)).toEqual({ value: [], complete: true });
  expect(link.status()).toEqual({ loaded: true, filled: true, caughtUp: true });
  expect(waits.slice(0, 3)).toEqual([1_000, 2_000, 4_000]);
  expect(warned, "said once, and once more when it is counted").toHaveBeenCalledTimes(1 + counted);
  expect(neverOpened() - already).toBe(counted);
  warned.mockRestore();
}, 30_000);

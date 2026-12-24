import { expect, test } from "bun:test";
import { openDatabase, webCipher, webSecrets, webStorage } from "./web-storage";

/** As much of IndexedDB as web-storage.ts uses, in memory. */
function memoryDatabase(): { factory: unknown; stores: Map<string, Map<string, unknown>> } {
  const stores = new Map<string, Map<string, unknown>>();
  const request = (result: unknown) => {
    const made = { result, onsuccess: null as (() => void) | null };
    queueMicrotask(() => made.onsuccess?.());
    return made;
  };
  const db = {
    createObjectStore: (name: string) => { stores.set(name, new Map()); },
    transaction: () => {
      const transaction = {
        oncomplete: null as (() => void) | null,
        objectStore: (name: string) => {
          const store = stores.get(name)!;
          return {
            get: (key: string) => request(store.get(key)),
            getAllKeys: () => request([...store.keys()]),
            put: (value: unknown, key: string) => { store.set(key, value); },
            delete: (key: string) => { store.delete(key); },
            clear: () => { store.clear(); },
          };
        },
      };
      setTimeout(() => transaction.oncomplete?.(), 0);
      return transaction;
    },
  };
  return {
    stores,
    factory: { open: () => {
      const opening = { result: db, onsuccess: null as (() => void) | null, onupgradeneeded: null as (() => void) | null };
      queueMicrotask(() => { opening.onupgradeneeded?.(); opening.onsuccess?.(); });
      return opening;
    } },
  };
}

test("erasing the copy takes Today's saved ranking with it, and leaves the login, drafts and waiting sends", async () => {
  const { factory } = memoryDatabase();
  const before = Reflect.get(globalThis, "indexedDB") as unknown;
  Reflect.set(globalThis, "indexedDB", factory);
  try {
    const db = await openDatabase();
    const secrets = webSecrets(db, await webCipher(new Uint8Array(32)));
    for (const name of ["imsg.todaySnapshot.v1", "comma.session", "comma.drafts", "comma.outgoing"]) await secrets.setItem(name, `{"about":"${name}"}`);
    // What losing access and a raised copy version both do.
    await webStorage(db).clear();
    expect(await secrets.getItem("imsg.todaySnapshot.v1")).toBeNull();
    expect(await secrets.getAllKeys()).toEqual(["comma.session", "comma.drafts", "comma.outgoing"]);
  } finally {
    Reflect.set(globalThis, "indexedDB", before);
  }
});

test("a ranking that lands just before or after the erase is not kept, and one after the copy filled again is", async () => {
  const { forgetTodaySnapshot, getCachedTodayRow, keepTodaySnapshot, noteTodaySnapshot, resetTodaySnapshotForTests, setTodaySnapshotStorageForTests, TODAY_SNAPSHOT_KEY } = await import("@/lib/today-snapshot");
  const items = new Map<string, string>();
  const slowly = () => new Promise((resolve) => setTimeout(resolve, 2));
  setTodaySnapshotStorageForTests({
    getItem: async (name) => items.get(name) ?? null,
    setItem: async (name, value) => { await slowly(); items.set(name, value); },
    removeItem: async (name) => { items.delete(name); },
  });
  try {
    noteTodaySnapshot("2026-12-24", null);
    const gone = forgetTodaySnapshot();
    noteTodaySnapshot("2026-12-25", null);
    await gone;
    await slowly();
    expect(items.has(TODAY_SNAPSHOT_KEY)).toBe(false);
    expect(getCachedTodayRow("2026-12-24")).toBeUndefined();
    keepTodaySnapshot();
    noteTodaySnapshot("2026-12-25", null);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(items.get(TODAY_SNAPSHOT_KEY)).toContain("2026-12-25");
  } finally {
    resetTodaySnapshotForTests();
  }
});

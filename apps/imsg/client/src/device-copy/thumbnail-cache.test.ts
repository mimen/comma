import { afterEach, describe, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import {
  createThumbnailCache,
  hashThumbnailId,
  isWithinThumbnailWindow,
  resetThumbnailCacheForTests,
  THUMBNAIL_DB_NAME,
  THUMBNAIL_INDEX_ID,
  THUMBNAIL_MAX_AGE_MS,
  type RawThumbStore,
} from "./thumbnail-cache";
import { fakeIndexedDb, type Told } from "./indexed-db.fixture";
import { webCipher } from "./web-storage";
import {
  setLoadedThumbnailCacheForTests,
  useCachedThumbnail,
} from "@/hooks/use-cached-thumbnail";

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_NOW = 1_750_000_000_000;

function makeKey(seed: number): Uint8Array {
  const key = new Uint8Array(32);
  for (let i = 0; i < 32; i++) key[i] = (seed + i * 17) & 0xff;
  return key;
}

function makeFakeStore() {
  const map = new Map<string, Uint8Array>();
  let writes = 0;
  let removes = 0;
  let clears = 0;
  const store: RawThumbStore = {
    get: async (id) => map.get(id) ?? null,
    put: async (id, value) => {
      writes += 1;
      map.set(id, value.slice());
    },
    remove: async (id) => {
      removes += 1;
      map.delete(id);
    },
    clear: async () => {
      clears += 1;
      map.clear();
    },
    ids: async () => [...map.keys()],
  };
  return {
    store,
    map,
    stats: () => ({ writes, removes, clears, size: map.size }),
  };
}

function containsSubsequence(haystack: Uint8Array, needle: Uint8Array): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

function makeFakeUrls() {
  let seq = 0;
  const created: string[] = [];
  const revoked: string[] = [];
  return {
    createObjectUrl: () => {
      const url = `blob:comma-test-${++seq}`;
      created.push(url);
      return url;
    },
    revokeObjectUrl: (url: string) => {
      revoked.push(url);
    },
    created,
    revoked,
  };
}

afterEach(() => {
  setLoadedThumbnailCacheForTests(null);
  resetThumbnailCacheForTests();
});

describe("thumbnail-cache", () => {
  test("30-day window helper includes <= 30d and excludes > 30d or invalid dates", () => {
    expect(isWithinThumbnailWindow(BASE_NOW, BASE_NOW)).toBe(true);
    expect(isWithinThumbnailWindow(BASE_NOW - THUMBNAIL_MAX_AGE_MS, BASE_NOW)).toBe(true);
    expect(isWithinThumbnailWindow(BASE_NOW - THUMBNAIL_MAX_AGE_MS - 1, BASE_NOW)).toBe(false);
    expect(isWithinThumbnailWindow(undefined, BASE_NOW)).toBe(false);
    expect(isWithinThumbnailWindow(0, BASE_NOW)).toBe(false);
    expect(isWithinThumbnailWindow(Number.NaN, BASE_NOW)).toBe(false);
  });

  test("encrypts payload and index with AES-GCM via webCipher and hashes IDs so zero plaintext hits disk", async () => {
    const fake = makeFakeStore();
    const keyA = makeKey(1);
    const keyB = makeKey(99);
    const urls = makeFakeUrls();

    const jpegMagic = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const watermark = new TextEncoder().encode("SECRET_PHOTO_PAYLOAD_42");
    const jpegBytes = new Uint8Array(jpegMagic.length + watermark.length);
    jpegBytes.set(jpegMagic, 0);
    jpegBytes.set(watermark, jpegMagic.length);

    const rawGuid = "att-secret-guid-1234";
    const cacheA = createThumbnailCache({
      keyOf: async () => keyA,
      openStore: async () => fake.store,
      now: () => BASE_NOW,
      createObjectUrl: urls.createObjectUrl,
      revokeObjectUrl: urls.revokeObjectUrl,
    });

    const stored = await cacheA.putBytes(rawGuid, jpegBytes, "image/jpeg", BASE_NOW - 2 * DAY_MS);
    expect(stored).toBe(true);

    // 1 entry + 1 encrypted index on disk.
    expect(fake.map.size).toBe(2);
    const hashed = await hashThumbnailId(rawGuid);
    expect(fake.map.has(hashed)).toBe(true);
    expect(fake.map.has(THUMBNAIL_INDEX_ID)).toBe(true);

    // Verify no plaintext GUID, magic bytes, MIME type, or watermark exist in any key or value on disk.
    const mimeNeedle = new TextEncoder().encode("image/jpeg");
    const guidNeedle = new TextEncoder().encode(rawGuid);
    for (const [diskKey, diskBytes] of fake.map.entries()) {
      expect(diskKey).not.toContain(rawGuid);
      expect(diskKey).not.toContain("secret");
      expect(containsSubsequence(diskBytes, jpegMagic)).toBe(false);
      expect(containsSubsequence(diskBytes, watermark)).toBe(false);
      expect(containsSubsequence(diskBytes, mimeNeedle)).toBe(false);
      expect(containsSubsequence(diskBytes, guidNeedle)).toBe(false);
    }

    // Cold cache with the same key decrypts exact bytes & MIME type.
    const cacheSameKey = createThumbnailCache({
      keyOf: async () => keyA,
      openStore: async () => fake.store,
      createCipher: webCipher,
      now: () => BASE_NOW,
      createObjectUrl: urls.createObjectUrl,
      revokeObjectUrl: urls.revokeObjectUrl,
    });
    const readOk = await cacheSameKey.readEntry(rawGuid);
    expect(readOk).not.toBeNull();
    expect(readOk!.mimeType).toBe("image/jpeg");
    expect(readOk!.bytes).toEqual(jpegBytes);
    expect(readOk!.messageDateCreated).toBe(BASE_NOW - 2 * DAY_MS);

    // Cold cache with a different key fails closed (null) and does not throw.
    const cacheWrongKey = createThumbnailCache({
      keyOf: async () => keyB,
      openStore: async () => fake.store,
      createCipher: webCipher,
      now: () => BASE_NOW,
      createObjectUrl: urls.createObjectUrl,
      revokeObjectUrl: urls.revokeObjectUrl,
    });
    const readWrong = await cacheWrongKey.readEntry(rawGuid);
    expect(readWrong).toBeNull();
  });

  test("operates strictly memory-only with zero disk opens/writes when shell key is none or failed", async () => {
    for (const mode of ["none", "failed"] as const) {
      let storeOpened = 0;
      const fake = makeFakeStore();
      const urls = makeFakeUrls();
      const cache = createThumbnailCache({
        keyOf: async () => mode,
        openStore: async () => {
          storeOpened += 1;
          return fake.store;
        },
        createCipher: webCipher,
        now: () => BASE_NOW,
        createObjectUrl: urls.createObjectUrl,
        revokeObjectUrl: urls.revokeObjectUrl,
      });

      const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
      const ok = await cache.putBytes("att-mem-only", payload, "image/png", BASE_NOW - DAY_MS);
      expect(ok).toBe(true);
      expect(storeOpened).toBe(0);
      expect(fake.stats().writes).toBe(0);
      expect(fake.map.size).toBe(0);

      // Still readable in memory during the current session.
      const mem = await cache.readEntry("att-mem-only");
      expect(mem?.bytes).toEqual(payload);
    }
  });

  test("rejects > 30 day photos and evicts expired entries once clock advances past 30 days", async () => {
    let clock = BASE_NOW;
    const fake = makeFakeStore();
    const key = makeKey(7);
    const urls = makeFakeUrls();

    const cache1 = createThumbnailCache({
      keyOf: async () => key,
      openStore: async () => fake.store,
      createCipher: webCipher,
      now: () => clock,
      createObjectUrl: urls.createObjectUrl,
      revokeObjectUrl: urls.revokeObjectUrl,
    });

    // > 30 days rejected immediately with 0 writes.
    const tooOld = await cache1.putBytes("att-old", new Uint8Array([1, 2, 3]), "image/jpeg", clock - 31 * DAY_MS);
    expect(tooOld).toBe(false);
    expect(fake.stats().writes).toBe(0);

    // 25 days old accepted and persisted.
    const recentDate = clock - 25 * DAY_MS;
    expect(await cache1.putBytes("att-25d", new Uint8Array([4, 5, 6]), "image/jpeg", recentDate)).toBe(true);
    expect(fake.map.has(await hashThumbnailId("att-25d"))).toBe(true);

    // Advance clock 6 days -> entry is now 31 days old; fresh cache evicts it on open.
    clock += 6 * DAY_MS;
    const cache2 = createThumbnailCache({
      keyOf: async () => key,
      openStore: async () => fake.store,
      createCipher: webCipher,
      now: () => clock,
      createObjectUrl: urls.createObjectUrl,
      revokeObjectUrl: urls.revokeObjectUrl,
    });

    expect(await cache2.readEntry("att-25d")).toBeNull();
    expect(fake.map.has(await hashThumbnailId("att-25d"))).toBe(false);
  });

  test("enforces maxEntries and maxBytes caps by evicting oldest-cached entries first", async () => {
    let clock = BASE_NOW;
    const fake = makeFakeStore();
    const key = makeKey(12);
    const urls = makeFakeUrls();

    // Test maxEntries = 2.
    const cacheEntries = createThumbnailCache({
      keyOf: async () => key,
      openStore: async () => fake.store,
      createCipher: webCipher,
      now: () => clock,
      maxEntries: 2,
      maxBytes: 10_000,
      createObjectUrl: urls.createObjectUrl,
      revokeObjectUrl: urls.revokeObjectUrl,
    });

    await cacheEntries.putBytes("a", new Uint8Array(10), "image/jpeg", BASE_NOW - DAY_MS);
    clock += 1_000;
    await cacheEntries.putBytes("b", new Uint8Array(10), "image/jpeg", BASE_NOW - DAY_MS);
    clock += 1_000;
    await cacheEntries.putBytes("c", new Uint8Array(10), "image/jpeg", BASE_NOW - DAY_MS);

    expect(fake.map.has(await hashThumbnailId("a"))).toBe(false);
    expect(fake.map.has(await hashThumbnailId("b"))).toBe(true);
    expect(fake.map.has(await hashThumbnailId("c"))).toBe(true);

    // Test maxBytes = 100 with 45-byte payloads.
    const fakeBytes = makeFakeStore();
    const cacheBytes = createThumbnailCache({
      keyOf: async () => key,
      openStore: async () => fakeBytes.store,
      createCipher: webCipher,
      now: () => clock,
      maxEntries: 100,
      maxBytes: 100,
      createObjectUrl: urls.createObjectUrl,
      revokeObjectUrl: urls.revokeObjectUrl,
    });

    await cacheBytes.putBytes("p1", new Uint8Array(45), "image/jpeg", BASE_NOW - DAY_MS);
    clock += 1_000;
    await cacheBytes.putBytes("p2", new Uint8Array(45), "image/jpeg", BASE_NOW - DAY_MS);
    clock += 1_000;
    await cacheBytes.putBytes("p3", new Uint8Array(45), "image/jpeg", BASE_NOW - DAY_MS);

    expect(fakeBytes.map.has(await hashThumbnailId("p1"))).toBe(false);
    expect(fakeBytes.map.has(await hashThumbnailId("p2"))).toBe(true);
    expect(fakeBytes.map.has(await hashThumbnailId("p3"))).toBe(true);
  });

  test("photos kept by two windows at once are all gone after 30 days", async () => {
    const fake = makeFakeStore();
    const open = (now: number) => createThumbnailCache({ keyOf: async () => makeKey(9), openStore: async () => fake.store, now: () => now });
    const [first, second] = [open(BASE_NOW), open(BASE_NOW)];
    await first.readEntry("nothing");
    await second.readEntry("nothing");
    for (let i = 0; i < 3; i++) {
      await first.putBytes(`first-${i}`, new Uint8Array([1]), "image/jpeg", BASE_NOW);
      await second.putBytes(`second-${i}`, new Uint8Array([2]), "image/jpeg", BASE_NOW);
    }
    await open(BASE_NOW + 31 * DAY_MS).readEntry("nothing");
    expect([...fake.map.keys()].filter((id) => id !== THUMBNAIL_INDEX_ID)).toEqual([]);
  });

  test("a dropped photo is gone from the screen and the disk, and a fetch under way doesn't bring it back", async () => {
    const fake = makeFakeStore();
    const urls = makeFakeUrls();
    let answer = () => {};
    const cache = createThumbnailCache({
      keyOf: async () => makeKey(3), openStore: async () => fake.store, now: () => BASE_NOW, isOnline: () => true, ...urls,
      fetchImpl: () => new Promise((resolve) => { answer = () => resolve(new Response(new Uint8Array([9]))); }),
    });
    const listener = () => undefined;
    await cache.putBytes("kept", new Uint8Array([1]), "image/jpeg", BASE_NOW);
    cache.retain("kept", "https://convex.test/kept.jpg", BASE_NOW, listener);
    cache.retain("coming", "https://convex.test/coming.jpg", BASE_NOW, listener);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(cache.getCachedUrl("kept")).not.toBeNull();
    await cache.drop(["kept", "coming"]);
    answer();
    await cache.drain();
    expect([cache.getCachedUrl("kept"), cache.getCachedUrl("coming")]).toEqual([null, null]);
    expect(urls.revoked).toEqual(urls.created);
    expect([...fake.map.keys()]).toEqual([THUMBNAIL_INDEX_ID]);
  });

  for (const [when, close] of [
    ["before", (idb) => { idb.closeAll(); }],
    ...(["at once", "late", "never"] satisfies Told[]).map((told) => [`during, heard of ${told}`, (idb: ReturnType<typeof fakeIndexedDb>) => {
      idb.onLanding(() => { idb.onLanding(null); idb.closeAll(false, told); });
    }] as const),
    ["before, and couldn't be opened at first", (idb) => { idb.closeAll(); idb.refuseOpens(1); }],
  ] as [string, (idb: ReturnType<typeof fakeIndexedDb>) => void][]) test(`the photo of an unsent message leaves the disk though the browser closed the database (${when})`, async () => {
    const was = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
    const idb = fakeIndexedDb();
    Object.defineProperty(globalThis, "indexedDB", { value: idb.api, configurable: true, writable: true });
    try {
      const open = () => createThumbnailCache({ keyOf: async () => makeKey(4), now: () => BASE_NOW });
      const cache = open();
      for (const id of ["unsent", "kept"]) await cache.putBytes(id, new Uint8Array([1, 2]), "image/jpeg", BASE_NOW);
      const photos = idb.disk.get(THUMBNAIL_DB_NAME)!.get("thumbs")!;
      const [unsent, kept] = [await hashThumbnailId("unsent"), await hashThumbnailId("kept")];
      expect([photos.has(unsent), photos.has(kept)]).toEqual([true, true]);
      close(idb);
      await cache.drop(["unsent"]);
      expect([photos.has(unsent), photos.has(kept)]).toEqual([false, true]);
      // And the cache goes on: what it stores and lists after that is there for the next start.
      await cache.putBytes("later", new Uint8Array([3]), "image/jpeg", BASE_NOW);
      const next = open();
      expect([await next.readEntry("unsent"), (await next.readEntry("kept"))?.bytes.length, (await next.readEntry("later"))?.bytes.length]).toEqual([null, 2, 1]);
    } finally {
      if (was) Object.defineProperty(globalThis, "indexedDB", was); else Reflect.deleteProperty(globalThis, "indexedDB");
    }
  });

  test("throttles background warming to maxConcurrent and skips > 30d photos", async () => {
    const fake = makeFakeStore();
    const key = makeKey(23);
    const urls = makeFakeUrls();

    let inflight = 0;
    let peakInflight = 0;
    const fetchedUrls: string[] = [];
    const resolvers: Array<() => void> = [];

    const fetchImpl = async (url: string): Promise<Response> => {
      fetchedUrls.push(url);
      inflight += 1;
      peakInflight = Math.max(peakInflight, inflight);
      await new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });
      inflight -= 1;
      return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      });
    };

    const cache = createThumbnailCache({
      keyOf: async () => key,
      openStore: async () => fake.store,
      createCipher: webCipher,
      fetchImpl,
      now: () => BASE_NOW,
      isOnline: () => true,
      maxConcurrent: 2,
      createObjectUrl: urls.createObjectUrl,
      revokeObjectUrl: urls.revokeObjectUrl,
    });

    const noop = () => undefined;
    for (let i = 1; i <= 5; i++) {
      cache.retain(`recent-${i}`, `https://convex.test/thumb/${i}.jpg`, BASE_NOW - i * DAY_MS, noop);
    }
    // Older than 30 days must never be fetched.
    cache.retain("stale-1", "https://convex.test/thumb/stale.jpg", BASE_NOW - 45 * DAY_MS, noop);

    // Wait for initial async WebCrypto loadBackend + hashThumbnailId reads to miss and queue 2 fetches.
    for (let tick = 0; tick < 50 && resolvers.length < 2; tick++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    }
    expect(peakInflight).toBe(2);
    expect(inflight).toBe(2);

    // Release queued fetches one by one until all 5 complete.
    for (let guard = 0; guard < 100 && (fetchedUrls.length < 5 || resolvers.length > 0 || inflight > 0); guard++) {
      const next = resolvers.shift();
      if (next) next();
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    }
    await cache.drain();

    expect(peakInflight).toBe(2);
    expect(fetchedUrls).toEqual([
      "https://convex.test/thumb/1.jpg",
      "https://convex.test/thumb/2.jpg",
      "https://convex.test/thumb/3.jpg",
      "https://convex.test/thumb/4.jpg",
      "https://convex.test/thumb/5.jpg",
    ]);
    expect(fetchedUrls).not.toContain("https://convex.test/thumb/stale.jpg");
  });

  test("ref-counts objectURLs and clear() revokes active URLs and wipes disk", async () => {
    const fake = makeFakeStore();
    const key = makeKey(31);
    const urls = makeFakeUrls();

    const cache = createThumbnailCache({
      keyOf: async () => key,
      openStore: async () => fake.store,
      createCipher: webCipher,
      now: () => BASE_NOW,
      createObjectUrl: urls.createObjectUrl,
      revokeObjectUrl: urls.revokeObjectUrl,
    });

    await cache.putBytes("att-1", new Uint8Array([1, 2, 3, 4]), "image/jpeg", BASE_NOW - DAY_MS);
    const l1 = () => undefined;
    const l2 = () => undefined;
    cache.retain("att-1", "https://convex.test/1.jpg", BASE_NOW - DAY_MS, l1);
    cache.retain("att-1", "https://convex.test/1.jpg", BASE_NOW - DAY_MS, l2);

    const activeUrl = cache.getCachedUrl("att-1");
    expect(activeUrl).toBe("blob:comma-test-1");
    expect(urls.revoked).toEqual([]);

    // Releasing one viewer keeps the object URL live.
    cache.release("att-1", l1);
    expect(urls.revoked).toEqual([]);

    // Releasing the last viewer revokes the object URL.
    cache.release("att-1", l2);
    expect(urls.revoked).toEqual(["blob:comma-test-1"]);

    // Retain again, then clear() revokes and wipes disk store.
    cache.retain("att-1", "https://convex.test/1.jpg", BASE_NOW - DAY_MS, l1);
    expect(cache.getCachedUrl("att-1")).toBe("blob:comma-test-2");
    await cache.clear();
    expect(urls.revoked).toEqual(["blob:comma-test-1", "blob:comma-test-2"]);
    expect(fake.map.size).toBe(0);
    expect(cache.getCachedUrl("att-1")).toBeNull();
  });

  test("useCachedThumbnail serves a kept photo offline with zero fetches, and gives one that isn't kept its own address, so that the bubble can say it is unavailable", async () => {
    const fake = makeFakeStore();
    const key = makeKey(45);
    const urls = makeFakeUrls();

    // 1. Online session caches a recent 5-day-old photo into encrypted disk store.
    const onlineCache = createThumbnailCache({
      keyOf: async () => key,
      openStore: async () => fake.store,
      createCipher: webCipher,
      now: () => BASE_NOW,
      createObjectUrl: urls.createObjectUrl,
      revokeObjectUrl: urls.revokeObjectUrl,
    });
    const recentGuid = "att-offline-recent";
    const recentDate = BASE_NOW - 5 * DAY_MS;
    await onlineCache.putBytes(recentGuid, new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), "image/jpeg", recentDate);

    // 2. Cold offline restart: fresh ThumbnailCache (empty memory), offline navigator, throwing fetch.
    let networkCalls = 0;
    const offlineCache = createThumbnailCache({
      keyOf: async () => key,
      openStore: async () => fake.store,
      createCipher: webCipher,
      now: () => BASE_NOW,
      isOnline: () => false,
      fetchImpl: async () => {
        networkCalls += 1;
        throw new Error("Network must not be called offline");
      },
      createObjectUrl: urls.createObjectUrl,
      revokeObjectUrl: urls.revokeObjectUrl,
    });
    setLoadedThumbnailCacheForTests(offlineCache);

    const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
    const prevDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const prevWinDesc = Object.getOwnPropertyDescriptor(globalThis, "window");
    const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const prevActDesc = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
    Object.defineProperty(globalThis, "document", { value: dom.window.document, configurable: true, writable: true });
    Object.defineProperty(globalThis, "window", { value: dom.window, configurable: true, writable: true });
    Object.defineProperty(globalThis, "navigator", { value: { onLine: false }, configurable: true, writable: true });
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true, writable: true });

    const seen: Record<string, string | null> = {};
    const shown: Record<string, (string | null)[]> = { recent: [], older: [] };
    function Probe({ id, att, date }: { id: string; att: Parameters<typeof useCachedThumbnail>[0]; date: number }) {
      seen[id] = useCachedThumbnail(att, date);
      shown[id]!.push(seen[id]);
      return null;
    }

    const container = dom.window.document.getElementById("root")!;
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          createElement("div", null,
            createElement(Probe, {
              id: "recent",
              att: { guid: recentGuid, thumbUrl: "https://convex.test/recent.jpg", originalUrl: "https://convex.test/recent-full.jpg" },
              date: recentDate,
            }),
            createElement(Probe, {
              id: "older",
              att: { guid: "att-older-45d", thumbUrl: "https://convex.test/old.jpg", originalUrl: "https://convex.test/old-full.jpg" },
              date: BASE_NOW - 45 * DAY_MS,
            }),
          ),
        );
      });
      await act(async () => {
        await offlineCache.drain();
      });

      expect(networkCalls).toBe(0);
      expect(seen.recent).toBe("blob:comma-test-1");
      expect(seen.older).toBe("https://convex.test/old.jpg");
      // Nothing shows until the device has been looked through, so a kept photo is never called unavailable first.
      expect(shown.recent![0]).toBeNull();
      expect(shown.recent).not.toContain("https://convex.test/recent.jpg");
      expect(shown.older![0]).toBeNull();

      // Unmount revokes the blob URL via ref-counting.
      await act(async () => {
        root.unmount();
      });
      expect(urls.revoked).toContain("blob:comma-test-1");
    } finally {
      const restore = (key: string, desc: PropertyDescriptor | undefined) => {
        if (desc) Object.defineProperty(globalThis, key, desc);
        else Reflect.deleteProperty(globalThis, key);
      };
      restore("document", prevDocDesc);
      restore("window", prevWinDesc);
      restore("navigator", prevNavDesc);
      restore("IS_REACT_ACT_ENVIRONMENT", prevActDesc);
      dom.window.close();
    }
  });
});

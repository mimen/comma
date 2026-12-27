/**
 * Encrypted on-device cache for recent photo/image thumbnails (30-day window).
 *
 * - Own IndexedDB database (`comma-thumbs-v1`, object store `thumbs`), sealed with AES-GCM via
 *   `webCipher` under the Mac shell keychain key (`messageCopyKey`).
 * - When `messageCopyKey()` returns `"none"` or `"failed"`, operates strictly memory-only and
 *   never writes unencrypted bytes to IndexedDB, Cache API, or localStorage.
 * - Cache keys are SHA-256 hashed before hitting IndexedDB so attachment GUIDs/URLs never leak
 *   in plaintext. Image bytes, MIME type, `messageDateCreated`, and `cachedAt` are all sealed
 *   inside the AES-GCM payload, along with an encrypted eviction index.
 */
import type { DeviceCipher } from "./port";
import { reopening } from "./reopening";
import { messageCopyKey } from "@/lib/desktop-shell";

const IV_BYTES = 12;

/**
 * AES-GCM cipher (12-byte random IV prefix) matching `webCipher` without pulling `web-storage.ts`
 * into the deferred `__common` chunk.
 */
async function thumbCipher(rawKey: Uint8Array): Promise<DeviceCipher> {
  const held = await crypto.subtle.importKey("raw", rawKey as BufferSource, "AES-GCM", false, ["encrypt", "decrypt"]);
  return {
    seal: async (bytes) => {
      const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
      const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, held, bytes as BufferSource));
      const out = new Uint8Array(IV_BYTES + sealed.length);
      out.set(iv);
      out.set(sealed, IV_BYTES);
      return out;
    },
    open: async (bytes) => new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, IV_BYTES) }, held, bytes.slice(IV_BYTES) as BufferSource)),
  };
}

export const THUMBNAIL_DB_NAME = "comma-thumbs-v1";
export const THUMBNAIL_STORE_NAME = "thumbs";
export const THUMBNAIL_INDEX_ID = "__idx__";
export const THUMBNAIL_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const THUMBNAIL_MAX_BYTES = 50 * 1024 * 1024;
export const THUMBNAIL_MAX_ENTRIES = 1_500;
const MAX_CONCURRENT_FETCHES = 3;

export interface RawThumbStore {
  get(id: string): Promise<Uint8Array | null>;
  put(id: string, value: Uint8Array): Promise<void>;
  remove(id: string): Promise<void>;
  clear(): Promise<void>;
  ids(): Promise<string[]>;
}

export interface ThumbnailCacheDeps {
  readonly keyOf?: () => Promise<Uint8Array | "none" | "failed">;
  readonly openStore?: () => Promise<RawThumbStore>;
  readonly createCipher?: (rawKey: Uint8Array) => Promise<DeviceCipher>;
  readonly fetchImpl?: (url: string) => Promise<Response>;
  readonly now?: () => number;
  readonly isOnline?: () => boolean;
  readonly createObjectUrl?: (blob: Blob) => string;
  readonly revokeObjectUrl?: (url: string) => void;
  readonly maxAgeMs?: number;
  readonly maxBytes?: number;
  readonly maxEntries?: number;
  readonly maxConcurrent?: number;
}

export interface ThumbnailCache {
  /** Synchronous read of an already-decoded object URL for `rawId`. */
  getCachedUrl(rawId: string): string | null;
  /** Retains a thumbnail slot (reads encrypted store on miss, warms in background if online + <= 30d). */
  retain(rawId: string, remoteUrl: string, messageDateCreated: number | undefined, listener: () => void): void;
  /** Releases one viewer reference; revokes the object URL once unreferenced and not pinned. */
  release(rawId: string, listener: () => void): void;
  /** Directly stores already-fetched bytes (useful for tests and warming). */
  putBytes(rawId: string, bytes: Uint8Array, mimeType: string, messageDateCreated: number): Promise<boolean>;
  /** Reads and decrypts a cached entry (null if absent, expired, or undecryptable). */
  readEntry(rawId: string): Promise<{ bytes: Uint8Array; mimeType: string; messageDateCreated: number; cachedAt: number } | null>;
  /** Forgets these for good, from memory and from disk, even if one is still being fetched. */
  drop(rawIds: readonly string[]): Promise<void>;
  /** Wipes every in-memory and on-disk thumbnail entry and revokes all active object URLs. */
  clear(): Promise<void>;
  /** Waits for all queued background fetches/writes to settle (primarily for tests). */
  drain(): Promise<void>;
}

interface EnvelopeHeader {
  /** MIME type */
  m: string;
  /** messageDateCreated */
  d: number;
  /** cachedAt */
  c: number;
}

interface IndexItem {
  /** Hashed storage ID */
  h: string;
  /** messageDateCreated */
  d: number;
  /** cachedAt / last access */
  c: number;
  /** Byte length */
  b: number;
}

interface MemorySlot {
  bytes: Uint8Array;
  mimeType: string;
  messageDateCreated: number;
  cachedAt: number;
  objectUrl: string | null;
  refs: number;
  listeners: Set<() => void>;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function isWithinThumbnailWindow(
  messageDateCreated: number | undefined,
  nowMs: number,
  maxAgeMs = THUMBNAIL_MAX_AGE_MS,
): boolean {
  if (typeof messageDateCreated !== "number" || !Number.isFinite(messageDateCreated) || messageDateCreated <= 0) {
    return false;
  }
  return nowMs - messageDateCreated <= maxAgeMs;
}

/** Dual FNV-1a fallback when WebCrypto digest is unavailable. */
function fnv1aHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    const rev = input.charCodeAt(input.length - 1 - i);
    h2 ^= rev;
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

/** Hashes an attachment ID/URL into a fixed-length hex storage ID so plaintext identifiers never hit disk. */
export async function hashThumbnailId(rawId: string): Promise<string> {
  if (typeof crypto !== "undefined" && crypto.subtle?.digest) {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(rawId)));
    let hex = "";
    for (let i = 0; i < digest.length; i++) hex += digest[i]!.toString(16).padStart(2, "0");
    return hex;
  }
  return fnv1aHex(rawId);
}

/** Binary framing: [4-byte big-endian header length][UTF-8 JSON header][raw image bytes]. */
export function encodeEnvelope(bytes: Uint8Array, header: EnvelopeHeader): Uint8Array {
  const head = encoder.encode(JSON.stringify(header));
  const out = new Uint8Array(4 + head.length + bytes.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, head.length, false);
  out.set(head, 4);
  out.set(bytes, 4 + head.length);
  return out;
}

export function decodeEnvelope(raw: Uint8Array): { bytes: Uint8Array; header: EnvelopeHeader } | null {
  if (raw.length < 4) return null;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const headLen = view.getUint32(0, false);
  if (headLen === 0 || 4 + headLen > raw.length) return null;
  try {
    const parsed = JSON.parse(decoder.decode(raw.subarray(4, 4 + headLen))) as Partial<EnvelopeHeader>;
    if (typeof parsed.m !== "string" || typeof parsed.d !== "number" || typeof parsed.c !== "number") return null;
    return {
      header: { m: parsed.m, d: parsed.d, c: parsed.c },
      bytes: raw.slice(4 + headLen),
    };
  } catch {
    return null;
  }
}

const idbResult = <T>(req: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error ?? new Error("IndexedDB failed"));
});

async function connect(): Promise<IDBDatabase> {
  const req = indexedDB.open(THUMBNAIL_DB_NAME, 1);
  req.onupgradeneeded = () => {
    if (!req.result.objectStoreNames.contains(THUMBNAIL_STORE_NAME)) {
      req.result.createObjectStore(THUMBNAIL_STORE_NAME);
    }
  };
  return await idbResult(req);
}

async function openDefaultThumbStore(): Promise<RawThumbStore> {
  const database = await reopening(connect, THUMBNAIL_STORE_NAME);
  const runWrite = (fn: (store: IDBObjectStore) => void) => database((db) => new Promise<void>((resolve, reject) => {
    const tx = db.transaction(THUMBNAIL_STORE_NAME, "readwrite");
    fn(tx.objectStore(THUMBNAIL_STORE_NAME));
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB write aborted"));
  }));
  const read = <T>(fn: (store: IDBObjectStore) => IDBRequest<T>) =>
    database((db) => idbResult(fn(db.transaction(THUMBNAIL_STORE_NAME, "readonly").objectStore(THUMBNAIL_STORE_NAME))));
  return {
    get: async (id) => (await read((store) => store.get(id)) as Uint8Array | undefined) ?? null,
    put: (id, value) => runWrite((store) => { store.put(value, id); }),
    remove: (id) => runWrite((store) => { store.delete(id); }),
    clear: () => runWrite((store) => { store.clear(); }),
    ids: async () => (await read((store) => store.getAllKeys())).map(String),
  };
}

export function createThumbnailCache(deps: ThumbnailCacheDeps = {}): ThumbnailCache {
  const keyOf = deps.keyOf ?? messageCopyKey;
  const openStore = deps.openStore ?? openDefaultThumbStore;
  const createCipher = deps.createCipher ?? thumbCipher;
  const fetchImpl = deps.fetchImpl ?? ((url: string) => fetch(url));
  const now = deps.now ?? Date.now;
  const isOnline = deps.isOnline ?? (() => typeof navigator === "undefined" || navigator.onLine !== false);
  const createObjectUrl = deps.createObjectUrl ?? ((blob: Blob) => URL.createObjectURL(blob));
  const revokeObjectUrl = deps.revokeObjectUrl ?? ((url: string) => URL.revokeObjectURL(url));
  const maxAgeMs = deps.maxAgeMs ?? THUMBNAIL_MAX_AGE_MS;
  const maxBytes = deps.maxBytes ?? THUMBNAIL_MAX_BYTES;
  const maxEntries = deps.maxEntries ?? THUMBNAIL_MAX_ENTRIES;
  const maxConcurrent = deps.maxConcurrent ?? MAX_CONCURRENT_FETCHES;

  type DiskBackend = { mode: "disk"; store: RawThumbStore; cipher: DeviceCipher; index: Map<string, IndexItem> };
  /** `failed`: there is a disk, and it could not be opened just now. */
  type MemoryBackend = { mode: "memory"; failed?: boolean };
  type Backend = DiskBackend | MemoryBackend;

  let backendPromise: Promise<Backend> | null = null;
  const slots = new Map<string, MemorySlot>();
  const pendingReads = new Map<string, Promise<void>>();
  const queuedFetches = new Set<string>();
  const fetchQueue: Array<{ rawId: string; remoteUrl: string; messageDateCreated: number }> = [];
  let activeFetches = 0;
  const inflightOps = new Set<Promise<unknown>>();
  let generation = 0;
  /** Dropped while this page is open. A fetch under way may still come back with one. */
  const dropped = new Set<string>();

  const track = <T>(p: Promise<T>): Promise<T> => {
    inflightOps.add(p);
    void p.finally(() => { inflightOps.delete(p); });
    return p;
  };

  const emit = (slot: MemorySlot | undefined) => {
    if (!slot) return;
    for (const fn of slot.listeners) fn();
  };

  const loadBackend = (): Promise<Backend> => {
    if (backendPromise) return backendPromise;
    backendPromise = (async (): Promise<Backend> => {
      try {
        const shellKey = await keyOf();
        // No shell key ("none" in browser, "failed" on locked keychain) -> memory-only, zero disk writes.
        if (shellKey === "none" || shellKey === "failed") return { mode: "memory" };
        const [store, cipher] = await Promise.all([openStore(), createCipher(shellKey)]);
        const index = new Map<string, IndexItem>();
        const sealedIdx = await store.get(THUMBNAIL_INDEX_ID);
        if (sealedIdx) {
          try {
            const plain = await cipher.open(sealedIdx);
            const parsed = JSON.parse(decoder.decode(plain)) as IndexItem[];
            if (Array.isArray(parsed)) {
              for (const item of parsed) {
                if (item && typeof item.h === "string" && typeof item.d === "number" && typeof item.c === "number" && typeof item.b === "number") {
                  index.set(item.h, item);
                }
              }
            }
          } catch {
            // Wrong key or corrupt index: wipe stale ciphertext so future writes start clean.
            await store.clear().catch(() => undefined);
          }
        }
        // Two windows each write the index they know, so one can drop the other's photos from it, and so can a quit between
        // the two writes. What isn't listed would never age out or count against the limit.
        await Promise.all((await store.ids()).filter((id) => id !== THUMBNAIL_INDEX_ID && !index.has(id)).map((id) => store.remove(id)));
        const disk: DiskBackend = { mode: "disk", store, cipher, index };
        await evictDisk(disk);
        return disk;
      } catch {
        // The next to ask tries again.
        backendPromise = null;
        return { mode: "memory", failed: true };
      }
    })();
    return backendPromise;
  };

  const persistIndex = async (disk: DiskBackend): Promise<void> => {
    const sealed = await disk.cipher.seal(encoder.encode(JSON.stringify([...disk.index.values()])));
    await disk.store.put(THUMBNAIL_INDEX_ID, sealed);
  };

  const evictDisk = async (disk: DiskBackend, persist = true): Promise<void> => {
    const currentNow = now();
    const toRemove: string[] = [];
    for (const [h, item] of disk.index) {
      if (!isWithinThumbnailWindow(item.d, currentNow, maxAgeMs)) {
        toRemove.push(h);
        disk.index.delete(h);
      }
    }
    let totalBytes = 0;
    for (const item of disk.index.values()) totalBytes += item.b;
    if (disk.index.size > maxEntries || totalBytes > maxBytes) {
      // LRU / oldest-cached first eviction until within both caps.
      const ordered = [...disk.index.values()].sort((a, b) => a.c - b.c || a.d - b.d);
      for (const item of ordered) {
        if (disk.index.size <= maxEntries && totalBytes <= maxBytes) break;
        disk.index.delete(item.h);
        totalBytes -= item.b;
        toRemove.push(item.h);
      }
    }
    if (toRemove.length > 0) {
      await Promise.all(toRemove.map((h) => disk.store.remove(h).catch(() => undefined)));
      if (persist) await persistIndex(disk).catch(() => undefined);
    }
  };

  const evictMemory = (): void => {
    const currentNow = now();
    let totalBytes = 0;
    for (const [id, slot] of slots) {
      if (slot.bytes.length === 0) continue;
      if (!isWithinThumbnailWindow(slot.messageDateCreated, currentNow, maxAgeMs)) {
        if (slot.objectUrl && slot.refs === 0) {
          revokeObjectUrl(slot.objectUrl);
          slot.objectUrl = null;
        }
        if (slot.refs === 0) slots.delete(id);
        continue;
      }
      totalBytes += slot.bytes.length;
    }
    if (slots.size <= maxEntries && totalBytes <= maxBytes) return;
    const evictable = [...slots.entries()]
      .filter(([, s]) => s.refs === 0 && s.bytes.length > 0)
      .sort((a, b) => a[1].cachedAt - b[1].cachedAt);
    for (const [id, slot] of evictable) {
      if (slots.size <= maxEntries && totalBytes <= maxBytes) break;
      if (slot.objectUrl) revokeObjectUrl(slot.objectUrl);
      totalBytes -= slot.bytes.length;
      slots.delete(id);
    }
  };

  const ensureObjectUrl = (slot: MemorySlot): string | null => {
    if (slot.bytes.length === 0) return null;
    if (!slot.objectUrl) {
      slot.objectUrl = createObjectUrl(new Blob([slot.bytes as BlobPart], { type: slot.mimeType }));
    }
    return slot.objectUrl;
  };

  const putBytes = async (
    rawId: string,
    bytes: Uint8Array,
    mimeType: string,
    messageDateCreated: number,
  ): Promise<boolean> => {
    const runGen = generation;
    const currentNow = now();
    if (dropped.has(rawId)) return false;
    if (bytes.length === 0 || bytes.length > maxBytes || !isWithinThumbnailWindow(messageDateCreated, currentNow, maxAgeMs)) {
      return false;
    }
    const existing = slots.get(rawId);
    const slot: MemorySlot = existing ?? {
      bytes,
      mimeType,
      messageDateCreated,
      cachedAt: currentNow,
      objectUrl: null,
      refs: 0,
      listeners: new Set(),
    };
    if (slot.objectUrl && existing && existing.bytes !== bytes) {
      revokeObjectUrl(slot.objectUrl);
      slot.objectUrl = null;
    }
    slot.bytes = bytes;
    slot.mimeType = mimeType;
    slot.messageDateCreated = messageDateCreated;
    slot.cachedAt = currentNow;
    slots.set(rawId, slot);
    if (slot.refs > 0) ensureObjectUrl(slot);
    evictMemory();
    emit(slot);

    const backend = await loadBackend();
    if (runGen !== generation || backend.mode !== "disk") return true;
    const hashed = await hashThumbnailId(rawId);
    const sealed = await backend.cipher.seal(encodeEnvelope(bytes, { m: mimeType, d: messageDateCreated, c: currentNow }));
    if (runGen !== generation || dropped.has(rawId)) return false;
    await backend.store.put(hashed, sealed);
    if (dropped.has(rawId)) {
      await backend.store.remove(hashed);
      return false;
    }
    backend.index.set(hashed, { h: hashed, d: messageDateCreated, c: currentNow, b: bytes.length });
    await evictDisk(backend, false);
    await persistIndex(backend);
    return true;
  };

  const readEntry = async (
    rawId: string,
  ): Promise<{ bytes: Uint8Array; mimeType: string; messageDateCreated: number; cachedAt: number } | null> => {
    const currentNow = now();
    const mem = slots.get(rawId);
    if (mem && mem.bytes.length > 0) {
      if (!isWithinThumbnailWindow(mem.messageDateCreated, currentNow, maxAgeMs)) {
        return null;
      }
      mem.cachedAt = currentNow;
      return {
        bytes: mem.bytes,
        mimeType: mem.mimeType,
        messageDateCreated: mem.messageDateCreated,
        cachedAt: mem.cachedAt,
      };
    }
    const backend = await loadBackend();
    if (backend.mode !== "disk") return null;
    const hashed = await hashThumbnailId(rawId);
    const sealed = await backend.store.get(hashed);
    if (!sealed) return null;
    try {
      const plain = await backend.cipher.open(sealed);
      const decoded = decodeEnvelope(plain);
      if (!decoded || !isWithinThumbnailWindow(decoded.header.d, currentNow, maxAgeMs)) {
        await backend.store.remove(hashed).catch(() => undefined);
        backend.index.delete(hashed);
        await persistIndex(backend).catch(() => undefined);
        return null;
      }
      const entry = backend.index.get(hashed);
      if (entry) entry.c = currentNow;
      return {
        bytes: decoded.bytes,
        mimeType: decoded.header.m,
        messageDateCreated: decoded.header.d,
        cachedAt: decoded.header.c,
      };
    } catch {
      return null;
    }
  };

  const pumpQueue = (): void => {
    while (activeFetches < maxConcurrent && fetchQueue.length > 0) {
      const job = fetchQueue.shift()!;
      if (!isOnline() || !isWithinThumbnailWindow(job.messageDateCreated, now(), maxAgeMs)) {
        queuedFetches.delete(job.rawId);
        continue;
      }
      activeFetches += 1;
      const runGen = generation;
      void track(
        (async () => {
          try {
            const response = await fetchImpl(job.remoteUrl);
            if (!response.ok || runGen !== generation) return;
            const buf = await response.arrayBuffer();
            if (runGen !== generation || buf.byteLength === 0) return;
            const contentType = response.headers?.get?.("content-type") || "application/octet-stream";
            await putBytes(job.rawId, new Uint8Array(buf), contentType, job.messageDateCreated);
          } catch {
            // Network errors while warming never surface as UI crashes.
          } finally {
            queuedFetches.delete(job.rawId);
            activeFetches -= 1;
            pumpQueue();
          }
        })(),
      );
    }
  };

  const enqueueWarm = (rawId: string, remoteUrl: string, messageDateCreated: number): void => {
    if (!remoteUrl || queuedFetches.has(rawId) || dropped.has(rawId)) return;
    if (!isOnline() || !isWithinThumbnailWindow(messageDateCreated, now(), maxAgeMs)) return;
    queuedFetches.add(rawId);
    fetchQueue.push({ rawId, remoteUrl, messageDateCreated });
    pumpQueue();
  };

  return {
    getCachedUrl(rawId: string): string | null {
      const slot = slots.get(rawId);
      if (!slot || slot.bytes.length === 0) return null;
      if (!isWithinThumbnailWindow(slot.messageDateCreated, now(), maxAgeMs)) return null;
      return ensureObjectUrl(slot);
    },
    retain(rawId, remoteUrl, messageDateCreated, listener) {
      let slot = slots.get(rawId);
      if (!slot) {
        slot = {
          bytes: new Uint8Array(0),
          mimeType: "",
          messageDateCreated: messageDateCreated ?? 0,
          cachedAt: 0,
          objectUrl: null,
          refs: 0,
          listeners: new Set(),
        };
        slots.set(rawId, slot);
      }
      slot.refs += 1;
      slot.listeners.add(listener);
      if (slot.bytes.length > 0 && isWithinThumbnailWindow(slot.messageDateCreated, now(), maxAgeMs)) {
        ensureObjectUrl(slot);
        return;
      }
      if (!pendingReads.has(rawId)) {
        const runGen = generation;
        const p = track(
          readEntry(rawId)
            .then((found) => {
              if (runGen !== generation) return;
              const target = slots.get(rawId);
              if (found) {
                if (target) {
                  target.bytes = found.bytes;
                  target.mimeType = found.mimeType;
                  target.messageDateCreated = found.messageDateCreated;
                  target.cachedAt = found.cachedAt;
                  if (target.refs > 0) ensureObjectUrl(target);
                  emit(target);
                }
              } else if (messageDateCreated !== undefined) {
                enqueueWarm(rawId, remoteUrl, messageDateCreated);
              }
            })
            .catch(() => undefined)
            .finally(() => { pendingReads.delete(rawId); }),
        );
        pendingReads.set(rawId, p);
      }
    },
    release(rawId, listener) {
      const slot = slots.get(rawId);
      if (!slot) return;
      slot.listeners.delete(listener);
      slot.refs = Math.max(0, slot.refs - 1);
      if (slot.refs === 0 && slot.objectUrl) {
        revokeObjectUrl(slot.objectUrl);
        slot.objectUrl = null;
      }
      if (slot.refs === 0 && slot.bytes.length === 0) {
        slots.delete(rawId);
      }
    },
    putBytes,
    readEntry,
    async drop(rawIds) {
      for (const rawId of rawIds) {
        dropped.add(rawId);
        const slot = slots.get(rawId);
        if (!slot) continue;
        if (slot.objectUrl) revokeObjectUrl(slot.objectUrl);
        slot.objectUrl = null;
        slot.bytes = new Uint8Array(0);
        if (slot.refs === 0) slots.delete(rawId);
        emit(slot);
      }
      const hashes = await Promise.all(rawIds.map(hashThumbnailId));
      // The copy says only once that a photo is gone, so this doesn't give up while the page is open.
      for (let wait = 1_000; ; wait = Math.min(wait * 2, 60_000)) {
        const backend = await loadBackend();
        try {
          if (backend.mode === "disk") {
            await Promise.all(hashes.map((hashed) => backend.store.remove(hashed)));
            for (const hashed of hashes) backend.index.delete(hashed);
            await persistIndex(backend);
          }
          if (backend.mode === "disk" || !backend.failed) return;
        } catch {
          // Tried again below.
        }
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    },
    async clear() {
      generation += 1;
      fetchQueue.length = 0;
      queuedFetches.clear();
      for (const slot of slots.values()) {
        if (slot.objectUrl) {
          revokeObjectUrl(slot.objectUrl);
          slot.objectUrl = null;
        }
        slot.bytes = new Uint8Array(0);
        emit(slot);
      }
      slots.clear();
      const backend = await loadBackend();
      if (backend.mode === "disk") {
        backend.index.clear();
        await backend.store.clear().catch(() => undefined);
      }
    },
    async drain() {
      while (inflightOps.size > 0) {
        await Promise.all([...inflightOps]);
      }
    },
  };
}

let shared: ThumbnailCache | null = null;
let overrideForTests: ThumbnailCache | null = null;

export function sharedThumbnailCache(): ThumbnailCache {
  if (overrideForTests) return overrideForTests;
  shared ??= createThumbnailCache();
  return shared;
}

/** Wipes all cached encrypted thumbnails (call on device-copy wipe or revocation). */
export async function clearThumbnailCache(): Promise<void> {
  if (overrideForTests) {
    await overrideForTests.clear();
    return;
  }
  if (shared) {
    await shared.clear();
    return;
  }
  // Never opened by this page. Emptied, not deleted: a database another window has open can't be deleted.
  if (typeof indexedDB !== "undefined") await (await openDefaultThumbStore()).clear();
}

export function setThumbnailCacheForTests(next: ThumbnailCache | null): void {
  overrideForTests = next;
}

export function resetThumbnailCacheForTests(): void {
  overrideForTests = null;
  shared = null;
}

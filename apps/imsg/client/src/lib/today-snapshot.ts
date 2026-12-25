import AsyncStorage from "@react-native-async-storage/async-storage";
import type { FunctionReturnType } from "convex/server";
import { SAVED_TODAY } from "@/device-copy/saved-list";
import type { todayApi } from "./convex-api";

export type TodayGetRow = FunctionReturnType<typeof todayApi.get>;

export const TODAY_SNAPSHOT_KEY = SAVED_TODAY;

export interface TodaySnapshotStorage {
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<void>;
  removeItem: (key: string) => Promise<void>;
}

interface StoredTodaySnapshot {
  day: string;
  row: TodayGetRow;
}

function sealedLater(): TodaySnapshotStorage {
  let items: Promise<TodaySnapshotStorage> | null = null;
  const load = () => (items ??= import("./sealed-items").then(({ sealedItems }) => sealedItems(AsyncStorage)));
  return {
    getItem: async (key) => (await load()).getItem(key),
    setItem: async (key, value) => (await load()).setItem(key, value),
    removeItem: async (key) => (await load()).removeItem(key),
  };
}

let storageOverride: TodaySnapshotStorage | null = null;
let defaultStorage: TodaySnapshotStorage | null = null;
const getStorage = (): TodaySnapshotStorage => {
  if (storageOverride) return storageOverride;
  if (defaultStorage) return defaultStorage;
  defaultStorage = typeof document === "undefined" ? AsyncStorage : sealedLater();
  return defaultStorage;
};

let cached: StoredTodaySnapshot | null = null;
let hydrated = false;
let hydrating: Promise<void> | null = null;
let lastWrittenJson: string | null = null;
/** The copy erased itself and hasn't filled since, so this device may have lost access and saves no ranking. */
let erased = false;
let writes: Promise<void> = Promise.resolve();
/** One write at a time, in the order asked, so one still being sealed can't land after the ranking was erased. */
const write = (run: (storage: TodaySnapshotStorage) => Promise<void>): Promise<void> =>
  writes = writes.then(() => run(getStorage())).catch(() => undefined);
const listeners = new Set<() => void>();

function notify(): void {
  for (const fn of listeners) fn();
}

function parseStored(raw: string | null): StoredTodaySnapshot | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed !== null
      && typeof parsed === "object"
      && "day" in parsed
      && typeof parsed.day === "string"
      && "row" in parsed
      && (parsed.row === null || typeof parsed.row === "object")
    ) {
      return parsed as StoredTodaySnapshot;
    }
  } catch {
    // Corrupt cache falls back to live Convex read.
  }
  return null;
}

/** Hydrates the sealed Today snapshot once in parallel with device-copy boot. */
export function hydrateTodaySnapshot(): Promise<void> {
  if (hydrated) return Promise.resolve();
  if (hydrating) return hydrating;
  hydrating = getStorage()
    .getItem(TODAY_SNAPSHOT_KEY)
    .then((raw) => {
      const parsed = parseStored(raw);
      if (parsed && !cached && !erased) {
        cached = parsed;
        lastWrittenJson = raw;
      }
    })
    .catch(() => undefined)
    .finally(() => {
      hydrated = true;
      hydrating = null;
      notify();
    });
  return hydrating;
}

export function subscribeTodaySnapshot(listener: () => void): () => void {
  void hydrateTodaySnapshot();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getCachedTodayRow(day: string): TodayGetRow | undefined {
  return cached && cached.day === day ? cached.row : undefined;
}

export function isTodaySnapshotHydrated(): boolean {
  return hydrated;
}

/**
 * Persists the latest live `todayApi.get` row (including `null` when no ranking exists yet) under the sealed store. It
 * runs while Today is drawn from that same row, so it tells nobody.
 */
export function noteTodaySnapshot(day: string, row: TodayGetRow): void {
  if (erased) return;
  const payload: StoredTodaySnapshot = { day, row };
  const serialized = JSON.stringify(payload);
  if (serialized === lastWrittenJson) return;
  lastWrittenJson = serialized;
  cached = payload;
  void write((storage) => storage.setItem(TODAY_SNAPSHOT_KEY, serialized));
}

/** For when the device copy erases itself: the ranking goes too, from memory and from storage. */
export function forgetTodaySnapshot(): Promise<void> {
  erased = true;
  cached = null;
  lastWrittenJson = null;
  notify();
  return write((storage) => storage.removeItem(TODAY_SNAPSHOT_KEY));
}

/** The copy has filled again: the server answers this device, so its ranking may be saved. */
export function keepTodaySnapshot(): void {
  erased = false;
}

export function setTodaySnapshotStorageForTests(next: TodaySnapshotStorage | null): void {
  storageOverride = next;
  defaultStorage = null;
  cached = null;
  hydrated = false;
  hydrating = null;
  lastWrittenJson = null;
  erased = false;
  notify();
}

export function resetTodaySnapshotForTests(): void {
  setTodaySnapshotStorageForTests(null);
}

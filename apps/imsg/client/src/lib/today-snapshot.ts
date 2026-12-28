import AsyncStorage from "@react-native-async-storage/async-storage";
import type { FunctionReturnType } from "convex/server";
import { SAVED_TODAY } from "@/device-copy/saved-list";
import type { sealedItems } from "./sealed-items";
import type { todayApi } from "./convex-api";

export type TodayGetRow = FunctionReturnType<typeof todayApi.get>;

export const TODAY_SNAPSHOT_KEY = SAVED_TODAY;

export type TodaySnapshotStorage = Pick<ReturnType<typeof sealedItems>, "getItem" | "setItem" | "removeItem">;

let sealed: Promise<TodaySnapshotStorage> | undefined;
function openSealedSnapshot(): Promise<TodaySnapshotStorage> {
  return sealed ??= import("./sealed-items").then(({ sealedItems }) => sealedItems(AsyncStorage));
}

interface StoredTodaySnapshot {
  day: string;
  row: TodayGetRow;
}

let storageOverride: TodaySnapshotStorage | null = null;
function withStorage<Value>(run: (storage: TodaySnapshotStorage) => Promise<Value>): Promise<Value> {
  if (storageOverride) return run(storageOverride);
  return typeof document === "undefined" ? run(AsyncStorage) : openSealedSnapshot().then(run);
}

let cached: StoredTodaySnapshot | null = null;
let hydrating: Promise<void> | null = null;
let lastWrittenJson: string | null = null;
/** The copy erased itself and hasn't filled since, so this device may have lost access and saves no ranking. */
let erased = false;
let writes: Promise<void> = Promise.resolve();
/** One write at a time, in the order asked, so one still being sealed can't land after the ranking was erased. */
const write = (run: (storage: TodaySnapshotStorage) => Promise<void>): Promise<void> =>
  writes = writes.then(() => withStorage(run)).catch(() => undefined);
const listeners = new Set<() => void>();

function notify(): void {
  for (const fn of listeners) fn();
}

/** Hydrates the sealed Today snapshot once in parallel with device-copy boot. */
export function hydrateTodaySnapshot(): Promise<void> {
  return hydrating ??= withStorage((storage) => storage.getItem(TODAY_SNAPSHOT_KEY))
    .then((raw) => {
      const saved = JSON.parse(raw ?? "null") as StoredTodaySnapshot | null;
      if (typeof saved?.day === "string" && typeof saved.row === "object" && !cached && !erased) {
        cached = saved;
        lastWrittenJson = raw;
      }
    })
    // Unreadable or corrupt, it counts as nothing saved, and Today waits for the server.
    .catch(() => undefined)
    .finally(notify);
}

export function subscribeTodaySnapshot(listener: () => void): () => void {
  void hydrateTodaySnapshot();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getCachedTodayRow(day: string): TodayGetRow | undefined {
  return cached?.day === day ? cached.row : undefined;
}

/**
 * Persists the latest live `todayApi.get` row (including `null` when no ranking exists yet) under the sealed store. It
 * runs while Today is drawn from that same row, so it tells nobody.
 */
export function noteTodaySnapshot(day: string, row: TodayGetRow): void {
  if (erased) return;
  const next = { day, row };
  const serialized = JSON.stringify(next);
  if (serialized === lastWrittenJson) return;
  lastWrittenJson = serialized;
  cached = next;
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
  cached = null;
  hydrating = null;
  lastWrittenJson = null;
  erased = false;
  notify();
}

export function resetTodaySnapshotForTests(): void {
  setTodaySnapshotStorageForTests(null);
}

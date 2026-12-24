/**
 * How long this device's own waits took, kept on the device: numbers only, no names, ids or text.
 * Web persists to `localStorage.getItem("comma.timings.v1")`; native persists to AsyncStorage.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { afterPaint } from "./after-paint";

/** open: press to messages. wake: noticing a dead connection to fresh data. search: last key to results. */
export type Wait = "open" | "wake" | "search";
type Day = Partial<Record<Wait, number[]>>;
export type Timings = { version: 1; days: Record<string, Day> };

export interface WaitSummary {
  readonly count: number;
  readonly p50Ms: number | null;
  readonly p75Ms: number | null;
  readonly maxMs: number | null;
}

export const TIMINGS_KEY = "comma.timings.v1";
const KEEP_DAYS = 45;
const MAX_PER_DAY = 400;
const SAVE_AFTER_MS = 30_000;

type Store = Pick<Storage, "getItem" | "setItem">;
export type AsyncTimingsStore = {
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<void>;
};

const isNativeRuntime = (): boolean =>
  typeof document === "undefined"
  && (
    (typeof navigator !== "undefined" && navigator.product === "ReactNative")
    || "HermesInternal" in globalThis
    || "__turboModuleProxy" in globalThis
  );

function parseTimings(raw: string | null): Timings {
  try {
    const value: unknown = JSON.parse(raw ?? "null");
    if (value !== null && typeof value === "object" && "version" in value && value.version === 1 && "days" in value) {
      return value as Timings;
    }
  } catch {
    // An unreadable record starts over.
  }
  return { version: 1, days: {} };
}

function mergeTimings(current: Timings, waits: readonly (readonly [Wait, number])[], now: Date): Timings {
  const days: Record<string, Day> = {};
  for (const [dayKey, dayVal] of Object.entries(current.days)) {
    const copyDay: Day = {};
    for (const [k, list] of Object.entries(dayVal)) {
      if (Array.isArray(list)) copyDay[k as Wait] = [...list];
    }
    days[dayKey] = copyDay;
  }
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const day = days[today] ??= {};
  for (const [wait, ms] of waits) {
    const list = day[wait] ??= [];
    if (list.length < MAX_PER_DAY) list.push(Math.round(ms));
  }
  const kept = Object.entries(days).sort(([a], [b]) => b.localeCompare(a)).slice(0, KEEP_DAYS);
  return { version: 1, days: Object.fromEntries(kept) };
}

/** Adds to what is stored, so two windows never overwrite each other's day. */
export function saveTimings(store: Store, waits: readonly (readonly [Wait, number])[], now: Date): void {
  const merged = mergeTimings(parseTimings(store.getItem(TIMINGS_KEY)), waits, now);
  try {
    store.setItem(TIMINGS_KEY, JSON.stringify(merged));
  } catch {
    // A full disk loses a few numbers, nothing else.
  }
}

const pending: [Wait, number][] = [];
let saving: ReturnType<typeof setTimeout> | null = null;
let nativeFlushChain: Promise<void> = Promise.resolve();

export function flushTimings(): void {
  if (saving !== null) clearTimeout(saving);
  saving = null;
  if (pending.length === 0) return;
  const batch = pending.splice(0);
  if (typeof localStorage !== "undefined") {
    saveTimings(localStorage, batch, new Date());
    return;
  }
  if (!isNativeRuntime()) return;
  const at = new Date();
  nativeFlushChain = nativeFlushChain.then(async () => {
    try {
      const current = parseTimings(await AsyncStorage.getItem(TIMINGS_KEY));
      const merged = mergeTimings(current, batch, at);
      await AsyncStorage.setItem(TIMINGS_KEY, JSON.stringify(merged));
    } catch {
      // A full disk loses a few numbers, nothing else.
    }
  });
}

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushTimings(); });
}

export function recordWait(wait: Wait, ms: number): void {
  if (typeof document === "undefined" && !isNativeRuntime()) return;
  pending.push([wait, ms]);
  saving ??= setTimeout(flushTimings, SAVE_AFTER_MS);
}

/** Starts a wait; the returned function records it once what it waited for has painted. */
export function startWait(wait: Wait): () => void {
  const start = Date.now();
  let done = false;
  return () => {
    if (done) return;
    done = true;
    afterPaint(() => recordWait(wait, Date.now() - start));
  };
}

/** Reads stored timings (including unflushed waits for the default live store) on either web or native. */
export async function readTimings(asyncStore?: AsyncTimingsStore): Promise<Timings> {
  if (asyncStore) {
    return parseTimings(await asyncStore.getItem(TIMINGS_KEY).catch(() => null));
  }
  await nativeFlushChain;
  const stored = typeof localStorage !== "undefined"
    ? parseTimings(localStorage.getItem(TIMINGS_KEY))
    : parseTimings(await AsyncStorage.getItem(TIMINGS_KEY).catch(() => null));
  return pending.length > 0 ? mergeTimings(stored, pending, new Date()) : stored;
}

/** Summarizes recorded waits for a metric across stored days (ready for Settings diagnostics). */
export function summarizeWaits(timings: Timings, wait: Wait): WaitSummary {
  const values: number[] = [];
  for (const day of Object.values(timings.days)) {
    const list = day[wait];
    if (list) values.push(...list);
  }
  if (values.length === 0) return { count: 0, p50Ms: null, p75Ms: null, maxMs: null };
  values.sort((a, b) => a - b);
  const pick = (q: number) => values[Math.min(values.length - 1, Math.floor((values.length - 1) * q))]!;
  return {
    count: values.length,
    p50Ms: pick(0.5),
    p75Ms: pick(0.75),
    maxMs: values[values.length - 1]!,
  };
}

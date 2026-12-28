import type { ConvexReactClient } from "convex/react";
import { useCallback, useSyncExternalStore } from "react";
import type { FollowedQuestion, SearchQuestion } from "@/device-copy/from-server";
import type { Answer } from "@/device-copy/port";
import type { Connection, CopyRuntime, SearchOptions } from "@/device-copy/runtime";
import { hasMessageCopyKey } from "./desktop-shell";
import { isCaughtUp } from "./live-socket";
import { signIn } from "./sign-in";
import { clearRetiredKeys } from "./web-store";

const loadReader = () => import("@/device-copy/runtime");
let readerModule = loadReader;
const NOOP = () => undefined;

let started = false;
let booting: Promise<void> | null = null;
let runtime: CopyRuntime | null = null;
let startupError: Error | null = null;
const bootListeners = new Set<() => void>();

const isNative = (): boolean =>
  (typeof navigator !== "undefined" && navigator.product === "ReactNative")
  || "HermesInternal" in globalThis
  || "__turboModuleProxy" in globalThis;

const later = (ms: number, run: () => void) => {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
};

type ConnectedClient = Pick<ConvexReactClient, "connectionState" | "subscribeToConnectionState">;

/** The browser hears of a lost network before the connection does. */
export const isConnected = (client: Pick<ConvexReactClient, "connectionState">): boolean =>
  isCaughtUp(client.connectionState()) && (typeof navigator === "undefined" || navigator.onLine !== false);

export const connectionOf = (client: ConnectedClient): Connection => ({
  connected: () => signIn.state() === "answered" && isConnected(client),
  onChange: (listener) => {
    // Convex also calls for every request on its way.
    const connected = () => signIn.state() === "answered" && isConnected(client);
    let was = connected();
    const run = () => {
      const now = connected();
      if (now === was) return;
      was = now;
      listener();
    };
    const stop = client.subscribeToConnectionState(run);
    const stopSignIn = signIn.subscribe(run);
    const page = typeof window === "undefined" || typeof window.addEventListener !== "function" ? null : window;
    for (const event of ["online", "offline"]) page?.addEventListener(event, run);
    return () => {
      stop();
      stopSignIn();
      for (const event of ["online", "offline"]) page?.removeEventListener(event, run);
    };
  },
});

function swap(next: CopyRuntime | null): void {
  runtime?.dispose();
  runtime = next;
  for (const listener of [...bootListeners]) listener();
}

/**
 * Starts answering on the first reader. The copy itself loads in a deferred chunk; where there can't be one, or it
 * won't start, the server answers instead.
 */
export function startCopyNow(): void {
  if (started || !(typeof document !== "undefined" || isNative())) return;
  started = true;
  startupError = null;
  if (!isNative()) clearRetiredKeys();
  booting = readerModule().then(async ({ startReading }) => {
    const { convexClient } = await import("./identity");
    const mine = startReading(convexClient, { connection: connectionOf(convexClient), after: later });
    if (!isNative() && !hasMessageCopyKey()) {
      mine.attach(null);
      swap(mine);
      return;
    }
    swap(mine);
    import("@/device-copy/boot").then(async ({ bootCopy, startComparison }) => {
      const link = await bootCopy(convexClient);
      try {
        if (link) await startComparison(convexClient, mine);
      } catch (error) {
        link?.dispose?.();
        throw error;
      }
      mine.attach(link);
    }).catch((error: unknown) => {
      console.warn(`[comma] no device copy: ${error instanceof Error ? error.message : String(error)}`);
      mine.attach(null);
    });
  }).catch((error: unknown) => {
    started = false;
    startupError = error instanceof Error ? error : new Error(String(error));
    for (const listener of [...bootListeners]) listener();
  });
}

/** Subscribes to the runtime, now or once it has started. */
function whenRunning(subscribe: (running: CopyRuntime) => () => void, listener: () => void): () => void {
  let stop = runtime ? subscribe(runtime) : NOOP;
  const onBoot = () => {
    stop();
    stop = runtime ? subscribe(runtime) : NOOP;
    listener();
  };
  bootListeners.add(onBoot);
  startCopyNow();
  return () => {
    bootListeners.delete(onBoot);
    stop();
  };
}

/** The longest a search waits for the one before it, should that one never be answered. */
const TURN_AT_MOST_MS = 1_000;

/** Whose turn it is among the searches of one search field. */
export interface Turns {
  /** Resolves to true when it is this one's turn, or to false when a newer one has come meanwhile. */
  take(): Promise<boolean>;
  done(): void;
}

/**
 * One search at a time per search field, and only the newest one waits. Each letter is a search of its own, and reads the
 * conversations of its hits from the disk. Typed faster than that, the last letter waited for all those before it, whose
 * answers nobody was going to see.
 */
export function createTurns(): Turns {
  let busy = false;
  let next: ((isMine: boolean) => void) | null = null;
  return {
    take: async () => {
      if (!busy) return busy = true;
      next?.(false);
      return await new Promise((resolve) => {
        next = resolve;
        setTimeout(() => {
          if (next === resolve) next = null;
          resolve(true);
        }, TURN_AT_MOST_MS);
      });
    },
    done: () => {
      const waiting = next;
      next = null;
      busy = waiting !== null;
      waiting?.(true);
    },
  };
}

/** Searches are one-shot. Re-run one when the copy catches up or the answering source changes. */
export function onSearchOutdated(again: () => void): () => void {
  let ready = isCopyReady();
  let current = runtime?.isCopyCurrent() ?? false;
  let online = runtime?.isConnected() ?? false;
  return onCopyState(() => {
    const nextReady = isCopyReady();
    const nextCurrent = runtime?.isCopyCurrent() ?? false;
    const nextOnline = runtime?.isConnected() ?? false;
    const changed = ready !== nextReady || (!current && nextCurrent) || (!online && nextOnline);
    online = nextOnline;
    ready = nextReady;
    current = nextCurrent;
    if (changed) again();
  });
}

/** The device's copy is whole, so it answers on every key and without a connection. */
export const isCopyReady = (): boolean => runtime?.isCopyReady() ?? false;

const subscribeReady = (listener: () => void) => whenRunning((running) => running.subscribeState(listener), listener);
export const useCopyReady = (): boolean => useSyncExternalStore(subscribeReady, isCopyReady, () => false);

/** Runs `listener` on every change of what `copyIsBehind` reads from the copy. */
export const onCopyState = subscribeReady;

/** Whether the screens may lack something the server has (runtime.ts, `isCopyBehind`). */
export function copyIsBehind(client: Pick<ConvexReactClient, "connectionState">): boolean {
  const connected = () => isConnected(client);
  return runtime ? runtime.isCopyBehind(connected) : started && !connected();
}

/** Whether a copy may still put older rows on a screen that shows nothing yet. */
export const copyIsLoading = (): boolean => runtime?.isCopyLoading() ?? started;

/** False once it is known that this device keeps no copy. */
export const hasCopy = (): boolean => runtime?.hasCopy() ?? started;

/** The answer to a question, kept current, from the device's copy or from the server while there is no whole copy. */
export function useAnswer(question: FollowedQuestion | null): Answer | null {
  const key = question ? JSON.stringify(question) : null;
  const subscribe = useCallback((listener: () => void) =>
    key ? whenRunning((running) => running.subscribeFollow(key, listener), listener) : NOOP, [key]);
  const snapshot = useCallback(() => {
    if (key && startupError) throw startupError;
    return key ? runtime?.getFollow(key) ?? null : null;
  }, [key]);
  return useSyncExternalStore(subscribe, snapshot, () => null);
}

/** Whether what a question shows may be old, for longer than a start or a reconnect takes. */
export function useIsOld(question?: FollowedQuestion): boolean {
  const key = question && JSON.stringify(question);
  return useSyncExternalStore(subscribeReady, () => runtime?.isOld(key) ?? false, () => false);
}

/**
 * Follows a question outside React. Its first answer is delivered by a microtask if it is already available.
 */
export function followAnswer(question: FollowedQuestion, onAnswer: (answer: Answer) => void, onError?: () => void): () => void {
  const key = JSON.stringify(question);
  let last: Answer | null = null;
  const tell = () => {
    let answer: Answer | null = null;
    try {
      if (startupError) throw startupError;
      answer = runtime?.getFollow(key) ?? null;
    } catch {
      onError?.();
      return;
    }
    if (answer === null || answer === last || !answer.complete) return;
    last = answer;
    onAnswer(answer);
  };
  const stop = whenRunning((running) => running.subscribeFollow(key, tell), tell);
  let watching = true;
  queueMicrotask(() => { if (watching) tell(); });
  return () => { watching = false; stop(); };
}

export async function askSearch(question: SearchQuestion, options?: SearchOptions): Promise<Answer> {
  startCopyNow();
  if (!runtime) await booting;
  return runtime ? await runtime.search(question, options) : { value: null, complete: false };
}

/** Resolves once the answers include everything this page has heard from the server so far. */
export async function answersSettled(conversationId?: string): Promise<void> {
  await runtime?.settled(conversationId);
}

export function setCopyReaderLoaderForTests(load: typeof loadReader): void {
  readerModule = load;
}

export function setCopyRuntimeForTests(next: CopyRuntime | null): void {
  started = true;
  swap(next);
}

export function resetCopyForTests(): void {
  started = false;
  startupError = null;
  readerModule = loadReader;
  booting = null;
  swap(null);
}

/** Wipes the encrypted thumbnail cache alongside a device-copy wipe or revocation. */
export function clearCopyThumbnails(): Promise<void> {
  return import("@/device-copy/thumbnail-cache")
    .then(({ clearThumbnailCache }) => clearThumbnailCache())
    .catch(() => undefined);
}
/** Drops the kept thumbnails of messages that were deleted or unsent. */
export function dropCopyThumbnails(guids: readonly string[]): Promise<void> {
  return import("@/device-copy/thumbnail-cache")
    .then(({ sharedThumbnailCache }) => sharedThumbnailCache().drop(guids))
    .catch(() => undefined);
}

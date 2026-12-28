/**
 * Native (iOS/Android) entry point for `import("@/device-copy/boot")`.
 * Metro resolves this file on native and `boot.ts` on web, keeping web bundle impact at 0 B.
 *
 * Runs the exact same `createDeviceCopy` engine, sync, and search in-process over `nativeStorage`
 * (`expo-file-system` under `Paths.cache/comma-copy/`) and `convexDeviceServer`.
 */
import { flushTimings } from "@/lib/timings";
import { forgetTodaySnapshot, keepTodaySnapshot } from "@/lib/today-snapshot";
import { createDeviceCopy } from "./index";
import type { CopyLink } from "./link";
import { nativeLink } from "./native-link";
import { convexDeviceServer, type ConvexLikeClient } from "./native-server";
import { nativeCipher, nativeStorage, type NativeFs } from "./native-storage";
import type { DeviceCipher, DeviceCopy, DeviceStorage } from "./port";
export interface StartNativeCopyDeps {
  readonly fs?: NativeFs;
  readonly storage?: DeviceStorage;
  readonly cipher?: DeviceCipher;
  readonly now?: () => number;
  readonly after?: (ms: number, run: () => void) => () => void;
  readonly fillPauseMs?: number;
  readonly onDispose?: () => void;
}

export interface StartedNativeCopy {
  readonly copy: DeviceCopy;
  readonly link: CopyLink;
  readonly dispose: () => void;
}

function defaultAfter(ms: number, run: () => void): () => void {
  const id = setTimeout(run, ms);
  return () => clearTimeout(id);
}

/** How long reading or writing the copy may hold the app before touches and drawing get a turn. */
const HOLD_MS = 12;

/** On the Mac the copy has a thread of its own. Here it shares the app's, and reading all of it at launch takes seconds. */
function givingTurns(cipher: DeviceCipher): DeviceCipher {
  let since = Date.now();
  const turn = async () => {
    if (Date.now() - since < HOLD_MS) return;
    await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
    since = Date.now();
  };
  return {
    seal: async (bytes) => { await turn(); return await cipher.seal(bytes); },
    open: async (bytes) => { await turn(); return await cipher.open(bytes); },
  };
}

/** Starts `createDeviceCopy` in-process and resolves as soon as stored answers are ready (even offline). */
export async function startNativeCopy(
  client: ConvexLikeClient,
  deps: StartNativeCopyDeps = {},
): Promise<StartedNativeCopy> {
  const server = convexDeviceServer(client, { fillPauseMs: deps.fillPauseMs });
  const storage = deps.storage ?? nativeStorage(deps.fs);
  const cipher = deps.cipher ?? givingTurns(nativeCipher());
  const erased = new Set<() => void>();
  const copy = createDeviceCopy({
    server,
    storage: { ...storage, clear: async () => {
      server.reads.letGo();
      for (const run of erased) run();
      await storage.clear();
    } },
    cipher,
    now: deps.now ?? Date.now,
    after: deps.after ?? defaultAfter,
  });
  await copy.start();
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    deps.onDispose?.();
    copy.stop();
    server.dispose();
  };
  const link = nativeLink(copy, server);
  return {
    copy, dispose,
    link: { ...link, onErase: (run) => { erased.add(run); return () => { erased.delete(run); }; } },
  };
}

export async function bootCopy(client: ConvexLikeClient): Promise<CopyLink> {
  const rn = await import("react-native");
  const appStateSub = rn.AppState?.addEventListener?.("change", (next) => {
    if (next === "background" || next === "inactive") flushTimings();
  });
  const storage = nativeStorage();
  const started = await startNativeCopy(client, {
    storage: { ...storage, clear: async () => { await forgetTodaySnapshot(); await storage.clear(); } },
    onDispose: () => appStateSub?.remove?.(),
  });
  let filled = started.copy.status().filled;
  started.copy.onStatus(() => {
    const now = started.copy.status().filled;
    if (now && !filled) keepTodaySnapshot();
    filled = now;
  });
  return { ...started.link, dispose: started.dispose };
}


export async function startComparison(client: import("convex/react").ConvexReactClient, runtime: import("./runtime").CopyRuntime): Promise<void> {
  const [{ default: storage }, { createSideBySide, SIDE_BY_SIDE_KEY }, { hearServerTerms }, { AppState }] = await Promise.all([
    import("@react-native-async-storage/async-storage"), import("./side-by-side"), import("./server-terms"), import("react-native"),
  ]);
  let cached = await storage.getItem(SIDE_BY_SIDE_KEY).catch(() => null);
  const check = createSideBySide({ store: {
    getItem: () => cached,
    setItem: (key, value) => { cached = value; void storage.setItem(key, value).catch(() => undefined); },
  } });
  const appState = AppState?.addEventListener?.("change", (next) => {
    if (next === "background" || next === "inactive") check.flush();
  });
  const stop = hearServerTerms(client, check);
  runtime.compareWith(check, () => { stop(); appState?.remove?.(); });
}

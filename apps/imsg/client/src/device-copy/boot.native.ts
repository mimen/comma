/**
 * Native (iOS/Android) entry point for `import("@/device-copy/boot")`.
 * Metro resolves this file on native and `boot.ts` on web, keeping web bundle impact at 0 B.
 *
 * Runs the exact same `createDeviceCopy` engine, sync, and search in-process over `nativeStorage`
 * (`expo-file-system` under `Paths.cache/comma-copy/`) and `convexDeviceServer`.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { signIn } from "@/lib/sign-in";
import { flushTimings } from "@/lib/timings";
import { forgetTodaySnapshot, keepTodaySnapshot } from "@/lib/today-snapshot";
import { createDeviceCopy } from "./index";
import { nativeLink } from "./native-link";
import { convexDeviceServer, type ConvexLikeClient } from "./native-server";
import { nativeCipher, nativeStorage, type NativeFs } from "./native-storage";
import type { DeviceCipher, DeviceCopy, DeviceStorage } from "./port";
import { createCopyRuntime, type CopyRuntime } from "./runtime";
import { hearServerTerms } from "./server-terms";
import { createSideBySide, SIDE_BY_SIDE_KEY, type SideBySide, type SideBySideStore } from "./side-by-side";

export { createCopyRuntime, type CopyRuntime } from "./runtime";

export interface StartNativeCopyDeps {
  readonly fs?: NativeFs;
  readonly storage?: DeviceStorage;
  readonly cipher?: DeviceCipher;
  readonly sideBySide?: SideBySide | null;
  readonly now?: () => number;
  readonly after?: (ms: number, run: () => void) => () => void;
  readonly fillPauseMs?: number;
  readonly onDispose?: () => void;
}

export interface StartedNativeCopy {
  readonly copy: DeviceCopy;
  readonly runtime: CopyRuntime;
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
  const copy = createDeviceCopy({
    server,
    storage: { ...storage, clear: async () => { server.reads.letGo(); await storage.clear(); } },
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
  const sideBySide = deps.sideBySide !== undefined ? deps.sideBySide : createSideBySide({ store: null });
  // Before the sign-in Convex calls itself connected, but it has no answers that the copy could give way to.
  const runtime = createCopyRuntime(nativeLink(copy, server), sideBySide, () => signIn.state() === "answered" && server.connected(), dispose);
  return { copy, runtime, dispose };
}

async function createAsyncBackedSideBySide(): Promise<SideBySide> {
  let cached = await AsyncStorage.getItem(SIDE_BY_SIDE_KEY).catch(() => null);
  const store: SideBySideStore = {
    getItem: (key) => (key === SIDE_BY_SIDE_KEY ? cached : null),
    setItem: (key, value) => {
      if (key !== SIDE_BY_SIDE_KEY) return;
      cached = value;
      void AsyncStorage.setItem(key, value).catch(() => undefined);
    },
  };
  return createSideBySide({ store });
}

export async function bootCopy(): Promise<CopyRuntime | null> {
  const [{ convexClient }, sideBySide, rn] = await Promise.all([
    import("@/lib/identity"),
    createAsyncBackedSideBySide(),
    import("react-native").catch(() => null),
  ]);
  const appStateSub = rn?.AppState?.addEventListener?.("change", (next) => {
    if (next === "background" || next === "inactive") {
      sideBySide.flush();
      flushTimings();
    }
  });
  const stopHearing = hearServerTerms(convexClient, sideBySide);
  const storage = nativeStorage();
  const started = await startNativeCopy(convexClient as unknown as ConvexLikeClient, {
    sideBySide,
    storage: { ...storage, clear: async () => { await forgetTodaySnapshot(); await storage.clear(); } },
    onDispose: () => {
      stopHearing();
      appStateSub?.remove?.();
    },
  });
  let filled = started.copy.status().filled;
  started.copy.onStatus(() => {
    const now = started.copy.status().filled;
    if (now && !filled) keepTodaySnapshot();
    filled = now;
  });
  return started.runtime;
}

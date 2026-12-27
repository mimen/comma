import type { ConnectionState } from "convex/browser";
import { useSyncExternalStore } from "react";
import { Platform } from "react-native";

import { isCaughtUp } from "@/lib/live-socket";
import { signIn } from "@/lib/sign-in";
import { useConnection } from "./use-connection";

const hasTried = (state: ConnectionState) => state.hasEverConnected || state.connectionRetries > 0;

/**
 * Whether the server can't be reached. Convex reconnects on its own; this only surfaces the outage it is already riding
 * out, until it has caught up. The browser notices a lost network first. Without a network the device copy still fills
 * the screen, so a start on a plane says so too, and so does one on Wi-Fi that reaches nothing, once a first try to
 * connect has failed, or at once with `old` rows on screen.
 */
export function useOffline(old = false): boolean {
  const away = useConnection((state) => (old || hasTried(state)) && !isCaughtUp(state));
  const browserOnline = useBrowserOnline();
  const unreachable = useSyncExternalStore(signIn.subscribe, () => signIn.state() === "unreachable", () => false);
  return !browserOnline || unreachable || away;
}

function subscribeOnline(onChange: () => void): () => void {
  if (Platform.OS !== "web" || typeof window === "undefined") return () => undefined;
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

export function useBrowserOnline(): boolean {
  return useSyncExternalStore(
    subscribeOnline,
    () => Platform.OS !== "web" || typeof navigator === "undefined" || navigator.onLine,
    () => true,
  );
}

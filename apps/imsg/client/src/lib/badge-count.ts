import { useSyncExternalStore } from "react";

/**
 * Unread conversations in the default inbox, email from people included: the one count every badge shows: the home-screen icon, the dock and the phone's Messages tab.
 * The Messages list computes it and publishes it here; undefined until the list first loads.
 */
let count: number | undefined;
const listeners = new Set<() => void>();

export function publishBadgeCount(next: number | undefined): void {
  if (next === count) return;
  count = next;
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export function useBadgeCount(): number | undefined {
  return useSyncExternalStore(subscribe, () => count, () => count);
}

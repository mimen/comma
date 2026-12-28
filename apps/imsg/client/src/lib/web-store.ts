/** localStorage, or undefined where the browser refuses it. */
export function webStore(): Storage | undefined {
  try {
    return typeof globalThis.localStorage === "undefined" ? undefined : globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/**
 * The saved list and opened conversations that earlier versions kept outside the sealed copy.
 */
const RETIRED_KEYS = ["imsg.chatSnapshot.v1", "imsg.threadCache.v1"] as const;

export function clearRetiredKeys(store: Pick<Storage, "removeItem"> | undefined = webStore()): void {
  try {
    for (const key of RETIRED_KEYS) store?.removeItem(key);
  } catch {
    // Storage is restricted here, so nothing was kept in it either.
  }
}

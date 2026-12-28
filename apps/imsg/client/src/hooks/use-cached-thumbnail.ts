import { useCallback, useSyncExternalStore } from "react";
import type { AttachmentSummary } from "@shared/types";
import type { ThumbnailCache } from "@/device-copy/thumbnail-cache";
import { storedAttachmentThumbnailUrl } from "@/lib/media-api";

let loadedCache: ThumbnailCache | null = null;
let loading: Promise<void> | null = null;
let couldNotLoad = false;

/** One that fails, as without a connection, is tried again by the next photo that shows. */
const loadCache = (): Promise<void> => loading ??= import("@/device-copy/thumbnail-cache")
  .then(({ sharedThumbnailCache }) => { loadedCache = sharedThumbnailCache(); couldNotLoad = false; })
  .catch(() => { loading = null; couldNotLoad = true; });

export function setLoadedThumbnailCacheForTests(next: ThumbnailCache | null): void {
  loadedCache = next;
  loading = null;
  couldNotLoad = false;
}

/**
 * Resolves an image thumbnail through the encrypted on-device thumbnail cache (30-day window)
 * with zero `useEffect`s (`useSyncExternalStore`) and lazy dynamic import so `entry.js` and
 * `__common` stay lean.
 *
 * - Returns a cached `blob:` object URL immediately when present (works cold offline).
 * - While online, returns the remote URL immediately while warming the encrypted cache in background.
 * - While offline, returns `null` until the device has been looked through, so a kept photo never shows as
 *   unavailable first. One that isn't kept then gets its remote URL: the browser may still have it, and if not, the
 *   bubble says so and offers a retry.
 */
export function useCachedThumbnail(
  att: Pick<AttachmentSummary, "guid" | "originalUrl" | "thumbUrl">,
  messageDateCreated?: number,
): string | null {
  const remoteUrl = storedAttachmentThumbnailUrl(att);
  const cacheId = att.guid || remoteUrl || "";
  const web = typeof document !== "undefined";

  const subscribe = useCallback(
    (listener: () => void) => {
      if (!web || !cacheId) return () => undefined;
      let active = true;
      let attached: ThumbnailCache | null = null;
      const attach = (cache: ThumbnailCache) => {
        if (!active) return;
        attached = cache;
        cache.retain(cacheId, remoteUrl ?? "", messageDateCreated, listener);
        if (cache.getCachedUrl(cacheId)) listener();
      };
      if (loadedCache) attach(loadedCache);
      else void loadCache().then(() => { if (loadedCache) attach(loadedCache); else if (active) listener(); });
      return () => {
        active = false;
        attached?.release(cacheId, listener);
      };
    },
    [web, remoteUrl, cacheId, messageDateCreated],
  );

  /** Null: not kept on the device. Undefined: not looked yet. */
  const getSnapshot = useCallback(() => {
    if (!web || !cacheId || couldNotLoad) return null;
    return loadedCache?.getCachedUrl(cacheId) ?? (loadedCache?.lacks(cacheId) ? null : undefined);
  }, [web, cacheId]);

  const kept = useSyncExternalStore(subscribe, getSnapshot, () => null);
  return kept ?? (kept === undefined && navigator.onLine === false ? null : remoteUrl);
}

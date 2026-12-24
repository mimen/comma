import { useCallback, useSyncExternalStore } from "react";
import type { AttachmentSummary } from "@shared/types";
import type { ThumbnailCache } from "@/device-copy/thumbnail-cache";
import { storedAttachmentThumbnailUrl } from "@/lib/media-api";

let loadedCache: ThumbnailCache | null = null;
let loadingCache: Promise<ThumbnailCache | null> | null = null;

function ensureCache(): Promise<ThumbnailCache | null> {
  if (loadedCache) return Promise.resolve(loadedCache);
  loadingCache ??= import("@/device-copy/thumbnail-cache")
    .then(({ sharedThumbnailCache }) => {
      loadedCache = sharedThumbnailCache();
      return loadedCache;
    })
    .catch(() => null);
  return loadingCache;
}

export function setLoadedThumbnailCacheForTests(next: ThumbnailCache | null): void {
  loadedCache = next;
  loadingCache = next ? Promise.resolve(next) : null;
}

export type ThumbnailSourceInput = string | Pick<AttachmentSummary, "guid" | "originalUrl" | "thumbUrl">;

/**
 * Resolves an image thumbnail through the encrypted on-device thumbnail cache (30-day window)
 * with zero `useEffect`s (`useSyncExternalStore`) and lazy dynamic import so `entry.js` and
 * `__common` stay lean.
 *
 * - Returns a cached `blob:` object URL immediately when present (works cold offline).
 * - While online, returns the remote URL immediately while warming the encrypted cache in background.
 * - While offline, returns `null` until/unless a cached blob URL is available so `<Image>` never
 *   fires a doomed network load and older (> 30d) photos keep their sized placeholder cleanly.
 */
export function useCachedThumbnail(
  att: ThumbnailSourceInput,
  _displayWidth?: number,
  messageDateCreated?: number,
): string | null {
  const remoteUrl = storedAttachmentThumbnailUrl(att);
  const cacheId = typeof att === "string" ? att : (att.guid || remoteUrl || "");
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
      else void ensureCache().then((cache) => { if (cache) attach(cache); });
      return () => {
        active = false;
        attached?.release(cacheId, listener);
      };
    },
    [web, remoteUrl, cacheId, messageDateCreated],
  );

  const getSnapshot = useCallback(
    () => (web && cacheId && loadedCache ? loadedCache.getCachedUrl(cacheId) : null),
    [web, cacheId],
  );

  const cachedUrl = useSyncExternalStore(subscribe, getSnapshot, () => null);
  if (cachedUrl) return cachedUrl;
  if (!remoteUrl) return null;
  if (!web) return remoteUrl;
  const offline = typeof navigator !== "undefined" && navigator.onLine === false;
  return offline ? null : remoteUrl;
}

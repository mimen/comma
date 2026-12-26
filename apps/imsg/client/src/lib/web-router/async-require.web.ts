/**
 * Installs Metro's web async chunk loader before any lazy surface evaluates `.preload()`.
 * `post-export.ts` names the `__common` chunk, which only async chunks need, in `<meta name="comma-common-chunk">`.
 */
const cache = new Map<string, Request>();

/** The last request for a file. Whoever asks before `until` shares its answer, whoever asks later makes another. */
interface Request {
  readonly answer: Promise<void>;
  readonly nth: number;
  until: number;
}

/** A request without an answer for this long may never get one. */
const SILENT_MS = 10_000;

const urlOf = (bundlePath: string): string => /^https?:\/\//.test(bundlePath)
  ? bundlePath
  : new URL(bundlePath.startsWith("/") ? bundlePath : `/${bundlePath}`, window.location.origin).toString();

function loadScript(url: string): Promise<void> {
  const last = cache.get(url);
  if (last && Date.now() < last.until) return last.answer;
  const nth = (last?.nth ?? 0) + 1;
  const answer = new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    // A browser joins a second request for the same address to the one still out, so another one gets its own.
    script.src = last ? `${url}?again=${nth}` : url;
    script.onload = () => {
      script.remove();
      request.until = Infinity;
      resolve();
    };
    script.onerror = () => {
      script.remove();
      request.until = 0;
      reject(new Error(`Failed to load chunk ${url}`));
    };
    document.head.appendChild(script);
  });
  const request: Request = { answer, nth, until: Date.now() + SILENT_MS };
  cache.set(url, request);
  return answer;
}

function commonChunkHref(): string | null {
  if (typeof document === "undefined") return null;
  return document.querySelector('meta[name="comma-common-chunk"]')?.getAttribute("content") ?? null;
}

/**
 * The shared chunk runs before any other. Metro tries a chunk's modules as soon as they are there, before it asks for
 * files, and a module that misses a shared one then fails for good, also after the shared one came. While the shared
 * chunk is on its way the browser already fetches the other one.
 */
export function loadBundleAsync(bundlePath: string): Promise<void> {
  const url = urlOf(bundlePath);
  const common = commonChunkHref();
  if (!common || common === bundlePath) return loadScript(url);
  const shared = loadScript(urlOf(common));
  if (cache.get(urlOf(common))?.until !== Infinity) {
    const ahead = document.createElement("link");
    ahead.rel = "preload";
    ahead.as = "script";
    ahead.href = url;
    document.head.appendChild(ahead);
  }
  return shared.then(() => loadScript(url));
}

export function resetAsyncRequireCacheForTest(): void {
  cache.clear();
}

export function installAsyncRequire(): boolean {
  const prefix = (globalThis as { __METRO_GLOBAL_PREFIX__?: string }).__METRO_GLOBAL_PREFIX__ ?? "";
  (globalThis as Record<string, unknown>)[`${prefix}__loadBundleAsync`] = loadBundleAsync;
  return true;
}

export const asyncRequireInstalled = installAsyncRequire();

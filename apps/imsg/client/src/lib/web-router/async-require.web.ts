/**
 * Installs Metro's web async chunk loader before any lazy surface evaluates `.preload()`.
 * `post-export.ts` names the `__common` chunk, which only async chunks need, in `<meta name="comma-common-chunk">`.
 */
const chunks = new Map<string, Chunk>();

/** A file that was asked for. Whoever asks before `until` shares the last request, whoever asks later makes another. */
interface Chunk {
  /** Settles once the file has run, whichever request brought it. */
  readonly hasRun: Promise<void>;
  readonly ran: () => void;
  /** The requests that may still answer. */
  readonly scripts: Set<HTMLScriptElement>;
  /** What comes of the last request: the file has run, or that request failed. */
  answer: Promise<void>;
  nth: number;
  until: number;
}

/** A request without an answer for this long may never get one. */
const SILENT_MS = 10_000;

function chunkAt(url: string): Chunk {
  const known = chunks.get(url);
  if (known) return known;
  let ran = (): void => undefined;
  const hasRun = new Promise<void>((resolve) => { ran = resolve; });
  const chunk: Chunk = { hasRun, ran, scripts: new Set(), answer: hasRun, nth: 0, until: 0 };
  chunks.set(url, chunk);
  return chunk;
}

function loadScript(bundlePath: string): Promise<void> {
  const url = /^https?:\/\//.test(bundlePath)
    ? bundlePath
    : new URL(bundlePath.startsWith("/") ? bundlePath : `/${bundlePath}`, window.location.origin).toString();
  const chunk = chunkAt(url);
  if (Date.now() < chunk.until) return chunk.answer;
  const nth = ++chunk.nth;
  chunk.until = Date.now() + SILENT_MS;
  const script = document.createElement("script");
  // A browser joins a second request for the same address to the one still out, so another one gets its own.
  script.src = nth > 1 ? `${url}?again=${nth}` : url;
  script.onload = () => {
    // A script outside the page never runs, so the answers still to come don't run the file again.
    for (const each of chunk.scripts) {
      each.onerror = null;
      new Document().adoptNode(each);
    }
    chunk.until = Infinity;
    chunk.answer = chunk.hasRun;
    chunk.ran();
  };
  const failed = new Promise<never>((_, reject) => {
    script.onerror = () => {
      script.remove();
      chunk.scripts.delete(script);
      if (nth === chunk.nth) chunk.until = 0;
      reject(new Error(`Failed to load chunk ${url}`));
    };
  });
  chunk.answer = Promise.race([chunk.hasRun, failed]);
  chunk.scripts.add(script);
  document.head.appendChild(script);
  return chunk.answer;
}

/** From now on whoever asks for a file that hasn't come makes a new request for it. */
export function askAnew(): void {
  for (const chunk of chunks.values()) if (chunk.until !== Infinity) chunk.until = 0;
}

function commonChunkHref(): string | null {
  if (typeof document === "undefined") return null;
  return document.querySelector('meta[name="comma-common-chunk"]')?.getAttribute("content") ?? null;
}

/**
 * The shared chunk runs before any other. Metro tries a chunk's modules as soon as they are there, before it asks for
 * files, and a module that misses a shared one then fails for good, also after the shared one came.
 */
export function loadBundleAsync(bundlePath: string): Promise<void> {
  const common = commonChunkHref();
  if (!common || common === bundlePath) return loadScript(bundlePath);
  return loadScript(common).then(() => loadScript(bundlePath));
}

export function resetAsyncRequireCacheForTest(): void {
  chunks.clear();
}

export function installAsyncRequire(): boolean {
  const prefix = (globalThis as { __METRO_GLOBAL_PREFIX__?: string }).__METRO_GLOBAL_PREFIX__ ?? "";
  (globalThis as Record<string, unknown>)[`${prefix}__loadBundleAsync`] = loadBundleAsync;
  return true;
}

export const asyncRequireInstalled = installAsyncRequire();

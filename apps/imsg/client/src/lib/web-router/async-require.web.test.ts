import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";

import { loadBundleAsync, resetAsyncRequireCacheForTest } from "./async-require.web";

interface MockScript {
  src: string;
  onload?: () => void;
  onerror?: () => void;
  remove: () => void;
}

const COMMON = "/_expo/static/js/web/__common-abc.js";
const at = (path: string) => `http://127.0.0.1:8399${path}`;

describe("async-require.web", () => {
  const before = new Map<string, PropertyDescriptor | undefined>();
  let scripts: MockScript[] = [];
  /** What the browser was told to fetch ahead of running it. */
  let ahead: string[] = [];
  /** What the server does with each script that is asked for. */
  let answer: (script: MockScript) => void;

  beforeEach(() => {
    resetAsyncRequireCacheForTest();
    scripts = [];
    ahead = [];
    answer = (script) => queueMicrotask(() => script.onload?.());
    const stand = (name: string, value: unknown) => {
      before.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
      Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    };
    stand("window", { location: { origin: "http://127.0.0.1:8399" } });
    stand("document", {
      querySelector: (selector: string) =>
        selector === 'meta[name="comma-common-chunk"]' ? { getAttribute: (name: string) => (name === "content" ? COMMON : null) } : null,
      createElement: (): MockScript => ({ src: "", remove: () => undefined }),
      head: {
        appendChild: (element: MockScript | { readonly href: string }) => {
          if ("href" in element) return void ahead.push(element.href);
          scripts.push(element);
          answer(element);
        },
      },
    });
  });
  afterEach(() => {
    setSystemTime();
    resetAsyncRequireCacheForTest();
    for (const [name, was] of before) {
      if (was) Object.defineProperty(globalThis, name, was);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  const asked = () => scripts.map((script) => script.src);

  const THREAD = "/_expo/static/js/web/thread-view-1.js";

  test("the shared chunk is loaded once, before any other, and the first one is fetched meanwhile", async () => {
    await loadBundleAsync(THREAD);
    await loadBundleAsync("/_expo/static/js/web/settings-content-2.js");
    expect(asked()).toEqual([COMMON, THREAD, "/_expo/static/js/web/settings-content-2.js"].map(at));
    expect(ahead).toEqual([at(THREAD)]);
  });

  test("a chunk doesn't run while the shared one is late, nor after it failed, only once it is there", async () => {
    answer = () => undefined;
    const first = loadBundleAsync(THREAD);
    const second = loadBundleAsync(THREAD);
    await Promise.resolve();
    expect(asked()).toEqual([at(COMMON)]);
    scripts[0]!.onerror?.();
    await expect(first).rejects.toThrow("Failed to load chunk");
    await expect(second).rejects.toThrow("Failed to load chunk");
    expect(asked()).toEqual([at(COMMON)]);

    answer = (script) => queueMicrotask(() => script.onload?.());
    await loadBundleAsync(THREAD);
    expect(asked()).toEqual([COMMON, `${COMMON}?again=2`, THREAD].map(at));
  });

  test("a request that stays silent is shared for ten seconds, and whoever asks later makes one of their own", async () => {
    answer = () => undefined;
    setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const first = loadBundleAsync(COMMON);
    setSystemTime(new Date("2026-01-01T00:00:09Z"));
    expect(loadBundleAsync(COMMON)).toBe(first);
    expect(asked()).toEqual([at(COMMON)]);

    setSystemTime(new Date("2026-01-01T00:00:10Z"));
    const second = loadBundleAsync(COMMON);
    expect(asked()).toEqual([at(COMMON), at(`${COMMON}?again=2`)]);
    // The first one still answers whoever waits for it, and the next to ask gets the second.
    scripts[0]!.onload?.();
    await first;
    expect(loadBundleAsync(COMMON)).toBe(second);
    scripts[1]!.onload?.();
    await second;
    setSystemTime(new Date("2026-01-01T01:00:00Z"));
    await loadBundleAsync(COMMON);
    expect(scripts).toHaveLength(2);
  });

  test("a request that failed is made again by whoever asks next", async () => {
    answer = (script) => queueMicrotask(() => script.onerror?.());
    await expect(loadBundleAsync(COMMON)).rejects.toThrow("Failed to load chunk");
    answer = (script) => queueMicrotask(() => script.onload?.());
    await loadBundleAsync(COMMON);
    expect(scripts).toHaveLength(2);
  });
});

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
  /** What the server does with each script that is asked for. */
  let answer: (script: MockScript) => void;

  beforeEach(() => {
    resetAsyncRequireCacheForTest();
    scripts = [];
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
        appendChild: (script: MockScript) => {
          scripts.push(script);
          answer(script);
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

  test("loads deferred __common chunk in parallel once when meta[name=comma-common-chunk] is present", async () => {
    await loadBundleAsync("/_expo/static/js/web/thread-view-1.js");
    await loadBundleAsync("/_expo/static/js/web/settings-content-2.js");
    expect(asked()).toEqual([COMMON, "/_expo/static/js/web/thread-view-1.js", "/_expo/static/js/web/settings-content-2.js"].map(at));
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

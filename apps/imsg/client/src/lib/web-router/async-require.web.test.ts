import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";

import { askAnew, loadBundleAsync, resetAsyncRequireCacheForTest } from "./async-require.web";

interface MockScript {
  src: string;
  onload?: () => void;
  onerror?: (() => void) | null;
  remove: () => void;
}

const COMMON = "/_expo/static/js/web/__common-abc.js";
const at = (path: string) => `http://127.0.0.1:8399${path}`;

describe("async-require.web", () => {
  const before = new Map<string, PropertyDescriptor | undefined>();
  let scripts: MockScript[] = [];
  /** Those taken out of the page, which a browser then never runs. */
  let out: MockScript[] = [];
  /** What the server does with each script that is asked for. */
  let answer: (script: MockScript) => void;

  beforeEach(() => {
    resetAsyncRequireCacheForTest();
    scripts = [];
    out = [];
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
    stand("Document", class {
      adoptNode(script: MockScript): void {
        out.push(script);
      }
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
  const seconds = (count: number) => setSystemTime(new Date(Date.UTC(2026, 0, 1, 0, 0, count)));
  /** Lets what was just answered reach whoever waits for it. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  /** What has come of a load so far. */
  const outcome = (load: Promise<void>) => {
    const seen = { now: "waiting" };
    load.then(() => { seen.now = "there"; }, () => { seen.now = "failed"; });
    return seen;
  };

  const THREAD = "/_expo/static/js/web/thread-view-1.js";

  test("the shared chunk is asked for once and runs before any other", async () => {
    await loadBundleAsync(THREAD);
    await loadBundleAsync("/_expo/static/js/web/settings-content-2.js");
    expect(asked()).toEqual([COMMON, THREAD, "/_expo/static/js/web/settings-content-2.js"].map(at));
  });

  test("a chunk isn't asked for while the shared one is late, nor after it failed, only once it is there", async () => {
    answer = () => undefined;
    const first = outcome(loadBundleAsync(THREAD));
    const second = outcome(loadBundleAsync(THREAD));
    await settle();
    expect(asked()).toEqual([at(COMMON)]);
    scripts[0]!.onerror?.();
    await settle();
    expect([first.now, second.now]).toEqual(["failed", "failed"]);
    expect(asked()).toEqual([at(COMMON)]);

    answer = (script) => queueMicrotask(() => script.onload?.());
    await loadBundleAsync(THREAD);
    expect(asked()).toEqual([COMMON, `${COMMON}?again=2`, THREAD].map(at));
  });

  test("a request that stays silent is shared for ten seconds, and whoever asks later makes one of their own", () => {
    answer = () => undefined;
    seconds(0);
    void loadBundleAsync(COMMON);
    seconds(9);
    void loadBundleAsync(COMMON);
    expect(asked()).toEqual([at(COMMON)]);
    seconds(10);
    void loadBundleAsync(COMMON);
    expect(asked()).toEqual([COMMON, `${COMMON}?again=2`].map(at));
  });

  test("asked anew, every chunk without an answer gets a new request at once, and one that is there gets none", async () => {
    answer = (script) => { if (script.src === at(COMMON)) script.onload?.(); };
    void loadBundleAsync(THREAD);
    await settle();
    askAnew();
    void loadBundleAsync(THREAD);
    await settle();
    expect(asked()).toEqual([COMMON, THREAD, `${THREAD}?again=2`].map(at));
  });

  for (const [first, name] of [[0, "the old"], [1, "the new"]] as const) {
    test(`whichever of two requests answers first, here ${name} one, serves all who wait, and the other never runs the file`, async () => {
      answer = () => undefined;
      const before = outcome(loadBundleAsync(COMMON));
      askAnew();
      const after = outcome(loadBundleAsync(COMMON));
      scripts[first]!.onload?.();
      await settle();
      expect([before.now, after.now]).toEqual(["there", "there"]);
      expect(out).toContain(scripts[1 - first]!);
      // Nor does it matter any more if the other one fails.
      scripts[1 - first]!.onerror?.();
      await loadBundleAsync(COMMON);
      expect(scripts).toHaveLength(2);
    });
  }

  test("an old request that fails leaves the new one alone", async () => {
    answer = () => undefined;
    const before = outcome(loadBundleAsync(COMMON));
    askAnew();
    const after = outcome(loadBundleAsync(COMMON));
    scripts[0]!.onerror?.();
    await settle();
    expect([before.now, after.now]).toEqual(["failed", "waiting"]);
    void loadBundleAsync(COMMON);
    expect(scripts).toHaveLength(2);
    scripts[1]!.onload?.();
    await settle();
    expect(after.now).toBe("there");
  });

  test("a request that failed is made again by whoever asks next", async () => {
    answer = (script) => queueMicrotask(() => script.onerror?.());
    await expect(loadBundleAsync(COMMON)).rejects.toThrow("Failed to load chunk");
    answer = (script) => queueMicrotask(() => script.onload?.());
    await loadBundleAsync(COMMON);
    expect(scripts).toHaveLength(2);
  });
});

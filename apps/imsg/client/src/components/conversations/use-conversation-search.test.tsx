import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { ConversationId } from "@shared/types";
import { fakeServer, runtimeForLink } from "@/device-copy/fakes";
import { fakeClock } from "@/device-copy/clock.fixture";
import type { CopyLink } from "@/device-copy/link";
import type { Answer, CopyStatus, Question } from "@/device-copy/port";
import { resetCopyForTests, setCopyRuntimeForTests } from "@/lib/copy-start";
import { resetInboxFilters } from "@/lib/inbox-model";
import type { ConversationSearchController } from "./use-conversation-search";

if (!process.env.EXPO_PUBLIC_CONVEX_URL) process.env.EXPO_PUBLIC_CONVEX_URL = "https://test.convex.cloud";

const server = fakeServer().answers;
const reads = { search: async (_query: string, _opts?: { platform?: string }) => [] as { text: string; conversationId: string; guid?: string }[] };
const fallback = { ...server, async search({ query, platform }: Parameters<typeof server.search>[0]) {
  const rows = await reads.search(query, { platform });
  return { complete: false, value: { rows, total: rows.length, conversationIds: [...new Set(rows.map((row) => row.conversationId))] } };
} };
const { useConversationSearch } = await import("./use-conversation-search");

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function mountSearch() {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  (globalThis as unknown as { window: unknown }).window = dom.window;
  (globalThis as unknown as { document: unknown }).document = dom.window.document;
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

  let current!: ConversationSearchController;
  function Harness() {
    current = useConversationSearch({
      filters: resetInboxFilters(),
      onFiltersChange: () => undefined,
    });
    return null;
  }

  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  act(() => {
    root.render(createElement(Harness));
  });

  return {
    get: () => current,
    unmount() {
      // The search field cancels as it goes (conversation-list-pane.tsx).
      act(() => { current.cancelDeepSearch(); root.unmount(); });
      (globalThis as unknown as { window: unknown }).window = prevWindow;
      (globalThis as unknown as { document: unknown }).document = prevDocument;
      dom.window.close();
    },
  };
}

function installCopy(
  askImpl: (q: Question) => Promise<Answer>,
  status: CopyStatus = { loaded: true, filled: true, caughtUp: true },
) {
  const asked: Question[] = [];
  const link: CopyLink = {
    ask: (question) => {
      asked.push(question);
      return askImpl(question);
    },
    act: async () => null, settled: async () => undefined,
    follow: () => () => undefined,
    status: () => status,
    onStatus: () => () => undefined,
  };
  setCopyRuntimeForTests(runtimeForLink(link, { server: fallback }));
  return { asked };
}

afterEach(() => {
  resetCopyForTests();
});

describe("useConversationSearch with device copy", () => {
  test("queries copy with 0 ms debounce on 1-char input and returns all conversationIds beyond 50 plus mail count", async () => {
    const nonMailIds = Array.from({ length: 75 }, (_, i) => `c-${i + 1}`);
    const mailIds = ["m-1", "m-2", "m-3"];
    const { asked } = installCopy(async (q) => {
      if (q.ask !== "search") return { value: null, complete: false };
      if (q.platform === "gmail") {
        return { value: { rows: [], total: 3, conversationIds: mailIds }, complete: true };
      }
      return { value: { rows: [], total: 110, conversationIds: nonMailIds }, complete: true };
    });
    const apiSpy = spyOn(reads, "search").mockImplementation(async () => []);
    const mounted = mountSearch();

    try {
      await act(async () => {
        mounted.get().setQuery("a");
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(apiSpy).not.toHaveBeenCalled();
      expect(asked).toEqual([
        { ask: "search", query: "a", count: 1, exceptPlatform: "gmail" },
        { ask: "search", query: "a", count: 1, platform: "gmail" },
      ]);
      expect(mounted.get().deepSearch.kind).toBe("ready");
      expect(mounted.get().deepMatches.size).toBe(75);
      expect(mounted.get().deepMatches.has("c-75" as ConversationId)).toBe(true);
      expect(mounted.get().mailMatches).toBe(3);
    } finally {
      apiSpy.mockRestore();
      mounted.unmount();
    }
  });

  test("drops late out-of-order copy responses on rapid keystrokes and on clear", async () => {
    const first = deferred<Answer>();
    const second = deferred<Answer>();
    installCopy((q) => {
      if (q.ask === "search" && q.exceptPlatform === "gmail") {
        return q.query === "p" ? first.promise : second.promise;
      }
      return Promise.resolve({ value: { rows: [], total: 0, conversationIds: [] }, complete: true });
    });
    const mounted = mountSearch();

    try {
      act(() => {
        mounted.get().setQuery("p");
      });
      act(() => {
        mounted.get().setQuery("pi");
      });

      await act(async () => {
        second.resolve({ value: { rows: [], total: 1, conversationIds: ["c-pi"] }, complete: true });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect([...mounted.get().deepMatches]).toEqual(["c-pi" as ConversationId]);

      // Now the stale "p" query lands later: must NOT overwrite "pi"
      await act(async () => {
        first.resolve({ value: { rows: [], total: 1, conversationIds: ["c-stale-p"] }, complete: true });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect([...mounted.get().deepMatches]).toEqual(["c-pi" as ConversationId]);

      // Clearing while another query is in flight drops its late answer
      const third = deferred<Answer>();
      installCopy(() => third.promise);
      act(() => { mounted.get().setQuery("zzz"); });
      act(() => { mounted.get().clear(); });
      await act(async () => {
        third.resolve({ value: { rows: [], total: 1, conversationIds: ["c-after-clear"] }, complete: true });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mounted.get().deepMatches.size).toBe(0);
    } finally {
      mounted.unmount();
    }
  });

  test("asks the server when copy answers complete: false", async () => {
    installCopy(async () => ({ value: { rows: [], total: 0, conversationIds: [] }, complete: false }));
    const apiSpy = spyOn(reads, "search").mockImplementation(async (_q, opts) => {
      if (opts?.platform === "gmail") return [];
      return [{ guid: "m-1", conversationId: "c-fallback" as ConversationId, text: "hello world" } as Awaited<ReturnType<typeof reads.search>>[number]];
    });
    const mounted = mountSearch();

    try {
      await act(async () => {
        mounted.get().setQuery("hello");
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(apiSpy).toHaveBeenCalledTimes(2);
      expect([...mounted.get().deepMatches]).toEqual(["c-fallback" as ConversationId]);
    } finally {
      apiSpy.mockRestore();
      mounted.unmount();
    }
  });

  test("a search typed while the copy is catching up is answered again once it has", async () => {
    let status: CopyStatus = { loaded: true, filled: true, caughtUp: false };
    const listeners = new Set<() => void>();
    let held = ["c-deleted"];
    const link: CopyLink = {
      ask: async (question) => ({ value: { rows: [], total: held.length, conversationIds: question.ask === "search" && question.platform === "gmail" ? [] : held }, complete: true }),
      act: async () => null, settled: async () => undefined,
      follow: () => () => undefined,
      status: () => status,
      onStatus: (run) => { listeners.add(run); return () => { listeners.delete(run); }; },
    };
    setCopyRuntimeForTests(runtimeForLink(link, { server: fallback }));
    const mounted = mountSearch();
    try {
      await act(async () => {
        mounted.get().setQuery("lantern");
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect([...mounted.get().deepMatches]).toEqual(["c-deleted" as ConversationId]);
      // Overnight the match was deleted and another arrived. The copy learns both a moment later.
      await act(async () => {
        held = ["c-new"];
        status = { loaded: true, filled: true, caughtUp: true };
        for (const run of [...listeners]) run();
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect([...mounted.get().deepMatches]).toEqual(["c-new" as ConversationId]);
    } finally {
      mounted.unmount();
    }
  });

  test("a copy set aside in the middle of a search has the server answer it", async () => {
    const clock = fakeClock();
    let caughtUp = true;
    const listeners = new Set<() => void>();
    const link: CopyLink = {
      ask: async (question) => ({ value: { rows: [], total: 1, conversationIds: question.ask === "search" && question.platform === "gmail" ? [] : ["c-wrong"] }, complete: true }),
      act: async () => null, settled: async () => undefined,
      follow: () => () => undefined,
      status: () => ({ loaded: true, filled: true, caughtUp }),
      onStatus: (run) => { listeners.add(run); return () => { listeners.delete(run); }; },
    };
    setCopyRuntimeForTests(runtimeForLink(link, { server: fallback, after: clock.after }));
    const search = spyOn(reads, "search").mockImplementation(async (_query, opts) => (opts?.platform === "gmail" ? [] : [{ text: "the lantern", conversationId: "c-right" }]) as never);
    const mounted = mountSearch();
    try {
      await act(async () => {
        mounted.get().setQuery("lantern");
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect([...mounted.get().deepMatches]).toEqual(["c-wrong" as ConversationId]);
      await act(async () => {
        caughtUp = false;
        for (const run of listeners) run();
        clock.advance(3_000);
        for (let i = 0; i < 12; i++) await Promise.resolve();
      });
      expect([...mounted.get().deepMatches]).toEqual(["c-right" as ConversationId]);
    } finally {
      search.mockRestore();
      mounted.unmount();
    }
  });

  test("without a copy it is looking from the first key on, and a copy that is ready later answers", async () => {
    let status: CopyStatus = { loaded: true, filled: false, caughtUp: false };
    const listeners = new Set<() => void>();
    const link: CopyLink = {
      ask: async (question) => ({ value: { rows: [], total: 1, conversationIds: question.ask === "search" && question.platform === "gmail" ? [] : ["c-1"] }, complete: true }),
      act: async () => null, settled: async () => undefined,
      follow: () => () => undefined,
      status: () => status,
      onStatus: (run) => { listeners.add(run); return () => { listeners.delete(run); }; },
    };
    setCopyRuntimeForTests(runtimeForLink(link, { server: fallback }));
    const search = spyOn(reads, "search").mockImplementation(() => new Promise(() => undefined));
    const mounted = mountSearch();
    try {
      act(() => { mounted.get().setQuery("lantern"); });
      expect(mounted.get().deepSearch).toEqual({ kind: "pending", query: "lantern", asksServer: true });
      await act(async () => {
        status = { loaded: true, filled: true, caughtUp: false };
        for (const run of [...listeners]) run();
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect([...mounted.get().deepMatches]).toEqual(["c-1" as ConversationId]);
    } finally {
      search.mockRestore();
      mounted.unmount();
    }
  });
});

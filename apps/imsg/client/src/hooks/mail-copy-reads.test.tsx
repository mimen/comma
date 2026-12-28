import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ConvexProvider, ConvexProviderWithAuth, type ConvexReactClient } from "convex/react";
import { getFunctionName, type FunctionReference } from "convex/server";
import { JSDOM } from "jsdom";
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { pendingGuid } from "@shared/pending-send";
import type { ConversationId } from "@shared/types";
import { createCopyRuntime } from "@/device-copy/boot";
import type { CopyLink } from "@/device-copy/link";
import type { Answer, CopyStatus, Question } from "@/device-copy/port";
import { createSideBySide, LONG_DIFF_MS } from "@/device-copy/side-by-side";
import type { ConvexConversation, ConvexMessage } from "@/lib/convex-adapters";
import { resetCopyForTests, setCopyRuntimeForTests } from "@/lib/copy-start";
import { resetCopyOverlaysForTests } from "@/lib/copy-overlays";
import { mailSendActionsVia } from "@/lib/mail-send-optimistic";
import { resetTodaySnapshotForTests, setTodaySnapshotStorageForTests } from "@/lib/today-snapshot";
import { useEmailThread } from "./use-email-thread";
import { TodayProvider, useToday } from "./use-today";

/** Mail over the device copy with the live answers beside it, both of them moving. */

type PageArgs = { conversationId?: string; paginationOpts: { numItems: number; cursor: string | null } };

/** The server's side: rows newest first, cut into pages the way Convex does, where a page already read grows in place. */
function liveServer() {
  const rows = new Map<string, readonly unknown[]>();
  const values = new Map<string, unknown>();
  const ends = new Map<string, unknown>();
  const listeners = new Set<() => void>();
  const asked: string[] = [];
  /** Names held back, as a slow or silent connection does. */
  const held = new Set<string>();
  const answers = new Map<string, unknown>();
  const page = (name: string, args: PageArgs) => {
    const all = rows.get(name);
    if (!all) return undefined;
    const { cursor, numItems } = args.paginationOpts;
    const key = `${name}:${cursor}`;
    if (held.has(key)) return undefined;
    const start = cursor === null ? 0 : all.findIndex((row) => (row as { _id: string })._id === cursor) + 1;
    if (!ends.has(key)) ends.set(key, all[Math.min(start + numItems, all.length) - 1]);
    const end = all.findIndex((row) => (row as { _id: string })._id === (ends.get(key) as { _id: string } | undefined)?._id) + 1;
    const value = { page: all.slice(start, end), isDone: end >= all.length, continueCursor: (ends.get(key) as { _id: string } | undefined)?._id ?? "" };
    const text = JSON.stringify(value);
    const last = answers.get(key) as { text: string; value: unknown } | undefined;
    if (last?.text === text) return last.value;
    answers.set(key, { text, value });
    return value;
  };
  const client = {
    logger: { log: () => undefined, warn: () => undefined, error: () => undefined },
    watchQuery(ref: FunctionReference<"query">, args: PageArgs) {
      const name = getFunctionName(ref);
      return {
        onUpdate(run: () => void) {
          asked.push(name);
          listeners.add(run);
          return () => { listeners.delete(run); };
        },
        localQueryResult: () => args && "paginationOpts" in args ? page(name, args) : values.get(name),
        localQueryLogs: () => [],
        journal: () => undefined,
      };
    },
    mutation: async () => undefined,
    connectionState: () => ({ isWebSocketConnected: true, hasInflightRequests: false, timeOfOldestInflightRequest: null, hasEverConnected: true, connectionCount: 1, connectionRetries: 0, inflightMutations: 0, inflightActions: 0 }),
    subscribeToConnectionState: () => () => undefined,
    setAuth: (_fetch: unknown, onChange: (yes: boolean) => void) => { onChange(true); },
    clearAuth: () => undefined,
  } as unknown as ConvexReactClient;
  const tell = () => { for (const run of [...listeners]) run(); };
  return {
    client, asked, held,
    list: (name: string, next: readonly unknown[]) => { rows.set(name, next); tell(); },
    value: (name: string, next: unknown) => { values.set(name, next); tell(); },
    tell,
  };
}

/** The device's side. A question is answered by its function, and again when the test says the copy moved. */
function deviceCopy(answer: (question: Question) => unknown, start: CopyStatus = { loaded: true, filled: true, caughtUp: true }) {
  let status = start;
  const statusListeners = new Set<() => void>();
  const follows = new Set<{ question: Question; onAnswer: (answer: Answer) => void }>();
  const say = (question: Question): Answer => {
    const value = answer(question);
    return { value: value ?? null, complete: value !== undefined };
  };
  const link: CopyLink = {
    ask: async (question) => say(question),
    act: async () => null,
    follow: (question, onAnswer) => {
      const follow = { question, onAnswer };
      follows.add(follow);
      queueMicrotask(() => { if (follows.has(follow)) onAnswer(say(question)); });
      return () => { follows.delete(follow); };
    },
    status: () => status,
    onStatus: (run) => { statusListeners.add(run); return () => { statusListeners.delete(run); }; },
  };
  return {
    link,
    moved: () => { for (const { question, onAnswer } of [...follows]) onAnswer(say(question)); },
    setStatus: (next: CopyStatus) => { status = next; for (const run of statusListeners) run(); },
  };
}

function clock() {
  let time = Date.UTC(2026, 11, 24, 18);
  const timers = new Set<{ at: number; run: () => void }>();
  return {
    now: () => time,
    after: (ms: number, run: () => void) => {
      const timer = { at: time + ms, run };
      timers.add(timer);
      return () => { timers.delete(timer); };
    },
    advance: (ms: number) => {
      time += ms;
      for (const timer of [...timers]) if (timer.at <= time) { timers.delete(timer); timer.run(); }
    },
  };
}

const settle = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

async function withPage(run: (render: (element: ReactNode) => Promise<void>) => Promise<void>): Promise<void> {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
  const before = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, { window: dom.window, document: dom.window.document });
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await run(async (element) => { await act(async () => { root.render(element); await settle(); }); });
  } finally {
    await act(async () => { root.unmount(); });
    Object.assign(globalThis, before);
    dom.window.close();
  }
}

const signedIn = () => ({ isLoading: false, isAuthenticated: true, fetchAccessToken: async () => "token" });

const thread = (id: string, at: number, from = `${id}@example.test`): ConvexConversation => ({
  _id: id, platform: "gmail", accountId: "acct", displayName: id, isGroup: false, hasGroupPhoto: false, groupPhotoUrl: null,
  participants: [{ address: from, name: id }], isSpam: false, gmail: { threadId: `t-${id}`, subject: id, bulk: false },
  lastMessage: { guid: `m-${id}`, text: "hi", dateCreated: at, isFromMe: false }, unreadCount: 0,
  flags: { unresponded: true },
}) as unknown as ConvexConversation;

const email = (id: string, at: number, extra: object = {}): ConvexMessage => ({
  _id: id, _creationTime: at, guid: id, conversationId: "mail-1", dateCreated: at, isFromMe: false, text: id, platform: "gmail",
  gmail: { from: { address: "dana@example.test", name: "Dana" }, to: [], cc: [], blockedImages: 0 }, edited: false, retracted: false,
  reactions: [], isGroupEvent: false, mentions: [], attachmentGuids: [], sourceVersion: 1, attachments: [], ...extra,
}) as unknown as ConvexMessage;

const LIST = "comma/queries:listEmailThreads";
const MESSAGES = "comma/queries:listMessages";
const MAIL = "mail-1" as ConversationId;

/** The newest `count` messages, as the copy answers `messages`. */
const newest = (rows: readonly ConvexMessage[], count: number) => ({ rows: rows.slice(0, count), done: rows.length <= count });

/** Today's ranking is kept here, or the sealed store the app shares would be opened, without a key, for every later test file. */
beforeEach(() => {
  setTodaySnapshotStorageForTests({ getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined });
});

afterEach(() => {
  resetCopyForTests();
  resetCopyOverlaysForTests();
  resetTodaySnapshotForTests();
});

describe("the Mail list over the device copy", () => {
  /** Mail's list as the page shows it, over an inbox of 120 with the newest 50 live beside it. */
  async function withInbox(run: (inbox: {
    seen: () => ReturnType<typeof useToday>; server: ReturnType<typeof liveServer>; threads: ConvexConversation[];
    copyShows: (rows: ConvexConversation[]) => void; time: ReturnType<typeof clock>; sideBySide: ReturnType<typeof createSideBySide>;
  }) => Promise<void>, threads = Array.from({ length: 120 }, (_, i) => thread(`em-${i}`, 1_000_000 - i))) {
    const time = clock();
    const sideBySide = createSideBySide({ store: null, now: time.now, after: time.after, flushAfterMs: 0 });
    let held = threads;
    const copy = deviceCopy((question) => question.ask === "emailThreads" ? held : undefined);
    setCopyRuntimeForTests(createCopyRuntime(copy.link, sideBySide));
    const server = liveServer();
    server.list(LIST, threads);
    let seen!: ReturnType<typeof useToday>;
    function Probe() { seen = useToday(); return null; }
    await withPage(async (render) => {
      await render(createElement(ConvexProviderWithAuth, { client: server.client, useAuth: signedIn },
        createElement(TodayProvider, null, createElement(Probe))));
      await run({ seen: () => seen, server, threads, time, sideBySide, copyShows: (rows) => { held = rows; copy.moved(); } });
    });
  }
  const ids = (rows: readonly { _id: string }[]) => rows.map((row) => row._id);

  test("a new email the server shows first never takes the older threads off the list", async () => {
    await withInbox(async ({ seen, server, threads, copyShows }) => {
      expect(seen().emailThreads).toHaveLength(120);
      const next = [thread("em-new", 2_000_000), ...threads];
      await act(async () => { server.list(LIST, next); await settle(); });
      // The copy is a moment behind. The new thread shows, and every thread that was there still does.
      expect(ids(seen().emailThreads)).toEqual(ids(next));
      await act(async () => { copyShows(next); await settle(); });
      expect(ids(seen().emailThreads)).toEqual(ids(next));
    });
  });

  test("a thread archived on the server leaves the list while the copy catches up, and only that thread", async () => {
    await withInbox(async ({ seen, server, threads }) => {
      const next = threads.filter((row) => row._id !== "em-3");
      await act(async () => { server.list(LIST, next); await settle(); });
      expect(ids(seen().emailThreads)).toEqual(ids(next));
    });
  });

  test("a wrong thread past the first 50 is found and falls back", async () => {
    await withInbox(async ({ seen, time, sideBySide, copyShows, threads }) => {
      const wrong = threads.map((row, i) => i === 80 ? { ...row, displayName: "stale name" } : row);
      await act(async () => { copyShows(wrong); await settle(); });
      for (let i = 0; i < 2; i++) await act(async () => { time.advance(LONG_DIFF_MS + 100); await settle(); });
      expect(seen().emailThreads[80]!.displayName).toBe("em-80");
      expect(sideBySide.isFallenBack()).toBe(true);
    });
  });

  test("Today ranks the emails among the newest 50 threads, not the whole inbox the copy holds", async () => {
    await withInbox(async ({ seen, threads }) => {
      expect(seen().emailThreads).toHaveLength(120);
      expect(seen().mail.map((chat) => chat.conversationId as string)).toEqual(ids(threads.slice(0, 50)));
    });
  });

  test("a sender deep in the inbox does not start loading remote images by itself", async () => {
    const threads = Array.from({ length: 120 }, (_, i) => thread(`em-${i}`, 1_000_000 - i, i >= 60 && i < 63 ? "list@example.test" : undefined));
    await withInbox(async ({ seen }) => {
      // The live list, as before: its loaded page holds none of the sender's threads.
      expect(seen().regularSenders.has("list@example.test")).toBe(false);
      // Mail asks for more at the end of its list, and then those threads count, as they did.
      await act(async () => { seen().loadMoreEmailThreads(50); await settle(); });
      expect(seen().regularSenders.has("list@example.test")).toBe(true);
    }, threads);
  });

  test("the first load-more Mail was given still works after the inbox has changed", async () => {
    const threads = Array.from({ length: 120 }, (_, i) => thread(`em-${i}`, 1_000_000 - i, i >= 60 && i < 63 ? "list@example.test" : undefined));
    await withInbox(async ({ seen, server, copyShows }) => {
      const first = seen().loadMoreEmailThreads;
      const next = [thread("em-new", 2_000_000), ...threads];
      await act(async () => { server.list(LIST, next); copyShows(next); await settle(); });
      expect(seen().loadMoreEmailThreads).toBe(first);
      await act(async () => { first(50); await settle(); });
      expect(seen().regularSenders.has("list@example.test")).toBe(true);
    }, threads);
  });

  test("a difference that lasts trips the 10 second fallback and shows the live list", async () => {
    await withInbox(async ({ seen, time, sideBySide, copyShows, threads }) => {
      await act(async () => { copyShows(threads.map((row, i) => i === 4 ? { ...row, displayName: "stale name" } : row)); await settle(); });
      expect(seen().emailThreads[4]!.displayName).toBe("em-4");
      await act(async () => { time.advance(LONG_DIFF_MS + 100); await settle(); });
      expect(sideBySide.isFallenBack()).toBe(true);
      expect(seen().emailThreads[4]!.displayName).toBe("em-4");
      expect(seen().emailThreads).toHaveLength(120);
      expect(seen().emailThreadsStatus).toBe("Exhausted");
    });
  });

});

describe("an email thread over the device copy", () => {
  /** The reader's hook over one thread, with the copy and the server each holding their own rows. */
  async function withThread(rows: ConvexMessage[], run: (reader: {
    seen: () => ReturnType<typeof useEmailThread>; renders: ReturnType<typeof useEmailThread>[]; server: ReturnType<typeof liveServer>;
    copy: ReturnType<typeof deviceCopy>; copyHolds: (rows: ConvexMessage[]) => void; time: ReturnType<typeof clock>;
    sideBySide: ReturnType<typeof createSideBySide>; list: (row: ConvexConversation | undefined) => Promise<void>;
  }) => Promise<void>, status?: CopyStatus, listed?: ConvexConversation) {
    const time = clock();
    const sideBySide = createSideBySide({ store: null, now: time.now, after: time.after, flushAfterMs: 0 });
    let held = rows;
    const row = thread(MAIL, 5_000);
    const copy = deviceCopy((question) => question.ask === "messages" ? newest(held, question.count)
      : question.ask === "conversation" ? row : undefined, status);
    setCopyRuntimeForTests(createCopyRuntime(copy.link, sideBySide));
    const server = liveServer();
    server.list(MESSAGES, rows);
    const renders: ReturnType<typeof useEmailThread>[] = [];
    function Probe({ row: given }: { row: ConvexConversation | undefined }) { renders.push(useEmailThread(MAIL, given)); return null; }
    await withPage(async (render) => {
      const show = (given: ConvexConversation | undefined) => render(createElement(ConvexProvider, { client: server.client }, createElement(Probe, { row: given })));
      await show(listed);
      await run({ seen: () => renders.at(-1)!, renders, server, copy, time, sideBySide, list: show, copyHolds: (next) => { held = next; copy.moved(); } });
    });
  }
  const mails = (count: number) => Array.from({ length: count }, (_, i) => email(`e-${count - i}`, (count - i) * 1_000));
  const guids = (messages: readonly { guid: string }[]) => messages.map((message) => message.guid);

  test("a wrong email is corrected at once and trips the fallback after 10 seconds", async () => {
    const rows = mails(3);
    await withThread(rows, async ({ seen, copyHolds, time, sideBySide }) => {
      await act(async () => { copyHolds([email("ghost", 9_000), ...rows]); await settle(); });
      expect(guids(seen().messages)).toEqual(["e-1", "e-2", "e-3"]);
      expect(sideBySide.isFallenBack()).toBe(false);
      await act(async () => { time.advance(LONG_DIFF_MS + 100); await settle(); });
      expect(sideBySide.isFallenBack()).toBe(true);
      expect(guids(seen().messages)).toEqual(["e-1", "e-2", "e-3"]);
    });
  });

  test("archiving the open thread never leaves the reader without its conversation", async () => {
    const listed = thread(MAIL, 5_000);
    await withThread(mails(2), async ({ renders, list }) => {
      expect(renders.at(-1)!.conversation?._id).toBe(listed._id);
      const from = renders.length;
      // Archive takes the thread out of the inbox list the reader was handed its row from.
      await list(undefined);
      // Without it the Archive button goes, and an email with images loads again with them blocked.
      expect(renders.slice(from).map((shown) => shown.conversation?._id as string)).toEqual(renders.slice(from).map(() => MAIL));
    }, undefined, listed);
  });

  test("an email that arrives in a long thread doesn't push the oldest one shown off the page", async () => {
    const rows = mails(30);
    await withThread(rows, async ({ seen, server, copyHolds }) => {
      const before = guids(seen().messages);
      expect(before).toHaveLength(25);
      const next = [email("e-31", 31_000), ...rows];
      await act(async () => { server.list(MESSAGES, next); copyHolds(next); await settle(); });
      expect(guids(seen().messages)).toEqual([...before, "e-31"]);
    });
  });

  test("rows the server has answered are still corrected after the copy has paged further back", async () => {
    const rows = mails(120);
    await withThread(rows, async ({ seen, server, copyHolds, time, sideBySide }) => {
      server.held.add(`${MESSAGES}:e-96`);
      // Two presses while the server's second page is on its way: the copy answers both, the server hears one.
      await act(async () => { seen().loadMore(25); await settle(); });
      await act(async () => { seen().loadMore(25); await settle(); });
      expect(seen().messages).toHaveLength(75);
      server.held.clear();
      await act(async () => { server.tell(); await settle(); });
      // The copy now misses an edit the server has.
      const edited = rows.map((row, i) => i === 1 ? email(row.guid, row.dateCreated, { text: "edited" }) : row);
      await act(async () => { server.list(MESSAGES, edited); copyHolds(rows); await settle(); });
      expect(seen().messages.find((message) => message.guid === "e-119")!.text).toBe("edited");
      await act(async () => { time.advance(LONG_DIFF_MS + 100); await settle(); });
      expect(sideBySide.isFallenBack()).toBe(true);
    });
  });

  test("Discard and Retry on a reply that didn't go out show at once while the copy is behind, and roll back if refused", async () => {
    const failed = (key: string, at: number) => email(pendingGuid(key), at, { sendState: "failed", isFromMe: true });
    const rows = [failed("k-2", 4_000), failed("k-1", 3_000), ...mails(2)];
    await withThread(rows, async ({ seen }) => {
      const answers: { resolve: () => void; reject: (error: Error) => void }[] = [];
      const send = mailSendActionsVia({ mutation: () => new Promise((resolve, reject) => { answers.push({ resolve: () => resolve(undefined as never), reject }); }) });
      let refused = false;
      let retried!: Promise<void>;
      await act(async () => {
        void send.cancel("k-1").catch(() => { refused = true; });
        retried = send.retry("k-2", "k-3");
        await settle();
      });
      expect(guids(seen().messages)).toEqual(["e-1", "e-2", pendingGuid("k-2")]);
      expect(seen().messages.at(-1)!.sendState).toBe("queued");
      await act(async () => { answers[0]!.reject(new Error("refused")); answers[1]!.resolve(); await retried; await settle(); });
      expect(refused).toBe(true);
      expect(guids(seen().messages)).toEqual(["e-1", "e-2", pendingGuid("k-1"), pendingGuid("k-2")]);
    }, { loaded: true, filled: true, caughtUp: false });
  });

});


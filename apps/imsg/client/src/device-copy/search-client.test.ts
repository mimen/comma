import { afterEach, describe, expect, test } from "bun:test";
import type { ChatSummary, Contact, ConversationId } from "@shared/types";
import { createCopyRuntime } from "./boot";
import type { CopyLink } from "./link";
import type { CopyStatus, Question } from "./port";
import { SearchIndex, fold } from "./search";
import {
  localDirectoryContacts,
  mergeContacts,
  searchConversationIdsFromCopy,
  searchMessagesFromCopy,
  type ServerSearchFallback,
} from "./search-client";
import { createSideBySide, LONG_DIFF_MS } from "./side-by-side";
import { createTurns, onSearchOutdated, resetCopyForTests, setCopyRuntimeForTests } from "@/lib/copy-start";
import { messageToMessage, type ConvexSearchMessage } from "@/lib/convex-adapters";

function makeSearchRow(
  id: string,
  conversationId: string,
  dateCreated: number,
  text: string,
  platform: "imessage" | "slack" | "gmail" = "imessage",
): ConvexSearchMessage {
  return {
    _id: id as ConvexSearchMessage["_id"],
    _creationTime: dateCreated,
    guid: id,
    conversationId: conversationId as ConversationId,
    chatGuid: `chat-${conversationId}`,
    dateCreated,
    isFromMe: false,
    text,
    ...(platform === "imessage" ? { service: "iMessage" as const } : {}),
    platform,
    error: 0,
    edited: false,
    retracted: false,
    isTapback: false,
    reactions: [],
    isGroupEvent: false,
    mentions: [],
    attachmentGuids: [],
    sourceVersion: 1,
  };
}

function makeIndexedCopy(
  rows: readonly ConvexSearchMessage[],
  opts: {
    status?: CopyStatus;
    complete?: boolean;
    fail?: boolean;
    fallenBack?: boolean;
  } = {},
) {
  const index = new SearchIndex();
  const byId = new Map<string, ConvexSearchMessage>();
  for (const row of rows) {
    byId.set(row.guid, row);
    index.load({
      id: row.guid,
      conversationId: row.conversationId,
      date: row.dateCreated,
      created: row._creationTime,
      text: fold(row.text ?? ""),
      fromMe: row.isFromMe,
      platform: row.platform ?? "imessage",
    });
  }

  const status: CopyStatus = opts.status ?? { loaded: true, filled: true, caughtUp: true };
  const asked: Question[] = [];
  const link: CopyLink = {
    ask: async (question) => {
      asked.push(question);
      if (opts.fail) throw new Error("worker unavailable");
      if (question.ask !== "search") return { value: null, complete: false };
      if (opts.complete === false) return { value: { rows: [], total: 0, conversationIds: [] }, complete: false };
      const hit = index.search(
        question.query,
        {
          conversationId: question.conversationId,
          from: question.from,
          platform: question.platform,
          exceptPlatform: question.exceptPlatform,
        },
        question.count,
      );
      return {
        value: {
          rows: hit.ids.map((entry) => byId.get(entry.id)!),
          total: hit.total,
          conversationIds: hit.conversationIds,
        },
        complete: true,
      };
    },
    act: async () => null,
    follow: () => () => undefined,
    status: () => status,
    onStatus: () => () => undefined,
  };

  let clock = 1_000;
  const timers: Array<() => void> = [];
  const sideBySide = createSideBySide({
    // Its own, or a fall back planted here would last for every test file after this one.
    store: null,
    now: () => clock,
    after: (_ms, run) => {
      timers.push(run);
      return () => undefined;
    },
  });
  if (opts.fallenBack) {
    sideBySide.compare({ key: "k", copyValue: "a", liveValue: "b", ready: true });
    clock += LONG_DIFF_MS + 1;
    for (const run of timers.splice(0)) run();
  }
  const runtime = createCopyRuntime(link, sideBySide);
  setCopyRuntimeForTests(runtime);
  return { asked, link, runtime };
}

function makeChat(
  id: string,
  displayName: string,
  participants: Array<{ address: string; name: string | null }>,
  opts: { isGroup?: boolean; favorite?: boolean } = {},
): ChatSummary {
  return {
    conversationId: id as ConversationId,
    route: { platform: "imessage", accountId: null, imessage: { chatGuid: `iMessage;-;${id}` } },
    displayName,
    kind: opts.isGroup ? "group" : "dm",
    isGroup: opts.isGroup ?? false,
    hasGroupPhoto: false,
    groupPhotoUrl: null,
    participants: participants.map((p) => ({ ...p, photoUrl: null })),
    known: true,
    contactsAvailable: true,
    isSpam: false,
    lastMessage: null,
    unreadCount: 0,
    firstUnreadAt: null,
    flags: { unresponded: false, waiting: false, unread: false, mutedUnresponded: false, pinned: false },
    muted: false,
    ...(opts.favorite ? { crm: { is_favorite: true } } : {}),
  } as ChatSummary;
}

afterEach(() => {
  resetCopyForTests();
});

describe("searchMessagesFromCopy", () => {
  test("reads the device copy newest-first, matches every word on 1+ chars, and skips serverSearch", async () => {
    const rows = [
      makeSearchRow("m-old", "c-1", 1000, "lemon tart recipe"),
      makeSearchRow("m-mid", "c-2", 2000, "only lemon here"),
      makeSearchRow("m-new", "c-3", 3000, "fresh tart with lemon zest"),
      makeSearchRow("m-gmail", "c-mail", 4000, "lemon tart invoice", "gmail"),
    ];
    const { asked } = makeIndexedCopy(rows);
    let serverCalls = 0;
    const serverFallback: ServerSearchFallback = async () => {
      serverCalls += 1;
      return [];
    };

    const twoWords = await searchMessagesFromCopy("lemon tart", { count: 50 }, serverFallback);
    expect(twoWords.fromCopy).toBe(true);
    expect(serverCalls).toBe(0);
    expect(twoWords.total).toBe(3);
    expect(twoWords.hits.map((h) => h.guid)).toEqual(["m-gmail", "m-new", "m-old"]);
    expect(twoWords.conversationIds).toEqual(["c-mail", "c-3", "c-1"] as ConversationId[]);

    // 1-char query works immediately on device copy without waiting for 2 chars
    const singleChar = await searchMessagesFromCopy("z", { count: 50 }, serverFallback);
    expect(singleChar.fromCopy).toBe(true);
    expect(singleChar.hits.map((h) => h.guid)).toEqual(["m-new"]);
    expect(asked).toHaveLength(2);
  });

  test("paginates past 50 so every matching message is reachable in newest-first order", async () => {
    const rows = Array.from({ length: 120 }, (_, i) =>
      makeSearchRow(`m-${i + 1}`, `c-${(i % 70) + 1}`, (i + 1) * 1000, `alpha beta message #${i + 1}`),
    );
    makeIndexedCopy(rows);

    const page1 = await searchMessagesFromCopy("alpha beta", { count: 50 });
    expect(page1.fromCopy).toBe(true);
    expect(page1.total).toBe(120);
    expect(page1.hits).toHaveLength(50);
    expect(page1.hits[0]?.guid).toBe("m-120");
    expect(page1.hits[49]?.guid).toBe("m-71");
    expect(page1.conversationIds).toHaveLength(70);

    const page2 = await searchMessagesFromCopy("alpha beta", { count: 100 });
    expect(page2.hits).toHaveLength(100);
    expect(page2.hits[99]?.guid).toBe("m-21");

    const all = await searchMessagesFromCopy("alpha beta", { count: 120 });
    expect(all.hits).toHaveLength(120);
    expect(all.hits[119]?.guid).toBe("m-1");
  });

  test("respects conversationId, platform, and exceptPlatform filters", async () => {
    const rows = [
      makeSearchRow("m-im", "c-im", 3000, "concert tickets", "imessage"),
      makeSearchRow("m-sl", "c-sl", 2000, "concert tickets", "slack"),
      makeSearchRow("m-gm", "c-gm", 4000, "concert tickets", "gmail"),
    ];
    makeIndexedCopy(rows);

    const inThread = await searchMessagesFromCopy("concert", { count: 50, conversationId: "c-sl" as ConversationId });
    expect(inThread.hits.map((h) => h.guid)).toEqual(["m-sl"]);

    const gmailOnly = await searchMessagesFromCopy("concert", { count: 50, platform: "gmail" });
    expect(gmailOnly.hits.map((h) => h.guid)).toEqual(["m-gm"]);

    const nonMail = await searchMessagesFromCopy("concert", { count: 50, exceptPlatform: "gmail" });
    expect(nonMail.hits.map((h) => h.guid)).toEqual(["m-im", "m-sl"]);
  });

  test("falls back cleanly to serverSearch when copy is not filled, fallen back, incomplete, or errors", async () => {
    const serverHit = {
      ...makeSearchRow("srv-1", "c-srv", 9000, "server match"),
      sender: null,
      conversationId: "c-srv" as ConversationId,
    };
    const makeServer = () => {
      let calls = 0;
      const fn: ServerSearchFallback = async () => {
        calls += 1;
        return [serverHit as unknown as Awaited<ReturnType<ServerSearchFallback>>[number]];
      };
      return { fn, getCalls: () => calls };
    };

    // 1. Not filled
    makeIndexedCopy([], { status: { loaded: true, filled: false, caughtUp: false } });
    let srv = makeServer();
    let res = await searchMessagesFromCopy("server", { count: 50 }, srv.fn);
    expect(res.fromCopy).toBe(false);
    expect(srv.getCalls()).toBe(1);
    expect(res.hits.map((h) => h.guid)).toEqual(["srv-1"]);

    // 2. Fallen back
    makeIndexedCopy([], { fallenBack: true });
    srv = makeServer();
    res = await searchMessagesFromCopy("server", { count: 50 }, srv.fn);
    expect(res.fromCopy).toBe(false);
    expect(srv.getCalls()).toBe(1);

    // 3. Incomplete answer from copy
    makeIndexedCopy([], { complete: false });
    srv = makeServer();
    res = await searchMessagesFromCopy("server", { count: 50 }, srv.fn);
    expect(res.fromCopy).toBe(false);
    expect(srv.getCalls()).toBe(1);

    // 4. Worker error
    makeIndexedCopy([], { fail: true });
    srv = makeServer();
    res = await searchMessagesFromCopy("server", { count: 50 }, srv.fn);
    expect(res.fromCopy).toBe(false);
    expect(srv.getCalls()).toBe(1);

    // 5. Server fallback still skips 1-char queries
    srv = makeServer();
    res = await searchMessagesFromCopy("s", { count: 50 }, srv.fn);
    expect(res.fromCopy).toBe(false);
    expect(srv.getCalls()).toBe(0);
    expect(res.hits).toEqual([]);
    expect(res.searched, "nobody looked for the one letter").toBe(false);
  });

  test("tells an empty answer from none, and says when only the server can answer", async () => {
    let askedServer = 0;
    const ask = (server: ServerSearchFallback) => searchMessagesFromCopy("lemon", { count: 50 }, server, () => { askedServer++; });
    makeIndexedCopy([]);
    expect(await ask(async () => [])).toMatchObject({ fromCopy: true, searched: true, hits: [] });
    expect(askedServer).toBe(0);
    makeIndexedCopy([], { complete: false });
    expect(await ask(async () => [])).toMatchObject({ fromCopy: false, searched: true, hits: [] });
    expect(await ask(async () => { throw new Error("the server failed"); })).toMatchObject({ searched: false, hits: [] });
    expect(askedServer).toBe(2);
  });

  test("shows newest first when the server answers, too", async () => {
    const ranked = [makeSearchRow("m-old", "c-1", 1000, "lemon lemon"), makeSearchRow("m-new", "c-2", 3000, "lemon"), makeSearchRow("m-mid", "c-1", 2000, "a lemon")];
    makeIndexedCopy([], { complete: false });
    const result = await searchMessagesFromCopy("lemon", { count: 50 }, async () => ranked.map((row) => ({ ...messageToMessage(row), conversationId: row.conversationId })));
    expect(result.fromCopy).toBe(false);
    expect(result.hits.map((hit) => hit.guid)).toEqual(["m-new", "m-mid", "m-old"]);
    expect(result.conversationIds).toEqual(["c-2", "c-1"] as ConversationId[]);
  });
});

describe("letters typed faster than the copy answers", () => {
  const WORD = "lemon tart";
  /** The copy answers when it is told to. What it was asked, and one search per letter of `WORD`. */
  function typed() {
    const { link } = makeIndexedCopy([makeSearchRow("m-1", "c-1", 1000, "a lemon tart")]);
    const real = link.ask;
    const waiting: { query: string; answer: () => void }[] = [];
    let mayAnswer: (query: string) => boolean = () => false;
    link.ask = (question) => new Promise((resolve) => {
      const query = question.ask === "search" ? question.query : "";
      const answer = () => { void real(question).then(resolve); };
      if (mayAnswer(query)) answer(); else waiting.push({ query, answer });
    });
    const turns = createTurns();
    let askedServer = 0;
    const search = (query: string) => searchMessagesFromCopy(query, { count: 50 }, async () => [], () => { askedServer++; }, turns);
    return { waiting, search, answerNow: (may: typeof mayAnswer) => { mayAnswer = may; }, askedServer: () => askedServer };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

  test("the copy is asked for the first and the last, and the last gets its hits", async () => {
    const { waiting, search, answerNow, askedServer } = typed();
    const results = Array.from(WORD, (_, i) => search(WORD.slice(0, i + 1)));
    await settle();
    expect(waiting.map(({ query }) => query)).toEqual(["l"]);
    const [first] = waiting.splice(0);
    answerNow((query) => { waiting.push({ query, answer: () => undefined }); return true; });
    first!.answer();
    const answers = await Promise.all(results);
    expect(waiting.map(({ query }) => query)).toEqual([WORD]);
    expect(answers.map(({ searched }) => searched)).toEqual(answers.map((_, i) => i === 0 || i === answers.length - 1));
    expect(answers.at(-1)).toMatchObject({ fromCopy: true, total: 1 });
    expect(askedServer(), "an overtaken search asks nobody").toBe(0);
  });

  test("a search that is never answered holds up the next one for a second at most", async () => {
    const { waiting, search, answerNow } = typed();
    void search("lemon");
    await settle();
    expect(waiting).toHaveLength(1);
    answerNow(() => true);
    const started = performance.now();
    expect(await search(WORD)).toMatchObject({ fromCopy: true, total: 1 });
    expect(performance.now() - started).toBeLessThan(2_500);
    expect(await search(WORD)).toMatchObject({ fromCopy: true, total: 1 });
  });

  test("two search fields don't wait for each other", async () => {
    const { waiting, search } = typed();
    void search("lemon");
    void searchMessagesFromCopy("tart", { count: 50 }, undefined, undefined, createTurns());
    await settle();
    expect(waiting.map(({ query }) => query)).toEqual(["lemon", "tart"]);
  });
});

describe("searchConversationIdsFromCopy", () => {
  test("returns every matching conversation ID beyond 50 with count: 1", async () => {
    const rows = Array.from({ length: 75 }, (_, i) =>
      makeSearchRow(`gm-${i + 1}`, `thread-${i + 1}`, (i + 1) * 1000, "invoice paid", "gmail"),
    );
    const { asked } = makeIndexedCopy(rows);

    const ids = await searchConversationIdsFromCopy("invoice", { platform: "gmail" });
    expect(ids).toHaveLength(75);
    expect(ids?.[0]).toBe("thread-75" as ConversationId);
    expect(ids?.[74]).toBe("thread-1" as ConversationId);
    expect(asked[0]).toEqual({ ask: "search", query: "invoice", count: 1, platform: "gmail" });
  });

  test("returns null when copy is incomplete or unavailable", async () => {
    makeIndexedCopy([], { complete: false });
    expect(await searchConversationIdsFromCopy("invoice", { platform: "gmail" })).toBeNull();
  });
});

describe("a search beside what the copy has yet to take in", () => {
  /** A copy that holds one message, which the server then says is unsent. The test moves the clock of the comparison. */
  function besideAChange() {
    const listeners = new Set<() => void>();
    const tell = () => { for (const run of [...listeners]) run(); };
    let rows = [makeSearchRow("m-gone", "c-1", 1000, "lemon")];
    let status: CopyStatus = { loaded: true, filled: true, caughtUp: true };
    let [told, taken, arriving] = [0, 0, true];
    let asked = 0;
    const link: CopyLink = {
      ask: async () => {
        asked++;
        return { value: { rows, total: rows.length, conversationIds: rows.map((row) => row.conversationId) }, complete: true };
      },
      act: async () => null, follow: () => () => undefined, status: () => status,
      onStatus: (run) => { listeners.add(run); return () => { listeners.delete(run); }; },
      told: () => [told], hasTaken: ([seq]) => taken >= seq!, isArriving: () => arriving && taken < told,
    };
    let time = 0;
    const timers = new Map<() => void, number>();
    const beside = createSideBySide({ store: null, flushAfterMs: 0, now: () => time, after: (ms, run) => { timers.set(run, time + ms); return () => { timers.delete(run); }; } });
    const runtime = createCopyRuntime(link, beside, () => true);
    setCopyRuntimeForTests(runtime);
    const fromServer: string[] = [];
    const server: ServerSearchFallback = async (query) => { fromServer.push(query); return []; };
    return {
      asked: () => asked, fromServer,
      search: () => searchMessagesFromCopy("lemon", { count: 50 }, server),
      unsend: () => { told++; },
      takeIn: () => { taken = told; rows = []; tell(); },
      refuse: () => { arriving = false; },
      /** Behind for ten seconds while the server answers. */
      leaveBehind: () => {
        status = { ...status, caughtUp: false };
        tell();
        runtime.shouldUseCopy({ key: "conversations", copyValue: ["old"], liveValue: ["new"] });
        for (let i = 0; i < 10; i++) {
          time += 1_000;
          for (const [run, at] of [...timers]) if (at <= time && timers.delete(run)) run();
        }
      },
    };
  }

  test("a message unsent a moment ago is no hit: the search waits until the copy has heard of it", async () => {
    const copy = besideAChange();
    expect((await copy.search()).hits).toHaveLength(1);
    copy.unsend();
    const [found, ids] = [copy.search(), searchConversationIdsFromCopy("lemon")];
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(copy.asked()).toBe(1);
    copy.takeIn();
    expect(await found).toMatchObject({ hits: [], fromCopy: true });
    expect(await ids).toEqual([]);
    expect(copy.fromServer).toEqual([]);
  });

  test("an open search is asked again once the copy has taken in a deletion, once for a burst, and not after it closed", async () => {
    const copy = besideAChange();
    let shown = (await copy.search()).hits.length;
    let again = 0;
    const stop = onSearchOutdated(() => { again++; void copy.search().then(({ hits }) => { shown = hits.length; }); });
    copy.unsend();
    for (let i = 0; i < 5; i++) copy.takeIn();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect({ again, shown, fromServer: copy.fromServer }).toEqual({ again: 1, shown: 0, fromServer: [] });
    copy.takeIn();
    stop();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(again).toBe(1);
  });

  test("a copy that doesn't take it in is not waited for: the server is asked", async () => {
    const copy = besideAChange();
    copy.unsend();
    const found = copy.search();
    copy.refuse();
    expect(await found).toMatchObject({ fromCopy: false });
    expect(await searchConversationIdsFromCopy("lemon")).toBeNull();
    expect({ asked: copy.asked(), fromServer: copy.fromServer }).toEqual({ asked: 0, fromServer: ["lemon"] });
  });

  test("a copy left behind answers no search, and what it had found is searched again", async () => {
    const copy = besideAChange();
    let again = 0;
    const stop = onSearchOutdated(() => { again++; });
    copy.leaveBehind();
    expect(again).toBe(1);
    expect(await copy.search()).toMatchObject({ fromCopy: false });
    expect({ asked: copy.asked(), fromServer: copy.fromServer }).toEqual({ asked: 0, fromServer: ["lemon"] });
    stop();
  });
});

describe("localDirectoryContacts and mergeContacts", () => {
  test("matches contacts offline across accents, deduplicates normalized addresses, and merges remote hits", () => {
    const directory: ChatSummary[] = [
      makeChat("c-1", "José García", [{ address: "+1 (555) 123-4567", name: "José García" }], { favorite: true }),
      makeChat("c-2", "Group", [
        { address: "+15551234567", name: "Jose Garcia" },
        { address: "alex@example.com", name: "Alex Rivera" },
      ], { isGroup: true }),
    ];

    const local = localDirectoryContacts(directory, "jose", 6);
    expect(local).toEqual([{ address: "+1 (555) 123-4567", name: "José García", is_favorite: true }]);

    const remote: Contact[] = [
      { address: "+15551234567", name: "José García" },
      { address: "jose.other@example.com", name: "Jose Other" },
    ];
    const merged = mergeContacts(local, remote, 6);
    expect(merged).toEqual([
      { address: "+15551234567", name: "José García" },
      { address: "jose.other@example.com", name: "Jose Other" },
    ]);
  });
});

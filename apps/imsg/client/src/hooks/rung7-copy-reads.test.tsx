import { afterEach, describe, expect, test } from "bun:test";
import { ConvexProvider, ConvexProviderWithAuth, type ConvexReactClient } from "convex/react";
import { getFunctionName, type FunctionReference } from "convex/server";
import { JSDOM } from "jsdom";
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { ConversationId } from "@shared/types";
import { createCopyRuntime } from "@/device-copy/boot";
import type { CopyLink } from "@/device-copy/link";
import type { Answer, CopyStatus, Question } from "@/device-copy/port";
import { createSideBySide } from "@/device-copy/side-by-side";
import type { ConvexConversation, ConvexMessage } from "@/lib/convex-adapters";
import { resetCopyForTests, setCopyRuntimeForTests } from "@/lib/copy-start";
import { addCopyOverlay, resetCopyOverlaysForTests } from "@/lib/copy-overlays";
import { rowAfter } from "@/lib/row-after";
import { ChatDirectoryContext, useConversation } from "./use-chat-directory";
import { useEmailThread } from "./use-email-thread";
import { useMessages } from "./use-messages";
import { InboxMailProvider, useInboxMail } from "./use-inbox-mail";

function makeFakeCopy(initialStatus: CopyStatus = { loaded: true, filled: true, caughtUp: true }) {
  const status = initialStatus;
  const followers = new Map<string, (answer: Answer) => void>();
  const answers = new Map<string, Answer>();
  const followed: Question[] = [];

  const link: CopyLink = {
    ask: async (question) => answers.get(JSON.stringify(question)) ?? { value: [], complete: false },
    act: async () => null,
    follow: (question, onAnswer) => {
      const key = JSON.stringify(question);
      followed.push(question);
      followers.set(key, onAnswer);
      const existing = answers.get(key);
      if (existing) queueMicrotask(() => onAnswer(existing));
      return () => { followers.delete(key); };
    },
    status: () => status,
    onStatus: () => () => undefined,
  };

  return {
    link,
    followed,
    setAnswer(question: Question, answer: Answer) {
      const key = JSON.stringify(question);
      answers.set(key, answer);
      followers.get(key)?.(answer);
    },
  };
}

function makeFakeConvex(connOverrides: Partial<{ isWebSocketConnected: boolean; hasEverConnected: boolean; connectionRetries: number }> = {}) {
  const values = new Map<string, unknown>();
  const listeners = new Map<string, Set<() => void>>();
  const watchedNames: string[] = [];

  const keyOf = (name: string, args: Record<string, unknown>) => `${name}:${JSON.stringify(args)}`;

  const client = {
    watchQuery(ref: FunctionReference<"query">, args: Record<string, unknown>) {
      const name = getFunctionName(ref);
      const key = keyOf(name, args);
      watchedNames.push(name);
      return {
        onUpdate(cb: () => void) {
          let set = listeners.get(key);
          if (!set) listeners.set(key, (set = new Set()));
          set.add(cb);
          return () => { set.delete(cb); };
        },
        localQueryResult: () => values.get(key),
        localQueryLogs: () => [],
        journal: () => undefined,
      };
    },
    watchPaginatedQuery(ref: FunctionReference<"query">, args: Record<string, unknown>) {
      const name = getFunctionName(ref);
      watchedNames.push(name);
      const key = keyOf(name, args);
      return {
        onUpdate(cb: () => void) {
          let set = listeners.get(key);
          if (!set) listeners.set(key, (set = new Set()));
          set.add(cb);
          return () => { set.delete(cb); };
        },
        localQueryResult: () => values.get(key),
        localQueryLogs: () => [],
      };
    },
    mutation: async () => undefined,
    connectionState: () => ({
      isWebSocketConnected: connOverrides.isWebSocketConnected ?? true,
      hasInflightRequests: false,
      timeOfOldestInflightRequest: null,
      hasEverConnected: connOverrides.hasEverConnected ?? true,
      connectionCount: 1,
      connectionRetries: connOverrides.connectionRetries ?? 0,
      inflightMutations: 0,
      inflightActions: 0,
    }),
    subscribeToConnectionState: () => () => undefined,
    setAuth: () => undefined,
    clearAuth: () => undefined,
  } as unknown as ConvexReactClient;

  return {
    client,
    watchedNames,
    setQuery(name: string, args: Record<string, unknown>, value: unknown) {
      const key = keyOf(name, args);
      values.set(key, value);
      for (const cb of listeners.get(key) ?? []) cb();
    },
  };
}

function makeMailConv(id: string, displayName: string, subject: string, fromAddr: string): ConvexConversation {
  return {
    _id: id as ConvexConversation["_id"],
    platform: "gmail",
    accountId: "acct-gmail" as ConvexConversation["accountId"],
    displayName,
    isGroup: false,
    hasGroupPhoto: false,
    groupPhotoUrl: null,
    participants: [{ address: fromAddr, name: displayName }],
    known: true,
    isSpam: false,
    gmail: { threadId: `th-${id}`, subject, bulk: false },
    lastMessage: { guid: `m-${id}`, text: "hi", dateCreated: 2000, isFromMe: false },
    unreadCount: 1,
    flags: { unresponded: true, waiting: false, unread: true, mutedUnresponded: false, pinned: false },
  } as unknown as ConvexConversation;
}

function makeMailMsg(id: string, conversationId: string, date: number, text: string, html: string): ConvexMessage {
  return {
    _id: id as ConvexMessage["_id"],
    _creationTime: date,
    guid: id,
    conversationId: conversationId as ConvexMessage["conversationId"],
    dateCreated: date,
    isFromMe: false,
    text,
    platform: "gmail",
    gmail: {
      from: { address: "dana@example.com", name: "Dana" },
      to: [{ address: "me@example.com", name: "Me" }],
      cc: [],
      html,
      blockedImages: 0,
    },
    error: 0,
    edited: false,
    retracted: false,
    isTapback: false,
    reactions: [],
    isGroupEvent: false,
    mentions: [],
    attachmentGuids: [],
    sourceVersion: 1,
    attachments: [],
  } as unknown as ConvexMessage;
}

function makeSlackConv(id: string, displayName: string, isThread = false): ConvexConversation {
  return {
    _id: id as ConvexConversation["_id"],
    platform: "slack",
    accountId: "acct-slack" as ConvexConversation["accountId"],
    slack: { channelId: "C123", workspace: "AUF", ...(isThread ? { threadTs: "1700000000.000100" } : {}) },
    displayName,
    kind: isThread ? "thread" : "channel",
    isGroup: true,
    hasGroupPhoto: false,
    groupPhotoUrl: null,
    participants: [],
    known: true,
    isSpam: false,
    lastMessage: { guid: `m-${id}`, text: "latest", dateCreated: 3000, isFromMe: false },
    unreadCount: 0,
    flags: { unresponded: false, waiting: false, unread: false, mutedUnresponded: false, pinned: false },
  } as unknown as ConvexConversation;
}

function makeSlackMsg(
  id: string,
  conversationId: string,
  date: number,
  text: string,
  thread?: { conversationId: string; replyCount: number },
): ConvexMessage {
  return {
    _id: id as ConvexMessage["_id"],
    _creationTime: date,
    guid: id,
    conversationId: conversationId as ConvexMessage["conversationId"],
    dateCreated: date,
    isFromMe: false,
    text,
    platform: "slack",
    ...(thread ? { thread } : {}),
    error: 0,
    edited: false,
    retracted: false,
    isTapback: false,
    reactions: [],
    isGroupEvent: false,
    mentions: [],
    attachmentGuids: [],
    sourceVersion: 1,
    attachments: [],
  } as unknown as ConvexMessage;
}

function mount(element: ReactNode) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  (globalThis as unknown as { window: unknown }).window = dom.window;
  (globalThis as unknown as { document: unknown }).document = dom.window.document;
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(dom.window.document.getElementById("root")!);
  act(() => { root.render(element); });
  return {
    unmount() {
      act(() => { root.unmount(); });
      (globalThis as unknown as { window: unknown }).window = prevWindow;
      (globalThis as unknown as { document: unknown }).document = prevDocument;
      dom.window.close();
    },
  };
}

const useAuthenticated = () => ({ isLoading: false, isAuthenticated: true, fetchAccessToken: async () => "tok" });

afterEach(() => {
  resetCopyForTests();
});

describe("Rung 7: Mail and Slack threads", () => {
  test("InboxMailProvider shares device-copy emailThreads with MailWorkspace and skips duplicate subscriptions", async () => {
    const copy = makeFakeCopy();
    const sideBySide = createSideBySide({ now: () => 0, after: () => () => undefined });
    setCopyRuntimeForTests(createCopyRuntime(copy.link, sideBySide));

    const thread1 = makeMailConv("em-1", "Dana", "Invoice", "dana@example.com");
    const thread2 = makeMailConv("em-2", "Sam", "Schedule", "sam@example.com");
    copy.setAnswer({ ask: "emailThreads" }, { value: [thread1, thread2], complete: true });

    const convex = makeFakeConvex();
    let seen!: ReturnType<typeof useInboxMail>;
    function Consumer() {
      seen = useInboxMail();
      return null;
    }

    const mounted = mount(
      createElement(
        ConvexProviderWithAuth,
        { client: convex.client, useAuth: useAuthenticated },
        createElement(InboxMailProvider, null, createElement(Consumer)),
      ),
    );

    try {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(seen.emailThreads.map((t) => t._id as string)).toEqual(["em-1", "em-2"]);
      expect(seen.emailThreadsStatus).toBe("Exhausted");
      expect(seen.mail.map((m) => m.conversationId as string)).toEqual(["em-1", "em-2"]);
      expect(copy.followed).toContainEqual({ ask: "emailThreads" });
    } finally {
      mounted.unmount();
    }
  });

  test("useEmailThread reads decrypted gmail.html messages from device copy offline and paginates on loadMore", async () => {
    const copy = makeFakeCopy();
    const sideBySide = createSideBySide({ now: () => 0, after: () => () => undefined });
    setCopyRuntimeForTests(createCopyRuntime(copy.link, sideBySide));

    const convId = "em-thread" as ConversationId;
    const conv = makeMailConv(convId, "Dana", "Contract", "dana@example.com");
    const m2 = makeMailMsg("m-2", convId, 2000, "Second", "<p>Second HTML</p>");
    const m1 = makeMailMsg("m-1", convId, 1000, "First", "<p>First HTML</p>");
    copy.setAnswer({ ask: "messages", conversationId: convId, count: 25 }, { value: { rows: [m2], done: false }, complete: true });
    copy.setAnswer({ ask: "messages", conversationId: convId, count: 50 }, { value: { rows: [m2, m1], done: true }, complete: true });
    copy.setAnswer({ ask: "conversation", conversationId: convId }, { value: conv, complete: true });

    const convex = makeFakeConvex();
    let seen!: ReturnType<typeof useEmailThread>;
    function Consumer() {
      seen = useEmailThread(convId);
      return null;
    }

    const mounted = mount(createElement(ConvexProvider, { client: convex.client }, createElement(Consumer)));
    try {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(seen.conversation?._id as string).toBe(convId);
      expect(seen.status).toBe("CanLoadMore");
      expect(seen.messages.map((m) => m.gmail?.html)).toEqual(["<p>Second HTML</p>"]);

      await act(async () => {
        seen.loadMore(25);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(seen.status).toBe("Exhausted");
      expect(seen.messages.map((m) => m.guid)).toEqual(["m-1", "m-2"]);
    } finally {
      mounted.unmount();
    }
  });

  test("Slack channel and reply-thread conversations read from device copy offline with zero duplicate rows", async () => {
    const copy = makeFakeCopy();
    const sideBySide = createSideBySide({ now: () => 0, after: () => () => undefined });
    setCopyRuntimeForTests(createCopyRuntime(copy.link, sideBySide));

    const chanId = "sl-chan" as ConversationId;
    const threadId = "sl-thread" as ConversationId;
    const chanConv = makeSlackConv(chanId, "#ops", false);
    const threadConv = makeSlackConv(threadId, "Thread in #ops", true);

    const rootMsg = makeSlackMsg("s-root", chanId, 2000, "Deploy ready", { conversationId: threadId, replyCount: 2 });
    const reply1 = makeSlackMsg("s-r1", threadId, 2100, "Looks good");
    const reply2 = makeSlackMsg("s-r2", threadId, 2200, "Shipping now");

    copy.setAnswer({ ask: "conversation", conversationId: chanId }, { value: chanConv, complete: true });
    copy.setAnswer({ ask: "conversation", conversationId: threadId }, { value: threadConv, complete: true });
    copy.setAnswer({ ask: "messages", conversationId: chanId, count: 50 }, { value: { rows: [rootMsg], done: true }, complete: true });
    copy.setAnswer({ ask: "messages", conversationId: threadId, count: 50 }, { value: { rows: [reply2, reply1], done: true }, complete: true });

    const convex = makeFakeConvex();
    // Simulate overlapping live messageWindow returning reply2 too — must produce zero duplicates
    convex.setQuery("comma/history:messageWindow", { conversationId: threadId, before: 3001 }, [reply2]);

    let chanResult!: ReturnType<typeof useMessages>;
    let threadResult!: ReturnType<typeof useMessages>;
    let threadSummary!: ReturnType<typeof useConversation>;
    function Consumer() {
      chanResult = useMessages(chanId, null);
      threadSummary = useConversation(threadId);
      threadResult = useMessages(threadId, null);
      return null;
    }

    const mounted = mount(
      createElement(
        ConvexProvider,
        { client: convex.client },
        createElement(ChatDirectoryContext.Provider, { value: [] }, createElement(Consumer)),
      ),
    );

    try {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(chanResult.loading).toBe(false);
      expect(chanResult.messages).toHaveLength(1);
      expect(chanResult.messages[0]?.thread).toEqual({ conversationId: threadId, replyCount: 2 });

      expect(threadSummary?.conversationId).toBe(threadId);
      expect(threadResult.loading).toBe(false);
      expect(threadResult.messages.map((m) => m.guid)).toEqual(["s-r1", "s-r2"]);
    } finally {
      mounted.unmount();
    }
  });

  test("useEmailThread reflects in-flight settle overlay on copyConv and rolls back cleanly on rejection", async () => {
    const convId = "mail-archive-1" as ConversationId;
    const mailConv = makeMailConv(convId, "Clara", "Contract", "clara@example.com");
    const mailMsg = makeMailMsg("m-mail-archive-1", convId, 2000, "Please review", "<p>Please review</p>");

    const copy = makeFakeCopy({ loaded: true, filled: true, caughtUp: true });
    copy.setAnswer({ ask: "messages", conversationId: convId, count: 25 }, { value: { rows: [mailMsg], done: true }, complete: true });
    copy.setAnswer({ ask: "conversation", conversationId: convId }, { value: mailConv, complete: true });

    const sideBySide = createSideBySide({ store: null, flushAfterMs: 0, now: () => 1_750_000_000_000 });
    setCopyRuntimeForTests(createCopyRuntime(copy.link, sideBySide));

    const convex = makeFakeConvex();
    convex.setQuery("comma/queries:getConversation", { conversationId: convId }, mailConv);

    let seen!: ReturnType<typeof useEmailThread>;
    function Reader() {
      // listedConversation is omitted (as happens in EmailReader when Archive removes the row from emailThreads)
      seen = useEmailThread(convId);
      return null;
    }

    const mounted = mount(
      createElement(
        ConvexProviderWithAuth,
        { client: convex.client, useAuth: useAuthenticated },
        createElement(Reader),
      ),
    );
    try {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(seen.conversation?.flags?.unresponded).toBe(true);

      // Simulate optimistic settle in flight: Convex getConversation + copy overlay both apply rowAfter.settle.
      let release!: () => void;
      await act(async () => {
        release = addCopyOverlay(convId, (row) => rowAfter.settle(row, mailConv.lastMessage?.guid));
        convex.setQuery("comma/queries:getConversation", { conversationId: convId }, rowAfter.settle(mailConv, mailConv.lastMessage?.guid));
      });
      expect(seen.conversation?.flags?.unresponded).toBeUndefined();
      expect(sideBySide.isFallenBack()).toBe(false);

      // Simulate rejection: both release overlay and restore live Convex row -> rolls back cleanly!
      await act(async () => {
        release();
        convex.setQuery("comma/queries:getConversation", { conversationId: convId }, mailConv);
      });
      expect(seen.conversation?.flags?.unresponded).toBe(true);
      const shortDiffs = Object.values(sideBySide.readRecord().days).reduce((sum, d) => sum + d.shortDiffs, 0);
      expect(shortDiffs).toBe(0);
    } finally {
      resetCopyOverlaysForTests();
      mounted.unmount();
    }
  });
});

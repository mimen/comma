import { afterEach, describe, expect, test } from "bun:test";
import { ConvexProvider, type ConvexReactClient } from "convex/react";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { ConversationId } from "@shared/types";
import { runtimeForLink } from "@/device-copy/fakes";
import { ChatDirectoryContext } from "./use-chat-directory";
import type { CopyLink } from "@/device-copy/link";
import type { Answer, CopyStatus, Question } from "@/device-copy/port";
import { resetCopyForTests, setCopyRuntimeForTests } from "@/lib/copy-start";
import type { ConvexMessage } from "@/lib/convex-adapters";
import { markOpenStart, openTimings } from "@/lib/open-timing";
import { useMessageWindow } from "./use-message-window";
import { useMessages } from "./use-messages";

type Rows = ConvexMessage[];

function makeRow(date: number, guid = `m-${date}`, text = guid): Rows[number] {
  return {
    _id: guid as Rows[number]["_id"],
    _creationTime: date,
    guid,
    conversationId: "conv-1" as Rows[number]["conversationId"],
    chatGuid: "iMessage;-;+15550001111",
    dateCreated: date,
    isFromMe: false,
    text,
    service: "iMessage",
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
  };
}

function makeConv(id: string, displayName: string) {
  return {
    _id: id,
    platform: "imessage",
    primaryChatGuid: "iMessage;-;+15550001111",
    displayName,
    isGroup: false,
    hasGroupPhoto: false,
    groupPhotoUrl: null,
    participants: [{ address: "+15550001111", name: displayName }],
    isSpam: false,
    lastMessage: { guid: "m-1", text: "hi", dateCreated: 1000, isFromMe: false },
    unreadCount: 0,
    flags: { unresponded: false, waiting: false, unread: false, mutedUnresponded: false, pinned: false },
  };
}

function makeFakeCopy(initialStatus: CopyStatus = { loaded: true, filled: true, caughtUp: true }) {
  let status = initialStatus;
  const statusListeners = new Set<() => void>();
  const followers = new Map<string, (answer: Answer) => void>();
  const answers = new Map<string, Answer>();
  const asked: Question[] = [];
  const followed: Question[] = [];

  const link: CopyLink = {
    ask: async (question) => {
      asked.push(question);
      return answers.get(JSON.stringify(question)) ?? { value: [], complete: false };
    },
    act: async () => null, settled: async () => undefined,
    follow: (question, onAnswer) => {
      const key = JSON.stringify(question);
      followed.push(question);
      followers.set(key, onAnswer);
      const existing = answers.get(key);
      if (existing) queueMicrotask(() => { if (followers.get(key) === onAnswer) onAnswer(existing); });
      return () => { followers.delete(key); };
    },
    status: () => status,
    onStatus: (run) => {
      statusListeners.add(run);
      return () => { statusListeners.delete(run); };
    },
  };

  return {
    link,
    asked,
    followed,
    setAnswer(question: Question, answer: Answer) {
      const key = JSON.stringify(question);
      answers.set(key, answer);
      followers.get(key)?.(answer);
    },
    setStatus(next: CopyStatus) {
      status = next;
      for (const listener of statusListeners) listener();
    },
  };
}

function withDom<T>(fn: (rootEl: HTMLElement) => Promise<T>): Promise<T> {
  const dom = new JSDOM("<div id='root'></div>");
  const globals = {
    window: globalThis.window,
    document: globalThis.document,
    requestAnimationFrame: globalThis.requestAnimationFrame,
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 1; },
  });
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  return fn(globalThis.document.getElementById("root")!).finally(() => {
    Object.assign(globalThis, globals);
    dom.window.close();
  });
}

afterEach(() => {
  resetCopyForTests();
});

describe("hooks reading from device copy", () => {
  test("useMessageWindow follows copy window when filled and follows older and newer pages without hitting Convex", async () => {
    await withDom(async (rootEl) => {
      const copy = makeFakeCopy({ loaded: true, filled: true, caughtUp: true });
      const convId = "conv-1" as ConversationId;
      const aroundRows = Array.from({ length: 80 }, (_, i) => makeRow(i + 11));
      copy.setAnswer({ ask: "window", conversationId: convId, around: 50 }, { value: aroundRows, complete: true });
      copy.setAnswer({ ask: "window", conversationId: convId, before: 11 }, { value: [makeRow(1)], complete: true });
      copy.setAnswer({ ask: "window", conversationId: convId, after: 90 }, { value: [makeRow(100)], complete: true });
      setCopyRuntimeForTests(runtimeForLink(copy.link));

      let convexQueries = 0;
      const client = {
        watchQuery: () => ({
          onUpdate: () => () => undefined,
          localQueryResult: () => undefined,
          journal: () => undefined,
        }),
        query: () => {
          convexQueries++;
          return Promise.resolve([]);
        },
      } as unknown as ConvexReactClient;

      let result: ReturnType<typeof useMessageWindow> | undefined;
      function Probe() {
        result = useMessageWindow(convId, { guid: "m-50", dateCreated: 50 });
        return null;
      }

      const root = createRoot(rootEl);
      try {
        await act(async () => {
          root.render(createElement(ConvexProvider, { client }, createElement(Probe)));
        });
        expect(result?.loading).toBe(false);
        expect(result?.messages).toHaveLength(80);
        expect(result?.hasMore).toBe(true);
        expect(result?.hasNewer).toBe(true);

        await act(async () => { result?.loadOlder(); result?.loadNewer(); });
        expect(result?.messages[0]?.guid).toBe("m-1");
        expect(result?.messages.at(-1)?.guid).toBe("m-100");
        expect(convexQueries).toBe(0);
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });

  test("the newest message page renders immediately, grows, and marks the open rendered", async () => {
    await withDom(async (rootEl) => {
      const copy = makeFakeCopy();
      const conversationId = "conv-1" as ConversationId;
      const latest = [makeRow(200), makeRow(100)];
      copy.setAnswer({ ask: "conversation", conversationId }, { value: makeConv(conversationId, "Fixture"), complete: true });
      copy.setAnswer({ ask: "window", conversationId, before: 1001 }, { value: [], complete: true });
      copy.setAnswer({ ask: "messages", conversationId, count: 50 }, { value: { rows: latest, done: false }, complete: true });
      copy.setAnswer({ ask: "messages", conversationId, count: 100 }, { value: { rows: [...latest, makeRow(50)], done: true }, complete: true });
      setCopyRuntimeForTests(runtimeForLink(copy.link));
      let result: ReturnType<typeof useMessages> | undefined;
      function Probe() { result = useMessages(conversationId, null); return null; }
      const root = createRoot(rootEl);
      markOpenStart(conversationId);
      try {
        await act(async () => { root.render(createElement(ChatDirectoryContext.Provider, { value: [] }, createElement(Probe))); });
        expect(result?.messages.map(({ guid }) => guid)).toEqual(["m-100", "m-200"]);
        expect(result?.loading).toBe(false);
        expect(result?.hasMore).toBe(true);
        expect(openTimings.some((timing) => timing.chat === conversationId && timing.freshMs !== null)).toBe(true);
        await act(async () => { result?.loadOlder(); });
        expect(result?.messages.map(({ guid }) => guid)).toEqual(["m-50", "m-100", "m-200"]);
        expect(result?.hasMore).toBe(false);
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });
});

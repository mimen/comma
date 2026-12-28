import { afterEach, expect, test } from "bun:test";
import { ConvexProvider, type ConvexReactClient } from "convex/react";
import { getFunctionName, type FunctionReference } from "convex/server";
import { JSDOM } from "jsdom";
import { act, createElement, useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { pendingGuid } from "@shared/pending-send";
import type { ChatSummary, ConversationId, Message } from "@shared/types";
import { runtimeForLink } from "@/device-copy/fakes";
import { serverAnswers } from "@/device-copy/from-server";
import type { Answer, Question } from "@/device-copy/port";
import { resetCopyForTests, setCopyRuntimeForTests } from "@/lib/copy-start";
import { pendingSends, useDirectoryWithPendingSends } from "@/lib/pending-sends";
import { ChatDirectoryContext } from "./use-chat-directory";
import { useJump } from "./use-jump";
import { useMessages, type JumpTarget, type ThreadMessages } from "./use-messages";

const CONVERSATION = "conv-jump" as ConversationId;
const row = (at: number) => ({
  _id: `m-${at}`, _creationTime: at, guid: `m-${at}`, conversationId: CONVERSATION, chatGuid: "chat", dateCreated: at, isFromMe: false, text: `m-${at}`,
  service: "iMessage", error: 0, edited: false, retracted: false, isTapback: false, reactions: [], isGroupEvent: false, mentions: [], attachmentGuids: [],
  sourceVersion: 1, attachments: [],
});
const newestFirst = Array.from({ length: 300 }, (_, i) => row(300 - i));
const answer = (question: Question): Answer => {
  if (question.ask === "messages") return { value: { rows: newestFirst.slice(0, question.count), done: false }, complete: true };
  if (question.ask === "window" && question.around !== undefined) {
    const around = question.around;
    return { value: newestFirst.filter((message) => Math.abs(message.dateCreated - around) <= 40).reverse(), complete: true };
  }
  return { value: null, complete: false };
};

afterEach(() => {
  pendingSends.retain(CONVERSATION, () => false);
  resetCopyForTests();
});

test("a message sent from an old search hit shows under the newest ones, and the same hit jumps again", async () => {
  const dom = new JSDOM("<div id='root'></div>");
  const before = { window: globalThis.window, document: globalThis.document, requestAnimationFrame: globalThis.requestAnimationFrame };
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, requestAnimationFrame: (run: FrameRequestCallback) => { run(0); return 1; } });
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  setCopyRuntimeForTests(runtimeForLink({
    ask: async (question) => answer(question), act: async () => null, settled: async () => undefined, status: () => ({ loaded: true, filled: true, caughtUp: false }), onStatus: () => () => undefined,
    follow: (question, onAnswer) => { queueMicrotask(() => onAnswer(answer(question))); return () => undefined; },
  }));
  const client = { watchQuery: () => ({ onUpdate: () => () => undefined, localQueryResult: () => undefined, journal: () => undefined }) } as unknown as ConvexReactClient;
  let shown: Message[] = [];
  let leave!: () => void;
  function Thread({ opened }: { opened: JumpTarget | null }) {
    const jump = useJump(opened);
    shown = useMessages(CONVERSATION, jump.target).messages;
    leave = jump.leave;
    return null;
  }
  const root = createRoot(dom.window.document.getElementById("root")!);
  const open = (opened: JumpTarget | null) => act(async () => {
    root.render(createElement(ConvexProvider, { client }, createElement(ChatDirectoryContext.Provider, { value: [] }, createElement(Thread, { opened }))));
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  const hit = () => ({ guid: "m-100", dateCreated: 100 });
  try {
    const first = hit();
    await open(first);
    expect(shown.at(-1)?.guid).toBe("m-140");
    await act(async () => {
      pendingSends.upsert(CONVERSATION, { ...(shown[0] as Message), guid: "temp-key", clientKey: "key", text: "on my way", isFromMe: true, dateCreated: 9_000, sendState: "queued" });
      leave();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(shown.slice(-2).map((message) => message.text)).toEqual(["m-300", "on my way"]);
    await open(first);
    expect(shown.at(-1)?.text, "another render of the same opening stays there").toBe("on my way");
    await open(hit());
    expect(shown.some((message) => message.guid === "m-100")).toBe(true);
    expect(shown.at(-1)?.guid).toBe("m-140");
  } finally {
    await act(async () => { root.unmount(); });
    Object.assign(globalThis, before);
    dom.window.close();
  }
});

const listed: ChatSummary = {
  conversationId: CONVERSATION, route: { platform: "imessage", accountId: null, imessage: { chatGuid: "chat" } }, displayName: "Listed",
  kind: "dm", isGroup: false, known: true, isSpam: false, participants: [], unreadCount: 0, firstUnreadAt: null,
  lastMessage: { guid: "m-300", text: "m-300", dateCreated: 300, isFromMe: false, senderName: null, hasAttachments: false },
  flags: { unresponded: true, waiting: false, unread: false, mutedUnresponded: false, pinned: false },
};
const chats = [listed];

for (const kind of ["file", "text"] as const) {
  test(`a ${kind} sent from a search hit shows at once under the newest messages, with the server still to answer`, async () => {
    const dom = new JSDOM("<div id='root'></div>");
    const before = { window: globalThis.window, document: globalThis.document, requestAnimationFrame: globalThis.requestAnimationFrame };
    Object.assign(globalThis, { window: dom.window, document: dom.window.document, requestAnimationFrame: (run: FrameRequestCallback) => { run(0); return 1; } });
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    const pageAround = newestFirst.slice(0, 71).reverse();
    const newestPage = newestFirst.slice(0, 40).reverse();
    // The server has answered for the page around the hit and for the newest page, and says nothing more.
    const held = (ref: FunctionReference<"query">, args: { around?: number; before?: number }) => {
      if (getFunctionName(ref) !== "comma/history:messageWindow") return undefined;
      if (args.around === 270) return pageAround;
      return args.before === 301 ? newestPage : undefined;
    };
    const client = { watchQuery: (ref: FunctionReference<"query">, args: { around?: number; before?: number }) =>
      ({ onUpdate: () => () => undefined, localQueryResult: () => held(ref, args), journal: () => undefined }) } as unknown as ConvexReactClient;
    setCopyRuntimeForTests(runtimeForLink(null, { server: serverAnswers(client) }));
    let thread!: ThreadMessages;
    let leave!: () => void;
    /** What was on screen after each draw since the hit was left. */
    const drawn: string[][] = [];
    const opened = { guid: "m-270", dateCreated: 270 };
    function Thread() {
      const jump = useJump(opened);
      thread = useMessages(CONVERSATION, jump.target);
      leave = jump.leave;
      useEffect(() => { if (!jump.target) drawn.push(thread.messages.map((message) => message.guid)); });
      return null;
    }
    const Directory = ({ children }: { children?: ReactNode }) =>
      createElement(ChatDirectoryContext.Provider, { value: useDirectoryWithPendingSends(chats) }, children);
    const root = createRoot(dom.window.document.getElementById("root")!);
    const bubble = (key: string): Message => ({ ...(thread.messages[0] as Message), guid: pendingGuid(key), clientKey: key, text: "", isFromMe: true, dateCreated: 9_000, sendState: "sending" });
    try {
      await act(async () => { root.render(createElement(ConvexProvider, { client }, createElement(Directory, null, createElement(Thread)))); });
      expect(thread.messages.some((message) => message.guid === "m-270")).toBe(true);
      // The composer holds on to these while it uploads, through the draw that leaves the hit.
      const { upsert, replaceTemp, remove } = thread;
      const sent = bubble("one");
      await act(async () => {
        if (kind === "file") upsert(sent);
        else pendingSends.upsert(CONVERSATION, sent);
        leave();
      });
      expect(drawn.length).toBeGreaterThan(0);
      for (const guids of drawn) expect(guids.slice(-2)).toEqual(["m-300", sent.guid]);
      if (kind === "text") return;

      const landed = { ...sent, guid: "real-one", sendState: undefined, dateCreated: 9_001 };
      await act(async () => { replaceTemp(sent.guid, landed); });
      expect(thread.messages.slice(-2).map((message) => message.guid)).toEqual(["m-300", "real-one"]);
      const failed = bubble("two");
      await act(async () => { upsert(failed); });
      expect(thread.messages.at(-1)?.guid).toBe(failed.guid);
      await act(async () => { remove(failed.guid); });
      expect(thread.messages.slice(-2).map((message) => message.guid)).toEqual(["m-300", "real-one"]);
    } finally {
      await act(async () => { root.unmount(); });
      Object.assign(globalThis, before);
      dom.window.close();
    }
  });
}

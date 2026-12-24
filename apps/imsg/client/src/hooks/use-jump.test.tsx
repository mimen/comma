import { afterEach, expect, test } from "bun:test";
import { ConvexProvider, type ConvexReactClient } from "convex/react";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { ConversationId, Message } from "@shared/types";
import { createCopyRuntime } from "@/device-copy/boot";
import type { Answer, Question } from "@/device-copy/port";
import { resetCopyForTests, setCopyRuntimeForTests } from "@/lib/copy-start";
import { pendingSends } from "@/lib/pending-sends";
import { ChatDirectoryContext } from "./use-chat-directory";
import { useJump } from "./use-jump";
import { useMessages, type JumpTarget } from "./use-messages";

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
  setCopyRuntimeForTests(createCopyRuntime({
    ask: async (question) => answer(question), act: async () => null, status: () => ({ loaded: true, filled: true, caughtUp: false }), onStatus: () => () => undefined,
    follow: (question, onAnswer) => { queueMicrotask(() => onAnswer(answer(question))); return () => undefined; },
  }, null));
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

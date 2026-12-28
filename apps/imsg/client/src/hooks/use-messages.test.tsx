import { expect, test } from "bun:test";
import { ConvexProvider, type ConvexReactClient } from "convex/react";
import { getFunctionName, type FunctionReference } from "convex/server";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

type MessageWindowArgs = {
  conversationId: ConversationId;
  before?: number;
  after?: number;
  around?: number;
};

import { useMessages } from "./use-messages";
import { useMessageWindow } from "./use-message-window";

import type { ConversationId } from "@shared/types";
import { serverAnswers } from "@/device-copy/from-server";
import { BEHIND, WHOLE, fakeCopy, fakeRuntime, runtimeForLink } from "@/device-copy/fakes";
import { resetCopyForTests, setCopyRuntimeForTests } from "@/lib/copy-start";
import type { ConvexMessage } from "@/lib/convex-adapters";

type Rows = ConvexMessage[];
function row(date: number, guid = `m-${date}`): Rows[number] {
  return {
    _id: guid as Rows[number]["_id"], _creationTime: date, guid,
    conversationId: "one" as Rows[number]["conversationId"], chatGuid: "one", dateCreated: date,
    isFromMe: false, text: guid, service: "iMessage", error: 0, edited: false,
    retracted: false, isTapback: false, reactions: [], isGroupEvent: false,
    mentions: [], attachmentGuids: [], sourceVersion: 1, attachments: [],
  };
}

test("anchored history subscribes, pages once per direction, preserves local sends, and ignores stale requests", async () => {
  const dom = new JSDOM("<div id='history-root'></div>");
  const globals = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, { window: dom.window, document: dom.window.document });
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  const listeners = new Set<() => void>();
  const snapshots = new Map<string, Rows>();
  const subscriptions: Array<{ name: string; args: MessageWindowArgs }> = [];
  const client = {
    watchQuery: (ref: FunctionReference<"query">, args: MessageWindowArgs) => {
      subscriptions.push({ name: getFunctionName(ref), args });
      return {
        onUpdate: (callback: () => void) => { listeners.add(callback); return () => { listeners.delete(callback); }; },
        localQueryResult: () => snapshots.get(JSON.stringify(args)), journal: () => undefined,
      };
    },
  } as unknown as ConvexReactClient;
  setCopyRuntimeForTests(runtimeForLink(null, { server: serverAnswers(client) }));
  const finish = (args: MessageWindowArgs, rows: Rows) => {
    snapshots.set(JSON.stringify(args), rows);
    for (const callback of listeners) callback();
  };
  let result: ReturnType<typeof useMessageWindow> | undefined;
  function Thread({ conversationId = "one", around = 50 }: { conversationId?: string; around?: number }) {
    result = useMessageWindow(conversationId as ConversationId, { guid: `anchor-${around}`, dateCreated: around });
    return createElement("div", null, result.messages.map((m) => m.guid).join(","));
  }
  const root = createRoot(globalThis.document.getElementById("history-root")!);
  const render = async (conversationId = "one", around = 50) => {
    await act(async () => { root.render(createElement(ConvexProvider, { client }, createElement(Thread, { conversationId, around }))); });
  };
  const publish = async (rows: Rows, conversationId = "one", around = 50) => {
    snapshots.set(JSON.stringify({ conversationId, around }), rows);
    await act(async () => { for (const callback of listeners) callback(); });
  };
  try {
    await render();
    expect(result?.loading).toBe(true);
    await publish(Array.from({ length: 80 }, (_, i) => row(i + 11)));
    expect(result?.messages).toHaveLength(80);
    expect(result?.hasMore).toBe(true);
    expect(result?.hasNewer).toBe(true);
    expect(subscriptions.every((q) => q.name === "comma/history:messageWindow")).toBe(true);
    await act(async () => { result?.loadOlder(); result?.loadOlder(); result?.loadNewer(); result?.loadNewer(); });
    const one = "one" as ConversationId;
    expect(subscriptions.slice(1).map((q) => q.args)).toEqual([{ conversationId: one, before: 11 }, { conversationId: one, after: 90 }]);
    await act(async () => { finish({ conversationId: "one" as ConversationId, before: 11 }, [row(1)]); finish({ conversationId: "one" as ConversationId, after: 90 }, [row(100)]); });
    expect(result?.messages[0].guid).toBe("m-1");
    expect(result?.messages.at(-1)?.guid).toBe("m-100");
    expect(result?.hasMore).toBe(false);
    expect(result?.hasNewer).toBe(false);
    const own = { ...result!.messages[0], guid: "temp-own", clientKey: "temp-own", pending: true, isFromMe: true, dateCreated: 200 };
    await act(async () => { result?.upsert(own); });
    await publish(Array.from({ length: 79 }, (_, i) => ({ ...row(i + 12), ...(i === 0 ? { text: "edited", reactions: [{ key: "love", isFromMe: true, senderAddress: null, senderName: null }] } : {}) })));
    expect(result?.messages.some((m) => m.guid === "m-11")).toBe(false);
    expect(result?.messages.find((m) => m.guid === "m-12")).toMatchObject({ text: "edited", reactions: [{ key: "love" }] });
    expect(result?.messages.some((m) => m.guid === "m-1")).toBe(true);
    expect(result?.messages.some((m) => m.guid === "temp-own")).toBe(true);
    await act(async () => { result?.loadOlder(); });
    const stale = subscriptions.at(-1)!;
    await render("two", 0);
    expect(result?.messages).toEqual([]);
    await act(async () => { finish(stale.args, [row(-10)]); });
    expect(result?.messages).toEqual([]);
    await publish([row(0, "two-anchor")], "two", 0);
    expect(result?.messages.map((m) => m.guid)).toEqual(["two-anchor"]);
    await publish([], "two", 0);
    expect(result?.messages).toEqual([]);
  } finally {
    await act(async () => { root.unmount(); });
    resetCopyForTests();
    expect(listeners.size).toBe(0);
    Object.assign(globalThis, globals);
    dom.window.close();
  }
});

test("an anchored page and the growing newest page keep corrections through reconnect and a second disconnect", async () => {
  const dom = new JSDOM("<div id='root'></div>");
  const globals = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, { window: dom.window, document: dom.window.document });
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(dom.window.document.getElementById("root")!);
  const copy = fakeCopy(WHOLE);
  const { runtime, server, clock, net } = fakeRuntime({ copy });
  const conversationId = "one" as ConversationId;
  const around = { ask: "window", conversationId, around: 50 } as const;
  const older = { ask: "window", conversationId, before: 11 } as const;
  const newest = { ask: "messages", conversationId, count: 50 } as const;
  const growth = { ...newest, count: 100 };
  const latest = Array.from({ length: 50 }, (_, i) => row(160 - i));
  const history = Array.from({ length: 80 }, (_, i) => row(i + 11));
  const corrected = { ...row(115), text: "Edited on the server", reactions: [
    { key: "love", isFromMe: true, senderAddress: null, senderName: null },
  ] } satisfies Rows[number];
  const recent = latest.filter((item) => item.guid !== "m-114").map((item) => item.guid === corrected.guid ? corrected : item);
  let anchored: ReturnType<typeof useMessageWindow>;
  let thread: ReturnType<typeof useMessages>;
  function Screens() {
    anchored = useMessageWindow(conversationId, { dateCreated: 50, guid: "m-50" });
    thread = useMessages(conversationId, null);
    return null;
  }
  setCopyRuntimeForTests(runtime);
  copy.answer(around, history);
  copy.answer(older, [row(3), row(4)]);
  copy.answer(newest, { rows: latest, done: false });
  try {
    await act(async () => { root.render(createElement(Screens)); });
    await act(async () => { anchored.loadOlder(); });
    expect(anchored!.messages[0]?.guid).toBe("m-3");
    expect(thread!.messages.some((item) => item.guid === "m-114")).toBe(true);

    await act(async () => {
      net.set(false);
      server.cutOff();
      copy.become(BEHIND);
      clock.pass(12 * 60 * 60 * 1_000);
      net.set(true);
      server.back();
      clock.pass(3_100);
      server.say(around, history);
      server.say(older, [{ ...row(4), text: "Edited historical row" }]);
      server.say(newest, { rows: recent, done: false });
    });
    expect(anchored!.messages[0]).toMatchObject({ guid: "m-4", text: "Edited historical row" });
    expect(anchored!.messages.some((item) => item.guid === "m-3")).toBe(false);
    expect(thread!.messages.find((item) => item.guid === corrected.guid)).toMatchObject({ text: corrected.text, reactions: [{ key: "love" }] });
    expect(thread!.messages.some((item) => item.guid === "m-114")).toBe(false);

    await act(async () => {
      net.set(false);
      server.cutOff();
      copy.answer(growth, { rows: [...latest, ...history.slice(-50).reverse()], done: false });
      thread.loadOlder();
    });
    expect(thread!.messages.some((item) => item.guid === "m-114")).toBe(false);
    expect(thread!.messages.find((item) => item.guid === corrected.guid)?.text).toBe(corrected.text);

    await act(async () => {
      net.set(true);
      server.back();
      server.say(growth, { rows: [...recent, ...history.slice(-50).reverse()], done: false });
    });
    expect(thread!.messages.length).toBeGreaterThan(latest.length);
    expect(thread!.messages.some((item) => item.guid === "m-114")).toBe(false);
  } finally {
    await act(async () => { root.unmount(); });
    resetCopyForTests();
    Object.assign(globalThis, globals);
    dom.window.close();
  }
});

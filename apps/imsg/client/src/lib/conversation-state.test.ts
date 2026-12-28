import { fakeCopy, fakeRuntime, WHOLE } from "@/device-copy/fakes";
import { resetCopyForTests, setCopyRuntimeForTests } from "./copy-start";
import { afterEach, describe, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";

import { conversationStateVia, optimistic } from "./conversation-state";
import type { ConvexConversation as Row } from "./convex-adapters";
import { applyCopyEmailOverlays, applyCopyOverlayToRow, applyCopyOverlays, getCopyOverlays, resetCopyOverlaysForTests } from "./copy-overlays";
import { rowAfter } from "./row-after";

const row = (overrides: Partial<Row> = {}): Row => ({
  _id: "conv-1" as Row["_id"], primaryChatGuid: "iMessage;-;+1", displayName: "Alex",
  participants: [{ address: "+1" }], unreadCount: 2,
  lastMessage: { guid: "m1", text: "hi", dateCreated: 100 },
  flags: { unresponded: true, unread: true },
  ...overrides,
});

describe("rowAfter", () => {
  test("a read at or after the last message zeroes the count and the dot, as Convex will", () => {
    const read = rowAfter.read(row(), 100);
    expect(read.unreadCount).toBeUndefined();
    expect(read.flags?.unread).toBeUndefined();
    expect(rowAfter.read(row(), 99), "an older read leaves a later message unread").toMatchObject({ unreadCount: 2, flags: { unread: true } });
  });

  test("a settle on a message that is no longer the last one changes nothing, since Convex will reject it", () => {
    const listed = row();
    expect(rowAfter.settle(listed, "m0")).toBe(listed);
    const settled = rowAfter.settle(listed, "m1");
    expect(settled.flags?.unresponded).toBeUndefined();
    expect(settled.flags?.waiting).toBeUndefined();
  });

  test("an un-settle puts the conversation back where its last message says", () => {
    const settled = row({ flags: { unread: true } });
    expect(rowAfter.unsettle(settled).flags).toEqual({ unresponded: true, unread: true });
    const mine = row({ lastMessage: { ...row().lastMessage!, isFromMe: true }, flags: { unread: true } });
    expect(rowAfter.unsettle(mine).flags).toEqual({ waiting: true, unread: true });
  });

  test("pin and mark unread set their flags", () => {
    expect(rowAfter.pin(row(), true).flags?.pinned).toBe(true);
    expect(rowAfter.markUnread(row({ unreadCount: undefined, flags: { unresponded: true } })).flags?.unread).toBe(true);
  });

  test("unsnooze clears snoozedUntil, keeps any follow-up, and restores queue flags", () => {
    const snoozed = rowAfter.snooze(row({ later: { followUp: { at: 500, since: 100, due: false } } }), 900);
    expect(snoozed.later).toEqual({ followUp: { at: 500, since: 100, due: false }, snoozedUntil: 900 });
    expect(snoozed.flags?.unresponded).toBeUndefined();

    const unsnoozed = rowAfter.unsnooze(snoozed);
    expect(unsnoozed.later).toEqual({ followUp: { at: 500, since: 100, due: false } });
    expect(unsnoozed.flags?.unresponded).toBe(true);

    const noFollowUp = rowAfter.unsnooze(rowAfter.snooze(row(), 900));
    expect(noFollowUp.later).toBeUndefined();
    expect(noFollowUp.flags?.unresponded).toBe(true);
  });

  test("followUp sets followUp only when the last message is from me, and clearFollowUp removes it", () => {
    const inbound = row();
    expect(rowAfter.followUp(inbound, 900)).toBe(inbound);

    const mine = row({ lastMessage: { guid: "m1", text: "hi", dateCreated: 100, isFromMe: true } });
    const withFollowUp = rowAfter.followUp(mine, 900);
    expect(withFollowUp.later).toEqual({ followUp: { at: 900, since: 100, due: false } });

    const cleared = rowAfter.clearFollowUp(withFollowUp);
    expect(cleared.later).toBeUndefined();

    const withBoth = rowAfter.snooze(withFollowUp, 800);
    expect(rowAfter.clearFollowUp(withBoth).later).toEqual({ snoozedUntil: 800 });
  });
});

afterEach(resetCopyOverlaysForTests);

/** A server that takes or refuses each write when the test says so. */
function delayedServer() {
  let settleCall!: { resolve: () => void; reject: (error: Error) => void };
  const state = conversationStateVia({
    watchQuery: () => { throw new Error("unused"); },
    mutation: async () => {
      await new Promise<void>((resolve, reject) => { settleCall = { resolve, reject }; });
      return null;
    },
  } as never);
  return { state, takes: () => settleCall.resolve(), refuses: () => settleCall.reject(new Error("refused")) };
}

describe("a write shows before Convex answers", () => {
  test("a settle changes an email thread's row in Mail's list too, and nobody else's", async () => {
    const { state, takes } = delayedServer();
    const [chat, thread] = [row({ _id: "chat-1" as Row["_id"] }), row({ _id: "thread-1" as Row["_id"], platform: "gmail" })];
    const settling = state.settle(thread._id, "m1");
    expect(applyCopyEmailOverlays([thread], getCopyOverlays())![0]!.flags).toEqual({ unread: true });
    expect(applyCopyOverlays([chat], getCopyOverlays())![0], "another conversation is untouched").toBe(chat);
    takes();
    await settling;
  });

  test("unsnooze, followUp, and clearFollowUp update immediately while delayed and roll back when refused", async () => {
    const { state, takes, refuses } = delayedServer();
    let committed = row({ _id: "chat-1" as Row["_id"], lastMessage: { guid: "m1", text: "hi", dateCreated: 100, isFromMe: true }, flags: { waiting: true } });
    const shown = () => applyCopyOverlayToRow(committed, getCopyOverlays())!;

    const followUpP = state.followUp(committed._id, 999);
    expect(shown().later?.followUp).toEqual({ at: 999, since: 100, due: false });
    committed = shown();
    takes();
    await followUpP;

    const clearP = state.clearFollowUp(committed._id);
    expect(shown().later?.followUp).toBeUndefined();
    refuses();
    await expect(clearP).rejects.toThrow("refused");
    expect(shown().later?.followUp).toEqual({ at: 999, since: 100, due: false });

    const snoozeP = state.snooze(committed._id, 888);
    committed = shown();
    takes();
    await snoozeP;
    expect(shown().later?.snoozedUntil).toBe(888);

    const unsnoozeP = state.unsnooze(committed._id);
    expect(shown().later?.snoozedUntil).toBeUndefined();
    expect(shown().flags?.waiting).toBe(true);
    refuses();
    await expect(unsnoozeP).rejects.toThrow("refused");
    expect(shown().later?.snoozedUntil).toBe(888);
  });

  test("what only Convex answers changes in its store: Today's clear log and the open agent chats", () => {
    const stored = new Map<string, unknown>([
      ["comma/today:get", { cleared: [{ conversationId: "other", at: 1 }] }],
      ["comma/agent:listAgentChats", [{ conversationId: "chat-1" }, { conversationId: "other" }]],
    ]);
    type Ref = Parameters<typeof getFunctionName>[0];
    const store = {
      getQuery: (ref: Ref) => stored.get(getFunctionName(ref)),
      getAllQueries: (ref: Ref) => [{ args: {}, value: stored.get(getFunctionName(ref)) }],
      setQuery: (ref: Ref, _args: unknown, value: unknown) => { stored.set(getFunctionName(ref), value); },
    } as never;
    const cleared = () => (stored.get("comma/today:get") as { cleared: { conversationId: string }[] }).cleared.map((entry) => entry.conversationId);
    optimistic.settle(store, { conversationId: "chat-1" as never });
    expect(cleared()).toEqual(["other", "chat-1"]);
    expect(stored.get("comma/agent:listAgentChats")).toEqual([{ conversationId: "other" }]);
    optimistic.unsettle(store, { conversationId: "chat-1" as never });
    expect(cleared()).toEqual(["other"]);
  });
});

const delay = () => new Promise<void>((done) => setTimeout(done, 0));
test("manual read from a disconnected list with an unresponsive worker still checks for arrivals", async () => {
  const list = { ask: "conversations" } as const;
  const copy = fakeCopy(WHOLE);
  const { runtime, clock, server, net } = fakeRuntime({ copy });
  setCopyRuntimeForTests(runtime);
  runtime.subscribeFollow(JSON.stringify(list), () => {});
  copy.answer(list, [{ _id: "c", lastMessage: { dateCreated: 10 } }]);
  clock.pass(1000);
  copy.hang();
  clock.pass(60000);
  await delay();
  clock.pass(3000);
  await delay();
  clock.pass(3000);
  await delay();
  expect(server.following()).toEqual([list]);
  server.say(list, [{ _id: "c", lastMessage: { dateCreated: 10 } }]);
  server.cutOff();
  net.set(false);
  let requests = 0;
  const client = {
    watchQuery: () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined }),
    subscribeToConnectionState: net.connection.onChange,
    connectionState: () => ({ isWebSocketConnected: false, connectionRetries: 1 }),
    mutation: () => {
      requests++;
      return new Promise(() => {});
    },
  };
  void conversationStateVia(client as never).read("c" as never, 10);
  const sent = requests;
  resetCopyForTests();
  expect(sent).toBe(0);
});

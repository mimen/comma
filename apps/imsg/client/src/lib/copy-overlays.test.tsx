import { afterEach, describe, expect, test } from "bun:test";
import { ConvexProvider, type ConvexReactClient } from "convex/react";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { ConversationId } from "@shared/types";
import { BEHIND, fakeCopy, fakeRuntime, runtimeForLink } from "@/device-copy/fakes";
import type { CopyLink } from "@/device-copy/link";
import type { Answer, CopyStatus, Question } from "@/device-copy/port";
import { ChatDirectoryContext, useConversation } from "@/hooks/use-chat-directory";
import type { ConvexConversation } from "./convex-adapters";
import { conversationStateVia } from "./conversation-state";
import {
  applyCopyEmailOverlays,
  applyCopyOverlays,
  applyCopyOverlayToRow,
  getCopyOverlays,
  rememberCopyEmailRow,
  resetCopyOverlaysForTests,
} from "./copy-overlays";
import { resetCopyForTests, setCopyRuntimeForTests } from "./copy-start";

const makeRow = (overrides: Partial<ConvexConversation> = {}): ConvexConversation => ({
  _id: "conv-1" as ConversationId,
  primaryChatGuid: "iMessage;-;+15550001",
  displayName: "Alex",
  participants: [{ address: "+15550001" }],
  unreadCount: 2,
  lastMessage: { guid: "m1", text: "hi", dateCreated: 100 },
  flags: { unresponded: true, unread: true },
  ...overrides,
});

afterEach(() => {
  resetCopyOverlaysForTests();
  resetCopyForTests();
});

describe("copy-overlays + conversationStateVia", () => {
  test("in-flight settle, unsettle, pin, markUnread, snooze, unsnooze, followUp, clearFollowUp, and read are shown while in flight and retire after confirmation", async () => {
    const initialA = makeRow({
      _id: "conv-a" as ConversationId,
      lastMessage: { guid: "m1", text: "inbound", dateCreated: 100 },
      flags: { unresponded: true, unread: true },
      unreadCount: 2,
    });
    const initialB = makeRow({
      _id: "conv-b" as ConversationId,
      lastMessage: { guid: "m2", text: "outbound", dateCreated: 200, isFromMe: true },
      flags: { waiting: true },
      unreadCount: undefined,
    });

    let committedRows: ConvexConversation[] = [initialA, initialB];
    let inflight!: () => void;
    const client = {
      watchQuery: () => ({
        onUpdate: () => () => undefined,
        localQueryResult: () => ({ status: "sent", commandId: "cmd-1", clientKey: "k-1", result: { kind: "markRead" } }),
      }),
      mutation: async () => {
        await new Promise<void>((resolve) => { inflight = resolve; });
        return null;
      },
    };

    const state = conversationStateVia(client as never);

    const verifyInFlight = async (
      label: string,
      start: () => Promise<unknown>,
      assertOverlay: (patched: ConvexConversation[]) => void,
    ) => {
      const promise = start();
      const shown = applyCopyOverlays(committedRows, getCopyOverlays())!;
      assertOverlay(shown);
      committedRows = shown;
      inflight();
      await promise;
      await Promise.resolve();
      expect(getCopyOverlays().length, `${label} overlay cleaned up`).toBe(0);
    };

    await verifyInFlight("settle", () => state.settle(initialA._id, "m1"), (rows) => {
      expect(rows[0]!.flags?.unresponded).toBeUndefined();
    });
    await verifyInFlight("unsettle", () => state.unsettle(initialA._id), (rows) => {
      expect(rows[0]!.flags?.unresponded).toBe(true);
    });
    await verifyInFlight("pin", () => state.pin(initialA._id, true), (rows) => {
      expect(rows[0]!.flags?.pinned).toBe(true);
    });
    await verifyInFlight("read", () => state.read(initialA._id, 100), (rows) => {
      expect(rows[0]!.flags?.unread).toBeUndefined();
      expect(rows[0]!.unreadCount).toBeUndefined();
    });
    await verifyInFlight("markUnread", () => state.markUnread(initialA._id), (rows) => {
      expect(rows[0]!.flags?.unread).toBe(true);
    });
    await verifyInFlight("snooze", () => state.snooze(initialA._id, 9_999), (rows) => {
      expect(rows[0]!.later?.snoozedUntil).toBe(9_999);
      expect(rows[0]!.flags?.unresponded).toBeUndefined();
    });
    await verifyInFlight("unsnooze", () => state.unsnooze(initialA._id), (rows) => {
      expect(rows[0]!.later?.snoozedUntil).toBeUndefined();
      expect(rows[0]!.flags?.unresponded).toBe(true);
    });
    await verifyInFlight("followUp", () => state.followUp(initialB._id, 8_888), (rows) => {
      expect(rows[1]!.later?.followUp).toEqual({ at: 8_888, since: 200, due: false });
    });
    await verifyInFlight("clearFollowUp", () => state.clearFollowUp(initialB._id), (rows) => {
      expect(rows[1]!.later?.followUp).toBeUndefined();
    });

  });

  test("rejected mutations remove only their own token and roll back copyRows immediately while concurrent overlays stay intact", async () => {
    const base = makeRow({ _id: "conv-1" as ConversationId, flags: { unresponded: true } });
    const pending: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
    const client = {
      watchQuery: () => { throw new Error("unused"); },
      mutation: async () => {
        await new Promise<void>((resolve, reject) => {
          pending.push({ resolve, reject });
        });
        return null;
      },
    };
    const state = conversationStateVia(client as never);

    // Launch two concurrent mutations on the same conversation: pin (token 1) + markUnread (token 2).
    const pinP = state.pin(base._id, true);
    const unreadP = state.markUnread(base._id);

    const both = applyCopyOverlayToRow(base, getCopyOverlays())!;
    expect(both.flags?.pinned).toBe(true);
    expect(both.flags?.unread).toBe(true);

    // Reject pin -> pin rolls back immediately, while markUnread remains active!
    pending[0]!.reject(new Error("pin refused"));
    await expect(pinP).rejects.toThrow("pin refused");

    const onlyUnread = applyCopyOverlayToRow(base, getCopyOverlays())!;
    expect(onlyUnread.flags?.pinned).toBeUndefined();
    expect(onlyUnread.flags?.unread).toBe(true);

    // Reject markUnread -> rolls back completely to untouched base row!
    pending[1]!.reject(new Error("unread refused"));
    await expect(unreadP).rejects.toThrow("unread refused");

    expect(getCopyOverlays()).toEqual([]);
    expect(applyCopyOverlayToRow(base, getCopyOverlays())).toBe(base);
  });

  /** An accepted write can be held back from the copy's answers after the mutation completes. */
  function overAHeldCopy() {
    const copy = fakeCopy();
    const release = copy.lag();
    setCopyRuntimeForTests(runtimeForLink(copy.link));
    const pending: { resolves: () => void; refuses: (error: Error) => void }[] = [];
    const state = conversationStateVia({
      mutation: () => new Promise<void>((resolves, refuses) => { pending.push({ resolves, refuses }); }),
    } as never);
    const shown = (row: ConvexConversation) => applyCopyOverlayToRow(row, getCopyOverlays())!;
    const finish = async () => {
      release();
      for (let step = 0; step < 10; step++) await Promise.resolve();
    };
    return { state, pending, shown, finish };
  }

  test("a confirmed change stays over the row until the copy includes the write", async () => {
    const base = makeRow({ flags: { unresponded: true } });
    const { state, pending, shown, finish } = overAHeldCopy();
    const action = state.settle(base._id, "m1");
    pending[0]!.resolves();
    await action;
    expect(shown(base).flags?.unresponded).toBeUndefined();
    await finish();
    expect(getCopyOverlays()).toEqual([]);
  });

  test("a newer change from another device shows once the copy is level, though the copy's row never said what this device did", async () => {
    const base = makeRow({ flags: { unread: true } });
    const { state, pending, shown, finish } = overAHeldCopy();
    const action = state.pin(base._id, true);
    pending[0]!.resolves();
    await action;
    expect(shown(base).flags?.pinned).toBe(true);
    await finish();
    expect(shown(base)).toBe(base);
  });

  test("what the user did last holds, whichever of two confirmed changes ends first", async () => {
    for (const first of [0, 1]) {
      const base = makeRow({ flags: { unread: true } });
      const { state, pending, shown, finish } = overAHeldCopy();
      const actions = [state.pin(base._id, true), state.pin(base._id, false)];
      pending[first]!.resolves();
      await actions[first];
      await finish();
      expect(shown(base)).toMatchObject({ flags: { unread: true } });
      expect(shown(base).flags?.pinned).toBeUndefined();
      pending[1 - first]!.resolves();
      await actions[1 - first];
      await finish();
      expect(getCopyOverlays()).toEqual([]);
    }
  });

  test("once the copy's row says it itself, the change leaves the row the object it is", async () => {
    const { state, pending, finish } = overAHeldCopy();
    const pinned = makeRow({ flags: { unread: true, pinned: true } });
    const rows = [makeRow({ _id: "conv-2" as ConversationId }), pinned];
    const action = state.pin(pinned._id, true);
    expect(applyCopyOverlays(rows, getCopyOverlays())).toBe(rows);
    pending[0]!.resolves();
    await action;
    await finish();
  });

  test("a change the server refuses goes at once, though the copy is behind", async () => {
    const row = makeRow({ flags: { unresponded: true } });
    const { state, pending, shown, finish } = overAHeldCopy();
    const action = state.settle(row._id, "m1");
    pending[0]!.refuses(new Error("refused"));
    await expect(action).rejects.toThrow("refused");
    expect(shown(row)).toBe(row);
    await finish();
  });

  test("applyCopyEmailOverlays restores a known archived Gmail thread on unsettle and rolls back on refusal", async () => {
    const archivedEmail = makeRow({
      _id: "mail-archived" as ConversationId,
      platform: "gmail",
      flags: undefined,
      lastMessage: { guid: "g2", text: "See you Saturday", dateCreated: 500 },
    });
    const inboxEmail = makeRow({
      _id: "mail-inbox" as ConversationId,
      platform: "gmail",
      flags: { unresponded: true },
      lastMessage: { guid: "g1", text: "Earlier", dateCreated: 200 },
    });
    rememberCopyEmailRow(archivedEmail);

    let rejectUnsettle!: (err: Error) => void;
    const client = {
      watchQuery: () => { throw new Error("unused"); },
      mutation: async () => {
        await new Promise<void>((_resolve, reject) => { rejectUnsettle = reject; });
        return null;
      },
    };
    const state = conversationStateVia(client as never);

    const p = state.unsettle(archivedEmail._id);
    const patched = applyCopyEmailOverlays([inboxEmail], getCopyOverlays())!;
    expect(patched.map((r) => r._id as string)).toEqual(["mail-archived", "mail-inbox"]);
    expect(patched[0]!.flags?.unresponded).toBe(true);

    rejectUnsettle(new Error("refused"));
    await expect(p).rejects.toThrow("refused");
    const rolledBack = applyCopyEmailOverlays([inboxEmail], getCopyOverlays())!;
    expect(rolledBack.map((r) => r._id as string)).toEqual(["mail-inbox"]);
  });

  test("useConversation reflects in-flight copy overlay immediately and rolls back on refusal on the current read path", async () => {
    const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const prevWin = Object.getOwnPropertyDescriptor(globalThis, "window");
    const prevAct = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
    Object.defineProperty(globalThis, "document", { value: dom.window.document, configurable: true, writable: true });
    Object.defineProperty(globalThis, "window", { value: dom.window, configurable: true, writable: true });
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true, writable: true });

    const baseRow = makeRow({ _id: "conv-live" as ConversationId, flags: { unresponded: true } });
    let liveQueryVal: ConvexConversation | null = baseRow;
    const queryListeners = new Set<() => void>();

    const status: CopyStatus = { loaded: true, filled: true, caughtUp: true };
    const copyLink: CopyLink = {
      ask: async () => ({ value: baseRow, complete: true }),
      act: async () => null, settled: async () => undefined,
      follow: (_q: Question, onAnswer: (a: Answer) => void) => {
        onAnswer({ value: baseRow, complete: true });
        return () => undefined;
      },
      status: () => status,
      onStatus: () => () => undefined,
    };
    setCopyRuntimeForTests(runtimeForLink(copyLink));

    let rejectPin!: (err: Error) => void;
    const fakeClient = {
      watchQuery: () => ({
        onUpdate: (cb: () => void) => {
          queryListeners.add(cb);
          return () => { queryListeners.delete(cb); };
        },
        localQueryResult: () => liveQueryVal,
        localQueryLogs: () => [],
      }),
      mutation: async (_ref: unknown, args: unknown, options?: { optimisticUpdate?: (s: unknown, a: unknown) => void }) => {
        const store = {
          getQuery: () => liveQueryVal,
          getAllQueries: () => [],
          setQuery: (_r: unknown, _a: unknown, next: ConvexConversation) => {
            liveQueryVal = next;
            for (const fn of queryListeners) fn();
          },
        };
        options?.optimisticUpdate?.(store, args);
        try {
          await new Promise<void>((_res, rej) => { rejectPin = rej; });
        } catch (err) {
          liveQueryVal = baseRow;
          for (const fn of queryListeners) fn();
          throw err;
        }
        return null;
      },
    } as unknown as ConvexReactClient;

    const state = conversationStateVia(fakeClient as never);
    let seenPinned: boolean | undefined;
    function Probe() {
      const chat = useConversation(baseRow._id);
      seenPinned = chat?.flags.pinned;
      return null;
    }

    const root = createRoot(dom.window.document.getElementById("root")!);
    try {
      await act(async () => {
        root.render(
          createElement(
            ConvexProvider,
            { client: fakeClient },
            createElement(ChatDirectoryContext.Provider, { value: null }, createElement(Probe)),
          ),
        );
      });
      expect(seenPinned).toBe(false);

      let pinPromise!: Promise<void>;
      await act(async () => {
        pinPromise = state.pin(baseRow._id, true);
      });
      expect(seenPinned).toBe(true);

      await act(async () => {
        rejectPin(new Error("server refused"));
        await pinPromise.catch(() => undefined);
      });
      expect(seenPinned).toBe(false);

    } finally {
      await act(async () => { root.unmount(); });
      const restore = (key: string, desc: PropertyDescriptor | undefined) => {
        if (desc) Object.defineProperty(globalThis, key, desc);
        else Reflect.deleteProperty(globalThis, key);
      };
      restore("document", prevDoc);
      restore("window", prevWin);
      restore("IS_REACT_ACT_ENVIRONMENT", prevAct);
      dom.window.close();
    }
  });
});

const tick = () => new Promise<void>((done) => setTimeout(done, 0));
test("a slow unrelated thread cannot hide a fresh inbound that woke a snoozed conversation in the live list", async () => {
  const copy = fakeCopy(BEHIND),
    { runtime, server, clock } = fakeRuntime({ copy });
  const list = { ask: "conversations" } as const;
  const open = { ask: "messages", conversationId: "other", count: 50 } as const;
  const key = JSON.stringify(list);
  setCopyRuntimeForTests(runtime);
  runtime.subscribeFollow(key, () => {});
  const close = runtime.subscribeFollow(JSON.stringify(open), () => {});
  const item = makeRow({ _id: "a" as ConversationId, lastMessage: { guid: "1", text: "Before", dateCreated: 1 } });
  copy.answer(list, [item]);
  copy.answer(open, { rows: [], done: true });
  clock.pass(3100);
  await tick();
  server.say(list, [item]);
  const until = Date.now() + 600000;
  const state = conversationStateVia({
    mutation: async () => {
      server.say(list, [{ ...item, later: { snoozedUntil: until } }]);
      return null;
    },
  } as never);
  await state.snooze(item._id, until);
  await tick();
  const wake = makeRow({ _id: item._id, lastMessage: { guid: "2", text: "New reply", dateCreated: Date.now() } });
  server.say(list, [wake]);
  clock.pass(60000);
  await tick();
  const shows = () => applyCopyOverlays(runtime.getFollow(key)!.value as never, getCopyOverlays())![0];
  expect(runtime.getFollow(key)!.value).toEqual([wake]);
  const whileOtherIsSlow = shows();
  close();
  clock.pass(0);
  await tick();
  expect(shows()).toEqual(wake);
  resetCopyForTests();
  resetCopyOverlaysForTests();
  expect(whileOtherIsSlow).toEqual(wake);
});

test("a snooze in flight survives disconnect and retires once its list answers on reconnect", async () => {
  const copy = fakeCopy(BEHIND);
  const { runtime, clock, server, net } = fakeRuntime({ copy });
  setCopyRuntimeForTests(runtime);
  const question = { ask: "conversations" } as const;
  const key = JSON.stringify(question);
  const item = makeRow();
  runtime.subscribeFollow(key, () => {});
  copy.answer(question, [item]);
  clock.pass(3_100);
  server.say(question, [item]);
  let confirm = () => {};
  const client = { mutation: () => new Promise<void>((resolve) => { confirm = resolve; }) };
  const until = Date.now() + 600_000;
  const action = conversationStateVia(client as never).snooze(item._id, until);
  const displayed = () => applyCopyOverlays(runtime.getFollow(key)?.value as ConvexConversation[], getCopyOverlays())![0];
  expect(displayed().later?.snoozedUntil).toBe(until);

  net.set(false);
  server.cutOff();
  clock.pass(12 * 60 * 60 * 1_000);
  expect(displayed().later?.snoozedUntil).toBe(until);

  net.set(true);
  server.back();
  server.say(question, [{ ...item, later: { snoozedUntil: until } }]);
  confirm();
  await action;
  await Promise.resolve();
  expect(getCopyOverlays()).toEqual([]);
  expect(displayed().later?.snoozedUntil).toBe(until);
});

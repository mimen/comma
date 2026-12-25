import { describe, expect, test } from "bun:test";
import type { ChatSummary, ConversationId } from "@shared/types";
import { clearPlaintextSnapshots, readChatSnapshot, writeChatSnapshot, SNAPSHOT_MAX } from "./chat-snapshot";

function memory(): Pick<Storage, "getItem" | "setItem" | "removeItem"> {
  const data = new Map<string, string>();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

const chat = (i: number): ChatSummary => ({
  conversationId: `conv-${i}` as ConversationId, route: { platform: "imessage" as const, accountId: null, imessage: { chatGuid: `iMessage;-;+1555000${String(i).padStart(4, "0")}` } }, displayName: `Person ${i}`, kind: "dm", isGroup: false, known: true,
  isSpam: false, participants: [{ address: `+1555000${i}`, name: `Person ${i}` }], unreadCount: 0,
  lastMessage: { guid: `m${i}`, text: "hi", dateCreated: 1000 - i, isFromMe: false, senderName: null, hasAttachments: false },
  flags: { unresponded: true, waiting: false, unread: false, mutedUnresponded: false, pinned: false },
});

describe("chat snapshot", () => {
  test("round-trips the newest chats so a cold start can paint before Convex answers", () => {
    const store = memory();
    writeChatSnapshot(store, [chat(1), chat(2)]);
    expect(readChatSnapshot(store)?.map((c) => c.displayName)).toEqual(["Person 1", "Person 2"]);
  });

  test("keeps at most SNAPSHOT_MAX chats", () => {
    const store = memory();
    writeChatSnapshot(store, Array.from({ length: SNAPSHOT_MAX + 50 }, (_, i) => chat(i)));
    expect(readChatSnapshot(store)).toHaveLength(SNAPSHOT_MAX);
  });

  test("an empty, corrupt or foreign value reads as no snapshot", () => {
    const store = memory();
    expect(readChatSnapshot(store)).toBeNull();
    store.setItem("imsg.chatSnapshot.v1", "{not json");
    expect(readChatSnapshot(store)).toBeNull();
    store.setItem("imsg.chatSnapshot.v1", JSON.stringify({ version: 0, chats: [] }));
    expect(readChatSnapshot(store)).toBeNull();
    expect(readChatSnapshot(undefined)).toBeNull();
  });

  test("a snapshot saved before conversations had a route is discarded instead of crashing the list", () => {
    const store = memory();
    const { route: _route, ...legacy } = chat(1);
    store.setItem("imsg.chatSnapshot.v1", JSON.stringify({ version: 1, chats: [{ ...legacy, guid: "iMessage;-;+15550000001" }] }));
    expect(readChatSnapshot(store)).toBeNull();
  });

  test("a version 2 snapshot is discarded: older builds cached Slack rows with a GUID-less iMessage route", () => {
    const store = memory();
    store.setItem("imsg.chatSnapshot.v1", JSON.stringify({ version: 2, chats: [chat(1)] }));
    expect(readChatSnapshot(store)).toBeNull();
  });

  test("clearPlaintextSnapshots removes both the list snapshot and retired threadCache", () => {
    const store = memory();
    writeChatSnapshot(store, [chat(1)]);
    store.setItem("imsg.threadCache.v1", "{\"secret\":\"text\"}");
    clearPlaintextSnapshots(store);
    expect(store.getItem("imsg.chatSnapshot.v1")).toBeNull();
    expect(store.getItem("imsg.threadCache.v1")).toBeNull();
  });
});

import { describe, expect, test } from "bun:test";
import type { ChatSummary, ConversationId } from "@shared/types";
import { resolveChatInfo } from "./chat-info-fallback";
import { directoryContactRows } from "./directory-contacts-list";
import { directoryWhoIsFallback } from "./directory-person-fallback";

function makeChat(
  id: string,
  displayName: string,
  participants: Array<{ address: string; name: string | null; photoUrl?: string | null }>,
  opts: { isGroup?: boolean; known?: boolean; favorite?: boolean; tags?: string[]; platform?: "imessage" | "slack" } = {},
): ChatSummary {
  const isGroup = opts.isGroup ?? false;
  return {
    conversationId: id as ConversationId,
    route: opts.platform === "slack"
      ? { platform: "slack", accountId: "acct-slack", slack: { channelId: "C123", workspace: "AUF" } }
      : { platform: "imessage", accountId: null, imessage: { chatGuid: `iMessage;-;${id}` } },
    displayName,
    kind: opts.platform === "slack" && isGroup ? "channel" : isGroup ? "group" : "dm",
    isGroup,
    hasGroupPhoto: false,
    groupPhotoUrl: null,
    participants: participants.map((p) => ({ address: p.address, name: p.name, photoUrl: p.photoUrl ?? null })),
    known: opts.known ?? true,
    contactsAvailable: true,
    isSpam: false,
    lastMessage: { guid: `m-${id}`, text: "hey", dateCreated: 5000, isFromMe: false, senderName: displayName, hasAttachments: false },
    unreadCount: 0,
    firstUnreadAt: null,
    flags: { unresponded: false, waiting: false, unread: false, mutedUnresponded: false, pinned: false },
    muted: false,
    ...(opts.favorite || opts.tags ? { crm: { ...(opts.favorite ? { is_favorite: true } : {}), ...(opts.tags ? { tags: opts.tags } : {}) } } : {}),
  } as ChatSummary;
}

describe("resolveChatInfo (Conversation details offline)", () => {
  test("paints immediately from useConversation summary with displayName, participants, and photoUrl when api.chatInfo is offline", () => {
    const group = makeChat(
      "g-1",
      "Weekend Crew",
      [
        { address: "+15551112222", name: "Alice", photoUrl: "https://img/alice.jpg" },
        { address: "bob@example.com", name: null, photoUrl: null },
      ],
      { isGroup: true },
    );

    const { info, photoByAddress } = resolveChatInfo(group, null);
    expect(info).toEqual({
      displayName: "Weekend Crew",
      isGroup: true,
      participants: [
        { address: "+15551112222", name: "Alice" },
        { address: "bob@example.com", name: "bob@example.com" },
      ],
    });
    expect(photoByAddress.get("+15551112222")).toBe("https://img/alice.jpg");

    // Refines with api.chatInfo once online while keeping photoUrl from summary
    const refined = resolveChatInfo(group, {
      displayName: "Weekend Crew (Renamed)",
      isGroup: true,
      participants: [
        { address: "+15551112222", name: "Alice Smith" },
        { address: "bob@example.com", name: "Bob Jones" },
      ],
    });
    expect(refined.info?.displayName).toBe("Weekend Crew (Renamed)");
    expect(refined.info?.participants[1]?.name).toBe("Bob Jones");
    expect(refined.photoByAddress.get("+15551112222")).toBe("https://img/alice.jpg");
  });

  test("handles Slack channel with empty participants without blocking on api.chatInfo", () => {
    const channel = makeChat("sl-chan", "#general", [], { isGroup: true, platform: "slack" });
    const { info } = resolveChatInfo(channel, null);
    expect(info).toEqual({ displayName: "#general", isGroup: true, participants: [] });
  });
});

describe("directoryContactRows and directoryWhoIsFallback (Contacts offline)", () => {
  test("derives deduplicated ContactListRow entries from the device-copy chat directory", () => {
    const chats: ChatSummary[] = [
      makeChat("g-1", "Crew", [
        { address: "+1 (555) 111-2222", name: null, photoUrl: null },
        { address: "alex@example.com", name: "Alex Rivera", photoUrl: "https://img/alex.jpg" },
      ], { isGroup: true }),
      makeChat("dm-1", "Alice Park", [
        { address: "+15551112222", name: "Alice Park", photoUrl: "https://img/alice.jpg" },
      ], { favorite: true, tags: ["vip"] }),
    ];

    const rows = directoryContactRows(chats);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      display_name: "Alice Park",
      photoUrl: "https://img/alice.jpg",
      normalized_phones: ["+1 (555) 111-2222"],
      normalized_emails: [],
      is_favorite: true,
      tags: ["vip"],
    });
    expect(rows[1]).toMatchObject({
      display_name: "Alex Rivera",
      photoUrl: "https://img/alex.jpg",
      normalized_phones: [],
      normalized_emails: ["alex@example.com"],
    });
  });

  test("directoryWhoIsFallback paints contact detail offline from matching directory chats", () => {
    const chats: ChatSummary[] = [
      makeChat("dm-1", "Alice Park", [{ address: "+15551112222", name: "Alice Park" }], { favorite: true, tags: ["artist"] }),
      makeChat("g-1", "Crew", [{ address: "+1 (555) 111-2222", name: "Alice Park" }], { isGroup: true }),
    ];

    const result = directoryWhoIsFallback(chats, "+15551112222");
    expect(result?.found).toBe(true);
    if (!result?.found) throw new Error("expected found");
    expect(result.person.display_name).toBe("Alice Park");
    expect(result.person.normalized_phones).toEqual(["+15551112222"]);
    expect(result.person.is_favorite).toBe(true);
    expect(result.tags).toEqual(["artist"]);
    expect(result.identities[0]?.chat_count).toBe(2);
  });

  test("directoryContactRows lists thousands of people without holding up the page, each once", () => {
    const people = 4_000;
    const chats = Array.from({ length: people }, (_, i) => makeChat(`dm-${i}`, `Person ${i}`, [{ address: `+1555${String(1_000_000 + i)}`, name: `Person ${i}` }]));
    const groups = Array.from({ length: 200 }, (_, i) => makeChat(`g-${i}`, "Group", [
      { address: `(555) ${String(1_000_000 + i).replace(/(...)(....)/, "$1-$2")}`, name: null }, { address: "22395", name: null }], { isGroup: true }));
    const started = performance.now();
    const rows = directoryContactRows([...chats, ...groups]);
    // Comparing every person with every other took 13 s here; one pass takes about 12 ms.
    expect(performance.now() - started).toBeLessThan(500);
    expect(rows).toHaveLength(people + 1);
    expect(new Set(rows.map((row) => row._id)).size).toBe(people + 1);
  });

  test("directoryWhoIsFallback says nothing about a stranger, as the server finds no one", () => {
    const chats: ChatSummary[] = [makeChat("dm-9", "(555) 111-9999", [{ address: "+15551119999", name: null }], { known: false })];
    expect(directoryWhoIsFallback(chats, "+15551119999")).toBeUndefined();
    // The thread header and Details pass the number itself as the name.
    expect(directoryWhoIsFallback(chats, "+15551119999", "(555) 111-9999")).toBeUndefined();
    expect(directoryWhoIsFallback(chats, "+15551119999", "Dana")).toMatchObject({ found: true, person: { display_name: "Dana" } });
  });
});

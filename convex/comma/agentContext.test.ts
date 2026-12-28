import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";

import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import schema from "../schema";

import { ensureAccount } from "./accounts";
import { IMESSAGE_ACCOUNT } from "./conversationIdentity";
import { messageKey } from "./reactions";
import { commaModules } from "./testModules.vitest";

const modules = { ...commaModules, "../../comma/agentContext.ts": () => import("./agentContext") };
const ALEX = "+15550001111";
const SAM = "sam@example.com";

function message(conversationId: Id<"comma_conversations">, guid: string, dateCreated: number, fields: Partial<Doc<"comma_messages">> = {}) {
  return {
    guid, conversationId, chatGuid: "chat", dateCreated, isFromMe: false, text: guid, service: "iMessage" as const, error: 0,
    edited: false, retracted: false, isTapback: false, reactions: [], isGroupEvent: false, mentions: [], attachmentGuids: [],
    sourceVersion: 0, sender: { address: ALEX, name: null }, ...fields,
  };
}

async function setup() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const now = new Date(0).toISOString();
    const personId = await ctx.db.insert("people", {
      display_name: "Alex Rivera", normalized_phones: [ALEX, "+15559990000"], normalized_emails: ["alex@example.com"],
      notes: "Runs the door", is_favorite: true, priority: 2, organization: "AUF", created_at: now, updated_at: now,
      identity_count: 1, message_count: 0, is_self: false, auto_clustered: false,
    });
    await ctx.db.insert("identities", {
      person_id: personId, kind: "phone", value: ALEX, normalized: ALEX, message_count: 0, chat_count: 0, is_self: false,
      source: "participant", created_at: now, updated_at: now,
    });
    await ctx.db.insert("tags", { person_id: personId, tag: "door", created_at: now });
    await ctx.db.insert("event_links", { person_id: personId, airtable_event_id: "rec1", event_name: "Sunset", created_at: now });
    const conversationId = await ctx.db.insert("comma_conversations", {
      conversationKey: "group", primaryChatGuid: "chat", chatGuids: ["chat"], displayName: "Door crew", isGroup: true,
      participants: [{ address: ALEX, name: "alex?" }, { address: SAM, name: null }],
      lastMessageAt: 1, isSpam: false, hasGroupPhoto: false, updatedAt: 1,
    });
    const storageId = await ctx.storage.store(new Blob(["png"], { type: "image/png" }));
    await ctx.db.insert("comma_attachments", {
      guid: "att1", conversationId, messageGuid: "m2", isSticker: false, hideAttachment: false, isOnDisk: true, sourceVersion: 1,
      originalStorageId: storageId, mimeType: "image/png", transferName: "door.png",
    });
    await ctx.db.insert("comma_messages", message(conversationId, "m1", 10, { text: "the door code is 4411" }));
    await ctx.db.insert("comma_messages", message(conversationId, "m2", 20, { attachmentGuids: ["att1"], sender: { address: SAM, name: null } }));
    await ctx.db.insert("comma_messages", message(conversationId, "tapback", 25, { isTapback: true }));
    await ctx.db.insert("comma_messages", message(conversationId, "m3", 30, { isFromMe: true, sender: undefined }));
    await ctx.db.insert("comma_messages", message(conversationId, "m4", 40));
    await ctx.db.insert("comma_reactions", {
      platform: "imessage", conversationId, targetKey: messageKey("imessage", (await ensureAccount(ctx, IMESSAGE_ACCOUNT))._id, "m2"), key: "like", emoji: "👍", isFromMe: false, senderAddress: ALEX, at: 21, removed: false,
    });
    await ctx.db.insert("comma_reactions", {
      platform: "imessage", conversationId, targetKey: messageKey("imessage", (await ensureAccount(ctx, IMESSAGE_ACCOUNT))._id, "m2"), key: "laugh", emoji: "😂", isFromMe: true, at: 22, removed: true,
    });
    return { conversationId, personId };
  });
  return { t, ...ids };
}

describe("agentContext", () => {
  test("returns the newest messages newest-last with contact names and attachments", async () => {
    const { t, conversationId } = await setup();
    const context = await t.mutation(internal.comma.agentContext.agentContext, { conversationId, limit: 3 });
    expect(context.title).toBe("Door crew");
    expect(context.participants).toEqual([
      { name: "Alex Rivera", handles: [ALEX, "+15559990000", "alex@example.com"] },
      { name: SAM, handles: [SAM] },
    ]);
    expect(context.messages).toEqual([
      { guid: "m2", at: 20, fromMe: false, sender: SAM, text: "m2", attachments: [{ guid: "att1", name: "door.png", mime: "image/png" }],
        reactions: [{ reaction: "👍", fromMe: false, sender: "Alex Rivera" }] },
      { guid: "m3", at: 30, fromMe: true, sender: "Me", text: "m3", attachments: [], reactions: [] },
      { guid: "m4", at: 40, fromMe: false, sender: "Alex Rivera", text: "m4", attachments: [], reactions: [] },
    ]);
  });

  test("bounds are exclusive on both sides", async () => {
    const { t, conversationId } = await setup();
    const guids = async (bounds: { sinceMessageAt?: number; beforeMessageAt?: number }) =>
      (await t.mutation(internal.comma.agentContext.agentContext, { conversationId, limit: 40, ...bounds })).messages.map(({ guid }) => guid);
    expect(await guids({ sinceMessageAt: 20 })).toEqual(["m3", "m4"]);
    expect(await guids({ beforeMessageAt: 30 })).toEqual(["m1", "m2"]);
    expect(await guids({ sinceMessageAt: 10, beforeMessageAt: 40 })).toEqual(["m2", "m3"]);
    await expect(t.mutation(internal.comma.agentContext.agentContext, { conversationId, limit: 0 })).rejects.toThrow("limit");
  });
});

test("agentSearch finds thread messages in the agent's message shape", async () => {
  const { t, conversationId } = await setup();
  expect(await t.mutation(internal.comma.agentContext.agentSearch, { conversationId, query: "code" })).toEqual([
    { guid: "m1", at: 10, fromMe: false, sender: "Alex Rivera", text: "the door code is 4411", attachments: [], reactions: [] },
  ]);
});

test("agentPeople returns each participant with their CRM fields", async () => {
  const { t, conversationId, personId } = await setup();
  expect(await t.mutation(internal.comma.agentContext.agentPeople, { conversationId })).toEqual([
    {
      address: ALEX, name: "Alex Rivera", handles: [ALEX, "+15559990000", "alex@example.com"], personId,
      notes: "Runs the door", is_favorite: true, priority: 2, organization: "AUF", tags: ["door"],
      events: [{ airtable_event_id: "rec1", event_name: "Sunset" }],
    },
    { address: SAM, name: SAM, handles: [SAM], tags: [], events: [] },
  ]);
});

test("agentAttachment returns a storage URL with the file's name and type", async () => {
  const { t, conversationId } = await setup();
  expect(await t.mutation(internal.comma.agentContext.agentAttachment, { conversationId, guid: "att1" })).toEqual({
    url: expect.stringMatching(/^https?:/), name: "door.png", mime: "image/png",
  });
  expect(await t.mutation(internal.comma.agentContext.agentAttachment, { conversationId, guid: "nope" })).toBeNull();
});

test("agentAttachment returns null for another conversation's attachment", async () => {
  const { t, conversationId } = await setup();
  const otherId = await t.run(async (ctx) => {
    const otherId = await ctx.db.insert("comma_conversations", {
      conversationKey: "dm", primaryChatGuid: "other", chatGuids: ["other"], displayName: "Sam", isGroup: false,
      participants: [{ address: SAM, name: null }], lastMessageAt: 1, isSpam: false, hasGroupPhoto: false, updatedAt: 1,
    });
    const storageId = await ctx.storage.store(new Blob(["pdf"], { type: "application/pdf" }));
    // The attachment row claims this conversation; its message says otherwise, and the message wins.
    await ctx.db.insert("comma_attachments", {
      guid: "private", conversationId, messageGuid: "o1", isSticker: false, hideAttachment: false, isOnDisk: true, sourceVersion: 1,
      originalStorageId: storageId, mimeType: "application/pdf", transferName: "lease.pdf",
    });
    await ctx.db.insert("comma_messages", message(otherId, "o1", 50, { attachmentGuids: ["private"], sender: { address: SAM, name: null } }));
    return otherId;
  });
  expect(await t.mutation(internal.comma.agentContext.agentAttachment, { conversationId, guid: "private" })).toBeNull();
  expect(await t.mutation(internal.comma.agentContext.agentAttachment, { conversationId: otherId, guid: "att1" })).toBeNull();
  expect(await t.mutation(internal.comma.agentContext.agentAttachment, { conversationId: otherId, guid: "private" })).toMatchObject({ name: "lease.pdf" });
});

test("the agent's view carries model text, the replied-to preview and a placeholder for a body-less payload", async () => {
  const { t, conversationId } = await setup();
  await t.run(async (ctx) => {
    await ctx.db.insert("comma_messages", message(conversationId, "m5", 50, { text: "raw > quoted", modelText: "raw", replyToPreview: "door code?" }));
    await ctx.db.insert("comma_messages", message(conversationId, "m6", 60, { text: "", special: { kind: "location" } }));
  });
  const context = await t.mutation(internal.comma.agentContext.agentContext, { conversationId, limit: 2 });
  expect(context.messages).toEqual([
    { guid: "m5", at: 50, fromMe: false, sender: "Alex Rivera", text: "raw > quoted", modelText: "raw", replyTo: "door code?", attachments: [], reactions: [] },
    { guid: "m6", at: 60, fromMe: false, sender: "Alex Rivera", text: "", placeholder: "[location]", attachments: [], reactions: [] },
  ]);
});

test("agentAttachment reads Slack and Gmail attachments using the conversation scope", async () => {
  const { t } = await setup();
  const { gmailThread, slackDm } = await t.run(async (ctx) => {
    const gmailAccount = await ctx.db.insert("comma_accounts", {
      platform: "gmail", externalId: "m@example.test", label: "m@example.test", selfHandles: ["m@example.test"], health: "ok", createdAt: 1,
    });
    const slackAccount = await ctx.db.insert("comma_accounts", {
      platform: "slack", externalId: "T1", label: "Team", selfHandles: ["slack:U0"], health: "ok", createdAt: 1,
    });
    const gmailThread = await ctx.db.insert("comma_conversations", {
      platform: "gmail", accountId: gmailAccount, conversationKey: "t:1", kind: "emailThread",
      gmail: { threadId: "1", subject: "Deck", inInbox: true, bulk: false },
      displayName: "Deck", isGroup: true, participants: [{ address: "a@example.test", name: null }],
      lastMessageAt: 10, isSpam: false, hasGroupPhoto: false, updatedAt: 10,
    });
    const slackDm = await ctx.db.insert("comma_conversations", {
      platform: "slack", accountId: slackAccount, conversationKey: "im:D1", kind: "dm",
      slack: { channel: "D1" }, displayName: "Alex", isGroup: false, participants: [{ address: "slack:U1", name: null }],
      lastMessageAt: 10, isSpam: false, hasGroupPhoto: false, updatedAt: 10,
    });
    const storageId = await ctx.storage.store(new Blob(["pdf"], { type: "application/pdf" }));
    await ctx.db.insert("comma_messages", {
      platform: "gmail", accountId: gmailAccount, guid: "gm-1", conversationId: gmailThread, dateCreated: 10,
      isFromMe: false, text: "See deck", edited: false, retracted: false, isGroupEvent: false, mentions: [],
      attachmentGuids: ["gm-att-1"], sourceVersion: 0,
    });
    await ctx.db.insert("comma_attachments", {
      platform: "gmail", accountId: gmailAccount, guid: "gm-att-1", messageGuid: "gm-1", conversationId: gmailThread,
      filename: "deck.pdf", mimeType: "application/pdf", originalStorageId: storageId,
      isSticker: false, hideAttachment: false, sourceVersion: 0,
    });
    await ctx.db.insert("comma_messages", {
      platform: "slack", accountId: slackAccount, guid: "C1:1.0", conversationId: slackDm, dateCreated: 10,
      isFromMe: false, text: "Photo", edited: false, retracted: false, isGroupEvent: false, mentions: [],
      attachmentGuids: ["F123"], sourceVersion: 0,
    });
    await ctx.db.insert("comma_attachments", {
      platform: "slack", accountId: slackAccount, guid: "F123", messageGuid: "C1:1.0", conversationId: slackDm,
      filename: "flyer.png", mimeType: "image/png", originalStorageId: storageId,
      isSticker: false, hideAttachment: false, sourceVersion: 0,
    });
    return { gmailThread, slackDm };
  });

  expect(await t.mutation(internal.comma.agentContext.agentAttachment, { conversationId: gmailThread, guid: "gm-att-1" }))
    .toMatchObject({ name: "deck.pdf", mime: "application/pdf", url: expect.any(String) });
  expect(await t.mutation(internal.comma.agentContext.agentAttachment, { conversationId: slackDm, guid: "F123" }))
    .toMatchObject({ name: "flyer.png", mime: "image/png", url: expect.any(String) });
});

test("agentContext includes a Slack thread's root message from its parent channel", async () => {
  const { t } = await setup();
  const threadId = await t.run(async (ctx) => {
    const accountId = await ctx.db.insert("comma_accounts", {
      platform: "slack", externalId: "T1", label: "Team", selfHandles: ["slack:U0"], health: "ok", createdAt: 1,
    });
    const channelId = await ctx.db.insert("comma_conversations", {
      platform: "slack", accountId, conversationKey: "ch:C1", kind: "channel", slack: { channel: "C1" },
      displayName: "#ops", isGroup: true, participants: [], lastMessageAt: 100, isSpam: false, hasGroupPhoto: false, updatedAt: 100,
    });
    const threadId = await ctx.db.insert("comma_conversations", {
      platform: "slack", accountId, conversationKey: "th:C1:100.000", kind: "thread",
      slack: { channel: "C1", threadTs: "100.000", inChannel: true },
      displayName: "#ops", isGroup: true, participants: [{ address: "slack:U1", name: "Sam" }],
      lastMessageAt: 200, isSpam: false, hasGroupPhoto: false, updatedAt: 200,
    });
    await ctx.db.insert("comma_messages", {
      platform: "slack", accountId, guid: "C1:100.000", conversationId: channelId, dateCreated: 100,
      isFromMe: false, sender: { address: "slack:U1", name: "Sam" }, text: "Can you confirm doors?",
      edited: false, retracted: false, isGroupEvent: false, mentions: [], attachmentGuids: [], sourceVersion: 0,
    });
    await ctx.db.insert("comma_messages", {
      platform: "slack", accountId, guid: "C1:200.000", conversationId: threadId, dateCreated: 200,
      isFromMe: false, sender: { address: "slack:U1", name: "Sam" }, text: "Need by 5pm",
      edited: false, retracted: false, isGroupEvent: false, mentions: [], attachmentGuids: [], sourceVersion: 0,
    });
    return threadId;
  });

  const ctxView = await t.mutation(internal.comma.agentContext.agentContext, { conversationId: threadId, limit: 10 });
  expect(ctxView.messages.map((m) => m.text)).toEqual(["Can you confirm doors?", "Need by 5pm"]);
  const deltaView = await t.mutation(internal.comma.agentContext.agentContext, { conversationId: threadId, sinceMessageAt: 150, limit: 10 });
  expect(deltaView.messages.map((m) => m.text)).toEqual(["Need by 5pm"]);
});

test("agentPersonContext throws Person not found instead of TypeError when merged_into points to a deleted person", async () => {
  const { t, conversationId } = await setup();
  const brokenId = await t.run(async (ctx) => {
    const target = await ctx.db.insert("people", {
      normalized_phones: [], normalized_emails: [], identity_count: 0, message_count: 0,
      is_self: false, auto_clustered: false, created_at: "x", updated_at: "x",
    });
    const broken = await ctx.db.insert("people", {
      merged_into: target, normalized_phones: [], normalized_emails: [], identity_count: 0, message_count: 0,
      is_self: false, auto_clustered: false, created_at: "x", updated_at: "x",
    });
    await ctx.db.delete(target);
    return broken;
  });
  await expect(
    t.mutation(internal.comma.agentContext.agentPersonContext, { conversationId, personId: brokenId, limit: 5, maxChars: 500 }),
  ).rejects.toThrow("Person not found");
});

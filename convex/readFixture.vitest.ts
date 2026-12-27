// Production-shaped fixtures for the read-count harness (docs/hillclimb/convex-reads). Synthetic only: names, numbers
// and text come from a seeded generator, never from production rows. Named `.vitest.ts` so the Convex bundler skips it.
import type { StorageActionWriter } from "convex/server";
import { convexTest } from "convex-test";

import type { Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { hookReads } from "./readCounter.vitest";
import schema from "./schema";
import { normalizeModules } from "./test-utils.vitest";

const modules = normalizeModules(import.meta.glob("./**/*.*s"), import.meta.url);

/** A convex-test instance with the read counter installed. */
export function readTest() {
  const t = convexTest(schema, modules);
  hookReads();
  return t;
}

/** mulberry32: the same seed gives the same fixture on every run. */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const phone = (i: number) => `+1555${String(1_000_000 + i).slice(1)}`;
export const email = (i: number) => `p${i}@example.test`;

/**
 * Production row counts behind the fixtures, from read-only sources on 2026-12-08 (the Comma deployment).
 * `identities` and `comma_messages` come from the usage API's per-table document counts; the rest are inferred from
 * `bunx convex logs` documents-read on full scans, so each is the scale that reproduces production's reads per call.
 */
export const SCALE = {
  /** identity/queries:nameDirectory reads 1,747 documents: every person, plus tags and event links. */
  people: 1_700,
  personTags: 40,
  eventLinks: 7,
  /** Usage API document count. */
  identities: 8_433,
  /** comma/internal:replaceUnread reads 662 per call: the account, one alias per posted chat, and every unread row. */
  unreadConversations: 320,
  unreadChats: 341,
  /** Not measurable read-only; large enough that the Messages list spans many 100-row pages. */
  imessageConversations: 1_200,
} as const;

type Ctx = MutationCtx & { storage: StorageActionWriter };
const NOW = "2026-12-01T00:00:00.000Z";

/**
 * The identity graph: SCALE.people people, each with one or two phones and half with an email; every phone has an
 * apple_contact and an imessage identity, four in five people also an airtable_human one, and unresolved handles fill
 * the rest of SCALE.identities. Returns people ids in creation order.
 */
export async function seedIdentityGraph(ctx: Ctx) {
  const people: Id<"people">[] = [];
  let identities = 0;
  const identity = (fields: { person_id?: Id<"people">; kind: string; normalized: string; source: string; source_contact_id?: string }) => {
    identities++;
    return ctx.db.insert("identities", {
      ...fields, value: fields.normalized, message_count: 0, chat_count: 0, is_self: false, created_at: NOW, updated_at: NOW,
    });
  };
  for (let i = 0; i < SCALE.people; i++) {
    const phones = i % 3 === 0 ? [phone(i), phone(100_000 + i)] : [phone(i)];
    const emails = i % 2 === 0 ? [email(i)] : [];
    const airtable = i % 5 < 4 ? `rec${String(i).padStart(14, "0")}` : undefined;
    const person_id = await ctx.db.insert("people", {
      display_name: `Person ${i}`, first_name: "Person", last_name: String(i), normalized_phones: phones, normalized_emails: emails,
      identity_count: 0, message_count: 0, is_self: false, auto_clustered: false, created_at: NOW, updated_at: NOW,
      ...(airtable ? { airtable_human_id: airtable } : {}),
      ...(i % 10 === 0 ? { is_favorite: true, priority: 3 } : {}),
    });
    people.push(person_id);
    for (const normalized of phones) {
      await identity({ person_id, kind: "phone", normalized, source: "apple_contact", source_contact_id: `contact-${i}` });
      await identity({ person_id, kind: "phone", normalized, source: "imessage" });
      if (airtable) await identity({ person_id, kind: "phone", normalized, source: "airtable_human", source_contact_id: airtable });
    }
    for (const normalized of emails) {
      await identity({ person_id, kind: "email", normalized, source: "gmail" });
      if (airtable) await identity({ person_id, kind: "email", normalized, source: "airtable_human", source_contact_id: airtable });
    }
  }
  for (let i = 0; identities < SCALE.identities; i++) await identity({ kind: "phone", normalized: phone(500_000 + i), source: "imessage" });
  for (let i = 0; i < SCALE.personTags; i++) await ctx.db.insert("tags", { person_id: people[i * 7]!, tag: `tag-${i % 6}`, created_at: NOW });
  for (let i = 0; i < SCALE.eventLinks; i++) {
    await ctx.db.insert("event_links", { person_id: people[i * 11]!, airtable_event_id: `recEvent${i}`, event_name: `Event ${i}`, created_at: NOW });
  }
  return people;
}

export const SELF = "+15550000000";

/**
 * The iMessage inbox, whose handles are the identity graph's phones: SCALE.imessageConversations conversations, newest first, one in six a
 * group of three to eight people, one in twenty a DM with an unknown number. Every conversation has its alias rows, its
 * last message, and half a triage state row. The first SCALE.unreadConversations are unread; 21 of those carry an SMS
 * sibling chat, so the bridge posts SCALE.unreadChats chat GUIDs.
 */
export async function seedInbox(ctx: Ctx, seed = 1) {
  const random = rng(seed);
  const accountId = await ctx.db.insert("comma_accounts", {
    platform: "imessage", externalId: "local", label: "iMessage", selfHandles: [SELF], health: "ok", createdAt: 1,
  });
  const unread: { chatGuid: string; count: number; firstAt: number }[] = [];
  let at = 1_765_000_000_000;
  for (let c = 0; c < SCALE.imessageConversations; c++) {
    at -= 60_000 + Math.floor(random() * 3_600_000);
    const isGroup = c % 6 === 5;
    const handles = isGroup
      ? Array.from({ length: 3 + Math.floor(random() * 6) }, () => phone(Math.floor(random() * SCALE.people)))
      : [c % 20 === 19 ? phone(900_000 + c) : phone(c % SCALE.people)];
    const key = isGroup ? `g:group-${c}` : `dm:${handles[0]}`;
    const chatGuids = [isGroup ? `iMessage;+;chat${c}` : `iMessage;-;${handles[0]}`];
    const isUnread = c < SCALE.unreadConversations;
    if (isUnread && c < SCALE.unreadChats - SCALE.unreadConversations) chatGuids.push(`SMS;-;${handles[0]}-${c}`);
    const counts = isUnread ? chatGuids.map((_, i) => (i === 0 ? 1 + (c % 4) : 1)) : [];
    const inbound = isUnread || random() < 0.5;
    const sender = handles[Math.floor(random() * handles.length)]!;
    const conversationId = await ctx.db.insert("comma_conversations", {
      platform: "imessage", accountId, conversationKey: key, primaryChatGuid: chatGuids[0], chatGuids,
      displayName: isGroup ? "" : handles[0]!, rawDisplayName: isGroup && c % 12 === 5 ? `Group ${c}` : "",
      kind: isGroup ? "group" : "dm", isGroup, participants: handles.map((address) => ({ address, name: null })),
      lastMessage: { guid: `m-${c}`, text: "synthetic", dateCreated: at, isFromMe: !inbound, senderName: null, hasAttachments: false },
      lastMessageAt: at, isSpam: false, hasGroupPhoto: false, updatedAt: at,
      ...(isUnread ? { unread: { count: counts.reduce((a, b) => a + b, 0), firstAt: at } } : {}),
    });
    for (const [i, chatGuid] of chatGuids.entries()) {
      await ctx.db.insert("comma_chat_aliases", { platform: "imessage", accountId, chatGuid, conversationId, service: chatGuid.split(";")[0]! });
      if (isUnread) unread.push({ chatGuid, count: counts[i]!, firstAt: at });
    }
    await ctx.db.insert("comma_messages", {
      platform: "imessage", accountId, conversationId, guid: `m-${c}`, dateCreated: at, isFromMe: !inbound, text: "synthetic",
      imessage: { chatGuid: chatGuids[0]!, service: "iMessage", error: 0, isAssociatedMessage: false }, edited: false, retracted: false,
      isGroupEvent: false, mentions: [], attachmentGuids: [], sourceVersion: 1, ...(inbound ? { sender: { address: sender, name: null } } : {}),
    });
    if (c % 2 === 0) {
      await ctx.db.insert("comma_conversation_state", { conversationId, mutedUnresponded: false, markedUnread: false,
        pinned: c % 40 === 0, readAt: c % 4 === 0 ? at : 0, updatedAt: at });
    }
    if (isGroup && c % 4 === 1) {
      await ctx.db.insert("chat_crm", { chat_guid: chatGuids[0]!, conversation_id: conversationId, priority: 2, created_at: NOW, updated_at: NOW });
      await ctx.db.insert("tags", { chat_guid: chatGuids[0]!, conversation_id: conversationId, tag: "crew", created_at: NOW });
    }
  }
  return { accountId, unread };
}

/**
 * Where followed Slack threads sit among the newest 125 listed conversations, one character per row: production's
 * layout on 2026-12-08 (39 threads, 4 of them shown), read once with `convex data` for sizing. `.` an iMessage row,
 * `o` owed a reply (inbound, triage state anchors a mention of Milad: shown), `m` his own last message, no state,
 * `q` inbound without a mention, no state, `s` inbound with an unread state row, `r` his own with a read state row.
 */
export const SLACK_THREAD_LAYOUT =
  "oqm..q...........mmm..m.q..mmmmmmmmmmm...m.s.o..q.......oo..........m.mm.mmmmmmmm......................mr....................";

/**
 * Followed Slack threads interleaved into seedInbox's newest conversations at SLACK_THREAD_LAYOUT, each with its last
 * message and root message stored. Production holds no channel conversations, so a thread has no parent row.
 */
export async function seedSlackThreads(ctx: Ctx) {
  const accountId = await ctx.db.insert("comma_accounts", {
    platform: "slack", externalId: "T0SYNTH", label: "Slack", selfHandles: ["slack:U0SELF"], health: "ok", createdAt: 1,
  });
  const imessage = await ctx.db.query("comma_conversations").withIndex("by_unlisted_lastMessageAt", (q) => q.eq("unlisted", undefined))
    .order("desc").take(SLACK_THREAD_LAYOUT.length);
  let next = 0;
  let at = imessage[0]!.lastMessageAt + SLACK_THREAD_LAYOUT.length;
  for (const [i, profile] of [...SLACK_THREAD_LAYOUT].entries()) {
    if (profile === ".") {
      at = imessage[next++]!.lastMessageAt;
      continue;
    }
    at -= 1;
    const channel = `C0SYNTH${String(i).padStart(4, "0")}`;
    const threadTs = `1765000000.${String(i).padStart(6, "0")}`;
    const inbound = profile === "o" || profile === "q" || profile === "s";
    const message = (guid: string, dateCreated: number, isFromMe: boolean) => ({
      platform: "slack" as const, accountId, guid, dateCreated, isFromMe, text: "synthetic", edited: false, retracted: false,
      isGroupEvent: false, mentions: [], attachmentGuids: [], sourceVersion: 1,
      ...(isFromMe ? {} : { sender: { address: `slack:U0PEER${i}`, name: null } }),
    });
    const lastGuid = `${channel}:1765000001.${String(i).padStart(6, "0")}`;
    const conversationId = await ctx.db.insert("comma_conversations", {
      platform: "slack", accountId, conversationKey: `th:${channel}:${threadTs}`, displayName: `#channel-${i}`, rawDisplayName: `#channel-${i}`,
      kind: "thread", isGroup: true, participants: inbound ? [{ address: `slack:U0PEER${i}`, name: null }] : [],
      lastMessage: { guid: lastGuid, text: "synthetic", dateCreated: at, isFromMe: !inbound, senderName: null, hasAttachments: false },
      lastMessageAt: at, isSpam: false, slack: { channel, threadTs, following: true, inChannel: true }, updatedAt: at,
    });
    await ctx.db.insert("comma_messages", { ...message(`${channel}:${threadTs}`, at - 60_000, false), conversationId, replyCount: 3 });
    await ctx.db.insert("comma_messages", { ...message(lastGuid, at, !inbound), conversationId });
    if (profile === "o" || profile === "s" || profile === "r") {
      await ctx.db.insert("comma_conversation_state", { conversationId, mutedUnresponded: false, markedUnread: false, pinned: false,
        readAt: profile === "r" ? at : 0, updatedAt: at, ...(profile === "o" ? { mentionAnchor: lastGuid } : {}) });
    }
  }
}

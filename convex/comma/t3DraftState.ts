import { v, type Infer } from "convex/values";

import { cutText } from "../../apps/imsg/shared/cut-text";
import { NOT_SENT_ERROR, pendingGuid } from "../../apps/imsg/shared/pending-send";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { personName } from "../identity/names";

import { soleAccountScope } from "./accountScope";
import { findConversation, findMessage } from "./conversationLookup";
import { createChatTargetKey, NOT_SENT_BY_USER } from "./enqueue";
import { couldNotDeliver, isPreviewable, scopeOf } from "./messageShape";
import { listReader } from "./views";

/**
 * What happened to a T3 draft: whether its send went out, and who wrote in the conversation since it was drafted.
 * T3 passes the draft's first clientKey everywhere; a file after the first and a retry derive their own keys from it.
 */

type Conversation = Doc<"comma_conversations">;
type Message = Doc<"comma_messages">;
type Command = Doc<"comma_outbox">;

/** The newest message a draft was written after. A null `at` is a conversation with none. */
export const baseline = v.object({ messageId: v.union(v.string(), v.null()), at: v.union(v.number(), v.null()) });
export type Baseline = Infer<typeof baseline>;

export const delivery = v.object({
  state: v.union(v.literal("sending"), v.literal("sent"), v.literal("delivered"), v.literal("failed"), v.literal("unknown")),
  at: v.number(), attempt: v.number(), reason: v.optional(v.string()),
});
export type Delivery = Infer<typeof delivery>;

/** ponytail: past this many messages since the draft, the older of the user's and the other side's newest can go unseen. */
const RECENT = 20;
/** One draft's files, and one file's attempts. */
const MAX_PARTS = 50;
const MAX_ATTEMPTS = 20;

/** A message somebody wrote and that went out: no reaction, group event, unsent message or send still in flight or stranded. */
const isReal = (row: Message) => isPreviewable(row) && !row.sendState && !couldNotDeliver(row);
const isInFlight = (row: Message) => row.sendState === "queued" || row.sendState === "sending";

/** One person on the other end, so a reply from the user answers whatever the draft would have. */
export function isDirect(conversation: Conversation): boolean {
  return !conversation.isGroup && conversation.kind !== "group" && conversation.kind !== "channel" && !conversation.slack?.inChannel
    && conversation.participants.length === 1;
}

/** The newest real message, at or before `through` for a draft written earlier. */
export async function baselineOf(ctx: QueryCtx, conversationId: Id<"comma_conversations">, through = Number.MAX_SAFE_INTEGER): Promise<Baseline> {
  const rows = await ctx.db.query("comma_messages")
    .withIndex("by_conversation_date", (q) => q.eq("conversationId", conversationId).lte("dateCreated", through)).order("desc").take(RECENT);
  const newest = rows.find(isReal);
  return { messageId: newest?._id ?? null, at: newest?.dateCreated ?? null };
}

export const partKey = (clientKey: string, part: number, attempt = 1) =>
  `${clientKey}${part === 0 ? "" : `:${part}`}${attempt === 1 ? "" : `:retry:${attempt}`}`;

const command = (ctx: QueryCtx, clientKey: string) =>
  ctx.db.query("comma_outbox").withIndex("by_clientKey", (q) => q.eq("clientKey", clientKey)).unique();

export type Part = { row: Command; part: number; delivery: Delivery };

export async function partDelivery(ctx: QueryCtx, row: Command, attempt: number): Promise<Delivery> {
  const as = (state: Delivery["state"], reason?: string, at = row.updatedAt): Delivery => ({ state, at, attempt, ...(reason ? { reason: cutText(reason, 200) } : {}) });
  const landed = (message: Message): Delivery => {
    if (couldNotDeliver(message)) return as("failed", "Messages could not deliver it");
    const arrived = message.dateDelivered ?? message.dateRead;
    return arrived ? as("delivered", undefined, arrived) : as("sent");
  };
  if (row.status === "pending" || row.status === "claimed") return as("sending");
  const scope = row.route ? scopeOf(row.route) : await soleAccountScope(ctx, row.payload.kind === "sendEmail" ? "gmail" : "imessage");
  if (row.status === "sent") {
    const message = row.resultGuid ? await findMessage(ctx, scope, row.resultGuid) : null;
    return message ? landed(message) : as("sent");
  }
  // The platform's copy can still turn up after a send that failed or got no answer.
  const echo = (await ctx.db.query("comma_messages").withIndex("by_clientKey", (q) => q.eq("clientKey", row.clientKey)).take(5)).find((message) => !message.sendState);
  if (echo) return landed(echo);
  const { payload } = row;
  // Also re-check Messages after an unknown send was released as "not sent": if it turns up later, it counts as sent
  // again so a retry never sends the message twice.
  if (row.status === "unknown" || (row.status === "failed" && row.error === NOT_SENT_BY_USER)) {
    // Messages' copy often carries no key, so the same words in the same conversation are the send.
    const targetConversationId = payload.kind === "send"
      ? row.conversationId
      : payload.kind === "createChat" && payload.addresses.length === 1
        ? (await findConversation(ctx, { address: payload.addresses[0]! }))?._id
        : undefined;
    const twin = (payload.kind === "send" || payload.kind === "createChat") && targetConversationId
      ? (await ctx.db.query("comma_messages")
        .withIndex("by_conversation_date", (q) => q.eq("conversationId", targetConversationId).gte("dateCreated", row.createdAt - 60_000)).order("desc").take(RECENT))
        .find((message) => message.isFromMe && isReal(message) && message.text.trim() === payload.text.trim())
      : undefined;
    if (twin) return landed(twin);
    if (row.status === "unknown") return as("unknown", row.error);
  }
  // A stranded send keeps its bubble. Without one, the user already retried it in Comma, so a retry here could send it twice.
  if (payload.kind === "send" && !(await findMessage(ctx, scope, pendingGuid(row.clientKey)))) return as("unknown", "Already retried in Comma");
  return as("failed", row.error === NOT_SENT_ERROR ? "Nothing picked it up in time" : row.error);
}

/** The real conversation id created by a completed createChat command, if any. */
export function createdConversationId(parts: readonly Part[]): Id<"comma_conversations"> | null {
  for (const { row } of parts) {
    if (row.status === "sent" && row.result?.kind === "createChat" && row.result.conversationId) {
      return row.result.conversationId;
    }
  }
  return null;
}

/** Every command this draft queued, each at its latest attempt. */
export async function partsOf(ctx: QueryCtx, clientKey: string): Promise<Part[]> {
  const parts: Part[] = [];
  for (let part = 0; part < MAX_PARTS; part++) {
    let row = await command(ctx, partKey(clientKey, part));
    if (!row) break;
    let attempt = 1;
    // Only a failed attempt is ever followed by another.
    while (attempt < MAX_ATTEMPTS && (row.status === "failed" || row.status === "sent")) {
      const next = await command(ctx, partKey(clientKey, part, attempt + 1));
      if (!next) break;
      row = next;
      attempt++;
    }
    parts.push({ row, part, delivery: await partDelivery(ctx, row, attempt) });
  }
  return parts;
}

/** One answer for the whole draft: the least settled part speaks for it, and one that failed for the rest that went. */
export function overall(parts: Part[]): Delivery | null {
  if (!parts.length) return null;
  const attempt = Math.max(...parts.map((part) => part.delivery.attempt));
  for (const state of ["sending", "unknown", "failed", "sent", "delivered"] as const) {
    const of = parts.map((part) => part.delivery).filter((each) => each.state === state);
    if (of.length) return { ...of[0]!, at: Math.max(...of.map((each) => each.at)), attempt };
  }
  return null;
}

/** The outbox key a message went out under, if Comma sent it. */
async function sentKey(ctx: QueryCtx, message: Message): Promise<string | undefined> {
  return message.clientKey ?? (await ctx.db.query("comma_outbox").withIndex("by_resultGuid", (q) => q.eq("resultGuid", message.guid)).first())?.clientKey;
}

export type Since = { mine: { at: number } | null; theirs: { at: number; senderName: string } | null };

/** An Inbox question can outlive a draft or have none. Count confirmed replies, never T3's own sends. */
export async function latestReply(ctx: QueryCtx, conversationId: Id<"comma_conversations">, since: number): Promise<number | null> {
  const rows = ctx.db.query("comma_messages")
    .withIndex("by_conversation_author_date", (q) => q.eq("conversationId", conversationId).eq("isFromMe", true).gt("dateCreated", since))
    .order("desc");
  for await (const row of rows) {
    if (!isReal(row)) continue;
    const key = await sentKey(ctx, row);
    if (!key?.startsWith("scheduled-") && !key?.startsWith("t3:")) return row.dateCreated;
  }
  return null;
}

/**
 * The user's and the other side's newest messages written after the baseline, by when they were written, so an old
 * message that syncs late changes nothing. The draft's own send and a scheduled one are not a reply.
 */
export async function messagesSince(ctx: QueryCtx, conversationId: Id<"comma_conversations">, from: Baseline, options: {
  clientKey?: string; inFlight?: boolean; address: (raw: string) => string;
}): Promise<Since> {
  const rows = await ctx.db.query("comma_messages")
    .withIndex("by_conversation_date", (q) => q.eq("conversationId", conversationId).gt("dateCreated", from.at ?? 0)).order("desc").take(RECENT);
  const since: Since = { mine: null, theirs: null };
  for (const row of rows) {
    if (since.mine && since.theirs) break;
    if (!isReal(row) && !(options.inFlight && row.isFromMe && isInFlight(row))) continue;
    if (!row.isFromMe) {
      if (since.theirs) continue;
      const sender = row.gmail?.from ?? row.sender;
      const person = sender ? personName(await listReader(ctx).person(sender.address)) : null;
      since.theirs = { at: row.dateCreated, senderName: person ?? sender?.name ?? (sender ? options.address(sender.address) : "") };
      continue;
    }
    if (since.mine) continue;
    const key = await sentKey(ctx, row);
    if (key?.startsWith("scheduled-") || (options.clientKey && key && isPartOf(key, options.clientKey))) continue;
    since.mine = { at: row.dateCreated };
  }
  return since;
}

/**
 * Newest real message in a conversation regardless of baseline, used when a card prepared as a "new chat" discovers
 * an existing conversation whose messages predate the draft. Falls back to the conversation's own timestamp if empty.
 */
export async function latestRealMessage(
  ctx: QueryCtx,
  conversation: Conversation,
  address: (raw: string) => string,
): Promise<{ by: "me"; at: number } | { by: "them"; at: number; senderName: string }> {
  const rows = await ctx.db.query("comma_messages")
    .withIndex("by_conversation_date", (q) => q.eq("conversationId", conversation._id)).order("desc").take(RECENT);
  const newest = rows.find(isReal);
  if (!newest) {
    return { by: "them", at: conversation.lastMessageAt || conversation.updatedAt, senderName: conversation.displayName };
  }
  if (newest.isFromMe) return { by: "me", at: newest.dateCreated };
  const sender = newest.gmail?.from ?? newest.sender;
  const person = sender ? personName(await listReader(ctx).person(sender.address)) : null;
  return {
    by: "them",
    at: newest.dateCreated,
    senderName: person ?? sender?.name ?? (sender ? address(sender.address) : conversation.displayName),
  };
}

/**
 * Finds a createChat sent outside this card's clientKey (for example from Comma's own New message sheet) so T3
 * reports it as sent in Comma rather than discarded, and picks up any created conversationId.
 */
export async function externalCreateChat(
  ctx: QueryCtx,
  recipientAddress: string,
  options: { draftId?: string; clientKey?: string; since?: number },
): Promise<Command | null> {
  const target = createChatTargetKey([recipientAddress]);
  for (const status of ["sent", "unknown", "claimed", "pending"] as const) {
    const rows = await ctx.db.query("comma_outbox")
      .withIndex("by_lane_status_createdAt", (q) => q.eq("lane", "imessage").eq("status", status))
      .order("desc")
      .take(100);
    const match = rows.find((row) => {
      if (row.payload.kind !== "createChat") return false;
      if (options.clientKey && isPartOf(row.clientKey, options.clientKey)) return false;
      if (options.draftId && row.pendingDraftId === options.draftId) return true;
      if (createChatTargetKey(row.payload.addresses) !== target) return false;
      return status !== "sent" || row.createdAt >= (options.since ?? 0);
    });
    if (match) return match;
  }
  return null;
}

const isPartOf = (key: string, clientKey: string) => key === clientKey || key.startsWith(`${clientKey}:`);

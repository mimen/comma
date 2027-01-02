import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";

import { addressesMatch, normalizeHandle } from "../../apps/imsg/shared/address";
import { NOT_SENT_AFTER_MS, NOT_SENT_ERROR, pendingGuid } from "../../apps/imsg/shared/pending-send";
import { messageService } from "../../apps/imsg/shared/platform-profile";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { legacyAiPayload, type CommaOutboxPayload, type CommaRoute } from "../schema/comma/validators";

import { handleKey, sendRoute } from "./conversationIdentity";
import { laneOf, laneOfRow, wakeLane } from "./lanes";
import { attachmentName, couldNotDeliver } from "./messageShape";
import { profileRoute, unsupportedReason } from "./routeSupport";

/**
 * Queues one command for an executor, stamped with its conversation's route and its lane. A send also creates its
 * pending row here, the first step of the lifecycle in pendingSends.ts.
 */

type SendPayload = Extract<CommaOutboxPayload, { kind: "send" }>;

const GLOBAL_KINDS = new Set<CommaOutboxPayload["kind"]>(["createChat", "sendEmail"]);
const LEGACY_AI_KINDS = new Set<CommaOutboxPayload["kind"]>(legacyAiPayload.members.map((member) => member.fields.kind.value));
const expireRef = makeFunctionReference<"mutation", { clientKey: string }, null>("comma/pendingSends:expire");

/** What the user sends: nothing goes out after NOT_SENT_AFTER_MS, so an executor that comes back hours later never sends it. */
export const EXPIRING_KINDS = new Set<CommaOutboxPayload["kind"]>(["send", "sendAttachment", "sendContact", "createChat", "createFaceTimeLink", "sendScheduledNow", "sendEmail"]);

/**
 * How long after a lost answer the send may still be found. Slack and Gmail check at 20 seconds and 2 minutes, each of
 * which can wait half a minute on every request it makes. For iMessage the Mini rereads Messages every two minutes.
 */
const UNKNOWN_CHECK_WINDOW_MS = 3.5 * 60_000;
export const STILL_CHECKING = "Still checking whether this send went through. Wait a moment before trying again.";
export const ALREADY_SENT = "This already went out. Check the conversation.";
export const ALREADY_SCHEDULED = "This is already scheduled. Check Scheduled.";

/** Whether a send whose answer was lost is still being looked for. Sending it again meanwhile could deliver it twice. */
export const beingChecked = (row: Doc<"comma_outbox">): boolean =>
  row.status === "unknown" && laneOfRow(row).onUnknown !== undefined && Date.now() - row.updatedAt < UNKNOWN_CHECK_WINDOW_MS;

/** The files' own bytes, since two pictures can share a name; the names when an upload is gone. */
async function fileParts(ctx: MutationCtx, files: readonly { storageId: Id<"_storage">; filename: string }[]): Promise<string[]> {
  return await Promise.all(files.map(async ({ storageId, filename }) => (await ctx.db.system.get(storageId))?.sha256 ?? filename));
}

/** What makes a command with no bubble to retry from the same send as another of its kind. */
async function sendParts(ctx: MutationCtx, conversationId: Id<"comma_conversations"> | undefined, payload: CommaOutboxPayload): Promise<string | null> {
  if (payload.kind === "sendEmail") {
    const { accountId, text, email } = payload;
    return JSON.stringify([accountId, text, email.to, email.cc, email.subject, await fileParts(ctx, email.attachments ?? [])]);
  }
  if (payload.kind === "sendAttachment") return JSON.stringify([conversationId, payload.caption ?? "", await fileParts(ctx, [payload, ...(payload.extraFiles ?? [])])]);
  if (payload.kind === "createChat") return JSON.stringify([payload.addresses.map((address) => normalizeHandle(address) || address.trim()).sort(), payload.text.trim()]);
  if (payload.kind === "sendContact") return JSON.stringify([conversationId, payload.name, payload.address, payload.caption ?? ""]);
  if (payload.kind === "createFaceTimeLink") return JSON.stringify([conversationId]);
  // The time is left out: the same words picked for another time are still the same message sent twice.
  if (payload.kind === "schedule") return JSON.stringify([conversationId, payload.text.trim()]);
  return null;
}

/** How far before its enqueue a send's copy may be dated, for clock skew between Convex and the Mac. */
const SKEW_MS = 15_000;

/**
 * Whether the conversation holds a message of the user's since `since` with these words, or carrying this file, that no
 * other send of theirs made. `clientKey` is the send it may be the copy of.
 */
async function copyIn(ctx: MutationCtx, conversationId: Id<"comma_conversations">, since: number, { text, filename, clientKey }: { text: string; filename?: string; clientKey?: string }): Promise<boolean> {
  const messages = ctx.db.query("comma_messages").withIndex("by_conversation_date", (q) => q.eq("conversationId", conversationId).gte("dateCreated", since));
  for await (const message of messages) {
    if (!message.isFromMe || message.sendState || message.retracted || message.isGroupEvent || couldNotDeliver(message)) continue;
    if (filename === undefined) {
      if (message.text.trim() !== text.trim()) continue;
    } else {
      const files = await ctx.db.query("comma_attachments").withIndex("by_messageGuid", (q) => q.eq("messageGuid", message.guid)).collect();
      if (!files.some((file) => attachmentName(file) === filename)) continue;
    }
    const owner = message.clientKey ?? (await ctx.db.query("comma_outbox").withIndex("by_resultGuid", (q) => q.eq("resultGuid", message.guid)).first())?.clientKey;
    if (!owner || owner === clientKey) return true;
  }
  return false;
}

/** Why an iMessage command whose answer was lost must not run again: what it made has since reached Comma. Null when nothing has. */
async function lostButDone(ctx: MutationCtx, { clientKey, payload, conversationId, createdAt }: Doc<"comma_outbox">): Promise<string | null> {
  const since = createdAt - SKEW_MS;
  if (payload.kind === "createChat") {
    const recent = ctx.db.query("comma_conversations").withIndex("by_lastMessageAt", (q) => q.gte("lastMessageAt", since));
    for await (const { _id, platform, participants } of recent) {
      if ((platform ?? "imessage") !== "imessage" || participants.length !== payload.addresses.length) continue;
      if (!payload.addresses.every((address) => participants.some((person) => addressesMatch(person.address, address)))) continue;
      if (await copyIn(ctx, _id, since, { text: payload.text, clientKey })) return ALREADY_SENT;
    }
    return null;
  }
  if (!conversationId) return null;
  if (payload.kind === "sendAttachment") return await copyIn(ctx, conversationId, since, { text: "", filename: payload.filename, clientKey }) ? ALREADY_SENT : null;
  if (payload.kind !== "schedule") return null;
  const waiting = await ctx.db.query("comma_scheduled").withIndex("by_sendAt", (q) => q.gte("sendAt", since)).collect();
  if (waiting.some((row) => row.conversationId === conversationId && row.status !== "failed" && row.status !== "expired" && row._creationTime >= since && row.text.trim() === payload.text.trim())) return ALREADY_SCHEDULED;
  return await copyIn(ctx, conversationId, since, { text: payload.text, clientKey }) ? ALREADY_SENT : null;
}

const REPEAT_WINDOW_MS = 60 * 60_000;

/**
 * Send now and Edit on a scheduled iMessage that may have gone out: BlueBubbles lost track of it while sending it, or
 * its time has passed and the Mini has not said how it went. Its copy is looked for first, and the Mini gets time to
 * report one. The Mini refuses one this list does not know about yet (`mayHaveSentUnseen`).
 */
async function checkScheduledMayHaveSent(ctx: MutationCtx, payload: CommaOutboxPayload): Promise<void> {
  if (payload.kind !== "sendScheduledNow" && payload.kind !== "editScheduled") return;
  const row = await ctx.db.query("comma_scheduled").withIndex("by_bbId", (q) => q.eq("bbId", payload.bbId)).first();
  if (!row?.conversationId || !(row.status === "interrupted" || (row.status === "pending" && row.sendAt <= Date.now()))) return;
  if (await copyIn(ctx, row.conversationId, row.sendAt - SKEW_MS, { text: row.text })) throw new ConvexError(ALREADY_SENT);
  if (Date.now() - row.sendAt < UNKNOWN_CHECK_WINDOW_MS) throw new ConvexError(STILL_CHECKING);
}

/**
 * A new email, a new chat, a file, a contact card, a FaceTime link and a Send later have no bubble to retry from, so the
 * app sends them again as new commands. While the first one's answer is lost and it is still being looked for, the second
 * try is refused. When Slack or Gmail has since found it, the second try is answered with it, once; an iMessage one that
 * has turned up in Comma is refused for the rest of the hour. One that never turns up may be sent again.
 */
export async function repeatedSend(ctx: MutationCtx, { clientKey, conversationId, payload }: {
  clientKey: string; conversationId?: Id<"comma_conversations">; payload: CommaOutboxPayload;
}): Promise<Id<"comma_outbox"> | null> {
  if (await ctx.db.query("comma_outbox").withIndex("by_clientKey", (q) => q.eq("clientKey", clientKey)).unique()) return null;
  await checkScheduledMayHaveSent(ctx, payload);
  const parts = await sendParts(ctx, conversationId, payload);
  if (parts === null) return null;
  const platform = payload.kind === "sendEmail" ? "gmail" : (conversationId && (await ctx.db.get(conversationId))?.platform) || "imessage";
  const { lane } = laneOf(platform, payload);
  const recent = async (status: "unknown" | "sent") => await ctx.db.query("comma_outbox")
    .withIndex("by_lane_status_createdAt", (q) => q.eq("lane", lane).eq("status", status).gt("createdAt", Date.now() - REPEAT_WINDOW_MS)).order("desc")
    .filter((q) => q.eq(q.field("payload.kind"), payload.kind)).take(50);
  // The user said it was not sent, and since then it arrived after all.
  if (payload.kind === "createChat") {
    const released = await ctx.db.query("comma_outbox")
      .withIndex("by_lane_status_createdAt", (q) => q.eq("lane", lane).eq("status", "failed"))
      .order("desc")
      .filter((q) => q.eq(q.field("payload.kind"), "createChat"))
      .take(50);
    const target = createChatTargetKey(payload.addresses);
    for (const row of released) {
      if (row.error !== NOT_SENT_BY_USER || row.updatedAt <= Date.now() - REPEAT_WINDOW_MS) continue;
      if (row.payload.kind !== "createChat" || createChatTargetKey(row.payload.addresses) !== target) continue;
      const done = await lostButDone(ctx, row);
      if (done) throw new ConvexError(done);
    }
  }
  for (const row of [...await recent("unknown"), ...await recent("sent")]) {
    const found = row.foundAt !== undefined && (row.retriedAs === undefined || row.retriedAs === clientKey);
    const lost = lane === "imessage" && row.status === "unknown" && row.retriedAs === undefined;
    if ((!found && !lost && !beingChecked(row)) || await sendParts(ctx, row.conversationId, row.payload) !== parts) continue;
    if (!found) {
      const done = lost ? await lostButDone(ctx, row) : null;
      if (done) throw new ConvexError(done);
      if (beingChecked(row)) throw new ConvexError(STILL_CHECKING);
      await ctx.db.patch(row._id, { retriedAs: clientKey });
      continue;
    }
    await ctx.db.patch(row._id, { retriedAs: clientKey });
    return row._id;
  }
  return null;
}

/** Canonical recipient-set key for a createChat command, order-independent and normalized. */
export function createChatTargetKey(addresses: readonly string[]): string {
  return [...new Set(addresses.map((address) => handleKey(address)))].sort().join(",");
}

/** Finds an in-flight or uncertain createChat to the exact same recipients, so a second one is never queued. */
export async function findActiveCreateChat(
  ctx: QueryCtx,
  addresses: readonly string[],
  options: { draftOnly?: boolean } = {},
): Promise<Doc<"comma_outbox"> | null> {
  const target = createChatTargetKey(addresses);
  for (const status of ["pending", "claimed", "unknown"] as const) {
    const rows = await ctx.db.query("comma_outbox")
      .withIndex("by_lane_status_createdAt", (q) => q.eq("lane", "imessage").eq("status", status))
      .order("desc")
      .take(100);
    for (const row of rows) {
      if (row.payload.kind !== "createChat") continue;
      if (options.draftOnly && row.pendingDraftId === undefined) continue;
      if (createChatTargetKey(row.payload.addresses) !== target) continue;
      if (status === "unknown" && row.retriedAs !== undefined) {
        // Sent again, the second try answers for it. One that failed says nothing about the first.
        const again = await ctx.db.query("comma_outbox").withIndex("by_clientKey", (q) => q.eq("clientKey", row.retriedAs!)).unique();
        if (again && again.status !== "failed") continue;
      }
      return row;
    }
  }
  return null;
}

/** Refuses queuing or preparing a new chat while another createChat to the same recipient is waiting, running, or unknown. */
export async function assertNoActiveCreateChat(
  ctx: QueryCtx,
  addresses: readonly string[],
  options: { draftOnly?: boolean } = {},
): Promise<void> {
  const active = await findActiveCreateChat(ctx, addresses, options);
  if (!active) return;
  if (active.status === "unknown") {
    throw new ConvexError("An earlier new chat to this recipient may have already gone out. Check Messages before sending again.");
  }
  throw new ConvexError("A new chat to this recipient is already being sent.");
}

export const NOT_SENT_BY_USER = "Marked as not sent";

/** Idempotent on clientKey. A send shows its pending bubble at once. */
export async function enqueueCommand(ctx: MutationCtx, { clientKey, conversationId, payload, clientSentAt, pendingDraftId }: {
  clientKey: string; conversationId?: Id<"comma_conversations">; payload: CommaOutboxPayload; clientSentAt?: number;
  pendingDraftId?: Id<"comma_drafts">;
}): Promise<{ id: Id<"comma_outbox">; created: boolean }> {
  const existing = await ctx.db
    .query("comma_outbox")
    .withIndex("by_clientKey", (q) => q.eq("clientKey", clientKey))
    .unique();
  if (existing) return { id: existing._id, created: false };
  const now = Date.now();
  if (LEGACY_AI_KINDS.has(payload.kind)) throw new ConvexError("Reply suggestions were removed");
  // A send caught on a dead socket replays when the device reconnects; refuse it if the user's deadline already passed.
  if (EXPIRING_KINDS.has(payload.kind) && clientSentAt !== undefined && now - clientSentAt >= NOT_SENT_AFTER_MS) {
    throw new ConvexError(NOT_SENT_ERROR);
  }
  if (!conversationId && !GLOBAL_KINDS.has(payload.kind)) throw new Error("conversationId is required for this command");
  const conversation = conversationId ? await ctx.db.get(conversationId) : null;
  if (conversationId && !conversation) throw new Error("Conversation not found");
  const route = conversation ? sendRoute(conversation) : undefined;
  const unsupported = conversation && route && unsupportedReason(route, conversation.isGroup, payload);
  if (unsupported) throw new ConvexError(unsupported);
  if (payload.kind === "createChat") await assertNoActiveCreateChat(ctx, payload.addresses, { draftOnly: !pendingDraftId });
  if (payload.kind === "sendEmail") await checkNewEmail(ctx, payload);
  if (payload.kind === "sendEmail" || payload.kind === "send") await checkEmailFiles(ctx, payload.email);
  // A new email names its mailbox. ponytail: createChat names no platform, so it is iMessage's until another platform creates chats.
  const platform = route?.platform ?? (payload.kind === "sendEmail" ? "gmail" : "imessage");
  const id = await insertCommand(ctx, {
    clientKey, conversationId, route, payload, platform, now,
    ...(pendingDraftId ? { pendingDraftId } : {}),
  });
  if (payload.kind === "send" && conversation && route) await createPendingSend(ctx, { conversation, route, clientKey, payload, now });
  if (EXPIRING_KINDS.has(payload.kind)) await ctx.scheduler.runAfter(NOT_SENT_AFTER_MS, expireRef, { clientKey });
  return { id, created: true };
}

/** Gmail's cap on a message's files together. */
export const MAX_EMAIL_FILES_BYTES = 25 * 1024 * 1024;
export const EMAIL_FILES_LIMIT = "The files are over Gmail's 25 MB limit";

/** An email's files over Gmail's cap are refused while the composer still holds them, not after it has closed. */
export async function checkEmailFiles(ctx: MutationCtx, email: { attachments?: { storageId: Id<"_storage"> }[] } | undefined): Promise<void> {
  let total = 0;
  for (const { storageId } of email?.attachments ?? []) total += (await ctx.db.system.get(storageId))?.size ?? 0;
  if (total > MAX_EMAIL_FILES_BYTES) throw new ConvexError(EMAIL_FILES_LIMIT);
}

/** A new email goes from a mailbox to someone; Convex refuses it here rather than in the lane. */
async function checkNewEmail(ctx: MutationCtx, payload: Extract<CommaOutboxPayload, { kind: "sendEmail" }>): Promise<void> {
  if ((await ctx.db.get(payload.accountId))?.platform !== "gmail") throw new ConvexError("Choose a mailbox to send from");
  if (!payload.email.to.length && !payload.email.cc.length) throw new ConvexError("An email needs someone to send it to");
}

/** Inserts a pending command into its lane, and starts the lane's executor when Convex runs it. */
export async function insertCommand(ctx: MutationCtx, { platform, now, ...fields }: {
  clientKey: string; conversationId?: Id<"comma_conversations">; route?: CommaRoute; payload: CommaOutboxPayload;
  platform: CommaRoute["platform"]; now: number; pendingDraftId?: Id<"comma_drafts">;
}): Promise<Id<"comma_outbox">> {
  const { lane } = laneOf(platform, fields.payload);
  const id = await ctx.db.insert("comma_outbox", { ...fields, lane, status: "pending", attempts: 0, createdAt: now, updatedAt: now });
  await wakeLane(ctx, lane);
  return id;
}

/** The bubble shows at once, and the sidebar moves with it rather than a platform round trip later. */
async function createPendingSend(ctx: MutationCtx, { conversation, route, clientKey, payload, now }: {
  conversation: Doc<"comma_conversations">; route: CommaRoute; clientKey: string; payload: SendPayload; now: number;
}): Promise<void> {
  // The real row's refreshLastMessage overwrites this preview, and a stranded send stays the preview.
  await ctx.db.patch(conversation._id, {
    lastMessage: { guid: pendingGuid(clientKey), text: payload.text, dateCreated: now, isFromMe: true, senderName: null, hasAttachments: false, sendState: "queued" },
    lastMessageAt: Math.max(conversation.lastMessageAt, now),
  });
  await ctx.db.insert("comma_messages", {
    platform: route.platform,
    ...(route.accountId ? { accountId: route.accountId } : {}),
    guid: pendingGuid(clientKey),
    conversationId: conversation._id,
    dateCreated: now,
    isFromMe: true,
    text: payload.text,
    ...(route.platform === "imessage" ? {
      imessage: {
        chatGuid: route.chatGuid,
        service: messageService(profileRoute(route, conversation.isGroup).service),
        error: 0,
        isAssociatedMessage: false,
      },
    } : {}),
    edited: false,
    retracted: false,
    replyToGuid: payload.replyToGuid,
    isGroupEvent: false,
    mentions: payload.mentions ?? [],
    attachmentGuids: [],
    clientKey,
    sourceVersion: 0,
    sendState: "queued",
  });
}


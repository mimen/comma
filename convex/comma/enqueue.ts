import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";

import { NOT_SENT_AFTER_MS, NOT_SENT_ERROR, pendingGuid } from "../../apps/imsg/shared/pending-send";
import { messageService } from "../../apps/imsg/shared/platform-profile";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { legacyAiPayload, type CommaOutboxPayload, type CommaRoute } from "../schema/comma/validators";

import { handleKey, sendRoute } from "./conversationIdentity";
import { laneOf, laneOfRow, wakeLane } from "./lanes";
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

/** Whether a send whose answer was lost is still being looked for. Sending it again meanwhile could deliver it twice. */
export const beingChecked = (row: Doc<"comma_outbox">): boolean =>
  row.status === "unknown" && laneOfRow(row).onUnknown !== undefined && Date.now() - row.updatedAt < UNKNOWN_CHECK_WINDOW_MS;

/** The files' own bytes, since two pictures can share a name; the names when an upload is gone. */
async function fileParts(ctx: MutationCtx, files: readonly { storageId: Id<"_storage">; filename: string }[]): Promise<string[]> {
  return await Promise.all(files.map(async ({ storageId, filename }) => (await ctx.db.system.get(storageId))?.sha256 ?? filename));
}

/** What makes a new email or a file the same send as another. */
async function sendParts(ctx: MutationCtx, conversationId: Id<"comma_conversations"> | undefined, payload: CommaOutboxPayload): Promise<string | null> {
  if (payload.kind === "sendEmail") {
    const { accountId, text, email } = payload;
    return JSON.stringify([accountId, text, email.to, email.cc, email.subject, await fileParts(ctx, email.attachments ?? [])]);
  }
  if (payload.kind === "sendAttachment") return JSON.stringify([conversationId, payload.caption ?? "", await fileParts(ctx, [payload, ...(payload.extraFiles ?? [])])]);
  return null;
}

const REPEAT_WINDOW_MS = 60 * 60_000;

/**
 * A new email and a file have no bubble to retry from, so the composer sends them again as new commands. When the first
 * one's answer was lost and it has since turned up, this is that send, and the second try is answered with it, once.
 * While it is still being looked for, the second try is refused.
 */
export async function repeatedSend(ctx: MutationCtx, { clientKey, conversationId, payload }: {
  clientKey: string; conversationId?: Id<"comma_conversations">; payload: CommaOutboxPayload;
}): Promise<Id<"comma_outbox"> | null> {
  const lane = payload.kind === "sendEmail" ? "gmail" : payload.kind === "sendAttachment" ? "slack" : null;
  if (!lane || await ctx.db.query("comma_outbox").withIndex("by_clientKey", (q) => q.eq("clientKey", clientKey)).unique()) return null;
  const parts = await sendParts(ctx, conversationId, payload);
  const recent = async (status: "unknown" | "sent") => await ctx.db.query("comma_outbox")
    .withIndex("by_lane_status_createdAt", (q) => q.eq("lane", lane).eq("status", status).gt("createdAt", Date.now() - REPEAT_WINDOW_MS)).order("desc")
    .filter((q) => q.eq(q.field("payload.kind"), payload.kind)).take(50);
  for (const row of [...await recent("unknown"), ...await recent("sent")]) {
    const found = row.foundAt !== undefined && (row.retriedAs === undefined || row.retriedAs === clientKey);
    if ((!found && !beingChecked(row)) || await sendParts(ctx, row.conversationId, row.payload) !== parts) continue;
    if (!found) throw new ConvexError(STILL_CHECKING);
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
export async function findActiveCreateChat(ctx: QueryCtx, addresses: readonly string[]): Promise<Doc<"comma_outbox"> | null> {
  const target = createChatTargetKey(addresses);
  for (const status of ["pending", "claimed", "unknown"] as const) {
    const rows = await ctx.db.query("comma_outbox")
      .withIndex("by_lane_status_createdAt", (q) => q.eq("lane", "imessage").eq("status", status))
      .order("desc")
      .take(100);
    const match = rows.find((row) => row.payload.kind === "createChat" && createChatTargetKey(row.payload.addresses) === target);
    if (match) return match;
  }
  return null;
}

/** Refuses queuing or preparing a new chat while another createChat to the same recipient is waiting, running, or unknown. */
export async function assertNoActiveCreateChat(ctx: QueryCtx, addresses: readonly string[]): Promise<void> {
  const active = await findActiveCreateChat(ctx, addresses);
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
  if (payload.kind === "createChat") await assertNoActiveCreateChat(ctx, payload.addresses);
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


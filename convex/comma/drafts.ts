import { ConvexError, v } from "convex/values";
import { parsePhoneNumberFromString } from "libphonenumber-js";

import { formatPhone, parseHandle } from "../../apps/imsg/shared/address";
import { support } from "../../apps/imsg/shared/platform-profile";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalAction, internalQuery, type MutationCtx, type QueryCtx } from "../_generated/server";
import { assertAllowed } from "../_lib/authed";
import { draftListItem, type DraftAttachment } from "../schema/comma/validators";

import { internalMutation, mutation } from "./changeLog";
import { handleKey, sendRoute } from "./conversationIdentity";
import { type ConversationRef, findConversation } from "./conversationLookup";
import { beingChecked, findActiveCreateChat, NOT_SENT_BY_USER, STILL_CHECKING } from "./enqueue";
import { profileRoute } from "./routeSupport";
import { partDelivery } from "./t3DraftState";

export type PendingDraftTarget = NonNullable<Doc<"comma_drafts">["pendingTarget"]>;

const NEW_IMESSAGE_PREFIX = "new:imessage:";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export const pendingConversationId = (target: Pick<PendingDraftTarget, "platform" | "address">): string =>
  `${NEW_IMESSAGE_PREFIX}${target.address}`;

export function parsePendingConversationId(id: string): { platform: "imessage"; address: string } | null {
  if (!id.startsWith(NEW_IMESSAGE_PREFIX)) return null;
  const address = id.slice(NEW_IMESSAGE_PREFIX.length).trim();
  return address ? { platform: "imessage", address } : null;
}

/** A phone number as a person reads it: national format in the US and Canada, international elsewhere. */
export function displayPhone(raw: string): string {
  const trimmed = raw.trim();
  const phone = trimmed.startsWith("+")
    ? parsePhoneNumberFromString(trimmed)
    : parsePhoneNumberFromString(trimmed, "US");
  if (!phone?.isPossible()) return formatPhone(raw);
  return phone.countryCallingCode === "1" ? phone.formatNational() : phone.formatInternational();
}

export const displayDraftAddress = (address: string): string =>
  parseHandle(address)?.kind === "phone" ? displayPhone(parseHandle(address)!.address) : address;

export type ValidatedNewRecipient =
  | { ok: true; address: string; handleKey: string; kind: "phone" | "email" }
  | { ok: false; detail: string };

/** Validates and normalizes a phone number or iMessage Apple ID email for a brand-new thread. */
export async function validateNewRecipient(ctx: QueryCtx, raw: string): Promise<ValidatedNewRecipient> {
  const handle = parseHandle(raw);
  if (!handle) return { ok: false, detail: "Invalid phone number or email" };
  let address: string;
  let kind: "phone" | "email";
  if (handle.kind === "email") {
    const cleaned = handle.address.trim().toLowerCase();
    if (!EMAIL_RE.test(cleaned)) return { ok: false, detail: "Invalid phone number or email" };
    address = cleaned;
    kind = "email";
  } else if (handle.kind === "phone") {
    const cleaned = handle.address.trim();
    const parsed = cleaned.startsWith("+")
      ? parsePhoneNumberFromString(cleaned)
      : parsePhoneNumberFromString(cleaned, "US");
    if (!parsed?.isValid()) return { ok: false, detail: "Invalid phone number or email" };
    address = parsed.number;
    kind = "phone";
  } else {
    return { ok: false, detail: "Invalid phone number or email" };
  }
  const key = handleKey(address);
  const accounts = await ctx.db.query("comma_accounts")
    .withIndex("by_platform_externalId", (q) => q.eq("platform", "imessage"))
    .collect();
  if (accounts.some((account) => account.selfHandles.some((self) => handleKey(self) === key))) {
    return { ok: false, detail: "Cannot draft a new thread to your own handle" };
  }
  return { ok: true, address, handleKey: key, kind };
}

/** Refuses attachments on a conversation whose platform profile does not support them. */
export function assertDraftAttachmentsSupported(conversation: Doc<"comma_conversations">): void {
  const supported = support(profileRoute(sendRoute(conversation), conversation.isGroup), "attachments");
  if (!supported?.ok) throw new ConvexError(supported?.reason ?? "Attachments are not supported in this conversation");
}

async function draftFor(ctx: QueryCtx, conversationId: Id<"comma_conversations">): Promise<Doc<"comma_drafts"> | null> {
  return await ctx.db
    .query("comma_drafts")
    .withIndex("by_conversationId", (q) => q.eq("conversationId", conversationId))
    .unique();
}

export async function deleteConversationDraft(ctx: MutationCtx, conversationId: Id<"comma_conversations">): Promise<null> {
  const draft = await draftFor(ctx, conversationId);
  if (draft) await ctx.db.delete(draft._id);
  return null;
}

/** The composer's text. Editing an agent draft makes it the user's; attachments stay until sent or removed. */
export const setDraft = mutation({
  args: { conversationId: v.id("comma_conversations"), text: v.string() },
  returns: v.null(),
  handler: async (ctx, { conversationId, text }) => {
    await assertAllowed(ctx);
    const draft = await draftFor(ctx, conversationId);
    if (!text && !draft?.attachments?.length) return await deleteConversationDraft(ctx, conversationId);
    // The composer echoes a loaded draft back; that is not an edit.
    if (draft?.text === text) return null;
    const updatedAt = Date.now();
    if (draft) await ctx.db.patch(draft._id, { text, updatedAt, source: "user" });
    else await ctx.db.insert("comma_drafts", { conversationId, text, updatedAt, source: "user" });
    return null;
  },
});

export const clearDraft = mutation({
  args: { conversationId: v.id("comma_conversations") },
  returns: v.null(),
  handler: async (ctx, { conversationId }) => {
    await assertAllowed(ctx);
    return await deleteConversationDraft(ctx, conversationId);
  },
});

/** Edits a pending new-thread draft from Comma's UI; editing an agent draft makes it the user's. */
export const setPendingDraft = mutation({
  args: { draftId: v.id("comma_drafts"), text: v.string() },
  returns: v.null(),
  handler: async (ctx, { draftId, text }) => {
    await assertAllowed(ctx);
    const draft = await ctx.db.get(draftId);
    if (!draft) return null;
    if (draft.text === text) return null;
    await ctx.db.patch(draft._id, { text, updatedAt: Date.now(), source: "user" });
    return null;
  },
});

/** Discards a pending new-thread draft from Comma's UI, leaving no empty chat behind. */
export const clearPendingDraft = mutation({
  args: { draftId: v.id("comma_drafts") },
  returns: v.null(),
  handler: async (ctx, { draftId }) => {
    await assertAllowed(ctx);
    const draft = await ctx.db.get(draftId);
    if (draft && !draft.conversationId) await ctx.db.delete(draft._id);
    return null;
  },
});

export const removeDraftAttachment = mutation({
  args: { conversationId: v.id("comma_conversations"), storageId: v.id("_storage") },
  returns: v.null(),
  handler: async (ctx, { conversationId, storageId }) => {
    await assertAllowed(ctx);
    const draft = await draftFor(ctx, conversationId);
    if (!draft?.attachments) return null;
    const attachments = draft.attachments.filter((a) => a.storageId !== storageId);
    if (!draft.text && attachments.length === 0) await ctx.db.delete(draft._id);
    else await ctx.db.patch(draft._id, { attachments, updatedAt: Date.now() });
    return null;
  },
});

/**
 * The agent's write path (Convex CLI, admin key). Replaces an unowned or same-owner agent draft,
 * but never a user draft or another bot's pending draft unless forced. Attachments must come from
 * storeAttachment so the normal sendAttachment command finds their finalized upload.
 */
export const prepareDraft = internalMutation({
  args: {
    conversationId: v.optional(v.id("comma_conversations")),
    chatGuid: v.optional(v.string()),
    address: v.optional(v.string()),
    text: v.string(),
    note: v.optional(v.string()),
    attachments: v.optional(v.array(v.id("_storage"))),
    force: v.optional(v.boolean()),
  },
  returns: v.object({ conversationId: v.id("comma_conversations"), draftId: v.id("comma_drafts"), replaced: v.boolean() }),
  handler: async (ctx, { text, note, attachments = [], force, ...to }) => {
    if (!text.trim() && attachments.length === 0) throw new Error("A draft needs text or an attachment");
    const conversationId = await requireConversation(ctx, to);
    if (attachments.length > 0) assertDraftAttachmentsSupported((await ctx.db.get(conversationId))!);
    const written = await writeAgentDraft(ctx, conversationId, { text, note, attachments: await recordedAttachments(ctx, attachments), force });
    if (!written.ok) {
      if (written.reason === "user_draft") {
        throw new Error("The conversation has an unsent draft the user wrote. Pass force to replace it.");
      }
      throw new Error(`The conversation already has a pending agent draft${written.existingNote ? ` (${written.existingNote})` : ""}. Coordinate with its owner or pass force to replace it.`);
    }
    return { conversationId, draftId: written.draftId, replaced: written.replaced };
  },
});

async function requireConversation(ctx: QueryCtx, to: ConversationRef): Promise<Id<"comma_conversations">> {
  const conversation = await findConversation(ctx, to);
  if (!conversation) throw new Error(`No conversation for ${to.conversationId ?? to.chatGuid ?? to.address}`);
  return conversation._id;
}

/** prepareDraft's recipient check, run by the CLI before it uploads anything. */
export const resolveDraftTarget = internalQuery({
  args: { conversationId: v.optional(v.id("comma_conversations")), chatGuid: v.optional(v.string()), address: v.optional(v.string()) },
  returns: v.id("comma_conversations"),
  handler: async (ctx, to) => await requireConversation(ctx, to),
});

/** The composer attachment for each upload recorded by recordUpload, so sendAttachment accepts it. */
export async function recordedAttachments(ctx: QueryCtx, storageIds: Id<"_storage">[]): Promise<DraftAttachment[]> {
  const stored = [];
  for (const storageId of storageIds) {
    const upload = await ctx.db.query("comma_uploads").withIndex("by_storageId", (q) => q.eq("storageId", storageId)).unique();
    if (!upload) throw new Error(`Attachment ${storageId} was not stored through storeAttachment`);
    stored.push({ storageId, filename: upload.filename, mimeType: upload.mimeType, size: upload.totalBytes });
  }
  return stored;
}

const BOT_ITEM_PREFIX = /\b([A-Z][A-Z0-9]{1,9})-\d+\b/;

/** Identifies who owns an agent draft: its in-app agent chat, or a bot item-ID prefix in its note (e.g. PLUTO-12 -> bot:PLUTO). */
export function draftOwner(note?: string, agentChatId?: Id<"comma_agent_chats">): string | null {
  if (agentChatId) return `agent:${agentChatId}`;
  const match = note ? BOT_ITEM_PREFIX.exec(note) : null;
  return match ? `bot:${match[1]}` : null;
}

export type WriteAgentDraftResult =
  | { ok: true; draftId: Id<"comma_drafts">; replaced: boolean }
  | { ok: false; reason: "user_draft" }
  | { ok: false; reason: "agent_draft"; existingNote?: string };

/**
 * Writes an agent draft into the composer. Replaces an unowned or same-owner agent draft, but
 * never a user draft or another owner's pending agent draft unless forced; rejected writes change
 * nothing and return `{ ok: false, reason }`. chatId names the agent chat that wrote it; a draft
 * from the CLI has none.
 */
export async function writeAgentDraft(ctx: MutationCtx, conversationId: Id<"comma_conversations">, { text, note, attachments, force, chatId }: {
  text: string; note?: string; attachments: DraftAttachment[]; force?: boolean; chatId?: Id<"comma_agent_chats">;
}): Promise<WriteAgentDraftResult> {
  if (attachments.length > 0) {
    const conversation = await ctx.db.get(conversationId);
    if (conversation) assertDraftAttachmentsSupported(conversation);
  }
  const existing = await draftFor(ctx, conversationId);
  const hasContent = existing !== null && (existing.text.trim().length > 0 || (existing.attachments?.length ?? 0) > 0);
  if (hasContent && !force) {
    if (existing.source !== "agent") return { ok: false, reason: "user_draft" };
    const existingOwner = draftOwner(existing.note, existing.agentChatId);
    const nextOwner = draftOwner(note, chatId);
    if (existingOwner !== null && existingOwner !== nextOwner) {
      return { ok: false, reason: "agent_draft", ...(existing.note !== undefined ? { existingNote: existing.note } : {}) };
    }
  }
  const fields = {
    text, updatedAt: Date.now(), source: "agent" as const, note, attachments: attachments.length ? attachments : undefined,
    agentChatId: chatId, gmailTarget: undefined, promotedFrom: undefined,
  };
  if (existing) await ctx.db.patch(existing._id, fields);
  const draftId = existing?._id ?? await ctx.db.insert("comma_drafts", { conversationId, ...fields });
  return { ok: true, draftId, replaced: existing !== null };
}

/** Writes or replaces a pending agent draft for a handle that has no conversation yet. */
export async function writePendingAgentDraft(ctx: MutationCtx, target: PendingDraftTarget, { text, note, force }: {
  text: string; note?: string; force?: boolean;
}): Promise<WriteAgentDraftResult> {
  const existing = await ctx.db
    .query("comma_drafts")
    .withIndex("by_pendingHandleKey", (q) => q.eq("pendingTarget.handleKey", target.handleKey))
    .unique();
  const hasContent = existing !== null && existing.text.trim().length > 0;
  if (hasContent && !force) {
    if (existing.source !== "agent") return { ok: false, reason: "user_draft" };
    const existingOwner = draftOwner(existing.note, existing.agentChatId);
    const nextOwner = draftOwner(note, undefined);
    if (existingOwner !== null && existingOwner !== nextOwner) {
      return { ok: false, reason: "agent_draft", ...(existing.note !== undefined ? { existingNote: existing.note } : {}) };
    }
  }
  const fields = {
    pendingTarget: target,
    promotedFrom: undefined,
    text,
    updatedAt: Date.now(),
    source: "agent" as const,
    note,
    attachments: undefined,
    agentChatId: undefined,
    gmailTarget: undefined,
  };
  if (existing) await ctx.db.patch(existing._id, fields);
  const draftId = existing?._id ?? await ctx.db.insert("comma_drafts", fields);
  return { ok: true, draftId, replaced: existing !== null };
}

/**
 * Moves a pending new-thread draft onto a real conversation once one appears for the same handle.
 * Leaves any existing draft on the real conversation untouched.
 */
export async function promotePendingDraft(
  ctx: MutationCtx,
  key: string,
  conversationId: Id<"comma_conversations">,
): Promise<Id<"comma_drafts"> | null> {
  const pending = await ctx.db
    .query("comma_drafts")
    .withIndex("by_pendingHandleKey", (q) => q.eq("pendingTarget.handleKey", key))
    .unique();
  if (!pending?.pendingTarget) return null;
  const existing = await draftFor(ctx, conversationId);
  if (existing) return null;
  await ctx.db.patch(pending._id, {
    conversationId,
    pendingTarget: undefined,
    promotedFrom: pendingConversationId(pending.pendingTarget),
  });
  return pending._id;
}

/** Large files skip base64: the CLI posts bytes to this URL, then records the upload. */
export const generateUploadUrl = internalMutation({
  args: {},
  returns: v.string(),
  handler: async (ctx) => await ctx.storage.generateUploadUrl(),
});

/** Finalizes stored bytes the way the composer's finalizeUpload does, so sendAttachment accepts them. */
export const recordUpload = internalMutation({
  args: { storageId: v.id("_storage"), filename: v.string(), mimeType: v.string() },
  returns: v.object({ storageId: v.id("_storage"), size: v.number() }),
  handler: async (ctx, upload) => await recordUploadRow(ctx, upload),
});

export async function recordUploadRow(ctx: MutationCtx, upload: { storageId: Id<"_storage">; filename: string; mimeType: string }) {
  if (!upload.filename.trim() || !upload.mimeType.trim()) throw new Error("Filename and MIME type are required");
  const stored = await ctx.db.system.get(upload.storageId);
  if (!stored || stored.size === 0) throw new Error("Stored file is missing or empty");
  const existing = await ctx.db.query("comma_uploads").withIndex("by_storageId", (q) => q.eq("storageId", upload.storageId)).first();
  if (!existing) await ctx.db.insert("comma_uploads", { ...upload, totalBytes: stored.size, createdAt: Date.now() });
  return { storageId: upload.storageId, size: stored.size };
}

/** Stores an agent's attachment bytes and finalizes the upload the way the composer's upload does. */
export const storeAttachment = internalAction({
  args: { filename: v.string(), mimeType: v.string(), base64: v.string() },
  returns: v.object({ storageId: v.id("_storage"), size: v.number() }),
  handler: async (ctx, { filename, mimeType, base64 }) => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    if (bytes.length === 0) throw new Error("Attachment is empty");
    const storageId = await ctx.storage.store(new Blob([bytes], { type: mimeType }));
    return await ctx.runMutation(internal.comma.drafts.recordUpload, { storageId, filename, mimeType });
  },
});

export const listAgentDrafts = internalQuery({
  args: {},
  returns: v.array(draftListItem),
  handler: async (ctx) => {
    const drafts = await ctx.db.query("comma_drafts").withIndex("by_updatedAt").order("desc").take(500);
    return drafts
      .filter((d): d is Doc<"comma_drafts"> & { conversationId: Id<"comma_conversations"> } => d.source === "agent" && d.conversationId !== undefined)
      .map((d) => ({
        conversationId: d.conversationId, text: d.text, updatedAt: d.updatedAt, source: "agent" as const,
        ...(d.note !== undefined ? { note: d.note } : {}), attachmentCount: d.attachments?.length ?? 0,
      }));
  },
});

/** Agent housekeeping. Deletes only agent drafts, with their never-sent attachment bytes. */
export const deleteAgentDraft = internalMutation({
  args: { conversationId: v.id("comma_conversations") },
  returns: v.boolean(),
  handler: async (ctx, { conversationId }) => {
    const draft = await draftFor(ctx, conversationId);
    if (draft?.source !== "agent") return false;
    for (const { storageId } of draft.attachments ?? []) {
      const upload = await ctx.db.query("comma_uploads").withIndex("by_storageId", (q) => q.eq("storageId", storageId)).unique();
      if (upload?.commandId) continue;
      if (upload) await ctx.db.delete(upload._id);
      await ctx.storage.delete(storageId);
    }
    await ctx.db.delete(draft._id);
    return true;
  },
});

/**
 * Confirms an uncertain createChat never arrived, unblocking the recipient for retry or a new draft.
 * Only touches status === "unknown" rows; if the message already turned up in Messages, deletes the linked draft
 * instead of releasing it.
 */
export const markCreateChatNotSent = mutation({
  args: { address: v.string() },
  returns: v.number(),
  handler: async (ctx, { address }) => {
    await assertAllowed(ctx);
    const active = await findActiveCreateChat(ctx, [address]);
    if (!active || active.status !== "unknown") return 0;
    const state = await partDelivery(ctx, active, 1);
    if (state.state !== "unknown") {
      if ((state.state === "sent" || state.state === "delivered") && active.pendingDraftId) {
        const draft = await ctx.db.get(active.pendingDraftId);
        if (draft) await ctx.db.delete(draft._id);
      }
      return 0;
    }
    if (beingChecked(active)) throw new ConvexError(STILL_CHECKING);
    await ctx.db.patch(active._id, { status: "failed", error: NOT_SENT_BY_USER, updatedAt: Date.now() });
    return 1;
  },
});

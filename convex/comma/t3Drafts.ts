import { ConvexError, v } from "convex/values";

import { cutText } from "../../apps/imsg/shared/cut-text";
import { parseTarget } from "../../apps/imsg/shared/draft-target";
import { mailboxSelf, mailboxText, replyRecipients, replySubject, replyTargetOf, type MailAddress, type ThreadMessage } from "../../apps/imsg/shared/email-reply";
import { pendingGuid } from "../../apps/imsg/shared/pending-send";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { httpAction, internalQuery, type MutationCtx, type QueryCtx } from "../_generated/server";
import { constantTimeEqual } from "../_lib/constantTimeEqual";
import { jsonResponse } from "../_lib/http";
import { personName } from "../identity/names";
import { emailAttachment, platform, type CommaOutboxPayload } from "../schema/comma/validators";

import { settleDraftChat } from "./agent";
import { internalMutation } from "./changeLog";
import { handleKey } from "./conversationIdentity";
import { conversationPeople } from "./conversationInfo";
import { findConversation, findMessage, shownInThread } from "./conversationLookup";
import {
  assertDraftAttachmentsSupported, displayDraftAddress, displayPhone, parsePendingConversationId,
  pendingConversationId, promotePendingDraft, recordedAttachments, recordUploadRow,
  validateNewRecipient, writeAgentDraft, writePendingAgentDraft,
} from "./drafts";
import { assertNoActiveCreateChat, beingChecked, createChatTargetKey, enqueueCommand, NOT_SENT_BY_USER, STILL_CHECKING } from "./enqueue";
import { scopeOf } from "./messageShape";
import { resolveConversationNames } from "./names";
import { personForNormalized } from "./personLookup";
import { slackNames } from "./slackPeople";
import {
  baseline, baselineOf, createdConversationId, delivery, externalCreateChat, isDirect, latestRealMessage,
  latestReply, messagesSince, overall, partDelivery, partKey, partsOf, type Part,
} from "./t3DraftState";
import { listReader, messagePage } from "./views";

export { displayPhone };

/**
 * T3 Code's window onto Comma drafts: an agent there places a draft, and the user edits, sends or discards it from a
 * card in T3. POST /comma/t3-drafts/<upload-url|read|history|status|replies|prepare|update|send|discard>, Bearer COMMA_T3_SECRET. Each write is
 * one internal mutation, and a send queues exactly what Comma's composer would. T3 and Comma update separately, so a
 * request without the newer fields gets the answers it got before them.
 */

type Conversation = Doc<"comma_conversations">;
type Draft = Doc<"comma_drafts">;

const displayAddress = displayDraftAddress;
const SLACK_TARGET_RE = /^(?:slack:|#|[CDGU][A-Z0-9]{8,}$)/i;

async function pendingRecipientOf(ctx: QueryCtx, address: string) {
  const formatted = displayAddress(address);
  const person = await personForNormalized(ctx, address);
  return { name: personName(person) ?? formatted, address: formatted };
}

const promotionFields = (realId: Id<"comma_conversations">, requestedId: string) =>
  realId === requestedId ? {} : { conversationId: realId as string, path: `/c/${realId}`, newConversation: false as const };

/** Every address that is the user's: each connected mailbox's, and any this thread was sent from. */
async function ownAddresses(ctx: QueryCtx, messages: readonly ThreadMessage[]): Promise<Set<string>> {
  const mailboxes = await ctx.db.query("comma_accounts").withIndex("by_platform_externalId", (q) => q.eq("platform", "gmail")).collect();
  return new Set([...mailboxSelf(undefined, messages), ...mailboxes.flatMap((mailbox) => [...mailboxSelf(mailbox, [])])]);
}

/** A reply to everyone on this thread's newest message, or on `replyToGuid`, and the subject it starts with. */
async function gmailReply(ctx: QueryCtx, conversation: Conversation, replyToGuid?: string) {
  const messages = (await ctx.db.query("comma_messages")
    .withIndex("by_conversation_date", (q) => q.eq("conversationId", conversation._id))
    .order("desc")
    .filter(shownInThread)
    .take(50)).reverse();
  const subject = replySubject(conversation.gmail?.subject ?? messages[0]?.subject ?? "");
  const target = replyToGuid === undefined ? replyTargetOf(messages) : await findMessage(ctx, scopeOf(conversation), replyToGuid);
  if (!target?.gmail) return { subject, to: [], cc: [] };
  const { to, cc } = replyRecipients({ isFromMe: target.isFromMe, ...target.gmail }, "replyAll", await ownAddresses(ctx, messages));
  return { replyToGuid: target.guid, subject, to, cc };
}

type Recipients = { to: readonly string[]; cc: readonly string[] };
const NOBODY: Recipients = { to: [], cc: [] };
const bare = (entry: string) => (/<([^<>]+)>\s*$/.exec(entry)?.[1] ?? entry).trim();
const addressesOf = ({ to, cc }: { to: readonly MailAddress[]; cc: readonly MailAddress[] }): Recipients => ({
  to: to.map(({ address }) => address), cc: cc.map(({ address }) => address),
});
/** Everyone an email goes to, as its card shows them before Send. */
const recipientLine = ({ to, cc }: Recipients) => [to.join(", "), cc.length ? `Cc: ${cc.join(", ")}` : ""].filter(Boolean).join(", ");
const everyone = ({ to, cc }: Recipients) => new Set([...to, ...cc].map((address) => address.toLowerCase()));

/** Whether a line names exactly these people, in any order, with or without its Cc label. */
function namesEveryone(line: string, recipients: Recipients): boolean {
  const named = new Set(line.split(",").map((part) => part.trim().replace(/^cc:\s*/i, "").toLowerCase()).filter(Boolean));
  const expected = everyone(recipients);
  return named.size === expected.size && [...expected].every((address) => named.has(address));
}

/** Who the draft goes to, as Comma names them, and the address beside the name: every one the send goes to. */
async function recipientOf(ctx: QueryCtx, conversation: Conversation, email: Recipients = NOBODY) {
  const people = (await conversationPeople(ctx, conversation)).map(({ person }) => person);
  const name = resolveConversationNames(conversation, people).displayName;
  if (conversation.platform === "gmail") return { name, address: recipientLine(email) || (conversation.participants[0]?.address ?? "") };
  if (conversation.platform === "slack") {
    // A channel, or a thread in one, goes by the channel's #name.
    if (conversation.kind === "channel" || conversation.slack?.inChannel) return { name, address: conversation.rawDisplayName || name };
    const ids = conversation.participants.map((participant) => participant.address.replace(/^slack:/, ""));
    const handles = await slackNames(ctx, ids);
    return { name, address: ids.map((id) => `@${handles.get(id) ?? id}`).join(", ") };
  }
  return { name, address: conversation.participants.map((participant) => displayAddress(participant.address)).join(", ") };
}

async function currentDraft(ctx: QueryCtx, conversationId: string, draftId: Id<"comma_drafts">): Promise<Draft | null> {
  const draft = await ctx.db.get(draftId);
  if (!draft) return null;
  if (draft.conversationId) {
    return draft.conversationId === conversationId || draft.promotedFrom === conversationId ? draft : null;
  }
  return draft.pendingTarget && pendingConversationId(draft.pendingTarget) === conversationId ? draft : null;
}

const promotionPatch = {
  conversationId: v.optional(v.string()),
  path: v.optional(v.string()),
  newConversation: v.optional(v.boolean()),
};

const GONE = v.object({ status: v.literal("gone") });
const EXISTING = v.object({ status: v.literal("existing"), delivery, ...promotionPatch });

const cardFields = {
  conversationId: v.string(), draftId: v.id("comma_drafts"), updatedAt: v.number(), platform,
  recipient: v.object({ name: v.string(), address: v.string() }), subject: v.optional(v.string()),
  attachments: v.array(v.object({ filename: v.string() })), path: v.string(), baseline, direct: v.boolean(),
  newConversation: v.optional(v.boolean()),
};

export const read = internalQuery({
  args: {
    conversationId: v.string(), draftId: v.id("comma_drafts"), updatedAt: v.number(),
    recipientAddress: v.string(),
  },
  returns: v.union(
    v.object({ error: v.literal("draft_mismatch") }),
    v.object({ ...cardFields, source: v.literal("agent"), text: v.string() }),
  ),
  handler: async (ctx, { conversationId, draftId, updatedAt, recipientAddress }) => {
    const mismatch = { error: "draft_mismatch" } as const;
    if (!recipientAddress.trim()) return mismatch;
    const draft = await currentDraft(ctx, conversationId, draftId);
    if (!draft || draft.source !== "agent" || draft.updatedAt !== updatedAt) return mismatch;
    if (!draft.conversationId) {
      const pending = draft.pendingTarget;
      if (!pending) return mismatch;
      const recipient = await pendingRecipientOf(ctx, pending.address);
      if (recipient.address !== recipientAddress && pending.address !== recipientAddress) return mismatch;
      return {
        conversationId: pendingConversationId(pending), draftId, updatedAt, source: "agent" as const, text: draft.text,
        platform: "imessage" as const, recipient, attachments: [],
        path: `/new-chat?draftId=${draftId}`, baseline: { messageId: null, at: draft.updatedAt }, direct: true,
        newConversation: true as const,
      };
    }
    const conversation = await ctx.db.get(draft.conversationId);
    if (!conversation) return mismatch;
    const reply = conversation.platform === "gmail" ? await gmailReply(ctx, conversation) : null;
    if (reply && !reply.replyToGuid) return mismatch;
    const recipient = await recipientOf(ctx, conversation, reply ? addressesOf(reply) : undefined);
    if (reply ? !namesEveryone(recipientAddress, addressesOf(reply)) : recipient.address !== recipientAddress) return mismatch;
    return {
      conversationId: conversation._id, draftId, updatedAt, source: "agent" as const, text: draft.text,
      // The caller compares this with what it asked for, so an email's line comes back as it was written.
      platform: conversation.platform ?? "imessage", recipient: { name: recipient.name, address: recipientAddress },
      ...(reply ? { subject: reply.subject } : {}),
      attachments: (draft.attachments ?? []).map(({ filename }) => ({ filename })),
      path: `/c/${conversation._id}`, baseline: await baselineOf(ctx, conversation._id, draft.updatedAt), direct: isDirect(conversation),
      ...(draft.conversationId !== conversationId ? { newConversation: false as const } : {}),
    };
  },
});

export const history = internalQuery({
  args: {
    conversationId: v.id("comma_conversations"), draftId: v.id("comma_drafts"), updatedAt: v.number(),
    cursor: v.optional(v.string()),
  },
  returns: v.union(
    v.object({ error: v.literal("draft_mismatch") }),
    v.object({
      messages: v.array(v.object({
        id: v.id("comma_messages"), text: v.string(), sender: v.string(), isFromMe: v.boolean(),
        sentAt: v.number(), attachments: v.array(v.string()),
      })),
      nextCursor: v.optional(v.string()),
    }),
  ),
  handler: async (ctx, { conversationId, draftId, updatedAt, cursor }) => {
    // Editing in T3 changes the draft's source to user. Its exact version still belongs to the card.
    const draft = await currentDraft(ctx, conversationId, draftId);
    if (!draft || draft.updatedAt !== updatedAt) return { error: "draft_mismatch" } as const;
    const { result, rows, conversation } = await messagePage(ctx, conversationId, {
      cursor: cursor ?? null, numItems: 20, maximumBytesRead: 2_000_000,
    });
    if (!conversation) return { error: "draft_mismatch" } as const;
    const read = listReader(ctx);
    const messages = await Promise.all(rows.filter((row) => !row.sendState).reverse().map(async (row) => {
      const from = row.gmail?.from ?? row.sender;
      const sender = !row.isFromMe && from
        ? personName(await read.person(from.address)) ?? from.name ?? displayAddress(from.address)
        : "";
      const files = row.attachmentGuids.length ? await ctx.db.query("comma_attachments")
        .withIndex("by_messageGuid", (q) => q.eq("messageGuid", row.guid))
        .filter((q) => q.and(q.eq(q.field("hideAttachment"), false), q.eq(q.field("conversationId"), row.conversationId)))
        .take(30) : [];
      return {
        id: row._id, text: row.text, sender, isFromMe: row.isFromMe, sentAt: row.dateCreated,
        attachments: files.map((file) => file.filename ?? file.mimeType ?? "Attachment"),
      };
    }));
    return { messages, ...(!result.isDone ? { nextCursor: result.continueCursor } : {}) };
  },
});

export const prepare = internalMutation({
  args: {
    to: v.string(), text: v.string(), note: v.optional(v.string()), force: v.optional(v.boolean()),
    attachments: v.optional(v.array(emailAttachment)),
  },
  returns: v.union(
    v.object({ error: v.union(v.literal("no_conversation"), v.literal("user_draft"), v.literal("gmail_unsupported")) }),
    v.object({ error: v.literal("agent_draft"), existingNote: v.optional(v.string()) }),
    v.object({ error: v.literal("invalid_recipient"), detail: v.string() }),
    v.object(cardFields),
  ),
  handler: async (ctx, { to, text, note, force, attachments: uploads = [] }) => {
    if (!text.trim() && uploads.length === 0) throw new Error("A draft needs text or an attachment");
    const target = parseTarget(to);
    const id = ctx.db.normalizeId("comma_conversations", to);
    const conversation = id ? await ctx.db.get(id) : "conversationId" in target ? null : await findConversation(ctx, target);
    if (!conversation) {
      if ("conversationId" in target || "chatGuid" in target || SLACK_TARGET_RE.test(to.trim())) {
        return { error: "no_conversation" as const };
      }
      const validated = await validateNewRecipient(ctx, target.address);
      if (!validated.ok) return { error: "invalid_recipient" as const, detail: validated.detail };
      if (uploads.length > 0) throw new ConvexError("Attachments require an existing conversation");
      // Check again with normalized address in case formatting hid an existing conversation.
      const normalizedMatch = await findConversation(ctx, { address: validated.address });
      if (!normalizedMatch) {
        await assertNoActiveCreateChat(ctx, [validated.address]);
        const pendingTarget = {
          platform: "imessage" as const,
          address: validated.address,
          handleKey: validated.handleKey,
        };
        const written = await writePendingAgentDraft(ctx, pendingTarget, { text, note, force });
        if (!written.ok) {
          if (written.reason === "user_draft") return { error: "user_draft" as const };
          return { error: "agent_draft" as const, ...(written.existingNote ? { existingNote: written.existingNote } : {}) };
        }
        const draft = (await ctx.db.get(written.draftId))!;
        return {
          conversationId: pendingConversationId(pendingTarget), draftId: draft._id, updatedAt: draft.updatedAt,
          platform: "imessage" as const,
          recipient: await pendingRecipientOf(ctx, validated.address),
          attachments: [], path: `/new-chat?draftId=${draft._id}`,
          baseline: { messageId: null, at: draft.updatedAt }, direct: true, newConversation: true as const,
        };
      }
      return await prepareExisting(ctx, normalizedMatch, { text, note, force, uploads });
    }
    return await prepareExisting(ctx, conversation, { text, note, force, uploads });
  },
});

async function prepareExisting(
  ctx: MutationCtx,
  conversation: Conversation,
  { text, note, force, uploads }: { text: string; note?: string; force?: boolean; uploads: { storageId: Id<"_storage">; filename: string; mimeType: string }[] },
) {
  // Email cards moved off Comma; refuse before touching comma_uploads or comma_drafts (even with force).
  if (conversation.platform === "gmail") return { error: "gmail_unsupported" as const };
  if (uploads.length > 0) assertDraftAttachmentsSupported(conversation);
  for (const upload of uploads) {
    const recorded = await ctx.db.query("comma_uploads").withIndex("by_storageId", (q) => q.eq("storageId", upload.storageId)).unique();
    if (!recorded) await recordUploadRow(ctx, upload);
  }
  const attachments = await recordedAttachments(ctx, uploads.map((upload) => upload.storageId));
  const written = await writeAgentDraft(ctx, conversation._id, { text, note, attachments, force });
  if (!written.ok) {
    if (written.reason === "user_draft") return { error: "user_draft" as const };
    return { error: "agent_draft" as const, ...(written.existingNote ? { existingNote: written.existingNote } : {}) };
  }
  const draft = (await ctx.db.get(written.draftId))!;
  const kind = conversation.platform ?? "imessage";
  return {
    conversationId: conversation._id, draftId: draft._id, updatedAt: draft.updatedAt, platform: kind,
    recipient: await recipientOf(ctx, conversation),
    attachments: attachments.map(({ filename }) => ({ filename })),
    path: `/c/${conversation._id}`, baseline: await baselineOf(ctx, conversation._id), direct: isDirect(conversation),
  };
}

/** A draft that is missing because it was sent: what became of the send. */
async function sentAlready(ctx: QueryCtx, clientKey: string | undefined, requestedConversationId?: string) {
  const parts = clientKey ? await partsOf(ctx, clientKey) : [];
  const state = overall(parts);
  if (!state) return { status: "gone" as const };
  const createdId = createdConversationId(parts);
  return {
    status: "existing" as const,
    delivery: state,
    ...(createdId && requestedConversationId ? promotionFields(createdId, requestedConversationId) : {}),
  };
}

const CHANGED = v.object({ status: v.literal("changed"), text: v.string(), updatedAt: v.number(), ...promotionPatch });

/** An edit in T3 is the user's, as the composer's setDraft is. Clearing the text keeps the row, so the card stays live. */
export const update = internalMutation({
  args: {
    conversationId: v.string(), draftId: v.id("comma_drafts"), text: v.string(),
    baseUpdatedAt: v.optional(v.number()), clientKey: v.optional(v.string()),
  },
  returns: v.union(GONE, EXISTING, CHANGED, v.object({ status: v.literal("saved"), updatedAt: v.number(), ...promotionPatch })),
  handler: async (ctx, { conversationId, draftId, text, baseUpdatedAt, clientKey }) => {
    let draft = await currentDraft(ctx, conversationId, draftId);
    if (!draft) return await sentAlready(ctx, clientKey, conversationId);
    if (!draft.conversationId && draft.pendingTarget) {
      const appeared = await findConversation(ctx, { address: draft.pendingTarget.address });
      if (appeared) {
        const promotedId = await promotePendingDraft(ctx, draft.pendingTarget.handleKey, appeared._id);
        if (promotedId) draft = (await ctx.db.get(promotedId))!;
      }
    }
    const promoted = draft.conversationId ? promotionFields(draft.conversationId, conversationId) : {};
    if (baseUpdatedAt !== undefined && draft.updatedAt > baseUpdatedAt) {
      return { status: "changed" as const, text: draft.text, updatedAt: draft.updatedAt, ...promoted };
    }
    if (draft.text === text) return { status: "saved" as const, updatedAt: draft.updatedAt, ...promoted };
    const updatedAt = Date.now();
    await ctx.db.patch(draft._id, { text, updatedAt, source: "user" });
    return { status: "saved" as const, updatedAt, ...promoted };
  },
});

/** The commands Comma's composer queues for this draft: one Gmail reply, or each file with the text on the first, or the text. */
async function composerPayloads(
  ctx: QueryCtx,
  conversation: Conversation,
  draft: Draft,
  text: string,
  subject?: string,
  recipientAddress?: string,
): Promise<CommaOutboxPayload[]> {
  const files = draft.attachments ?? [];
  if (conversation.platform === "gmail") {
    if (!text.trim()) throw new ConvexError("An email needs text");
    const pinned = draft.gmailTarget;
    const reply = pinned ? null : await gmailReply(ctx, conversation);
    const replyToGuid = pinned?.replyToGuid ?? reply?.replyToGuid;
    const to = pinned?.to ?? (reply?.to.map(mailboxText) ?? []);
    const cc = pinned?.cc ?? (reply?.cc.map(mailboxText) ?? []);
    if (!replyToGuid) throw new ConvexError("This thread has no message to reply to");
    if (to.length + cc.length === 0) throw new ConvexError("An email needs someone to send it to");
    const recipients: Recipients = { to: to.map(bare), cc: cc.map(bare) };
    if (recipientAddress !== undefined && !namesEveryone(recipientAddress, recipients)) {
      throw new ConvexError("The email recipients changed since this draft was prepared");
    }
    if (pinned) {
      // A draft pinned before cards replied to everyone would leave people out, and its card never said so.
      const kept = everyone(recipients);
      const all = everyone(addressesOf(await gmailReply(ctx, conversation, pinned.replyToGuid)));
      const missing = [...all].filter((address) => !kept.has(address));
      if (missing.length) throw new ConvexError(`Not sent, because it would leave out ${missing.join(", ")}. Ask for a new draft of this email`);
    }
    const defaultSubject = subject ?? reply?.subject ?? replySubject(conversation.gmail?.subject ?? "");
    const attachments = files.map(({ storageId, filename, mimeType }) => ({ storageId, filename, mimeType }));
    return [{
      kind: "send", text, replyToGuid,
      email: { to, cc, subject: defaultSubject.trim(), ...(attachments.length ? { attachments } : {}) },
    }];
  }
  const trimmed = text.trim();
  if (files.length === 0) {
    if (!trimmed) throw new ConvexError("A send needs text or an attachment");
    return [{ kind: "send", text: trimmed }];
  }
  if (conversation.platform === "slack") {
    const [first, ...rest] = files;
    const extraFiles = rest.map(({ storageId, filename, mimeType }) => ({ storageId, filename, mimeType }));
    return [{
      kind: "sendAttachment",
      storageId: first!.storageId,
      filename: first!.filename,
      mimeType: first!.mimeType,
      ...(trimmed ? { caption: trimmed } : {}),
      isAudioMessage: false,
      ...(extraFiles.length ? { extraFiles } : {}),
    }];
  }
  return files.map(({ storageId, filename, mimeType }, index) => ({
    kind: "sendAttachment", storageId, filename, mimeType, ...(index === 0 && trimmed ? { caption: trimmed } : {}), isAudioMessage: false,
  }));
}

/** Queues each part that failed again under its next key, with the card's current words. */
async function retryFailed(
  ctx: MutationCtx,
  conversationId: Id<"comma_conversations"> | undefined,
  clientKey: string,
  parts: Part[],
  text: string,
  subject?: string,
  draftId?: Id<"comma_drafts">,
): Promise<Id<"comma_conversations"> | undefined> {
  const words = text.trim();
  let resolvedConversationId = conversationId;
  for (const { row, part, delivery: { state, attempt } } of parts) {
    if (state !== "failed") continue;
    let payload = row.payload;
    if (payload.kind === "createChat") {
      if (!words) throw new ConvexError("A send needs text or an attachment");
      const appeared = resolvedConversationId
        ? await ctx.db.get(resolvedConversationId)
        : payload.addresses.length === 1
          ? await findConversation(ctx, { address: payload.addresses[0]! })
          : null;
      if (appeared) {
        resolvedConversationId = appeared._id;
        await enqueueCommand(ctx, {
          clientKey: partKey(clientKey, part, attempt + 1),
          conversationId: appeared._id,
          payload: { kind: "send", text: words },
        });
        continue;
      }
      const pendingDraftId = row.pendingDraftId ?? draftId;
      await enqueueCommand(ctx, {
        clientKey: partKey(clientKey, part, attempt + 1),
        payload: { kind: "createChat", addresses: payload.addresses, text: words, service: payload.service ?? "auto" },
        ...(pendingDraftId ? { pendingDraftId } : {}),
      });
      continue;
    }
    if (payload.kind === "send") {
      if (!words) throw new ConvexError("A send needs text or an attachment");
      const { email } = payload;
      payload = { ...payload, text: email ? text : words, ...(email ? { email: { ...email, subject: (subject ?? email.subject).trim() } } : {}) };
    } else if (payload.kind === "sendAttachment" && part === 0) {
      payload = { ...payload, caption: words || undefined };
    }
    // The new send's bubble takes the stranded one's place, as Comma's own retry does.
    const stranded = await findMessage(ctx, scopeOf(row.route ?? {}), pendingGuid(row.clientKey));
    if (stranded) await ctx.db.delete(stranded._id);
    await enqueueCommand(ctx, { clientKey: partKey(clientKey, part, attempt + 1), conversationId: resolvedConversationId, payload });
  }
  return resolvedConversationId;
}

/**
 * Sends the draft as the composer would, then takes it away and settles the agent chat that wrote it, as the
 * composer's send does. Idempotent on clientKey: a repeat sends nothing. A caller that passes the draft's `baseline`
 * learns what became of the earlier send, may retry a failed one as the next `attempt`, and is refused when somebody
 * wrote in the conversation since, unless it says `allowChanged`.
 */
export const send = internalMutation({
  args: {
    conversationId: v.string(), draftId: v.id("comma_drafts"), text: v.string(), subject: v.optional(v.string()),
    recipientAddress: v.optional(v.string()),
    baseUpdatedAt: v.number(), clientKey: v.string(),
    baseline: v.optional(baseline), allowChanged: v.optional(v.boolean()), attempt: v.optional(v.number()),
  },
  returns: v.union(
    GONE, EXISTING, v.object({ status: v.literal("queued"), ...promotionPatch }), CHANGED,
    v.object({
      status: v.literal("conversation_changed"), by: v.union(v.literal("me"), v.literal("them")),
      at: v.number(), senderName: v.optional(v.string()), ...promotionPatch,
    }),
  ),
  handler: async (ctx, { conversationId, draftId, text, subject, recipientAddress, baseUpdatedAt, clientKey, baseline: from, allowChanged, attempt = 1 }) => {
    const parts = await partsOf(ctx, clientKey);
    const earlier = overall(parts);
    const createdId = createdConversationId(parts);
    if (earlier && !from) {
      return { status: "queued" as const, ...(createdId ? promotionFields(createdId, conversationId) : {}) };
    }
    const retrying = earlier?.state === "failed" && attempt === earlier.attempt + 1;
    if (earlier && !retrying) {
      return { status: "existing" as const, delivery: earlier, ...(createdId ? promotionFields(createdId, conversationId) : {}) };
    }
    const draft = retrying ? null : await currentDraft(ctx, conversationId, draftId);
    if (!retrying) {
      if (!draft) return { status: "gone" as const };
      if (draft.updatedAt > baseUpdatedAt) {
        const promoted = draft.conversationId ? promotionFields(draft.conversationId, conversationId) : {};
        return { status: "changed" as const, text: draft.text, updatedAt: draft.updatedAt, ...promoted };
      }
    }
    const pendingParsed = parsePendingConversationId(conversationId);
    let realConversation: Conversation | null = null;
    if (draft?.conversationId) {
      realConversation = await ctx.db.get(draft.conversationId);
    } else if (draft?.pendingTarget) {
      realConversation = await findConversation(ctx, { address: draft.pendingTarget.address });
    } else {
      const normalizedId = ctx.db.normalizeId("comma_conversations", conversationId);
      if (normalizedId) realConversation = await ctx.db.get(normalizedId);
      else if (pendingParsed) realConversation = await findConversation(ctx, { address: pendingParsed.address });
    }
    const promoted = realConversation ? promotionFields(realConversation._id, conversationId) : {};
    const startedAsNew = Boolean(pendingParsed || draft?.promotedFrom);
    if (!allowChanged && realConversation && (from || startedAsNew)) {
      if (from) {
        const { mine, theirs } = await messagesSince(ctx, realConversation._id, from, { clientKey, inFlight: true, address: displayAddress });
        if (mine) return { status: "conversation_changed" as const, by: "me" as const, at: mine.at, ...promoted };
        if (theirs) return { status: "conversation_changed" as const, by: "them" as const, ...theirs, ...promoted };
      }
      // A card prepared as a "new chat" must always stop on the first Send once a real conversation exists, even if
      // every message in that conversation is older than the draft's baseline.
      if (startedAsNew) {
        const existing = await latestRealMessage(ctx, realConversation, displayAddress);
        return { status: "conversation_changed" as const, ...existing, ...promoted };
      }
    }
    if (!draft) {
      const retriedConvId = await retryFailed(ctx, realConversation?._id, clientKey, parts, text, subject, draftId);
      return { status: "queued" as const, ...(retriedConvId ? promotionFields(retriedConvId, conversationId) : promoted) };
    }
    if (!realConversation) {
      const target = draft.pendingTarget;
      if (!target) return { status: "gone" as const };
      const words = text.trim();
      if (!words) throw new ConvexError("A send needs text or an attachment");
      await enqueueCommand(ctx, {
        clientKey: partKey(clientKey, 0),
        payload: { kind: "createChat", addresses: [target.address], text: words, service: "auto" },
        pendingDraftId: draft._id,
      });
      await ctx.db.delete(draft._id);
      return { status: "queued" as const };
    }
    const payloads = await composerPayloads(ctx, realConversation, draft, text, subject, recipientAddress);
    for (const [index, payload] of payloads.entries()) {
      await enqueueCommand(ctx, { clientKey: partKey(clientKey, index), conversationId: realConversation._id, payload });
    }
    await settleDraftChat(ctx, draft);
    await ctx.db.delete(draft._id);
    return { status: "queued" as const, ...promoted };
  },
});

/** The composer's discard: the draft goes, and nothing else changes. */
export const discard = internalMutation({
  args: {
    conversationId: v.string(), draftId: v.id("comma_drafts"),
    baseUpdatedAt: v.optional(v.number()), clientKey: v.optional(v.string()),
  },
  returns: v.union(GONE, EXISTING, CHANGED, v.object({ status: v.literal("discarded") })),
  handler: async (ctx, { conversationId, draftId, baseUpdatedAt, clientKey }) => {
    const draft = await currentDraft(ctx, conversationId, draftId);
    if (!draft) return await sentAlready(ctx, clientKey, conversationId);
    if (baseUpdatedAt !== undefined && draft.updatedAt > baseUpdatedAt) {
      const promoted = draft.conversationId ? promotionFields(draft.conversationId, conversationId) : {};
      return { status: "changed" as const, text: draft.text, updatedAt: draft.updatedAt, ...promoted };
    }
    await ctx.db.delete(draft._id);
    return { status: "discarded" as const };
  },
});

/**
 * Releases an uncertain (status: "unknown") createChat send once the user confirms it was not sent, marking that
 * exact send as failed so the recipient block lifts and Try again / a fresh draft can proceed. Never releases a
 * pending, claimed, or already-delivered send; if the message later turns up in Messages, partDelivery reports it
 * as sent again so a retry never sends twice.
 */
export const release = internalMutation({
  args: {
    conversationId: v.string(),
    draftId: v.id("comma_drafts"),
    clientKey: v.string(),
  },
  returns: v.union(GONE, EXISTING, v.object({ status: v.literal("released"), delivery })),
  handler: async (ctx, { conversationId, draftId, clientKey }) => {
    const pending = parsePendingConversationId(conversationId);
    const parts = await partsOf(ctx, clientKey);
    let target = parts.find((part) => part.row.payload.kind === "createChat")?.row ?? null;
    let attempt = parts.find((part) => part.row.payload.kind === "createChat")?.delivery.attempt ?? 1;
    let currentDelivery = overall(parts);

    // Also handle an unknown createChat sent from Comma's own screen (different clientKey) for this draft/handle.
    if (!target && pending) {
      const external = await externalCreateChat(ctx, pending.address, { draftId, clientKey });
      if (external) {
        target = external;
        attempt = 1;
        currentDelivery = await partDelivery(ctx, external, 1);
      }
    }
    if (!target || !currentDelivery) return { status: "gone" as const };
    if (pending && target.payload.kind === "createChat" && createChatTargetKey(target.payload.addresses) !== createChatTargetKey([pending.address])) {
      return { status: "gone" as const };
    }
    // Never release a send that is still in flight, already sent/delivered (including via Messages twin), or already failed.
    if (target.status !== "unknown" || currentDelivery.state !== "unknown") {
      const createdId = createdConversationId(parts);
      return { status: "existing" as const, delivery: currentDelivery, ...(createdId ? promotionFields(createdId, conversationId) : {}) };
    }
    if (beingChecked(target)) throw new ConvexError(STILL_CHECKING);
    const now = Date.now();
    await ctx.db.patch(target._id, { status: "failed", error: NOT_SENT_BY_USER, updatedAt: now });
    return { status: "released" as const, delivery: { state: "failed" as const, at: now, attempt, reason: NOT_SENT_BY_USER } };
  },
});

/** Only the time and source of the reply leave Comma. The owning bot reads the exchange separately. */
export const replies = internalQuery({
  args: { items: v.array(v.object({ conversationId: v.string(), since: v.number() })) },
  returns: v.object({ items: v.array(v.object({
    conversationId: v.string(), platform: v.union(v.literal("imessage"), v.literal("slack")), at: v.number(),
  })) }),
  handler: async (ctx, { items }) => {
    const found = await Promise.all(items.map(async ({ conversationId, since }) => {
      const id = ctx.db.normalizeId("comma_conversations", conversationId);
      const conversation = id ? await ctx.db.get(id) : null;
      if (!conversation) return null;
      const source = conversation.platform ?? "imessage";
      if (source !== "imessage" && source !== "slack") return null;
      const at = await latestReply(ctx, conversation._id, since);
      return at === null ? null : { conversationId, platform: source, at } as const;
    }));
    return { items: found.filter((row) => row !== null) };
  },
});

const statusItem = v.object({
  key: v.string(), conversationId: v.string(), draftId: v.string(), updatedAt: v.optional(v.number()),
  clientKey: v.optional(v.string()), baseline: v.optional(baseline),
});

/** Where each card's draft, send and conversation stand. A card Comma knows nothing about answers as gone and fails no other. */
export const status = internalQuery({
  args: { items: v.array(statusItem) },
  returns: v.object({ items: v.array(v.object({
    key: v.string(), draft: v.union(v.literal("current"), v.literal("replaced"), v.literal("gone")), edited: v.boolean(), direct: v.boolean(),
    delivery: v.union(delivery, v.null()), mine: v.union(v.object({ at: v.number() }), v.null()),
    theirs: v.union(v.object({ at: v.number(), senderName: v.string() }), v.null()),
    ...promotionPatch,
  })) }),
  handler: async (ctx, { items }) => ({ items: await Promise.all(items.map(async ({ key, updatedAt, clientKey, baseline: from, ...ids }) => {
    const parts = clientKey ? await partsOf(ctx, clientKey) : [];
    const deliveryState = overall(parts);
    const pending = parsePendingConversationId(ids.conversationId);
    if (pending) {
      const normalizedDraftId = ctx.db.normalizeId("comma_drafts", ids.draftId);
      const draftRow = normalizedDraftId ? await ctx.db.get(normalizedDraftId) : null;
      const createdId = createdConversationId(parts);
      const external = !deliveryState
        ? await externalCreateChat(ctx, pending.address, { draftId: ids.draftId, clientKey, since: from?.at ?? updatedAt })
        : null;
      const externalConvId = external?.status === "sent" && external.result?.kind === "createChat"
        ? external.result.conversationId ?? null
        : null;
      const realConversationId = createdId
        ?? externalConvId
        ?? draftRow?.conversationId
        ?? (await findConversation(ctx, { address: pending.address }))?._id
        ?? null;
      const externalDelivery = !deliveryState && external?.status === "unknown"
        ? { state: "unknown" as const, at: external.updatedAt, attempt: 1, ...(external.error ? { reason: cutText(external.error, 200) } : {}) }
        : deliveryState;
      const realConversation = realConversationId ? await ctx.db.get(realConversationId) : null;
      if (realConversation) {
        const now = await ctx.db.query("comma_drafts").withIndex("by_conversationId", (q) => q.eq("conversationId", realConversation._id)).unique()
          ?? (draftRow && !draftRow.conversationId ? draftRow : null);
        const moved = now !== null && updatedAt !== undefined && now.updatedAt > updatedAt;
        const draft = !now ? "gone" as const : now._id !== ids.draftId || (moved && now.source === "agent") ? "replaced" as const : "current" as const;
        const since = from ? await messagesSince(ctx, realConversation._id, from, { clientKey, inFlight: draft !== "current", address: displayAddress }) : { mine: null, theirs: null };
        const mine = since.mine ?? (draft === "gone" && external?.status === "sent" ? { at: external.createdAt } : null);
        return {
          key, draft, edited: draft === "current" && moved, direct: isDirect(realConversation),
          delivery: externalDelivery,
          mine,
          theirs: since.theirs,
          ...promotionFields(realConversation._id, ids.conversationId),
        };
      }
      const now = await ctx.db.query("comma_drafts").withIndex("by_pendingHandleKey", (q) => q.eq("pendingTarget.handleKey", handleKey(pending.address))).unique();
      const moved = now !== null && updatedAt !== undefined && now.updatedAt > updatedAt;
      const draft = !now ? "gone" as const : now._id !== ids.draftId || (moved && now.source === "agent") ? "replaced" as const : "current" as const;
      const mine = draft === "gone" && external?.status === "sent"
        ? { at: external.createdAt }
        : null;
      return { key, draft, edited: draft === "current" && moved, direct: true, delivery: externalDelivery, mine, theirs: null };
    }
    const conversationId = ctx.db.normalizeId("comma_conversations", ids.conversationId);
    const conversation = conversationId ? await ctx.db.get(conversationId) : null;
    if (!conversation) return { key, draft: "gone" as const, edited: false, direct: false, delivery: deliveryState, mine: null, theirs: null };
    const now = await ctx.db.query("comma_drafts").withIndex("by_conversationId", (q) => q.eq("conversationId", conversation._id)).unique();
    const moved = now !== null && updatedAt !== undefined && now.updatedAt > updatedAt;
    // An agent's new draft reuses the row, so a newer version by an agent is another draft; by the user, an edit.
    const draft = !now ? "gone" as const : now._id !== ids.draftId || (moved && now.source === "agent") ? "replaced" as const : "current" as const;
    return {
      key, draft, edited: draft === "current" && moved, direct: isDirect(conversation),
      delivery: deliveryState,
      // Comma's composer takes the draft as it sends, before the message lands.
      ...(from ? await messagesSince(ctx, conversation._id, from, { clientKey, inFlight: draft !== "current", address: displayAddress }) : { mine: null, theirs: null }),
    };
  })) }),
});

/** Emails carry their HTML, so a full batch is read a few cards at a time to stay under one query's read limit. */
const STATUS_ITEMS = 200;
const STATUS_ITEMS_PER_QUERY = 10;

export function checkT3Auth(request: Request): Response | null {
  const expected = process.env.COMMA_T3_SECRET;
  if (!expected) return jsonResponse({ error: "not_configured" }, 503);
  const header = request.headers.get("authorization") ?? "";
  const provided = header.startsWith("Bearer ") ? header.slice(7) : "";
  return constantTimeEqual(expected, provided) ? null : jsonResponse({ error: "unauthorized" }, 401);
}

const ROUTES = {
  prepare: internal.comma.t3Drafts.prepare,
  update: internal.comma.t3Drafts.update,
  send: internal.comma.t3Drafts.send,
  discard: internal.comma.t3Drafts.discard,
  release: internal.comma.t3Drafts.release,
} as const;

const ERROR_STATUS = {
  invalid_recipient: 400, draft_mismatch: 412, no_conversation: 404,
  user_draft: 409, agent_draft: 409, gmail_unsupported: 422,
} as const;

export const handleT3Drafts = httpAction(async (ctx, request) => {
  const denied = checkT3Auth(request);
  if (denied) return denied;
  const route = new URL(request.url).pathname.replace(/^\/comma\/t3-drafts\//, "");
  if (route === "upload-url") return jsonResponse({ uploadUrl: await ctx.runMutation(internal.comma.drafts.generateUploadUrl, {}) });
  if (route !== "read" && route !== "history" && route !== "status" && route !== "replies" && !Object.prototype.hasOwnProperty.call(ROUTES, route)) return jsonResponse({ error: "not_found" }, 404);
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "invalid JSON" }, 400);
  }
  let result: unknown;
  try {
    // Each function's arg validator is the schema check for `body`.
    if (route === "history") result = await ctx.runQuery(internal.comma.t3Drafts.history, body as never);
    else if (route === "status" || route === "replies") {
      const { items } = body as { items: { key: string }[] };
      if (!Array.isArray(items) || items.length > STATUS_ITEMS) return jsonResponse({ error: `items must be a list of at most ${STATUS_ITEMS}` }, 400);
      const batches = Array.from({ length: Math.ceil(items.length / STATUS_ITEMS_PER_QUERY) }, (_, i) => items.slice(i * STATUS_ITEMS_PER_QUERY, (i + 1) * STATUS_ITEMS_PER_QUERY));
      const answers = await Promise.all(batches.map((batch) => ctx.runQuery(internal.comma.t3Drafts[route], { items: batch as never })));
      result = { items: answers.map((answer) => answer.items).flat() };
    } else if (route === "read") result = await ctx.runQuery(internal.comma.t3Drafts.read, body as never);
    else result = await ctx.runMutation(ROUTES[route as keyof typeof ROUTES], body as never);
  } catch (error) {
    // A ConvexError is the platform refusing the send, as the composer would show it; anything else is a bad body.
    if (error instanceof ConvexError) return jsonResponse({ error: String(error.data) }, 422);
    return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400);
  }
  const failure = result && typeof result === "object" && "error" in result ? (result.error as keyof typeof ERROR_STATUS) : null;
  return jsonResponse(result, failure ? ERROR_STATUS[failure] : 200);
});

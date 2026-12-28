import { v, type Infer } from "convex/values";

import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { modelTextFields } from "../schema/comma/validators";
import { people } from "../schema/identity/people";

import { internalMutation } from "./changeLog";
import { slack } from "./conversationIdentity";
import { conversationPeople } from "./conversationInfo";
import { findAttachment, findMessage, shownInThread } from "./conversationLookup";
import { attachmentName, isAssociated, messageImessage, modelTextFieldsOf, scopeOf } from "./messageShape";
import { resolveConversationNames } from "./names";
import { personContext, personContextResult } from "./personContext";
import { normalizedAddress, personForAddress } from "./personLookup";
import { summaryText } from "./personSummaries";
import { searchMessageRows } from "./queries";
import { reactionsOf } from "./reactionStore";

/**
 * Thread reads for the agent runner, reached through the bridge ingest routes. They are
 * mutations only because the ingest route runs mutations; none of them write.
 */

const nullableString = v.union(v.string(), v.null());
const agentMessage = v.object({
  guid: v.string(), at: v.number(), fromMe: v.boolean(), sender: v.string(), text: v.string(), ...modelTextFields,
  /** The replied-to message's preview. */
  replyTo: v.optional(v.string()),
  /** What a body-less payload is, such as "[location]". */
  placeholder: v.optional(v.string()),
  attachments: v.array(v.object({ guid: v.string(), name: nullableString, mime: nullableString })),
  /** `reaction` is the emoji, or the platform's name for a reaction without one. */
  reactions: v.array(v.object({ reaction: v.string(), fromMe: v.boolean(), sender: v.string() })),
});
type AgentMessage = Infer<typeof agentMessage>;

async function requireConversation(ctx: QueryCtx, conversationId: Id<"comma_conversations">) {
  const conversation = await ctx.db.get(conversationId);
  if (!conversation) throw new Error("Conversation not found");
  return conversation;
}

async function participantsOf(ctx: QueryCtx, conversation: Doc<"comma_conversations">) {
  return (await conversationPeople(ctx, conversation)).map((participant) => ({
    ...participant,
    handles: [...new Set([participant.address, ...participant.person?.normalized_phones ?? [], ...participant.person?.normalized_emails ?? []])],
  }));
}

/** A Slack thread's opening message lives in its parent channel or DM; include it when the window reaches the start. */
async function withSlackThreadRoot(
  ctx: QueryCtx,
  conversation: Doc<"comma_conversations">,
  ordered: Doc<"comma_messages">[],
  limit: number,
  bounds?: { sinceMessageAt?: number; beforeMessageAt?: number },
): Promise<Doc<"comma_messages">[]> {
  const threadTs = conversation.slack?.threadTs;
  if (!threadTs || ordered.length >= limit) return ordered;
  const root = await findMessage(ctx, scopeOf(conversation), slack.messageGuid(conversation.slack!.channel, threadTs));
  if (!root || root.retracted || isAssociated(root) || ordered.some((row) => row._id === root._id)) return ordered;
  if (bounds?.sinceMessageAt !== undefined && root.dateCreated <= bounds.sinceMessageAt) return ordered;
  if (bounds?.beforeMessageAt !== undefined && root.dateCreated >= bounds.beforeMessageAt) return ordered;
  return [root, ...ordered];
}

async function messageViews(ctx: QueryCtx, participants: { address: string; name: string }[], rows: Doc<"comma_messages">[]): Promise<AgentMessage[]> {
  const names = new Map(participants.map(({ address, name }) => [address, name]));
  return await Promise.all(rows.map(async (message) => ({
    guid: message.guid, at: message.dateCreated, fromMe: message.isFromMe, text: message.text, ...modelTextFieldsOf(message),
    ...(message.replyToPreview ? { replyTo: message.replyToPreview } : {}),
    ...placeholderOf(message),
    sender: message.isFromMe ? "Me" : names.get(message.sender?.address ?? "") ?? message.sender?.name ?? message.sender?.address ?? "Unknown",
    attachments: await Promise.all(message.attachmentGuids.map(async (guid) => {
      const attachment = await findAttachment(ctx, scopeOf(message), guid);
      return { guid, name: (attachment && attachmentName(attachment)) ?? null, mime: attachment?.mimeType ?? null };
    })),
    reactions: (await reactionsOf(ctx, message)).map((reaction) => ({
      reaction: reaction.emoji ?? reaction.key, fromMe: reaction.isFromMe,
      sender: reaction.isFromMe ? "Me" : names.get(reaction.senderAddress ?? "") ?? reaction.senderAddress ?? "Unknown",
    })),
  })));
}

function placeholderOf(row: Doc<"comma_messages">): { placeholder?: string } {
  const special = messageImessage(row)?.special;
  return special ? { placeholder: `[${special.kind}]` } : {};
}

/** Newest-last messages, the newest `limit` of those between the optional bounds (both exclusive). */
export const agentContext = internalMutation({
  args: {
    conversationId: v.id("comma_conversations"),
    sinceMessageAt: v.optional(v.number()),
    beforeMessageAt: v.optional(v.number()),
    limit: v.number(),
  },
  returns: v.object({
    title: v.string(),
    participants: v.array(v.object({ name: v.string(), handles: v.array(v.string()) })),
    messages: v.array(agentMessage),
  }),
  handler: async (ctx, { conversationId, sinceMessageAt, beforeMessageAt, limit }) => {
    if (!Number.isInteger(limit) || limit < 1 || limit > 400) throw new Error("limit must be between 1 and 400");
    const conversation = await requireConversation(ctx, conversationId);
    const rows = await ctx.db.query("comma_messages")
      .withIndex("by_conversation_date", (q) => {
        const scoped = q.eq("conversationId", conversationId);
        const after = sinceMessageAt === undefined ? scoped : scoped.gt("dateCreated", sinceMessageAt);
        return beforeMessageAt === undefined ? after : after.lt("dateCreated", beforeMessageAt);
      })
      .order("desc")
      .filter(shownInThread)
      .take(limit);
    const participants = await participantsOf(ctx, conversation);
    const ordered = await withSlackThreadRoot(ctx, conversation, rows.reverse(), limit, { sinceMessageAt, beforeMessageAt });
    return {
      title: resolveConversationNames(conversation, participants.map(({ person }) => person)).displayName,
      participants: participants.map(({ name, handles }) => ({ name, handles })),
      messages: await messageViews(ctx, participants, ordered),
    };
  },
});

export const agentSearch = internalMutation({
  args: { conversationId: v.id("comma_conversations"), query: v.string() },
  returns: v.array(agentMessage),
  handler: async (ctx, { conversationId, query }) => {
    const participants = await conversationPeople(ctx, await requireConversation(ctx, conversationId));
    return await messageViews(ctx, participants, await searchMessageRows(ctx, { conversationId, query }));
  },
});

/**
 * A person's messages in every other conversation, newest first. The person is `personId`, else whoever `address`
 * resolves to, else the one person of this conversation; null for a group named with neither. The person must be a
 * participant of this conversation.
 */
export const agentPersonContext = internalMutation({
  args: {
    conversationId: v.id("comma_conversations"),
    personId: v.optional(v.id("people")),
    address: v.optional(v.string()),
    sinceAt: v.optional(v.number()),
    beforeAt: v.optional(v.number()),
    limit: v.number(),
    maxChars: v.number(),
  },
  returns: v.union(personContextResult, v.null()),
  handler: async (ctx, { conversationId, personId, address: named, sinceAt, beforeAt, limit, maxChars }) => {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("limit must be between 1 and 100");
    if (!Number.isInteger(maxChars) || maxChars < 1 || maxChars > 20_000) throw new Error("maxChars must be between 1 and 20000");
    if (personId && named !== undefined) throw new Error("Pass at most one of personId, address");
    const conversation = await requireConversation(ctx, conversationId);
    const address = named ?? (personId || conversation.isGroup ? undefined : conversation.participants[0]?.address);
    if (!personId && address === undefined) return null;
    let person = personId ? await ctx.db.get(personId) : await personForAddress(ctx, address!);
    for (let hops = 0; person?.merged_into && hops < 5; hops++) person = await ctx.db.get(person.merged_into);
    if (personId && !person) throw new Error("Person not found");
    const participants = await conversationPeople(ctx, conversation);
    const personInThread = person?._id;
    const inThread = personInThread
      ? participants.some((participant) => participant.person?._id === personInThread)
      : participants.some((participant) => normalizedAddress(participant.address) === normalizedAddress(address!));
    if (!inThread) throw new Error("That person is not in this conversation");
    const summary = sinceAt === undefined && beforeAt === undefined ? await summaryText(ctx, person?._id) : undefined;
    return { ...await personContext(ctx, { person, address, excludeConversationId: conversationId, sinceAt, beforeAt, limit, maxChars }), ...(summary ? { summary } : {}) };
  },
});

const { notes, is_favorite, priority, organization } = people.validator.fields;
export const agentPeople = internalMutation({
  args: { conversationId: v.id("comma_conversations") },
  returns: v.array(v.object({
    address: v.string(), name: v.string(), handles: v.array(v.string()), personId: v.optional(v.id("people")),
    notes, is_favorite, priority, organization,
    /** Their written summary across platforms, when one has been built. */
    summary: v.optional(v.string()),
    tags: v.array(v.string()),
    events: v.array(v.object({ airtable_event_id: v.string(), event_name: v.string(), start_date: v.optional(v.string()) })),
  })),
  handler: async (ctx, { conversationId }) => {
    const conversation = await requireConversation(ctx, conversationId);
    return await Promise.all((await participantsOf(ctx, conversation)).map(async ({ address, name, handles, person }) => {
      if (!person) return { address, name, handles, tags: [], events: [] };
      const tags = await ctx.db.query("tags").withIndex("by_person", (q) => q.eq("person_id", person._id)).collect();
      const events = await ctx.db.query("event_links").withIndex("by_person", (q) => q.eq("person_id", person._id)).collect();
      const summary = await summaryText(ctx, person._id);
      return {
        address, name, handles, personId: person._id, notes: person.notes, is_favorite: person.is_favorite, ...(summary ? { summary } : {}),
        priority: person.priority, organization: person.organization, tags: tags.map(({ tag }) => tag),
        events: events.map(({ airtable_event_id, event_name, start_date }) => ({ airtable_event_id, event_name, start_date })),
      };
    }));
  },
});

/** An attachment of a message in `conversationId`; null for any other conversation's. */
export const agentAttachment = internalMutation({
  args: { conversationId: v.id("comma_conversations"), guid: v.string() },
  returns: v.union(v.null(), v.object({ url: nullableString, name: nullableString, mime: nullableString })),
  handler: async (ctx, { conversationId, guid }) => {
    const conversation = await ctx.db.get(conversationId);
    if (!conversation) return null;
    const attachment = await findAttachment(ctx, scopeOf(conversation), guid);
    if (!attachment) return null;
    const message = await findMessage(ctx, scopeOf(attachment), attachment.messageGuid);
    if (message?.conversationId !== conversationId) return null;
    return {
      url: attachment.originalStorageId ? await ctx.storage.getUrl(attachment.originalStorageId) : null,
      name: attachmentName(attachment) ?? null,
      mime: attachment.mimeType ?? null,
    };
  },
});

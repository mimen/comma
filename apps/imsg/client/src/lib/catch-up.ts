import { isSnoozed, matchesFilters } from "@shared/chat-state";
import { isAutomatedAddress } from "@shared/platform-profile";
import type { ChatSummary, ConversationId } from "@shared/types";
import { talkWhen } from "./inbox-model";

/** How many conversations one sitting of Catch up holds. */
export const CATCH_UP_SIZE = 5;
/** How long a pass keeps a conversation behind the ones never passed, and how old a conversation must be to be owed a place. */
const WEEK = 7 * 86_400_000;

const lastAt = (chat: ChatSummary): number => chat.lastMessage?.dateCreated ?? 0;
const newest = (a: ChatSummary, b: ChatSummary): number => lastAt(b) - lastAt(a);

const reminderDue = (chat: ChatSummary): boolean => chat.later?.followUp?.due === true || chat.later?.returned !== undefined;

function talkIsDue(chat: ChatSummary, now: number): boolean {
  if (!chat.talk) return false;
  const when = talkWhen(chat.talk.due, now);
  return when === "Overdue" || when === "Today";
}

/** A person's own unanswered conversation: not a group, and not an automated sender. */
const owedToPerson = (chat: ChatSummary): boolean =>
  chat.kind === "dm" && chat.known && chat.flags.unresponded && !isAutomatedAddress(chat.participants[0]?.address ?? "");

/** Passed in the last week, with nothing new from them since. */
const passedRecently = (chat: ChatSummary, now: number): boolean =>
  chat.passedAt !== undefined && now - chat.passedAt < WEEK && lastAt(chat) <= chat.passedAt;

/**
 * The conversations one sitting offers: due reminders and returned snoozes, then talk items due, then the newest
 * unanswered people. One passed on recently goes behind all of those, longest ago first. When nobody among them has
 * waited over a week and somebody has, the last place goes to them, or the oldest would never come up.
 */
export function pickCatchUp(chats: readonly ChatSummary[], now: number): ChatSummary[] {
  const open = chats.filter((chat) => matchesFilters(chat, "all", "known") && !isSnoozed(chat));
  const tier = (chat: ChatSummary): number => reminderDue(chat) ? 0 : talkIsDue(chat, now) ? 1 : owedToPerson(chat) ? 2 : 3;
  const wanted = open.filter((chat) => tier(chat) < 3);
  const fresh = wanted.filter((chat) => !passedRecently(chat, now)).sort((a, b) => tier(a) - tier(b) || newest(a, b));
  const passed = wanted.filter((chat) => passedRecently(chat, now)).sort((a, b) => (a.passedAt ?? 0) - (b.passedAt ?? 0));
  const picked = [...fresh, ...passed].slice(0, CATCH_UP_SIZE);
  const waitedLong = (chat: ChatSummary): boolean => owedToPerson(chat) && now - lastAt(chat) > WEEK;
  const long = picked.some(waitedLong) ? undefined : fresh.find(waitedLong);
  return long ? [...picked.slice(0, CATCH_UP_SIZE - 1), long] : picked;
}

/** One of the five as it stood when the sitting began, which is what "handled" is judged against. */
export interface CatchUpItem {
  readonly conversationId: ConversationId;
  readonly lastGuid: string | undefined;
  readonly lastAt: number;
  readonly unanswered: boolean;
  readonly talkDue: boolean;
  readonly passedAt: number | undefined;
}

export function catchUpItem(chat: ChatSummary, now: number): CatchUpItem {
  return {
    conversationId: chat.conversationId,
    lastGuid: chat.lastMessage?.guid,
    lastAt: lastAt(chat),
    unanswered: chat.flags.unresponded,
    talkDue: talkIsDue(chat, now),
    passedAt: chat.passedAt,
  };
}

/** Replied to, settled, snoozed, passed on, talked about, or (an archived email) out of the list. */
function handled(item: CatchUpItem, chat: ChatSummary | undefined, now: number): boolean {
  if (!chat || isSnoozed(chat) || chat.passedAt !== item.passedAt) return true;
  if (chat.lastMessage?.isFromMe && lastAt(chat) > item.lastAt) return true;
  return (item.unanswered && !chat.flags.unresponded) || (item.talkDue && !talkIsDue(chat, now));
}

/** The handled conversations and the last message each had when it was handled. */
export type CatchUpDone = ReadonlyMap<ConversationId, string | undefined>;

/**
 * Who is handled now. A new message does not put a handled conversation back; undoing what handled it does, which shows
 * as the same last message no longer being handled. Answers the same map when nothing changed.
 */
export function catchUpDone(items: readonly CatchUpItem[], done: CatchUpDone, chats: readonly ChatSummary[], now: number): CatchUpDone {
  const byId = new Map(chats.map((chat) => [chat.conversationId, chat]));
  const next = new Map(done);
  for (const item of items) {
    const chat = byId.get(item.conversationId);
    const guid = chat ? chat.lastMessage?.guid : item.lastGuid;
    if (handled(item, chat, now)) next.set(item.conversationId, guid);
    else if (next.get(item.conversationId) === guid) next.delete(item.conversationId);
  }
  const same = next.size === done.size && [...next].every(([id, guid]) => done.has(id) && done.get(id) === guid);
  return same ? done : next;
}

/** Where the sitting goes from `from`: the next conversation not handled, else the first one left, else nowhere. */
export function nextInCatchUp(items: readonly CatchUpItem[], done: CatchUpDone, from?: ConversationId): ConversationId | null {
  const left = items.filter((item) => !done.has(item.conversationId));
  const at = items.findIndex((item) => item.conversationId === from);
  return (left.find((item) => items.indexOf(item) > at) ?? left[0])?.conversationId ?? null;
}

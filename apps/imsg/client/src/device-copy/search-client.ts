import { addressesMatch } from "@shared/address";
import type { ChatSummary, Contact, ConversationId, Message, Platform } from "@shared/types";
import { messageToMessage, type ConvexSearchMessage } from "@/lib/convex-adapters";
import { askSearch, type Turns } from "@/lib/copy-start";
import { fold, searchWords } from "@/lib/search-words";

/** A search result names the conversation it belongs to. */
export type SearchHit = Message & { conversationId: ConversationId };

interface CopySearchOpts {
  readonly count: number;
  readonly conversationId?: ConversationId;
  readonly from?: "me" | "them";
  readonly platform?: Platform;
  readonly exceptPlatform?: Platform;
}

interface CopySearchResult {
  readonly hits: SearchHit[];
  readonly total: number;
  readonly conversationIds: ConversationId[];
  readonly fromCopy: boolean;
  /** False when nobody could look: the copy can't answer, and the server failed or isn't asked for a single letter. */
  readonly searched: boolean;
}

interface RawCopySearchValue {
  readonly rows: readonly ConvexSearchMessage[];
  readonly total: number;
  readonly conversationIds: readonly string[];
}

const NOBODY_LOOKED: CopySearchResult = { hits: [], total: 0, conversationIds: [], fromCopy: false, searched: false };

/** Searches through the same runtime as the followed reads. A slower keystroke can yield to the newest one. */
export async function searchMessages(
  query: string,
  opts: CopySearchOpts,
  onAskServer?: () => void,
  turns?: Turns,
): Promise<CopySearchResult> {
  const trimmed = query.trim();
  if (!trimmed) return { ...NOBODY_LOOKED, searched: true };

  let overtaken = false;
  const answer = await askSearch({ ask: "search", query: trimmed, ...opts }, {
    onAskServer,
    cancelled: () => overtaken,
    inTurn: turns && (async (ask) => {
      overtaken = !await turns.take();
      return overtaken ? null : await ask().finally(turns.done);
    }),
  });
  if (overtaken || !answer.value) return NOBODY_LOOKED;
  const { rows, total, conversationIds } = answer.value as RawCopySearchValue;
  return {
    hits: rows.map((row) => ({ ...messageToMessage(row), conversationId: row.conversationId })),
    total,
    conversationIds: conversationIds as ConversationId[],
    fromCopy: answer.complete,
    searched: true,
  };
}

/** Searches matching conversation IDs without hydrating every matching message. */
export async function searchConversationIds(
  query: string,
  opts: { platform?: Platform; exceptPlatform?: Platform },
  onAskServer?: () => void,
): Promise<ConversationId[] | null> {
  const answer = await askSearch({ ask: "search", query, count: 1, allWords: true, ...opts }, { onAskServer });
  return answer.value ? (answer.value as RawCopySearchValue).conversationIds as ConversationId[] : null;
}

/** Whether each word is somewhere in a name or an address. Null when there are no words. */
function nameMatcher(query: string): ((name: string | null, address: string) => boolean) | null {
  const words = searchWords(query);
  if (words.length === 0) return null;
  return (name, address) => {
    const hay = fold(`${name ?? ""} ${address}`);
    return words.every((word) => hay.includes(word));
  };
}

/** Those the server found for earlier words that fit the new ones too, so they stay on screen until it has answered again. */
export function contactsStillMatching(contacts: readonly Contact[], query: string): Contact[] {
  const matches = nameMatcher(query);
  return matches ? contacts.filter(({ name, address }) => matches(name, address)) : [];
}

/** Matches contacts locally from the loaded conversation directory so Contacts paint offline and immediately. */
export function localDirectoryContacts(
  directory: readonly ChatSummary[] | null | undefined,
  query: string,
  limit = 6,
): Contact[] {
  const matches = nameMatcher(query);
  if (!matches || !directory?.length) return [];
  const out: Contact[] = [];
  for (const chat of directory) {
    for (const participant of chat.participants) {
      const name = participant.name ?? (!chat.isGroup && chat.known ? chat.displayName : null);
      const address = participant.address;
      if (!matches(name, address)) continue;
      if (out.some((existing) => addressesMatch(existing.address, address))) continue;
      out.push({
        address,
        name: name ?? address,
        ...(chat.crm?.is_favorite ? { is_favorite: true } : {}),
      });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

/** Merges server contact hits with local directory matches without duplicates. */
export function mergeContacts(
  local: readonly Contact[],
  remote: readonly Contact[],
  limit = 6,
): Contact[] {
  const out: Contact[] = [...remote];
  for (const contact of local) {
    if (out.some((existing) => addressesMatch(existing.address, contact.address))) continue;
    out.push(contact);
  }
  return out.slice(0, limit);
}

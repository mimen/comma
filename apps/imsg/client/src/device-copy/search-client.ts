import { addressesMatch } from "@shared/address";
import type { ChatSummary, Contact, ConversationId, Platform } from "@shared/types";
import type { SearchHit } from "@/lib/api";
import { messageToMessage, type ConvexSearchMessage } from "@/lib/convex-adapters";
import { askCopy } from "@/lib/copy-start";
import { fold, searchWords } from "@/lib/search-words";

export interface CopySearchOpts {
  readonly count: number;
  readonly conversationId?: ConversationId;
  readonly from?: "me" | "them";
  readonly platform?: Platform;
  readonly exceptPlatform?: Platform;
}

export interface CopySearchResult {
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

/** The longest a search waits for the one before it, should that one never be answered. */
const TURN_AT_MOST_MS = 1_000;

/** Whose turn it is among the searches of one search field. */
export interface Turns {
  /** Resolves to true when it is this one's turn, or to false when a newer one has come meanwhile. */
  take(): Promise<boolean>;
  done(): void;
}

/**
 * One search at a time per search field, and only the newest one waits. Each letter is a search of its own, and reads the
 * conversations of its hits from the disk. Typed faster than that, the last letter waited for all those before it, whose
 * answers nobody was going to see.
 */
export function createTurns(): Turns {
  let busy = false;
  let next: ((isMine: boolean) => void) | null = null;
  return {
    take: async () => {
      if (!busy) return busy = true;
      next?.(false);
      return await new Promise((resolve) => {
        next = resolve;
        setTimeout(() => {
          if (next === resolve) next = null;
          resolve(true);
        }, TURN_AT_MOST_MS);
      });
    },
    done: () => {
      const waiting = next;
      next = null;
      busy = waiting !== null;
      waiting?.(true);
    },
  };
}

const NOBODY_LOOKED: CopySearchResult = { hits: [], total: 0, conversationIds: [], fromCopy: false, searched: false };

export type ServerSearchFallback = (
  query: string,
  opts: { conversationId?: ConversationId; from?: "me" | "them"; platform?: Platform; exceptPlatform?: Platform },
) => Promise<SearchHit[]>;

/**
 * Queries the device copy's in-memory search index when ready (newest first, every word matched).
 * Falls back to `serverSearch` whenever the copy is not ready, returns `complete: false`, or fails. `onAskServer` runs
 * then: without a connection that answer comes only once there is one. With `turns` it waits for its turn at the copy, and
 * one that a newer search has overtaken says that nobody looked.
 */
export async function searchMessagesFromCopy(
  query: string,
  opts: CopySearchOpts,
  serverSearch?: ServerSearchFallback,
  onAskServer?: () => void,
  turns?: Turns,
): Promise<CopySearchResult> {
  const trimmed = query.trim();
  if (!trimmed) return { ...NOBODY_LOOKED, searched: true };

  let isOvertaken = false;
  const answer = await askCopy({
    ask: "search",
    query: trimmed,
    count: opts.count,
    ...(opts.conversationId ? { conversationId: opts.conversationId } : {}),
    ...(opts.from ? { from: opts.from } : {}),
    ...(opts.platform ? { platform: opts.platform } : {}),
    ...(opts.exceptPlatform ? { exceptPlatform: opts.exceptPlatform } : {}),
  }, true, turns && (async (ask) => {
    isOvertaken = !await turns.take();
    return isOvertaken ? null : await ask().finally(turns.done);
  }));
  if (isOvertaken) return NOBODY_LOOKED;
  if (answer?.complete && answer.value && typeof answer.value === "object") {
    const value = answer.value as RawCopySearchValue;
    const hits: SearchHit[] = value.rows.map((row) => ({
      ...messageToMessage(row),
      conversationId: row.conversationId,
    }));
    return {
      hits,
      total: value.total,
      conversationIds: value.conversationIds as ConversationId[],
      fromCopy: true,
      searched: true,
    };
  }

  if (!serverSearch || trimmed.length < 2) return NOBODY_LOOKED;
  onAskServer?.();
  const found = await serverSearch(trimmed, {
    ...(opts.conversationId ? { conversationId: opts.conversationId } : {}),
    ...(opts.from ? { from: opts.from } : {}),
    ...(opts.platform ? { platform: opts.platform } : {}),
    ...(opts.exceptPlatform ? { exceptPlatform: opts.exceptPlatform } : {}),
  }).catch(() => null);
  if (!found) return NOBODY_LOOKED;
  // The server ranks by its own score. Search is newest first, whoever answers.
  const hits = [...found].sort((a, b) => b.dateCreated - a.dateCreated);
  const conversationIds = [...new Set(hits.map((hit) => hit.conversationId))];
  return { hits, total: hits.length, conversationIds, fromCopy: false, searched: true };
}

/**
 * Searches matching conversation IDs from the device copy without hydrating message rows (count: 1).
 * Returns null when the copy is not ready or incomplete so callers can fall back to server search.
 */
export async function searchConversationIdsFromCopy(
  query: string,
  opts: { platform?: Platform; exceptPlatform?: Platform } = {},
): Promise<ConversationId[] | null> {
  const answer = await askCopy({
    ask: "search",
    query,
    count: 1,
    ...(opts.platform ? { platform: opts.platform } : {}),
    ...(opts.exceptPlatform ? { exceptPlatform: opts.exceptPlatform } : {}),
  }, true);
  if (!answer?.complete || !answer.value || typeof answer.value !== "object") return null;
  return (answer.value as RawCopySearchValue).conversationIds as ConversationId[];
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

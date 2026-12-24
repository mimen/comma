import { addressesMatch } from "@shared/address";
import type { ChatSummary, Contact, ConversationId, Platform } from "@shared/types";
import type { SearchHit } from "@/lib/api";
import { messageToMessage, type ConvexSearchMessage } from "@/lib/convex-adapters";
import { getCopyLink, isCopyCaughtUp, isCopyReady, onCopyState } from "@/lib/copy-start";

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
}

interface RawCopySearchValue {
  readonly rows: readonly ConvexSearchMessage[];
  readonly total: number;
  readonly conversationIds: readonly string[];
}

export type ServerSearchFallback = (
  query: string,
  opts: { conversationId?: ConversationId; from?: "me" | "them"; platform?: Platform; exceptPlatform?: Platform },
) => Promise<SearchHit[]>;

/**
 * Queries the device copy's in-memory search index when ready (newest first, every word matched).
 * Falls back to `serverSearch` whenever the copy is not ready, returns `complete: false`, or fails.
 */
export async function searchMessagesFromCopy(
  query: string,
  opts: CopySearchOpts,
  serverSearch?: ServerSearchFallback,
): Promise<CopySearchResult> {
  const trimmed = query.trim();
  if (!trimmed) return { hits: [], total: 0, conversationIds: [], fromCopy: false };

  const link = isCopyReady() ? getCopyLink() : null;
  if (link) {
    try {
      const answer = await link.ask({
        ask: "search",
        query: trimmed,
        count: opts.count,
        ...(opts.conversationId ? { conversationId: opts.conversationId } : {}),
        ...(opts.from ? { from: opts.from } : {}),
        ...(opts.platform ? { platform: opts.platform } : {}),
        ...(opts.exceptPlatform ? { exceptPlatform: opts.exceptPlatform } : {}),
      });
      if (answer.complete && answer.value && typeof answer.value === "object") {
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
        };
      }
    } catch {
      // Fall through to server search when copy worker errors or resets.
    }
  }

  if (!serverSearch || trimmed.length < 2) {
    return { hits: [], total: 0, conversationIds: [], fromCopy: false };
  }
  const found = await serverSearch(trimmed, {
    ...(opts.conversationId ? { conversationId: opts.conversationId } : {}),
    ...(opts.from ? { from: opts.from } : {}),
    ...(opts.platform ? { platform: opts.platform } : {}),
    ...(opts.exceptPlatform ? { exceptPlatform: opts.exceptPlatform } : {}),
  }).catch(() => []);
  // The server ranks by its own score. Search is newest first, whoever answers.
  const hits = [...found].sort((a, b) => b.dateCreated - a.dateCreated);
  const conversationIds = [...new Set(hits.map((hit) => hit.conversationId))];
  return { hits, total: hits.length, conversationIds, fromCopy: false };
}

/**
 * Searches matching conversation IDs from the device copy without hydrating message rows (count: 1).
 * Returns null when the copy is not ready or incomplete so callers can fall back to server search.
 */
export async function searchConversationIdsFromCopy(
  query: string,
  opts: { platform?: Platform; exceptPlatform?: Platform } = {},
): Promise<ConversationId[] | null> {
  const link = isCopyReady() ? getCopyLink() : null;
  if (!link) return null;
  try {
    const answer = await link.ask({
      ask: "search",
      query,
      count: 1,
      ...(opts.platform ? { platform: opts.platform } : {}),
      ...(opts.exceptPlatform ? { exceptPlatform: opts.exceptPlatform } : {}),
    });
    if (!answer.complete || !answer.value || typeof answer.value !== "object") return null;
    return (answer.value as RawCopySearchValue).conversationIds as ConversationId[];
  } catch {
    return null;
  }
}

/**
 * Runs `again` whenever what the copy answered a search with is out of date: it was behind and has caught up, so a
 * message may be gone and another new, or it has been set aside for the server's answers. Searches are asked once, not
 * followed, so without this one typed after a night asleep keeps its old answer. Returns a function that stops it.
 */
export function onSearchOutdated(again: () => void): () => void {
  if (!isCopyReady()) return () => undefined;
  let behind = !isCopyCaughtUp();
  const stop = onCopyState(() => {
    if (isCopyReady()) {
      if (!isCopyCaughtUp()) {
        behind = true;
        return;
      }
      if (!behind) return;
      behind = false;
    } else stop();
    again();
  });
  return stop;
}

const foldText = (text: string): string => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** Matches contacts locally from the loaded conversation directory so Contacts paint offline and immediately. */
export function localDirectoryContacts(
  directory: readonly ChatSummary[] | null | undefined,
  query: string,
  limit = 6,
): Contact[] {
  const words = foldText(query).split(/\s+/).filter(Boolean);
  if (words.length === 0 || !directory?.length) return [];
  const out: Contact[] = [];
  for (const chat of directory) {
    for (const participant of chat.participants) {
      const name = participant.name ?? (!chat.isGroup && chat.known ? chat.displayName : null);
      const address = participant.address;
      const hay = foldText(`${name ?? ""} ${address}`);
      if (!words.every((w) => hay.includes(w))) continue;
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

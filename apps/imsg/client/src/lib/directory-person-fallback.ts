import { addressesMatch, formatAddress } from "@shared/address";
import type { ChatSummary } from "@shared/types";
import type { WhoIsResult } from "./identity";

/**
 * Builds a local WhoIsResult from the loaded conversation directory (device copy) when offline
 * or while `identity/queries:whoIs` is still loading, so the contact detail pane paints immediately.
 */
export function directoryWhoIsFallback(
  chats: readonly ChatSummary[] | null,
  address: string,
  name?: string,
): WhoIsResult | undefined {
  if (!chats) return undefined;
  const trimmed = address.trim();
  if (!trimmed) return undefined;
  const matchingChats = chats.filter((c) => c.participants.some((p) => addressesMatch(p.address, trimmed)));
  if (matchingChats.length === 0 && !name) return undefined;
  const direct = matchingChats.find((c) => !c.isGroup && c.participants.length === 1);
  const matchedParticipant = matchingChats
    .flatMap((c) => c.participants)
    .find((p) => addressesMatch(p.address, trimmed) && p.name);
  // A header without a name passes the number for one.
  const givenName = name && name !== formatAddress(trimmed) && !addressesMatch(name, trimmed) ? name : undefined;
  const displayName = matchedParticipant?.name ?? (direct?.known ? direct.displayName : undefined) ?? givenName;
  // Nobody the device knows. Only the server can say whether this is someone.
  if (!displayName) return undefined;
  const isEmail = trimmed.includes("@");
  return {
    found: true,
    normalized: trimmed,
    person: {
      _id: `dir:${trimmed.toLowerCase()}`,
      display_name: displayName,
      normalized_phones: isEmail ? [] : [trimmed],
      normalized_emails: isEmail ? [trimmed] : [],
      primary_handle: trimmed,
      identity_count: 1,
      message_count: 0,
      is_self: false,
      ...(direct?.crm?.is_favorite ? { is_favorite: true } : {}),
      ...(direct?.crm?.priority !== undefined ? { priority: direct.crm.priority } : {}),
    },
    tags: direct?.crm?.tags ?? [],
    events: [],
    identities: [
      {
        kind: isEmail ? "email" : "phone",
        source: "directory",
        value: trimmed,
        normalized: trimmed,
        display_name: displayName,
        chat_count: matchingChats.length,
      },
    ],
  };
}

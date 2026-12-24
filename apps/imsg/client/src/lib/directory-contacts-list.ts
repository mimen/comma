import { addressesMatch, formatAddress } from "@shared/address";
import type { ChatSummary } from "@shared/types";
import type { ContactListRow } from "./identity";

/**
 * Derives ContactListRow entries from the already-loaded conversation directory (device copy)
 * so Contacts never stalls on a blank spinner offline or while `identity/queries:listPeople` loads.
 */
export function directoryContactRows(chats: readonly ChatSummary[] | null | undefined): ContactListRow[] {
  if (!chats?.length) return [];
  const rows: ContactListRow[] = [];

  for (const chat of chats) {
    const singleDm = !chat.isGroup && chat.participants.length === 1;
    for (const participant of chat.participants) {
      const address = participant.address.trim();
      if (!address) continue;
      const isEmail = address.includes("@");
      const candidateName = participant.name ?? (singleDm && chat.known ? chat.displayName : null);
      const existing = rows.find((row) =>
        [...row.normalized_phones, ...row.normalized_emails].some((h) => addressesMatch(h, address)),
      );
      if (existing) {
        // Prefer a real name, photo, or favorite flag from a 1:1 chat over a raw address.
        if (candidateName && existing.display_name === formatAddress(address)) {
          existing.display_name = candidateName;
        }
        if (!existing.photoUrl && participant.photoUrl) {
          existing.photoUrl = participant.photoUrl;
        }
        if (singleDm && chat.crm?.is_favorite) {
          existing.is_favorite = true;
        }
        if (singleDm && chat.crm?.tags?.length && !existing.tags?.length) {
          existing.tags = chat.crm.tags;
        }
        continue;
      }

      rows.push({
        _id: `dir:${address.toLowerCase()}`,
        display_name: candidateName ?? formatAddress(address),
        photoUrl: participant.photoUrl ?? null,
        normalized_phones: isEmail ? [] : [address],
        normalized_emails: isEmail ? [address] : [],
        primary_handle: address,
        ...(singleDm && chat.crm?.is_favorite ? { is_favorite: true } : {}),
        ...(singleDm && chat.crm?.tags?.length ? { tags: chat.crm.tags } : {}),
      });
    }
  }

  return rows;
}

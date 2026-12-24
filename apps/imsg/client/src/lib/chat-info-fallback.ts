import { formatAddress } from "@shared/address";
import type { ChatSummary } from "@shared/types";
import type { ChatInfoData } from "@/lib/chat-info-optimistic";

/**
 * Paints Details immediately from `useConversation(conversationId)` (device copy / directory)
 * without blocking on `api.chatInfo`, then refines with `api.chatInfo` once online.
 */
export function resolveChatInfo(
  summary: ChatSummary | null,
  fetched: ChatInfoData | null,
): { info: ChatInfoData | null; photoByAddress: ReadonlyMap<string, string | null> } {
  const photoByAddress = new Map<string, string | null>();
  if (summary) {
    for (const p of summary.participants) {
      photoByAddress.set(p.address.toLowerCase(), p.photoUrl ?? null);
    }
  }
  const info: ChatInfoData | null = fetched ?? (summary ? {
    displayName: summary.isGroup ? summary.displayName : null,
    isGroup: summary.isGroup,
    participants: summary.participants.map((p) => ({
      address: p.address,
      name: p.name ?? formatAddress(p.address),
    })),
  } : null);
  return { info, photoByAddress };
}

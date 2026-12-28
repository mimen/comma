import type { ChatSummary, ConversationId } from "@shared/types";
import { createContext, useContext, useMemo } from "react";
import { conversationToChat, type ConvexConversation } from "@/lib/convex-adapters";
import { applyCopyOverlayToRow, useCopyOverlays } from "@/lib/copy-overlays";
import { useAnswer } from "@/lib/copy-start";

/** The one conversation-list subscription, published by ChatDirectoryProvider in use-chats. */
export const ChatDirectoryContext = createContext<ChatSummary[] | null>(null);

export function useChatDirectory(): ChatSummary[] | null {
  return useContext(ChatDirectoryContext);
}

/**
 * A conversation from the directory, or a separate answer if it is outside the list.
 * Returns undefined while loading, null when no such conversation exists.
 */
export function useConversation(conversationId: ConversationId | null): ChatSummary | null | undefined {
  const known = useChatDirectory()?.find((chat) => chat.conversationId === conversationId);
  const answer = useAnswer(conversationId && !known ? { ask: "conversation", conversationId } : null);
  const overlays = useCopyOverlays(conversationId !== null && !known);
  const raw = answer ? (answer.value as ConvexConversation | null) : undefined;
  const activeRow = useMemo(() => applyCopyOverlayToRow(raw, overlays), [raw, overlays]);
  const loaded = useMemo(() => (activeRow ? conversationToChat(activeRow) : activeRow), [activeRow]);

  if (!conversationId) return null;
  return known ?? loaded;
}

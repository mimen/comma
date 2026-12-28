import { useCallback, useMemo, useState } from "react";
import type { ConversationId } from "@shared/types";
import type { ConvexConversation, ConvexMessage } from "@/lib/convex-adapters";
import { applyCopyOverlayToRow, rememberCopyEmailRow, useCopyOverlays } from "@/lib/copy-overlays";
import { useAnswer } from "@/lib/copy-start";
import { applyMessagesOverlays } from "@/lib/copy-overlays";
import { useCopyPage } from "./use-copy-page";

const EMAIL_PAGE_SIZE = 25;

export type EmailThreadStatus = "LoadingFirstPage" | "CanLoadMore" | "LoadingMore" | "Exhausted";

export interface UseEmailThreadResult {
  /** Ascending by dateCreated, matching EmailReader's thread order. */
  messages: ConvexMessage[];
  conversation: ConvexConversation | null | undefined;
  status: EmailThreadStatus;
  loadMore: (numItems?: number) => void;
}

/** Reads the thread and its conversation row for Mail, including the stored message HTML. */
export function useEmailThread(
  conversationId: ConversationId,
  listedConversation?: ConvexConversation,
): UseEmailThreadResult {
  const { page, loadingMore, showMore } = useCopyPage(conversationId, EMAIL_PAGE_SIZE, true);
  const overlays = useCopyOverlays();
  const activeRows = useMemo(() => page ? applyMessagesOverlays(page.rows, overlays) : [], [page, overlays]);
  const messages = useMemo(
    () => [...activeRows].sort((a, b) => a.dateCreated - b.dateCreated),
    [activeRows],
  );

  const answer = useAnswer(listedConversation ? null : { ask: "conversation", conversationId });
  const raw = answer ? (answer.value as ConvexConversation | null) : undefined;
  const known = useMemo(() => listedConversation ?? applyCopyOverlayToRow(raw, overlays), [listedConversation, raw, overlays]);
  // Archiving takes the thread off the list that handed its row over, and the row itself is a new question. Until that is
  // answered the last row stays, or the Archive button would go and a loaded image be blocked again.
  const [held, setHeld] = useState(known);
  if (known !== undefined && known !== held) setHeld(known);
  const conversation = known === undefined && held?._id === conversationId ? applyCopyOverlayToRow(held, overlays) : known;
  rememberCopyEmailRow(listedConversation ?? raw);
  const loadMore = useCallback((numItems = EMAIL_PAGE_SIZE) => {
    if (page && !page.done && !loadingMore) showMore(numItems);
  }, [page, loadingMore, showMore]);
  const status = !page ? "LoadingFirstPage" : loadingMore ? "LoadingMore" : page.done ? "Exhausted" : "CanLoadMore";
  return { messages, conversation, status, loadMore };
}

import { usePaginatedQuery, useQuery } from "convex/react";
import { useCallback, useMemo, useState } from "react";
import type { ConversationId } from "@shared/types";
import type { Question } from "@/device-copy/port";
import type { ConvexConversation, ConvexMessage } from "@/lib/convex-adapters";
import { commaApi } from "@/lib/convex-api";
import { applyCopyOverlayToRow, rememberCopyEmailRow, useCopyOverlays } from "@/lib/copy-overlays";
import { shouldUseCopy, useCopyFollow, useCopyStatus, useSideBySideFallenBack } from "@/lib/copy-start";

const EMAIL_PAGE_SIZE = 25;

interface CopyMessagesValue {
  rows: ConvexMessage[];
  done: boolean;
}

export type EmailThreadStatus = "LoadingFirstPage" | "CanLoadMore" | "LoadingMore" | "Exhausted";

export interface UseEmailThreadResult {
  /** Ascending by dateCreated, matching EmailReader's thread order. */
  messages: ConvexMessage[];
  conversation: ConvexConversation | null | undefined;
  status: EmailThreadStatus;
  loadMore: (numItems?: number) => void;
}

/**
 * Bridge hook for Mail's EmailReader. Follows `{ ask: "messages" }` (with lazy-decrypted `gmail.html`)
 * and `{ ask: "conversation" }` from the device copy when complete, keeping live Convex queries beside
 * them for side-by-side comparison and correction.
 */
export function useEmailThread(
  conversationId: ConversationId,
  listedConversation?: ConvexConversation,
): UseEmailThreadResult {
  const [pageState, setPageState] = useState<{ conversationId: ConversationId; count: number }>(() => ({
    conversationId,
    count: EMAIL_PAGE_SIZE,
  }));
  const count = pageState.conversationId === conversationId ? pageState.count : EMAIL_PAGE_SIZE;

  const fallenBack = useSideBySideFallenBack();
  const copyStatus = useCopyStatus();

  const messagesQuestion = useMemo<Question | null>(
    () => (!fallenBack ? { ask: "messages", conversationId, count } : null),
    [conversationId, fallenBack, count],
  );
  const copyMessagesAnswer = useCopyFollow(messagesQuestion);
  const copyPage = !fallenBack && copyMessagesAnswer?.complete
    ? (copyMessagesAnswer.value as CopyMessagesValue)
    : null;

  const { results, status, loadMore: loadMoreLive } = usePaginatedQuery(
    commaApi.listMessages,
    { conversationId },
    { initialNumItems: EMAIL_PAGE_SIZE },
  );

  const usingCopyMessages = useMemo(() => {
    if (!copyPage) return false;
    if (status === "LoadingFirstPage") return true;
    if (status !== "Exhausted" && results.length < copyPage.rows.length) return true;
    const liveComparable = !copyPage.done && results.length > copyPage.rows.length
      ? results.slice(0, copyPage.rows.length)
      : results;
    const liveDone = status === "Exhausted" && results.length <= copyPage.rows.length;
    const skipDone = status === "CanLoadMore" && copyPage.done && results.length === copyPage.rows.length;
    return shouldUseCopy({
      key: `messages:${conversationId}:${count}`,
      conversationIds: [conversationId],
      platforms: ["gmail"],
      copyValue: skipDone ? { rows: copyPage.rows } : { rows: copyPage.rows, done: copyPage.done },
      liveValue: skipDone ? { rows: liveComparable } : { rows: liveComparable, done: liveDone },
      ready: copyStatus.caughtUp,
    });
  }, [copyPage, conversationId, count, copyStatus.caughtUp, status, results]);

  const activeRows = usingCopyMessages && copyPage ? copyPage.rows : results;
  const messages = useMemo(
    () => [...activeRows].sort((a, b) => a.dateCreated - b.dateCreated),
    [activeRows],
  );

  const overlays = useCopyOverlays();
  const convQuestion = useMemo<Question | null>(
    () => (!listedConversation && !fallenBack ? { ask: "conversation", conversationId } : null),
    [listedConversation, fallenBack, conversationId],
  );
  const copyConvAnswer = useCopyFollow(convQuestion);
  const rawCopyConv = !fallenBack && copyConvAnswer?.complete
    ? (copyConvAnswer.value as ConvexConversation | null)
    : undefined;
  const copyConv = useMemo(() => applyCopyOverlayToRow(rawCopyConv, overlays), [rawCopyConv, overlays]);
  const liveConv = useQuery(commaApi.getConversation, listedConversation ? "skip" : { conversationId });

  const usingCopyConv = copyConv !== undefined && (liveConv === undefined || shouldUseCopy({
    key: `conversation:${conversationId}`,
    conversationIds: [conversationId],
    platforms: ["gmail"],
    copyValue: copyConv,
    liveValue: liveConv,
    ready: copyStatus.caughtUp,
  }));

  const conversation = listedConversation ?? (usingCopyConv ? copyConv : liveConv);
  rememberCopyEmailRow(listedConversation ?? copyConv ?? liveConv);

  const loadMore = useCallback((numItems = EMAIL_PAGE_SIZE) => {
    if (usingCopyMessages && copyPage && !copyPage.done) {
      setPageState({ conversationId, count: count + numItems });
    }
    if (status === "CanLoadMore") loadMoreLive(numItems);
  }, [conversationId, usingCopyMessages, copyPage, count, status, loadMoreLive]);

  const effectiveStatus: EmailThreadStatus = usingCopyMessages && copyPage
    ? (copyPage.done ? "Exhausted" : "CanLoadMore")
    : status;

  return { messages, conversation, status: effectiveStatus, loadMore };
}

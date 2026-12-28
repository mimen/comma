import { usePaginatedQuery, useQuery } from "convex/react";
import { useCallback, useMemo, useState } from "react";
import type { ConversationId } from "@shared/types";
import type { Question } from "@/device-copy/port";
import type { ConvexConversation, ConvexMessage } from "@/lib/convex-adapters";
import { commaApi } from "@/lib/convex-api";
import { applyCopyOverlayToRow, rememberCopyEmailRow, useCopyOverlays } from "@/lib/copy-overlays";
import { shouldUseCopy, useCopyFollow, useCopyStatus, useSideBySideFallenBack } from "@/lib/copy-start";
import { applyMailSendActs, useMailSendActs } from "@/lib/mail-send-optimistic";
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

/**
 * Bridge hook for Mail's EmailReader. Follows `{ ask: "messages" }` (with lazy-decrypted `gmail.html`)
 * and `{ ask: "conversation" }` from the device copy when complete, keeping live Convex queries beside
 * them for side-by-side comparison and correction.
 */
export function useEmailThread(
  conversationId: ConversationId,
  listedConversation?: ConvexConversation,
): UseEmailThreadResult {
  const fallenBack = useSideBySideFallenBack();
  const copyStatus = useCopyStatus();
  const acts = useMailSendActs();
  const { count, answer, page, showMore } = useCopyPage(conversationId, EMAIL_PAGE_SIZE, true);
  const copyAnswer = useMemo(() => answer && { ...answer, rows: applyMailSendActs(answer.rows, acts) }, [answer, acts]);
  const copyPage = useMemo(() => page && { ...page, rows: applyMailSendActs(page.rows, acts) }, [page, acts]);

  const { results, status, loadMore: loadMoreLive } = usePaginatedQuery(
    commaApi.listMessages,
    { conversationId },
    { initialNumItems: EMAIL_PAGE_SIZE },
  );

  // Only pages of one size are compared, so the server follows when the copy has paged further back than it has answered,
  // or this thread would go unchecked for as long as it is open. It sets the paging hook's own state while it renders.
  if (copyPage && status === "CanLoadMore" && results.length < copyPage.rows.length) loadMoreLive(EMAIL_PAGE_SIZE);

  const usingCopyMessages = useMemo(() => {
    if (!copyPage) return false;
    // While a longer page is read, whichever side holds more of the thread is on screen.
    if (!copyAnswer) return status !== "Exhausted" && results.length < copyPage.rows.length;
    if (status === "LoadingFirstPage") return true;
    if (status !== "Exhausted" && results.length < copyAnswer.rows.length) return true;
    const liveComparable = !copyAnswer.done && results.length > copyAnswer.rows.length
      ? results.slice(0, copyAnswer.rows.length)
      : results;
    const liveDone = status === "Exhausted" && results.length <= copyAnswer.rows.length;
    const skipDone = status === "CanLoadMore" && copyAnswer.done && results.length === copyAnswer.rows.length;
    return shouldUseCopy({
      key: `messages:${conversationId}:${count}`,
      conversationIds: [conversationId],
      platforms: ["gmail"],
      copyValue: skipDone ? { rows: copyAnswer.rows } : { rows: copyAnswer.rows, done: copyAnswer.done },
      liveValue: skipDone ? { rows: liveComparable } : { rows: liveComparable, done: liveDone },
      ready: copyStatus.caughtUp,
    });
  }, [copyPage, copyAnswer, conversationId, count, copyStatus.caughtUp, status, results]);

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

  const known = listedConversation ?? (usingCopyConv ? copyConv : liveConv);
  // Archiving takes the thread off the list that handed its row over, and the row itself is a new question. Until that is
  // answered the last row stays, or the Archive button would go and a loaded image be blocked again.
  const [held, setHeld] = useState(known);
  if (known !== undefined && known !== held) setHeld(known);
  const conversation = known === undefined && held?._id === conversationId ? applyCopyOverlayToRow(held, overlays) : known;
  rememberCopyEmailRow(listedConversation ?? copyConv ?? liveConv);

  const loadMore = useCallback((numItems = EMAIL_PAGE_SIZE) => {
    if (usingCopyMessages && copyPage && !copyPage.done) {
      showMore(numItems);
    }
    if (status === "CanLoadMore") loadMoreLive(numItems);
  }, [usingCopyMessages, copyPage, showMore, status, loadMoreLive]);

  const effectiveStatus: EmailThreadStatus = usingCopyMessages && copyPage
    ? (copyPage.done ? "Exhausted" : "CanLoadMore")
    : status;

  return { messages, conversation, status: effectiveStatus, loadMore };
}

import { useCallback, useEffect, useMemo, useState } from "react";
import { mergeConvexMessages, messageToMessage, type ConvexMessage } from "@/lib/convex-adapters";
import { useAnswer, useCopyReady } from "@/lib/copy-start";
import { pendingSends, usePendingSends } from "@/lib/pending-sends";
import { reconcileWindow, hideSelfEchoes } from "@/lib/message-window";
import { sortThread } from "@/lib/thread-order";
import { afterPaint } from "@/lib/after-paint";
import { markOpenRendered } from "@/lib/open-timing";
import { applyPendingEdits, retirePendingEdits, type PendingEdit, type PendingEdits } from "@/lib/pending-edits";
import { isPendingGuid } from "@shared/pending-send";
import type { ConversationId, Message } from "@shared/types";
import { useConversation } from "./use-chat-directory";
import { useCopyPage } from "./use-copy-page";
import { useMessageWindow } from "./use-message-window";

const PAGE_SIZE = 50;

export interface JumpTarget {
  guid: string;
  dateCreated: number;
}

export interface UseMessagesResult {
  /** Ascending by date. */
  messages: Message[];
  loading: boolean;
  /** The opening fetch failed and there is nothing cached to show. */
  failed: boolean;
  retry: () => void;
  hasMore: boolean;
  hasNewer: boolean;
  loadOlder: () => void;
  loadNewer: () => void;
  /** Latest live window, including while viewing anchored history. */
  newestMessages: Message[];
}

/** Keeps this session's sends over the page until their server echo arrives. */
function useLatestMessages(
  conversationId: ConversationId | null,
  newest: readonly Message[],
): UseMessagesResult {
  const { page, loadingMore, showMore } = useCopyPage(conversationId, PAGE_SIZE);
  const local = usePendingSends(conversationId);
  const readyToRender = page !== null;
  useEffect(() => {
    if (conversationId && readyToRender) afterPaint(() => markOpenRendered(conversationId, true));
  }, [conversationId, readyToRender]);

  const remote = useMemo(() => sortThread(page?.rows.map(messageToMessage) ?? []), [page]);
  const mirrored = useMemo(() => reconcileWindow(remote, [...newest]), [newest, remote]);
  const messages = useMemo(() => hideSelfEchoes(mergeConvexMessages(mirrored, local)), [mirrored, local]);
  useEffect(() => {
    if (!conversationId) return;
    // Retire overlays once a real mirrored row owns the send. Otherwise an unsent
    // message could reappear from its old local acknowledgement after retraction.
    const confirmed = mirrored.filter((message) => !isPendingGuid(message.guid));
    pendingSends.retain(conversationId, (message) => !confirmed.some((row) => row.guid === message.guid ||
      (message.clientKey && row.clientKey === message.clientKey)));
  }, [conversationId, mirrored, local]);
  const noop = useCallback(() => undefined, []);
  const loadOlder = useCallback(() => {
    if (page && !page.done && !loadingMore) showMore(PAGE_SIZE);
  }, [page, loadingMore, showMore]);
  return {
    messages,
    loading: !page && conversationId !== null && messages.length === 0,
    failed: false,
    retry: noop,
    // Older history still exists while its next page loads.
    hasMore: page !== null && !page.done,
    hasNewer: false,
    loadOlder,
    loadNewer: noop,
    newestMessages: [...newest],
  };
}

export interface ThreadMessages extends UseMessagesResult {
  /** Shows an intent on a server-held message at once; the returned rollback undoes it if the command fails. */
  pend: (messageGuid: string, edit: PendingEdit) => () => void;
  /** This session's own sends, held until Convex has them. */
  upsert: (message: Message) => void;
  replaceTemp: (tempGuid: string, message: Message) => void;
  remove: (guid: string) => void;
}

const EMPTY_EDITS: PendingEdits = new Map();

export function useMessages(conversationId: ConversationId | null, target: JumpTarget | null): ThreadMessages {
  const conversation = useConversation(conversationId);
  // A send on its way is the directory's newest message, but the server doesn't hold it yet. The page asked for stays the
  // one before it: a new question would leave that send alone on screen until the answer.
  const last = conversation?.lastMessage;
  const [asked, setAsked] = useState({ conversationId, at: last?.dateCreated ?? null });
  const lastMessageAt = last && isPendingGuid(last.guid) && asked.conversationId === conversationId && asked.at !== null
    ? asked.at : last?.dateCreated ?? null;
  if (asked.conversationId !== conversationId || asked.at !== lastMessageAt) setAsked({ conversationId, at: lastMessageAt });
  // The server's small window can land before its first page. A whole copy answers the page directly.
  // An anchored reader still follows the latest arrivals while its page is elsewhere in the thread.
  const copyReady = useCopyReady();
  const latest = useAnswer((target || !copyReady) && conversationId && lastMessageAt !== null
    ? { ask: "window", conversationId, before: lastMessageAt + 1 } : null);
  const newest = useMemo(() => (latest?.value as ConvexMessage[] | null | undefined)?.map(messageToMessage) ?? [], [latest]);
  const convex = useLatestMessages(!target ? conversationId : null, target ? [] : newest);
  const anchored = useMessageWindow(target ? conversationId : null, target);
  const selected = target ? anchored : convex;
  const [edits, setEdits] = useState<{ conversationId: ConversationId | null; map: PendingEdits }>(() => ({
    conversationId,
    map: EMPTY_EDITS,
  }));
  const baseEdits = edits.conversationId === conversationId ? edits.map : EMPTY_EDITS;
  const activeEdits = useMemo(
    () => retirePendingEdits(baseEdits, selected.messages),
    [baseEdits, selected.messages],
  );
  if (edits.conversationId !== conversationId || activeEdits !== edits.map) {
    setEdits({ conversationId, map: activeEdits });
  }
  const shown = useMemo(() => applyPendingEdits(selected.messages, activeEdits), [selected.messages, activeEdits]);
  const pend = useCallback((messageGuid: string, edit: PendingEdit) => {
    setEdits((current) => {
      const base = current.conversationId === conversationId ? current.map : EMPTY_EDITS;
      return { conversationId, map: new Map(base).set(messageGuid, edit) };
    });
    return () => setEdits((current) => {
      if (current.conversationId !== conversationId || current.map.get(messageGuid) !== edit) return current;
      const next = new Map(current.map);
      next.delete(messageGuid);
      return { conversationId, map: next };
    });
  }, [conversationId]);
  // A send leaves the old page it was made from, and what is written to that page goes with it. So it is held here from
  // the start, and what comes of it is written here too.
  const { upsert: upsertOnPage } = anchored;
  const jumped = target !== null;
  const upsert = useCallback((message: Message) => {
    if (!conversationId) return;
    pendingSends.upsert(conversationId, message);
    // A FaceTime link stays on the old page.
    if (jumped) upsertOnPage(message);
  }, [conversationId, jumped, upsertOnPage]);
  const replaceTemp = useCallback((tempGuid: string, message: Message) => {
    if (conversationId) pendingSends.settle(conversationId, tempGuid, message);
  }, [conversationId]);
  const remove = useCallback((guid: string) => {
    if (conversationId) pendingSends.retain(conversationId, (m) => m.guid !== guid);
  }, [conversationId]);
  const result = {
    ...selected,
    messages: shown,
    pend,
    upsert,
    replaceTemp,
    remove,
    newestMessages: newest,
    loading: conversationId !== null && selected.messages.length === 0 && (conversation === undefined || selected.loading),
  };
  return result;
}

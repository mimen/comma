import type { ConversationId, Message } from "@shared/types";
import { useCallback, useEffect, useRef, useState } from "react";

import type { JumpTarget, UseMessagesResult } from "./use-messages";

import { messageToMessage, type ConvexMessage } from "@/lib/convex-adapters";
import { followAnswer, useAnswer } from "@/lib/copy-start";
import { mergeWindow, reconcileWindow } from "@/lib/message-window";
import { upsertMessage } from "@/lib/thread-order";
import { afterPaint } from "@/lib/after-paint";
import { markOpenRendered, markOpenStart } from "@/lib/open-timing";

export function useMessageWindow(conversationId: ConversationId | null, target: JumpTarget | null): UseMessagesResult & { upsert: (message: Message) => void } {
  const around = target?.dateCreated;
  const targetGuid = target?.guid;
  const answer = useAnswer(conversationId && around !== undefined ? { ask: "window", conversationId, around } : null);
  const batch = answer?.complete ? (answer.value as ConvexMessage[]) : undefined;

  const [messages, setMessages] = useState<Message[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [hasNewer, setHasNewer] = useState(false);
  const generation = useRef(0);
  const previousBatch = useRef<Message[] | undefined>(undefined);
  const pagingOlder = useRef(false);
  const pagingNewer = useRef(false);
  const loadedOlder = useRef(false);
  const loadedNewer = useRef(false);
  const pageSubscriptions = useRef(new Map<string, () => void>());

  useEffect(() => {
    generation.current++;
    pagingOlder.current = false;
    pagingNewer.current = false;
    previousBatch.current = undefined;
    loadedOlder.current = false;
    loadedNewer.current = false;
    setMessages([]);
    setHasMore(false);
    setHasNewer(false);
    if (conversationId) markOpenStart(conversationId);
    const subscriptions = pageSubscriptions.current;
    return () => {
      generation.current++;
      for (const unsubscribe of subscriptions.values()) unsubscribe();
      subscriptions.clear();
    };
  }, [conversationId, around, targetGuid]);

  useEffect(() => {
    if (answer?.complete === false) {
      // The device's copy was erased. Paged history from it is no longer an answer.
      previousBatch.current = undefined;
      pagingOlder.current = pagingNewer.current = false;
      loadedOlder.current = loadedNewer.current = false;
      for (const unsubscribe of pageSubscriptions.current.values()) unsubscribe();
      pageSubscriptions.current.clear();
      setMessages([]);
      setHasMore(false);
      setHasNewer(false);
      return;
    }
    if (!batch || !conversationId || around === undefined) return;
    const remote = batch.map(messageToMessage);
    const fetched = new Set(remote.map((message) => message.guid));
    const removed = new Set((previousBatch.current ?? []).filter((message) => !fetched.has(message.guid)).map((message) => message.guid));
    const initial = previousBatch.current === undefined;
    setMessages((current) => initial ? mergeWindow(current, remote)
      : reconcileWindow(current.filter((message) => !removed.has(message.guid)), remote));
    previousBatch.current = remote;
    if (!loadedOlder.current) setHasMore(remote.filter((message) => message.dateCreated <= around).length >= 40);
    if (!loadedNewer.current) setHasNewer(remote.filter((message) => message.dateCreated > around).length >= 40);
    afterPaint(() => markOpenRendered(conversationId, true));
  }, [answer?.complete, batch, conversationId, around, targetGuid]);

  const load = useCallback((direction: "before" | "after") => {
    const latch = direction === "before" ? pagingOlder : pagingNewer;
    const edge = direction === "before" ? messages[0] : messages.at(-1);
    if (!conversationId || !edge || latch.current) return;
    const gen = generation.current;
    const key = `${direction}:${edge.dateCreated}`;
    if (pageSubscriptions.current.has(key)) return;
    latch.current = true;
    // Loaded history stays live for edits, reactions and retractions outside the original window.
    let previous: Message[] | null = null;
    const stop = followAnswer({ ask: "window", conversationId, [direction]: edge.dateCreated }, ({ value }) => {
      if (generation.current !== gen) return;
      const next = (value as ConvexMessage[]).map(messageToMessage);
      if (previous === null) {
        (direction === "before" ? loadedOlder : loadedNewer).current = true;
        (direction === "before" ? setHasMore : setHasNewer)(next.length >= 40);
        latch.current = false;
      }
      const fetched = new Set(next.map((message) => message.guid));
      const removed = new Set((previous ?? []).filter((message) => !fetched.has(message.guid)).map((message) => message.guid));
      previous = next;
      setMessages((current) => reconcileWindow(current.filter((message) => !removed.has(message.guid)), next));
    }, () => {
      if (generation.current !== gen) return;
      latch.current = false;
      pageSubscriptions.current.get(key)?.();
      pageSubscriptions.current.delete(key);
    });
    pageSubscriptions.current.set(key, stop);
  }, [conversationId, messages]);

  const loadOlder = useCallback(() => load("before"), [load]);
  const loadNewer = useCallback(() => load("after"), [load]);
  const upsert = useCallback((message: Message) => setMessages((current) => upsertMessage(current, message)), []);
  const noop = useCallback(() => undefined, []);
  return {
    messages, loading: conversationId !== null && batch === undefined, failed: false,
    retry: noop, hasMore, hasNewer, loadOlder, loadNewer, upsert,
    newestMessages: [],
  };
}

import { useConvex } from "convex/react";
import { useEffect, useRef } from "react";
import type { ConversationId, Message } from "@shared/types";
import { readChat } from "@/lib/chat-actions";
import { copyIsBehind, copyIsLoading, isConnected } from "@/lib/copy-start";
import { useWindowWatched } from "@/hooks/use-window-watched";
import { createInboundReadObserver, isInbound, newestShownAt } from "@/lib/message-observers";

interface ThreadReads {
  conversationId: ConversationId;
  /** Only a conversation that exists is read; a deep link to one that does not reads nothing. */
  exists: boolean;
  /** The conversation's newest message, as the conversation list has it. */
  listed: Pick<Message, "guid" | "dateCreated"> | null;
  messages: readonly Message[];
  newestMessages: readonly Message[];
  /** Preview (glide-mode j/k) must not mark read; activation ("reply") does. */
  previewOnly: boolean;
  /** The thread's workspace is in front. */
  active: boolean;
}

/**
 * Reads a thread as it opens, and again for every message that arrives while it is open. While nobody is looking it
 * reads nothing; what came meanwhile is read when the user is back.
 */
export function useThreadReads({ conversationId, exists, listed, messages, newestMessages, previewOnly, active }: ThreadReads): void {
  const watched = useWindowWatched() && active;
  /** Someone looked away, and nothing has been on screen or read since. */
  const away = useRef(false);
  const convex = useConvex();
  const observer = useRef(createInboundReadObserver());
  // A read covers every message Convex holds when it lands, and none that comes in later, even one sent before the read.
  // Of those, this device knows the ones on screen and the newest in the list, which a thread opened again may not show
  // for a moment. `held`: the device copy was behind, and the read covers only what was on screen.
  const lastRead = useRef({ until: 0, held: false });
  const openedReadId = useRef<ConversationId | null>(null);
  const listedUntil = listed ? newestShownAt([listed]) : 0;
  useEffect(() => {
    if (!exists || previewOnly) return;
    if (!watched) {
      away.current = true;
      return;
    }
    const returned = away.current;
    const shown = [...messages, ...newestMessages];
    const shownUntil = newestShownAt(shown);
    if (shownUntil > 0) away.current = false;
    const behind = copyIsBehind(convex);
    const read = () => {
      away.current = false;
      lastRead.current = { until: behind ? shownUntil : Math.max(shownUntil, listedUntil), held: behind };
      readChat(conversationId, shownUntil).catch(() => undefined);
    };
    if (openedReadId.current !== conversationId) {
      // Nothing is on screen yet, and what comes first may be a copy that is behind, or without a connection nothing at all;
      // the messages run this again.
      if (shownUntil === 0 && (behind || copyIsLoading() || !isConnected(convex))) return;
      openedReadId.current = conversationId;
      read();
    }
    // Opened before anything was on screen: that read covered what comes first, unless nobody was looking when it came.
    if (lastRead.current.until === 0 && !returned) lastRead.current.until = shownUntil;
    const arrived = observer.current.observe(conversationId, shown, true, lastRead.current.until);
    // The observer lets a first page pass, because opening reads it. A held read covered less than that, and a page that
    // loaded while nobody was looking may hold more.
    const { until, held } = lastRead.current;
    if (arrived || ((held || returned) && shown.some((message) => isInbound(message) && message.dateCreated > until))) read();
  }, [conversationId, convex, exists, listedUntil, messages, newestMessages, previewOnly, watched]);
}

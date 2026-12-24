import { useEffect, useEffectEvent, useRef } from "react";
import type { ConversationId, Message } from "@shared/types";
import { useWindowWatched } from "@/hooks/use-window-watched";
import { readChat } from "@/lib/chat-actions";
import { newestShownAt } from "@/lib/message-observers";

/** Reads an email thread once, when it has opened and somebody is looking. Emails that arrive later are left unread. */
export function useEmailRead({ conversationId, opened, messages, active }: {
  conversationId: ConversationId;
  opened: boolean;
  messages: readonly Pick<Message, "guid" | "dateCreated">[];
  /** The reader's workspace is in front. */
  active: boolean;
}): void {
  const watched = useWindowWatched() && active;
  const readId = useRef<ConversationId | null>(null);
  const read = useEffectEvent(() => { readChat(conversationId, newestShownAt(messages)).catch(() => undefined); });
  useEffect(() => {
    if (!opened || !watched || readId.current === conversationId) return;
    readId.current = conversationId;
    read();
  }, [conversationId, opened, watched]);
}

import { useCallback, useMemo, useState } from "react";
import type { ConversationId } from "@shared/types";
import type { FollowedQuestion } from "@/device-copy/from-server";
import type { ConvexMessage } from "@/lib/convex-adapters";
import { useAnswer } from "@/lib/copy-start";

interface CopyPage {
  /** Newest first. */
  rows: ConvexMessage[];
  /** These are all the conversation holds. */
  done: boolean;
}

interface CopyPages {
  loadingMore: boolean;
  /** What to show: the answer, or the page before it while a longer one is read. */
  page: CopyPage | null;
  showMore: (rows: number) => void;
}

/**
 * The newest messages of a conversation a page at a time. A longer page is a new question, and
 * until it is answered the shorter one stays, or paging back offline would empty the thread for a moment. `keepOldest`
 * is for a reader that shows every message it has loaded, where one that goes would be seen to go.
 */
export function useCopyPage(conversationId: ConversationId | null, pageSize: number, keepOldest = false): CopyPages {
  const [asked, setAsked] = useState({ conversationId, count: pageSize });
  const count = asked.conversationId === conversationId ? asked.count : pageSize;
  const question = useMemo<FollowedQuestion | null>(
    () => (conversationId ? { ask: "messages", conversationId, count } : null),
    [conversationId, count],
  );
  const reply = useAnswer(question);
  const answer = question && reply?.complete ? (reply.value as CopyPage) : null;
  const [held, setHeld] = useState<{ conversationId: ConversationId; page: CopyPage } | null>(null);
  const before = held?.conversationId === conversationId ? held.page : null;
  // An incomplete reply means the copy can't answer, for example because it was erased. Nothing is held then.
  let page = answer ?? (question && reply === null ? before : null);
  // A new message pushes the oldest one off a page of a fixed length. The server's page grows in place instead, so what
  // was shown stays, and the reader asks for a page long enough to hold it.
  const last = answer?.rows.at(-1);
  if (keepOldest && answer && before && last && !answer.done && !reply?.loading) {
    const held = new Set(answer.rows.map((row) => row._id));
    const pushedOff = before.rows.filter((row) => !held.has(row._id) && row.dateCreated <= last.dateCreated);
    if (pushedOff.length > 0) {
      page = { rows: [...answer.rows, ...pushedOff], done: before.done };
      setAsked({ conversationId, count: count + pushedOff.length });
    }
  }
  if (page !== before) setHeld(page && conversationId ? { conversationId, page } : null);
  const showMore = useCallback((rows: number) => setAsked({ conversationId, count: count + rows }), [conversationId, count]);
  return { loadingMore: reply?.loading === true || (answer === null && page !== null), page, showMore };
}

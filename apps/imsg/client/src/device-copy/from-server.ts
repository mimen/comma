/**
 * The server's own answers, for a device that has no whole copy yet or can't keep one. It asks the queries agents and
 * hub also read, in the shapes the copy answers (port.ts), so nothing above runtime.ts knows which of the two spoke.
 * Nothing here is stored. It is the only place in the client that may read these queries.
 */
import { makeFunctionReference, type FunctionReference } from "convex/server";

import { hasEveryWord } from "../lib/conversation-search";

import type { Answer, Question } from "./port";

export type SearchQuestion = Extract<Question, { ask: "search" }> & { allWords?: boolean };
export type FollowedQuestion = Exclude<Question, SearchQuestion>;

export interface ServerAnswers {
  /** Lists answer after their first page and again after each further one, `complete` once all are there. */
  follow(question: FollowedQuestion, onAnswer: (answer: Answer) => void, onError: (error: Error) => void): () => void;
  /** At most the server's 50 best matches, newest first, so never `complete`. */
  search(question: SearchQuestion): Promise<Answer>;
}

/** What this needs of Convex's client. */
export interface ReadingClient {
  query(reference: FunctionReference<"query">, args: Record<string, unknown>): Promise<unknown>;
  watchQuery(reference: FunctionReference<"query">, args: Record<string, unknown>): {
    localQueryResult(): unknown;
    onUpdate(callback: () => void): () => void;
  };
}

/** What a decision about an arrival needs to know of it. */
interface Arrived { isFromMe: boolean; isGroupEvent: boolean; retracted: boolean }

/**
 * What the server holds in a conversation after a moment, live. A read asks this before it is sent (lib/held-reads.ts):
 * the copy can't say what it is missing.
 */
export function arrivedAfter(client: Pick<ReadingClient, "watchQuery">, conversationId: string, after: number) {
  const watch = client.watchQuery(reference("comma/history:messageWindow"), { conversationId, after });
  return { onUpdate: watch.onUpdate, localQueryResult: () => watch.localQueryResult() as readonly Arrived[] | undefined };
}

interface Page {
  page: unknown[];
  isDone: boolean;
  continueCursor: string;
  splitCursor?: string;
  pageStatus?: "SplitRecommended" | "SplitRequired" | null;
}

interface WatchedPage {
  cursor: string | null;
  count: number;
  endCursor?: string;
  isTail?: boolean;
  result(): Page | undefined;
  stop(): void;
  split?: readonly [WatchedPage, WatchedPage];
}

/** Convex refuses an answer over 8 MiB, and one email can hold 300 KB of HTML. */
const PAGE_BYTES = 3 * 1024 * 1024;
/** Fills the tallest list on first paint; a smaller first page grows the list visibly as it loads. */
const FIRST_CONVERSATIONS = 25;
const PAGE_ROWS = 50;
/** The server matches from two letters on. */
const MIN_SEARCH = 2;

const reference = (name: string) => makeFunctionReference<"query">(name);
const asError = (error: unknown) => error instanceof Error ? error : new Error(String(error));
const isInvalidCursor = (error: unknown) => asError(error).message.includes("InvalidCursor")
  || (error as { data?: { paginationError?: unknown } } | null)?.data?.paginationError === "InvalidCursor";

let restarts = 0;

export function serverAnswers(client: ReadingClient): ServerAnswers {
  function live(name: string, args: Record<string, unknown>, onValue: (value: unknown) => void, onError: (error: Error) => void): () => void {
    const watch = client.watchQuery(reference(name), args);
    const tell = () => {
      let value: unknown;
      try {
        value = watch.localQueryResult();
      } catch (error) {
        return onError(asError(error));
      }
      if (value !== undefined) onValue(value);
    };
    const stop = watch.onUpdate(tell);
    tell();
    return stop;
  }

  /**
   * The first `want` rows of a paginated query. Every page stays live and the next one starts where it ends, so a row
   * that moves up a page is never missing or shown twice.
   * Split a growing page in place once Convex has answered both halves. A required split leaves the previous result
   * visible until then, since Convex did not finish reading that page.
   */
  function pages(name: string, args: Record<string, unknown>, first: number, want: number,
    onRows: (rows: unknown[], done: boolean, loading: boolean, available: boolean) => void, onError: (error: Error) => void): () => void {
    const open: WatchedPage[] = [];
    let stopped = false;
    let restarted = false;
    let id: number | undefined;
    const watchPage = (cursor: string | null, count: number, endCursor?: string, isTail?: boolean): WatchedPage => {
      const watch = client.watchQuery(reference(name), {
        ...args, paginationOpts: {
          numItems: count, cursor, maximumBytesRead: PAGE_BYTES,
          ...(endCursor === undefined ? {} : { endCursor }), ...(id === undefined ? {} : { id }),
        },
      });
      return { cursor, count, endCursor, isTail, result: () => watch.localQueryResult() as Page | undefined, stop: watch.onUpdate(() => read()) };
    };
    const stopPage = (page: WatchedPage) => {
      page.stop();
      page.split?.forEach(stopPage);
    };
    const dropFrom = (at: number) => { open.splice(at).forEach(stopPage); };
    function read(): void {
      if (stopped || !open.length) return;
      const rows: unknown[] = [];
      let done = false;
      let loading = false;
      let available = false;
      try {
        for (let at = 0; ; at++) {
          const watched = open[at]!;
          const page = watched.result();
          if (watched.split?.every((half) => half.result() !== undefined)) {
            watched.stop();
            open.splice(at, 1, ...watched.split);
            at--;
            continue;
          }
          if (!page) {
            loading = true;
            break;
          }
          const { splitCursor, pageStatus } = page;
          const continueCursor = watched.endCursor ?? page.continueCursor;
          if (!watched.split && splitCursor && splitCursor !== watched.cursor && splitCursor !== continueCursor &&
            (pageStatus === "SplitRequired" || pageStatus === "SplitRecommended" || page.page.length > watched.count * 2)) {
            const left = watchPage(watched.cursor, watched.count, splitCursor, false);
            try {
              watched.split = [left, watchPage(splitCursor, watched.count, continueCursor, watched.isTail ?? page.isDone)];
            } catch (error) {
              left.stop();
              throw error;
            }
            if (watched.split.every((half) => half.result() !== undefined)) {
              at--;
              continue;
            }
          }
          if (pageStatus === "SplitRequired") {
            loading = true;
            break;
          }
          available = true;
          rows.push(...page.page);
          // A split can leave a pinned page before older pages even after this request has enough rows.
          const next = open[at + 1];
          done = watched.isTail ?? page.isDone;
          if (done || (rows.length >= want && !next)) {
            dropFrom(at + 1);
            break;
          }
          if (next?.cursor === continueCursor) continue;
          dropFrom(at + 1);
          if (rows.length >= want) break;
          if (continueCursor === watched.cursor) throw new Error("InvalidCursor: no progress");
          open.push(watchPage(continueCursor, PAGE_ROWS));
        }
      } catch (error) {
        // Convex can invalidate old cursors after a push. One restart uses a fresh query id.
        if (restarted || !isInvalidCursor(error)) return onError(asError(error));
        restarted = true;
        id = ++restarts;
        dropFrom(0);
        open.push(watchPage(null, first));
        return;
      }
      if (!loading) restarted = false;
      onRows(rows, done, loading, available);
    }
    open.push(watchPage(null, first));
    read();
    return () => {
      stopped = true;
      dropFrom(0);
    };
  }

  const list = (name: string, first: number, count: number, onAnswer: (answer: Answer) => void, onError: (error: Error) => void) =>
    pages(name, {}, first, count, (rows, done, loading) => {
      if (rows.length > 0 || !loading) onAnswer({ value: rows, complete: !loading, ...(!done && count !== Infinity ? { more: true } : {}) });
    }, onError);

  return {
    follow(question, onAnswer, onError) {
      const whole = (value: unknown) => onAnswer({ value, complete: true });
      switch (question.ask) {
        case "conversations": return list("comma/queries:listConversations", FIRST_CONVERSATIONS, Infinity, onAnswer, onError);
        case "emailThreads": return list("comma/queries:listEmailThreads", PAGE_ROWS, question.count ?? Infinity, onAnswer, onError);
        case "conversation": return live("comma/queries:getConversation", { conversationId: question.conversationId }, whole, onError);
        case "messages":
          return pages("comma/queries:listMessages", { conversationId: question.conversationId }, Math.min(question.count, PAGE_ROWS), question.count,
            (rows, done, loading, available) => {
              if (available) onAnswer({ value: { rows, done }, complete: true, ...(loading ? { loading } : {}) });
            }, onError);
        case "window": {
          const { ask: _ask, ...args } = question;
          return live("comma/history:messageWindow", args, whole, onError);
        }
      }
    },
    async search({ ask: _ask, count, allWords, ...args }) {
      const found = args.query.trim().length < MIN_SEARCH ? []
        : await client.query(reference("comma/queries:searchMessages"), args) as { text: string; dateCreated: number; _creationTime: number; conversationId: string }[];
      // Only the conversation filter historically required all words from the server’s ranked sample.
      const rows = (allWords ? found.filter((row) => hasEveryWord(row.text, args.query)) : found).sort((a, b) => b.dateCreated - a.dateCreated || b._creationTime - a._creationTime);
      return { value: { rows: rows.slice(0, count), total: rows.length, conversationIds: [...new Set(rows.map((row) => row.conversationId))] }, complete: false };
    },
  };
}

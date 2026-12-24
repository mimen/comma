import { useCallback, useMemo, useReducer, useRef } from "react";
import type { ConversationId } from "@shared/types";

import { api, type SearchHit } from "@/lib/api";
import { onSearchOutdated } from "@/device-copy/search-client";
import { getCopyLink, isCopyReady } from "@/lib/copy-start";
import {
  conversationSearchReducer,
  hasEveryWord,
  INITIAL_CONVERSATION_SEARCH,
  mailMatches,
  normalizeSearchQuery,
  usableDeepMatches,
  type DeepSearchState,
} from "@/lib/conversation-search";
import { startWait } from "@/lib/timings";
import {
  isDefaultStateLens,
  isDefaultTypeLens,
  resetInboxFilters,
  type InboxFilters,
} from "@/lib/inbox-model";

export interface ConversationSearchController {
  readonly query: string;
  readonly normalizedQuery: string;
  /** Search is a MODE: nonblank query supersedes the lens badges. */
  readonly active: boolean;
  readonly deepSearch: DeepSearchState;
  /** Deep-match GUIDs valid for the CURRENT query (empty otherwise). */
  readonly deepMatches: ReadonlySet<ConversationId>;
  /** Email threads matching the query, which Mail lists and this list does not. */
  readonly mailMatches: number;
  /** Changes exactly when the rendered view changes (lens or query) — the
   * pane watches this to start each new view from the top. */
  readonly viewKey: string;

  setQuery(value: string): void;
  /** Clears search if active; returns whether anything was cleared (the
   * Esc-ladder uses this to decide whether Esc is consumed). */
  clear(): boolean;
  /** Badge tap: picking a lens exits search — the two never compose. */
  applyFilters(filters: InboxFilters): void;
  /** Cancels any pending debounced deep search (called on search input unmount). */
  cancelDeepSearch(): void;
}

/**
 * Messages-search policy: query state, lens wipe-on-type, and the debounced
 * deep message-body search — the side-effectful wrapper around the pure
 * reducer in lib/conversation-search.ts. This hook never scrolls; the pane
 * observes `viewKey` and drives the viewport itself.
 */
export function useConversationSearch(args: {
  readonly filters: InboxFilters;
  readonly onFiltersChange: (filters: InboxFilters) => void;
}): ConversationSearchController {
  const { filters, onFiltersChange } = args;
  const { state: filterState, type: filterType } = filters;
  const [state, dispatch] = useReducer(conversationSearchReducer, INITIAL_CONVERSATION_SEARCH);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduledQueryRef = useRef("");
  const seqRef = useRef(0);
  const stopWatchingRef = useRef<(() => void) | null>(null);

  const cancelDeepSearch = useCallback(() => {
    seqRef.current += 1;
    stopWatchingRef.current?.();
    stopWatchingRef.current = null;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  // Deep search: match conversations by message body, merged into the live
  // filter so typing surfaces chats even when the term is buried in history.
  const scheduleDeepSearch = useCallback((nextNormalized: string) => {
    if (nextNormalized === scheduledQueryRef.current) return;
    scheduledQueryRef.current = nextNormalized;
    cancelDeepSearch();
    const q = nextNormalized;
    /** `again`: the same words once more. What the list shows for them stays until the new answer is here. */
    const runServer = (landed: () => void, seq: number, again: boolean) => {
      if (q.length < 2) {
        dispatch({ type: "deep-ready", query: q, conversations: new Set(), mail: 0 });
        landed();
        return;
      }
      if (!again) dispatch({ type: "deep-pending", query: q });
      // Email lists in Mail, not here: searched apart, so a busy mailbox never crowds out the list's own hits.
      const matching = (messages: readonly SearchHit[]) => new Set(messages.filter((m) => hasEveryWord(m.text, q)).map((m) => m.conversationId));
      Promise.all([api.search(q, { exceptPlatform: "gmail" }), api.search(q, { platform: "gmail" }).catch(() => [])])
        .then(([messages, mail]) => {
          if (seq !== seqRef.current) return;
          dispatch({ type: "deep-ready", query: q, conversations: matching(messages), mail: matching(mail).size });
          landed();
        })
        .catch(() => { if (seq === seqRef.current && !again) dispatch({ type: "deep-failed", query: q }); });
    };
    const ask = (landed: () => void, again: boolean) => {
      const seq = ++seqRef.current;
      const link = isCopyReady() ? getCopyLink() : null;
      if (!link) return runServer(landed, seq, again);
      if (!again) dispatch({ type: "deep-pending", query: q });
      Promise.all([
        link.ask({ ask: "search", query: q, count: 1, exceptPlatform: "gmail" }),
        link.ask({ ask: "search", query: q, count: 1, platform: "gmail" }).catch(() => null),
      ])
        .then(([nonMail, mail]) => {
          if (seq !== seqRef.current) return;
          if (!nonMail.complete) {
            runServer(landed, seq, again);
            return;
          }
          const ids = (nonMail.value as { conversationIds: ConversationId[] }).conversationIds;
          const mailCount = mail?.complete ? (mail.value as { conversationIds: string[] }).conversationIds.length : 0;
          dispatch({ type: "deep-ready", query: q, conversations: new Set(ids), mail: mailCount });
          landed();
        })
        .catch(() => { if (seq === seqRef.current) runServer(landed, seq, again); });
    };
    if (isCopyReady()) {
      if (q.length < 1) return;
      stopWatchingRef.current = onSearchOutdated(() => ask(() => undefined, true));
      return ask(startWait("search"), false);
    }
    if (q.length < 2) return;
    const landed = startWait("search");
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      ask(landed, false);
    }, 250);
  }, [cancelDeepSearch]);

  const normalizedQuery = normalizeSearchQuery(state.query);
  const deepMatches = usableDeepMatches(state);

  return useMemo<ConversationSearchController>(() => {
    const active = normalizedQuery.length > 0;
    return {
      query: state.query,
      normalizedQuery,
      active,
      deepSearch: state.deepSearch,
      deepMatches,
      mailMatches: mailMatches(state),
      viewKey: `${filterState}|${filterType}|${normalizedQuery}`,
      cancelDeepSearch,
      setQuery(value) {
        const nextNormalized = normalizeSearchQuery(value);
        dispatch({ type: "set-query", value });
        scheduleDeepSearch(nextNormalized);
        // Searching wipes the lenses — results span everything, and the
        // pills visibly reset to the default to say so. Firing at most once:
        // after the wipe the filters ARE the default, so later keystrokes
        // no-op. The guard must test "is default", not "is all". Once Known
        // became the default, a literal "all" here fired on every keystroke
        // and stranded the user on Everyone when they cleared the query.
        const atDefault = isDefaultStateLens(filterState) && isDefaultTypeLens(filterType);
        if (nextNormalized.length > 0 && !atDefault) {
          onFiltersChange(resetInboxFilters());
        }
      },
      clear() {
        if (!active) return false;
        scheduledQueryRef.current = "";
        cancelDeepSearch();
        dispatch({ type: "clear" });
        return true;
      },
      applyFilters(next) {
        scheduledQueryRef.current = "";
        cancelDeepSearch();
        dispatch({ type: "clear" });
        onFiltersChange(next);
      },
    };
  }, [state, normalizedQuery, deepMatches, filterState, filterType, onFiltersChange, scheduleDeepSearch, cancelDeepSearch]);
}

import type { ConversationId } from "@shared/types";
import { fold, searchWords } from "./search-words";

/**
 * Pure state machine for Messages (inbox) search — the policy half of the
 * search feature, extracted so "what clears search" and "which deep results
 * count" are unit-testable without React. The side-effectful debounce/API
 * wiring lives in components/conversations/use-conversation-search.ts.
 *
 * Contacts search is deliberately NOT this: it has no lenses, no deep message
 * search, and its own Airtable lookup (see the architecture review).
 */

/** Async message-body search, tagged with the query that produced it so a
 * result set can never be attributed to a newer query. */
export type DeepSearchState =
  | { readonly kind: "idle" }
  /** `asksServer`: the copy can't answer this one, so without a connection nobody does. */
  | { readonly kind: "pending"; readonly query: string; readonly asksServer: boolean }
  | { readonly kind: "ready"; readonly query: string; readonly conversations: ReadonlySet<ConversationId>; readonly mail?: number }
  | { readonly kind: "failed"; readonly query: string };

export interface ConversationSearchState {
  readonly query: string;
  readonly deepSearch: DeepSearchState;
}

export type ConversationSearchAction =
  | { readonly type: "set-query"; readonly value: string }
  | { readonly type: "clear" }
  /** `again`: the same words once more. An answer already shown stays until the new one is here. */
  | { readonly type: "deep-pending"; readonly query: string; readonly asksServer: boolean; readonly again?: boolean }
  | { readonly type: "deep-ready"; readonly query: string; readonly conversations: ReadonlySet<ConversationId>; readonly mail?: number }
  | { readonly type: "deep-failed"; readonly query: string; readonly again?: boolean };

export const INITIAL_CONVERSATION_SEARCH: ConversationSearchState = {
  query: "",
  deepSearch: { kind: "idle" },
};

/** The comparable form of a query — what deep results are tagged with. */
export function normalizeSearchQuery(query: string): string {
  return query.trim();
}

/**
 * The full-text index matches a message on ANY word of the query, so "nick chase" found every
 * message saying "Nick" or "chase". A deep match must contain every word.
 */
export function hasEveryWord(text: string, query: string): boolean {
  const haystack = fold(text);
  return searchWords(query).every((word) => haystack.includes(word));
}

export function conversationSearchReducer(
  state: ConversationSearchState,
  action: ConversationSearchAction,
): ConversationSearchState {
  switch (action.type) {
    case "set-query": {
      const next = normalizeSearchQuery(action.value);
      const prev = normalizeSearchQuery(state.query);
      return {
        query: action.value,
        // Stale results must never survive a query change: matches for
        // "pizza" must not contribute under "zebra" while its request flies.
        deepSearch: next === prev ? state.deepSearch : { kind: "idle" },
      };
    }
    case "clear":
      return INITIAL_CONVERSATION_SEARCH;
    case "deep-pending":
      if (action.again && state.deepSearch.kind === "ready") return state;
      return action.query === normalizeSearchQuery(state.query)
        ? { ...state, deepSearch: { kind: "pending", query: action.query, asksServer: action.asksServer } }
        : state;
    case "deep-ready":
      // A late response for an old query is dropped, not applied.
      return action.query === normalizeSearchQuery(state.query)
        ? { ...state, deepSearch: { kind: "ready", query: action.query, conversations: action.conversations, mail: action.mail ?? 0 } }
        : state;
    case "deep-failed":
      if (action.again && state.deepSearch.kind === "ready") return state;
      return action.query === normalizeSearchQuery(state.query)
        ? { ...state, deepSearch: { kind: "failed", query: action.query } }
        : state;
  }
}

/** Where "No results" would sound as if the message didn't exist, and nobody has looked. */
export const CANT_SEARCH = "Can't search right now";

/** What a list says when nothing in it matches. Null while messages are still being searched. */
export function emptySearchText(deepSearch: DeepSearchState, offline: boolean, nothing = "No conversations"): string | null {
  if (deepSearch.kind === "failed") return CANT_SEARCH;
  if (deepSearch.kind === "pending") return deepSearch.asksServer && offline ? CANT_SEARCH : null;
  return nothing;
}

const NO_MATCHES: ReadonlySet<ConversationId> = new Set();

/** How many email threads match the CURRENT query: Mail has them, the Messages list does not. */
export function mailMatches(state: ConversationSearchState): number {
  return state.deepSearch.kind === "ready" && state.deepSearch.query === normalizeSearchQuery(state.query) ? state.deepSearch.mail ?? 0 : 0;
}

/** Deep-match conversations that are valid for the CURRENT query — empty otherwise. */
export function usableDeepMatches(state: ConversationSearchState): ReadonlySet<ConversationId> {
  return state.deepSearch.kind === "ready" &&
    state.deepSearch.query === normalizeSearchQuery(state.query)
    ? state.deepSearch.conversations
    : NO_MATCHES;
}

import { describe, expect, test } from "bun:test";

import {
  CANT_SEARCH,
  conversationSearchReducer,
  type ConversationSearchState,
  emptySearchText,
  hasEveryWord,
  INITIAL_CONVERSATION_SEARCH,
  usableDeepMatches,
} from "./conversation-search";
import type { ConversationId } from "@shared/types";

const ids = (...values: string[]) => new Set(values as ConversationId[]);

const ready = (query: string, conversations: string[]): ConversationSearchState => ({
  query,
  deepSearch: { kind: "ready", query, conversations: ids(...conversations) },
});

describe("conversationSearchReducer", () => {
  test("changing the normalized query clears deep matches immediately", () => {
    const next = conversationSearchReducer(ready("pizza", ["a"]), {
      type: "set-query",
      value: "zebra",
    });

    expect(next.query).toBe("zebra");
    expect(next.deepSearch).toEqual({ kind: "idle" });
    expect(usableDeepMatches(next).size).toBe(0);
  });

  test("whitespace-only edits keep the current deep matches", () => {
    const next = conversationSearchReducer(ready("pizza", ["a"]), {
      type: "set-query",
      value: "pizza ",
    });

    expect(usableDeepMatches(next)).toEqual(ids("a"));
  });

  test("a late response for an old query is dropped", () => {
    const typing = conversationSearchReducer(INITIAL_CONVERSATION_SEARCH, {
      type: "set-query",
      value: "zebra",
    });
    const stale = conversationSearchReducer(typing, {
      type: "deep-ready",
      query: "pizza",
      conversations: ids("a"),
    });

    expect(stale.deepSearch).toEqual({ kind: "idle" });
    expect(usableDeepMatches(stale).size).toBe(0);
  });

  test("a response for the current query becomes usable", () => {
    const typing = conversationSearchReducer(INITIAL_CONVERSATION_SEARCH, {
      type: "set-query",
      value: " zebra ",
    });
    const landed = conversationSearchReducer(typing, {
      type: "deep-ready",
      query: "zebra",
      conversations: ids("z1", "z2"),
    });

    expect(usableDeepMatches(landed)).toEqual(ids("z1", "z2"));
  });

  test("clear resets everything", () => {
    const next = conversationSearchReducer(ready("pizza", ["a"]), { type: "clear" });

    expect(next).toEqual(INITIAL_CONVERSATION_SEARCH);
  });

  test("pending and failed states are never usable", () => {
    const pending = conversationSearchReducer(
      conversationSearchReducer(INITIAL_CONVERSATION_SEARCH, { type: "set-query", value: "q1" }),
      { type: "deep-pending", query: "q1", asksServer: false },
    );
    const failed = conversationSearchReducer(pending, { type: "deep-failed", query: "q1" });

    expect(usableDeepMatches(pending).size).toBe(0);
    expect(usableDeepMatches(failed).size).toBe(0);
    expect(failed.deepSearch).toEqual({ kind: "failed", query: "q1" });
  });
});

describe("hasEveryWord", () => {
  test("a message body matches only when it holds every word of the query, in any order", () => {
    expect(hasEveryWord("Is Nick coming?", "nick chase")).toBe(false);
    expect(hasEveryWord("Chase said no", "nick chase")).toBe(false);
    expect(hasEveryWord("chase and Nick are in", "nick chase")).toBe(true);
    expect(hasEveryWord("Nick Chase is here", "  Nick   Chase ")).toBe(true);
  });
});

describe("emptySearchText", () => {
  const query = "lantern";
  test("says nothing while it is still looking, and that there is nothing only after", () => {
    for (const offline of [false, true]) expect(emptySearchText({ kind: "pending", query, asksServer: false }, offline)).toBeNull();
    expect(emptySearchText({ kind: "pending", query, asksServer: true }, false)).toBeNull();
    expect(emptySearchText({ kind: "ready", query, conversations: new Set() }, true)).toBe("No conversations");
  });

  test("says that it can't search when nobody can look", () => {
    expect(emptySearchText({ kind: "pending", query, asksServer: true }, true)).toBe(CANT_SEARCH);
    expect(emptySearchText({ kind: "failed", query }, false)).toBe(CANT_SEARCH);
    expect(emptySearchText({ kind: "failed", query }, false, "No matches.")).toBe(CANT_SEARCH);
    expect(emptySearchText({ kind: "pending", query, asksServer: false }, true, "No matches.")).toBeNull();
    expect(emptySearchText({ kind: "ready", query, conversations: new Set() }, true, "No matches.")).toBe("No matches.");
  });
});

test("a search asked again keeps the answer it has, and one without an answer still says how it ends", () => {
  const again = true;
  const answered = ready("lantern", ["c-1"]);
  expect(conversationSearchReducer(answered, { type: "deep-pending", query: "lantern", asksServer: true, again })).toBe(answered);
  expect(conversationSearchReducer(answered, { type: "deep-failed", query: "lantern", again })).toBe(answered);
  const looking: ConversationSearchState = { query: "lantern", deepSearch: { kind: "pending", query: "lantern", asksServer: false } };
  const asking = conversationSearchReducer(looking, { type: "deep-pending", query: "lantern", asksServer: true, again });
  expect(emptySearchText(asking.deepSearch, true)).toBe(CANT_SEARCH);
  expect(emptySearchText(conversationSearchReducer(asking, { type: "deep-failed", query: "lantern", again }).deepSearch, false)).toBe(CANT_SEARCH);
});

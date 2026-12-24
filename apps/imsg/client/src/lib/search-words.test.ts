import { expect, test } from "bun:test";
import { SearchIndex } from "@/device-copy/search";
import { hasEveryWord } from "./conversation-search";
import { fold } from "./search-words";

const texts = ["I don’t think so", "I don't think so", "she said “lantern” twice", "see you tomorrow", "see you tomorrow, then", "call (555) 010-2233",
  "call 555-010-2233", "Café at noon", "party 🎉 tonight", "a well‑known place", "a well-known place", "the price is $1,200", "rock & roll", "rock and roll", "really?!", "a donut to go"];

/** Written after comparing with a real Convex search, whose tokens drop punctuation: the copy missed most of these. */
test.each([
  ["don't", ["I don’t think so", "I don't think so"]],
  ["don’t", ["I don’t think so", "I don't think so"]],
  ['"lantern"', ["she said “lantern” twice"]],
  ["tomorrow?", ["see you tomorrow", "see you tomorrow, then"]],
  ["tomorrow,", ["see you tomorrow", "see you tomorrow, then"]],
  ["(555) 010-2233", ["call (555) 010-2233", "call 555-010-2233"]],
  ["well-known", ["a well‑known place", "a well-known place"]],
  ["rock & roll", ["rock & roll", "rock and roll"]],
  ["cafe", ["Café at noon"]],
  ["$1,200", ["the price is $1,200"]],
  ["party 🎉", ["party 🎉 tonight"]],
  ["&", ["rock & roll"]],
  ["?!", ["really?!"]],
])("%s finds the same messages in the copy and in the server's answer", (query, found) => {
  const index = new SearchIndex();
  texts.forEach((text, i) => index.load({ id: String(i), conversationId: "c", date: i, created: i, text: fold(text), fromMe: false, platform: "imessage" }));
  expect(index.search(query, {}, 50).ids.map(({ id }) => texts[Number(id)]!).sort()).toEqual([...found].sort());
  expect(texts.filter((text) => hasEveryWord(text, query)).sort()).toEqual([...found].sort());
});

test("typing on narrows the last answer, and marks typed alone never do", () => {
  const index = new SearchIndex();
  texts.forEach((text, i) => index.load({ id: String(i), conversationId: "c", date: i, created: i, text: fold(text), fromMe: false, platform: "imessage" }));
  for (const [query, total] of [["&", 1], ["& r", 3], ["& ro", 4], ["& roll", 2], ["roll", 2], ["?", 1], ["? tomorrow", 2]] as const) {
    const fresh = new SearchIndex();
    texts.forEach((text, i) => fresh.load({ id: String(i), conversationId: "c", date: i, created: i, text: fold(text), fromMe: false, platform: "imessage" }));
    expect(index.search(query, {}, 50).total, query).toBe(fresh.search(query, {}, 50).total);
    if (query !== "& r") expect(index.search(query, {}, 50).total, query).toBe(total);
  }
});

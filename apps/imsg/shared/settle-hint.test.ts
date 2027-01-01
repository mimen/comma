import { describe, expect, test } from "bun:test";

import { HINT_AGE_MS, hintOfText, settleHint } from "./settle-hint";
import type { ChatSummary } from "./types";

const NOW = Date.UTC(2026, 7, 20, 19, 30);
const PHONE = "+16195550100";

function chat(text: string, patch: Partial<ChatSummary> = {}, last: Partial<NonNullable<ChatSummary["lastMessage"]>> = {}): ChatSummary {
  return {
    conversationId: "c1" as ChatSummary["conversationId"],
    route: { platform: "imessage", accountId: null, imessage: { chatGuid: "iMessage;-;+16195550100" } },
    displayName: "Avery Brooks", kind: "dm", isGroup: false, known: true, isSpam: false,
    participants: [{ address: PHONE, name: "Avery Brooks" }],
    lastMessage: { guid: "m1", text, dateCreated: NOW - HINT_AGE_MS, isFromMe: false, senderName: "Avery Brooks", hasAttachments: false, ...last },
    unreadCount: 0,
    flags: { unresponded: true, waiting: false, unread: false, mutedUnresponded: false, pinned: false },
    ...patch,
  };
}

describe("closing replies", () => {
  test.each(["👍", "👍🏽", "🙏 🙏", "✅", "✔️", "🫡", "💯", "ok", "Ok.", "Okay!", "KK", "Got it", "sounds good", "Will do!!", "Perfect", "No worries", "no problem man",
    "Thanks bro", "thanks, man", "Thank you so much!", "thx", "Done", "noted", "All good"])("%s closes", (text) => {
    expect(hintOfText(text, PHONE)).toBe("closing");
  });

  test.each(["Ok?", "ok...", "Thanks for last night", "Thanks babe", "ok but call me", "Thanks ❤️", "👍❤️", "😂", "🎉", "Love you", "Miss you", "Merry Christmas", "Happy birthday bro", "Congrats!", "So proud of you",
    "Sorry", "Feel better", "Thanks https://example.com", "How was the trip", "Want to grab dinner", "I'll text stop by your place", "ok ok so here is the thing", "not ok", "", "   "])("%s does not", (text) => {
    expect(hintOfText(text, PHONE)).toBeNull();
  });
});

describe("automated texts", () => {
  test.each(["Doors open at 9. Reply STOP to opt out", "New drop is live https://example.com Txt STOP 2 quit", "50% off all week. STOP to unsubscribe", "Tickets on sale Friday. Reply \"STOP\" to end"])("%s needs nothing", (text) => {
    expect(hintOfText(text, PHONE)).toBe("automated");
  });

  test("a short code is automated without a footer", () => {
    expect(hintOfText("Your code is 123456", "22395")).toBe("automated");
  });

  test.each(["Verify your account", "Please confirm", "Possible fraud on your card", "Suspicious sign-in", "Your card was declined", "Your bill is past due", "Payment received", "Balance is low", "You were charged $12.50",
    "Appointment tomorrow at 3", "Your delivery is on the way", "Ready for pickup", "Ready to pick up", "Your pass is expiring", "Action required", "Please respond", "Call us at 555-0100", "Reply YES to keep your spot", "Merry sale", "Still there?"])(
    "%s may want something", (text) => {
      expect(hintOfText(`${text}. Reply STOP to opt out`, PHONE)).toBeNull();
      expect(hintOfText(text, "22395")).toBeNull();
    });
});

describe("settleHint", () => {
  test("a day-old closing reply is hinted, a younger one is not", () => {
    expect(settleHint(chat("Sounds good"), NOW)).toBe("closing");
    expect(settleHint(chat("Sounds good", {}, { dateCreated: NOW - HINT_AGE_MS + 1 }), NOW)).toBeNull();
  });

  const flags = chat("").flags;
  const blocked: [string, Partial<ChatSummary>, Partial<NonNullable<ChatSummary["lastMessage"]>>][] = [
    ["answered", { flags: { ...flags, unresponded: false } }, {}],
    ["a group", { kind: "group", isGroup: true }, {}],
    ["an email", { kind: "emailThread", isGroup: true }, {}],
    ["pinned", { flags: { ...flags, pinned: true } }, {}],
    ["a draft", { draft: { source: "user", text: "hey", attachmentCount: 0, updatedAt: 1 } }, {}],
    ["a reminder due", { later: { followUp: { at: 1, since: 1, due: true } } }, {}],
    ["a returned snooze", { later: { returned: { reason: "time", until: 1, at: 1 } } }, {}],
    ["an agent chat", { agent: {} as NonNullable<ChatSummary["agent"]> }, {}],
    ["a talk item", { talk: {} as NonNullable<ChatSummary["talk"]> }, {}],
    ["his own message", {}, { isFromMe: true }],
    ["an attachment", {}, { hasAttachments: true }],
  ];
  test.each(blocked)("no hint with %s", (_why, patch, last) => {
    expect(settleHint(chat("Sounds good", patch, last), NOW)).toBeNull();
  });

  test("hints off silence closing replies and leave automated texts hinted", () => {
    expect(settleHint(chat("Sounds good", { settleHintsOff: true }), NOW)).toBeNull();
    expect(settleHint(chat("Doors at 9. Reply STOP to opt out", { settleHintsOff: true }), NOW)).toBe("automated");
  });
});

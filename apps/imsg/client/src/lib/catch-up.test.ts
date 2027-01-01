import { describe, expect, test } from "bun:test";
import type { ChatSummary, ConversationId } from "@shared/types";
import { catchUpDone, catchUpItem, nextInCatchUp, pickCatchUp, type CatchUpDone } from "./catch-up";

const NOW = Date.UTC(2026, 7, 20, 19, 30);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const id = (name: string) => name as ConversationId;

/** Somebody the user knows who wrote last, `ago` before now, and has no answer yet. */
function chat(name: string, ago: number, over: Partial<ChatSummary> = {}): ChatSummary {
  return {
    conversationId: id(name),
    route: { platform: "imessage", accountId: null, service: "iMessage", chatGuid: `iMessage;-;${name}` },
    displayName: name,
    kind: "dm",
    isGroup: false,
    known: true,
    isSpam: false,
    participants: [{ address: "+16195550101", name }],
    lastMessage: { guid: `${name}-1`, text: "hi", dateCreated: NOW - ago, isFromMe: false, senderName: name, hasAttachments: false },
    unreadCount: 0,
    flags: { unresponded: true, waiting: false, unread: false, mutedUnresponded: false, pinned: false },
    ...over,
  } as ChatSummary;
}
const answered = { unresponded: false, waiting: false, unread: false, mutedUnresponded: false, pinned: false };
const talk = (due?: string) => ({ why: "Ask about the venue", count: 1, bots: ["steward"], ...(due ? { due } : {}) }) as ChatSummary["talk"];
const names = (chats: readonly ChatSummary[]) => pickCatchUp(chats, NOW).map((picked) => picked.displayName);

describe("pickCatchUp", () => {
  test("due reminders and returned snoozes first, then talk items due, then the newest people", () => {
    expect(names([
      chat("Newest", HOUR),
      chat("Older", 3 * HOUR),
      chat("Talk today", 9 * DAY, { flags: answered, talk: talk("2026-08-20") }),
      chat("Reminder", 2 * DAY, { later: { followUp: { at: NOW - HOUR, since: NOW - 2 * DAY, due: true } } }),
      chat("Back", DAY, { later: { returned: { reason: "time", until: NOW - HOUR, at: NOW - HOUR } } }),
    ])).toEqual(["Back", "Reminder", "Talk today", "Newest", "Older"]);
  });

  test("leaves out groups, strangers, junk, automated senders, the snoozed, the answered, and talk items not due yet", () => {
    expect(names([
      chat("Group", HOUR, { kind: "group", isGroup: true }),
      chat("Stranger", HOUR, { known: false }),
      chat("Junk", HOUR, { isSpam: true }),
      chat("Short code", HOUR, { participants: [{ address: "729725", name: null }] }),
      chat("Snoozed", HOUR, { later: { snoozedUntil: NOW + DAY } }),
      chat("Answered", HOUR, { flags: answered }),
      chat("Next week", HOUR, { flags: answered, talk: talk("2026-08-27") }),
      chat("No date", HOUR, { flags: answered, talk: talk() }),
      chat("Ana", HOUR),
    ])).toEqual(["Ana"]);
  });

  test("the last place goes to somebody who has waited over a week, when nobody picked has", () => {
    const recent = [1, 2, 3, 4, 5, 6].map((n) => chat(`R${n}`, n * HOUR));
    expect(names([...recent, chat("Ten days", 10 * DAY), chat("A month", 30 * DAY)])).toEqual(["R1", "R2", "R3", "R4", "Ten days"]);
    expect(names([...recent.slice(0, 2), chat("Ten days", 10 * DAY)])).toEqual(["R1", "R2", "Ten days"]);
    expect(names(recent)).toEqual(["R1", "R2", "R3", "R4", "R5"]);
  });

  test("somebody passed on lately goes behind everyone else, until they write again or a week goes by", () => {
    const passed = (name: string, ago: number, at: number) => chat(name, ago, { passedAt: NOW - at });
    expect(names([passed("Yesterday", 2 * DAY, DAY), passed("An hour ago", 2 * DAY, HOUR), chat("Ana", 3 * DAY)]))
      .toEqual(["Ana", "Yesterday", "An hour ago"]);
    expect(names([passed("Wrote again", HOUR, DAY), chat("Ana", 3 * DAY)])).toEqual(["Wrote again", "Ana"]);
    expect(names([passed("Long ago", 20 * DAY, 8 * DAY), chat("Ana", 30 * DAY)])).toEqual(["Long ago", "Ana"]);
    const recent = [1, 2, 3, 4, 5].map((n) => chat(`R${n}`, n * HOUR));
    expect(names([...recent, passed("Old and passed", 10 * DAY, DAY)])).toEqual(["R1", "R2", "R3", "R4", "R5"]);
  });
});

describe("a sitting", () => {
  const ana = chat("Ana", HOUR);
  const ben = chat("Ben", 2 * HOUR);
  const cal = chat("Cal", 3 * HOUR, { flags: answered, talk: talk("2026-08-20") });
  const items = [ana, ben, cal].map((row) => catchUpItem(row, NOW));
  const none: CatchUpDone = new Map();
  const after = (changed: ChatSummary | null, done = none) => {
    const rows = [ana, ben, cal].flatMap((row) => (row !== ana ? row : changed ?? []));
    return catchUpDone(items, done, rows, NOW + HOUR);
  };
  const sent = { ...ana.lastMessage!, guid: "mine", isFromMe: true, dateCreated: NOW };

  test.each([
    ["a reply", { ...ana, lastMessage: sent, flags: { ...answered, waiting: true } }],
    ["a settle", { ...ana, flags: answered }],
    ["a snooze", { ...ana, flags: answered, later: { snoozedUntil: NOW + DAY } }],
    ["a pass", { ...ana, passedAt: NOW }],
    ["an archived email leaving the list", null],
  ] as const)("%s handles it", (_what, changed) => {
    expect([...after(changed).keys()]).toEqual([ana.conversationId]);
  });

  test("closing the talk item handles the one that was there for it", () => {
    const { talk: _talk, ...rest } = cal;
    expect([...catchUpDone(items, none, [ana, ben, rest], NOW).keys()]).toEqual([cal.conversationId]);
  });

  test("a new message leaves it open, before and after it was handled; an undo opens it again", () => {
    const wrote = { ...ana.lastMessage!, guid: "ana-2", dateCreated: NOW + 1 };
    expect(after({ ...ana, lastMessage: wrote })).toBe(none);
    const replied = after({ ...ana, lastMessage: sent, flags: answered });
    expect(after({ ...ana, lastMessage: { ...wrote, guid: "ana-3" } }, replied)).toBe(replied);
    const settled = after({ ...ana, flags: answered });
    expect(after(ana, settled).size).toBe(0);
    expect(after(ana, after(null)).size).toBe(0);
  });

  test("it goes on to the next one left, then back to any skipped, then nowhere", () => {
    const done = (...chats: ChatSummary[]): CatchUpDone => new Map(chats.map((row) => [row.conversationId, undefined]));
    expect(nextInCatchUp(items, done(ana), ana.conversationId)).toBe(ben.conversationId);
    expect(nextInCatchUp(items, done(ben, cal), cal.conversationId)).toBe(ana.conversationId);
    expect(nextInCatchUp(items, done(ana, ben, cal), cal.conversationId)).toBeNull();
  });
});

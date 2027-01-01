import { describe, expect, test } from "bun:test";
import { todayCandidateState } from "./today";

const HOUR = 3_600_000;
const flags = (over: Partial<{ unresponded: boolean; waiting: boolean }>) => ({
  unresponded: false, waiting: false, unread: false, mutedUnresponded: false, pinned: false, ...over,
});

describe("todayCandidateState", () => {
  const now = Date.parse("2026-10-27T15:00:00Z");
  const base = { platform: "imessage" as const, known: true, isSpam: false, lastMessageAt: now - HOUR };

  test("To review counts at any age", () => {
    expect(todayCandidateState({ ...base, flags: flags({ unresponded: true }), lastMessageAt: now - 90 * 86_400_000 }, now)).toBe("needsYou");
  });

  test("Waiting counts only under thirty days", () => {
    const waiting = { ...base, flags: flags({ waiting: true }) };
    expect(todayCandidateState({ ...waiting, lastMessageAt: now - 30 * 86_400_000 + 1 }, now)).toBe("waiting");
    expect(todayCandidateState({ ...waiting, lastMessageAt: now - 30 * 86_400_000 }, now)).toBeNull();
  });

  test("spam and unknown senders never enter", () => {
    expect(todayCandidateState({ ...base, isSpam: true, flags: flags({ unresponded: true }) }, now)).toBeNull();
    expect(todayCandidateState({ ...base, known: false, flags: flags({ unresponded: true }) }, now)).toBeNull();
  });

  test("email enters only as the People lens: a known sender owed a reply, never bulk, never Waiting", () => {
    const mail = { ...base, platform: "gmail" as const };
    expect(todayCandidateState({ ...mail, flags: flags({ unresponded: true }) }, now)).toBe("needsYou");
    expect(todayCandidateState({ ...mail, bulk: true, flags: flags({ unresponded: true }) }, now)).toBeNull();
    expect(todayCandidateState({ ...mail, known: false, flags: flags({ unresponded: true }) }, now)).toBeNull();
    expect(todayCandidateState({ ...mail, flags: flags({ waiting: true }) }, now)).toBeNull();
  });

  test("every Slack conversation that needs Milad enters, never screened; one waiting on someone else does not", () => {
    const slack = { ...base, platform: "slack" as const, known: false };
    expect(todayCandidateState({ ...slack, flags: flags({ unresponded: true }) }, now)).toBe("needsYou");
    expect(todayCandidateState({ ...slack, flags: flags({ waiting: true }) }, now)).toBeNull();
    expect(todayCandidateState({ ...slack, flags: flags({}) }, now)).toBeNull();
  });

  test("a conversation held only by an agent chat is not a candidate", () => {
    expect(todayCandidateState({ ...base, flags: flags({}) }, now)).toBeNull();
  });
});

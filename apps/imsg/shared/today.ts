import { screeningOf } from "./platform-profile";
import type { ChatFlags, Platform } from "./types";

/** The Today queue's rules shared by Convex, the Mini and the client. See docs/today-queue.md. */

const DAY_MS = 86_400_000;

/**
 * A fresh build reads up to `needsYou` To review threads: the newest `recent` under `recentMaxAgeMs`, then the rest of
 * the backlog least recently read first, so the deep inbox rotates through. Plus the newest `waiting` Waiting threads.
 * An Update reads up to `update.fresh` threads with news, and `update.perOpenSlot` unread To review per open slot,
 * at least `update.newDay` on a new day and at most `update.deeper`.
 */
export const TODAY_LIMITS = {
  groups: 8, groupSize: 8, items: 50, messages: 30,
  needsYou: 150, recent: 100, recentMaxAgeMs: 30 * DAY_MS,
  waiting: 50, waitingMaxAgeMs: 30 * DAY_MS,
  update: { fresh: 100, perOpenSlot: 3, newDay: 30, deeper: 90 },
} as const;

/** The reduce's reserved group for threads that need no reply. The client gives it Settle all. */
export const TODAY_SETTLE_GROUP = "settle";

/**
 * Build-input rule: screened known, message-based. To review at any age; Waiting under 30 days, for iMessage only.
 * Slack and email join when they need Milad: a Slack thread he replied in last would otherwise take most of the
 * Waiting reads, and email joins only as the Mail workspace's People lens, a known sender owed a reply.
 */
export function todayCandidateState(
  c: { platform: Platform; flags: ChatFlags; known: boolean; isSpam: boolean; bulk?: boolean; lastMessageAt: number },
  now: number,
): "needsYou" | "waiting" | null {
  if (screeningOf(c) !== "known") return null;
  if (c.flags.unresponded) return "needsYou";
  if (c.platform !== "imessage") return null;
  return c.flags.waiting && now - c.lastMessageAt < TODAY_LIMITS.waitingMaxAgeMs ? "waiting" : null;
}

import { v } from "convex/values";

/**
 * comma_today_queue, one row per Pacific day, held the daily AI queue the inbox opened on until January 2027. It is kept
 * history: nothing writes it or reads it, and its rows stay.
 */
const source = v.union(v.literal("schedule"), v.literal("user"));
const mode = v.optional(v.union(v.literal("update"), v.literal("fresh")));

export const todayQueueFields = {
  day: v.string(),
  /** That day's local midnight, epoch ms. */
  dayStart: v.number(),
  run: v.union(
    v.object({ status: v.literal("requested"), attempt: v.number(), source, mode, requestedAt: v.number() }),
    v.object({ status: v.literal("building"), attempt: v.number(), source, mode, requestedAt: v.number(), startedAt: v.number(), claimId: v.string() }),
    v.object({ status: v.literal("done"), attempt: v.number(), source, mode, finishedAt: v.number() }),
    v.object({ status: v.literal("failed"), attempt: v.number(), source, mode, failedAt: v.number(), error: v.string() }),
  ),
  queue: v.optional(v.object({
    snapshotAt: v.number(),
    model: v.string(),
    brief: v.string(),
    groups: v.array(v.object({ id: v.string(), title: v.string(), context: v.string() })),
    items: v.array(v.object({
      conversationId: v.id("comma_conversations"),
      rank: v.number(),
      group: v.string(),
      reason: v.string(),
      anchor: v.optional(v.string()),
    })),
    openAtSnapshot: v.array(v.id("comma_conversations")),
    readCount: v.number(),
    candidateCount: v.optional(v.number()),
    session: v.optional(v.object({ id: v.string(), startedAt: v.number(), updates: v.number() })),
  })),
};

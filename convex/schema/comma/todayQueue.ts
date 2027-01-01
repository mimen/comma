import { v, type Infer } from "convex/values";

import { conversationCrmView, conversationKind, platform } from "./validators";

/** One row per America/Los_Angeles day in comma_today_queue. See apps/imsg/docs/today-queue.md. */
export const todayGroup = v.object({ id: v.string(), title: v.string(), context: v.string() });
export const todayItem = v.object({
  conversationId: v.id("comma_conversations"),
  /** 1..n, dense in display order at build time; gaps appear only live. */
  rank: v.number(),
  group: v.string(),
  reason: v.string(),
  /** The newest message guid the build read for this thread; absent on items built before it was stored. */
  anchor: v.optional(v.string()),
});
export const todayQueue = v.object({
  /** When the candidate read began; every "since the build" rule compares to this. */
  snapshotAt: v.number(),
  model: v.string(),
  brief: v.string(),
  groups: v.array(todayGroup),
  items: v.array(todayItem),
  /** Every known Needs you conversation at the snapshot, before any cap. */
  openAtSnapshot: v.array(v.id("comma_conversations")),
  /** Threads the model read. */
  readCount: v.number(),
  /** Every candidate at the snapshot, Needs you and Waiting; absent on queues built before it was stored. */
  candidateCount: v.optional(v.number()),
  /**
   * The model session this queue came from. startedAt is its fresh build's snapshot, possibly on an earlier day, and
   * updates counts the Updates since then. Absent on queues built before sessions.
   */
  session: v.optional(v.object({ id: v.string(), startedAt: v.number(), updates: v.number() })),
});
/** update continues the model session; fresh starts a new one. */
export const todayMode = v.union(v.literal("update"), v.literal("fresh"));
const todaySource = v.union(v.literal("schedule"), v.literal("user"));
/** Absent on runs stored before modes, which were all fresh. */
const mode = v.optional(todayMode);
export const todayRun = v.union(
  v.object({ status: v.literal("requested"), attempt: v.number(), source: todaySource, mode, requestedAt: v.number() }),
  v.object({ status: v.literal("building"), attempt: v.number(), source: todaySource, mode, requestedAt: v.number(), startedAt: v.number(), claimId: v.string() }),
  v.object({ status: v.literal("done"), attempt: v.number(), source: todaySource, mode, finishedAt: v.number() }),
  v.object({ status: v.literal("failed"), attempt: v.number(), source: todaySource, mode, failedAt: v.number(), error: v.string() }),
);
export const todayQueueFields = {
  day: v.string(),
  /** That day's local midnight, epoch ms; the progress window. */
  dayStart: v.number(),
  /** The latest attempt. */
  run: todayRun,
  /** The latest successful build for this day. */
  queue: v.optional(todayQueue),
};
export const todayView = v.object({
  day: v.string(),
  dayStart: v.number(),
  run: todayRun,
  queue: v.union(todayQueue, v.null()),
  /** The latest clear per conversation since dayStart. */
  cleared: v.array(v.object({ conversationId: v.id("comma_conversations"), at: v.number() })),
});
export const todayCandidate = v.object({
  conversationId: v.id("comma_conversations"),
  title: v.string(),
  isGroup: v.boolean(),
  kind: conversationKind,
  platform,
  state: v.union(v.literal("needsYou"), v.literal("waiting")),
  lastMessageAt: v.number(),
  unreadCount: v.number(),
  crm: v.optional(conversationCrmView),
});

export type TodayGroup = Infer<typeof todayGroup>;
export type TodayItem = Infer<typeof todayItem>;
export type TodayQueue = Infer<typeof todayQueue>;
export type TodayRun = Infer<typeof todayRun>;
export type TodayMode = Infer<typeof todayMode>;
export type TodayView = Infer<typeof todayView>;
export type TodayCandidate = Infer<typeof todayCandidate>;

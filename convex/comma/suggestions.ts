import { makeFunctionReference } from "convex/server";
import { v } from "convex/values";

import { query } from "../_generated/server";
import { assertAllowed } from "../_lib/authed";
import { commandSuggestions, suggestionDoc } from "../schema/comma/validators";

import { internalMutation } from "./changeLog";

const suggestionModel = commandSuggestions.fields.selectedModel;

const CLEAR_KEY = "suggestion_learning_cleared";
const CLEAR_BATCH = 500;
const clearAllRef = makeFunctionReference<"mutation", Record<string, never>, { deleted: number; done: boolean }>("comma/suggestions:clearAll");

/** One-shot cleanup to empty `comma_suggestions` before the schema drop removes the table. */
export const clearAll = internalMutation({
  args: {},
  returns: v.object({ deleted: v.number(), done: v.boolean() }),
  handler: async (ctx) => {
    const batch = await ctx.db.query("comma_suggestions").take(CLEAR_BATCH);
    for (const shelf of batch) await ctx.db.delete(shelf._id);
    if (batch.length === CLEAR_BATCH) {
      await ctx.scheduler.runAfter(0, clearAllRef, {});
      return { deleted: batch.length, done: false };
    }
    const cleared = await ctx.db.query("comma_sync_state")
      .withIndex("by_key", (q) => q.eq("key", CLEAR_KEY)).unique();
    if (cleared) await ctx.db.delete(cleared._id);
    return { deleted: batch.length, done: true };
  },
});

/** Retired: kept returning null for open clients until they reload; removed with the table drop. */
export const getSuggestions = query({
  args: { conversationId: v.optional(v.id("comma_conversations")), chatGuid: v.optional(v.string()), model: suggestionModel },
  returns: v.union(suggestionDoc, v.null()),
  handler: async (ctx) => {
    await assertAllowed(ctx);
    return null;
  },
});

/** Reports the agent runner's latest heartbeat. Suggestions are retired and always false for older clients. */
export const aiStatus = query({
  args: {},
  returns: v.object({ suggestions: v.boolean(), reactionSuggestions: v.boolean(), agentHeartbeatAt: v.union(v.number(), v.null()) }),
  handler: async (ctx) => {
    await assertAllowed(ctx);
    const runner = await ctx.db.query("comma_bridge_state").withIndex("by_key", (q) => q.eq("key", "agent")).unique();
    return {
      suggestions: false,
      reactionSuggestions: false,
      agentHeartbeatAt: runner && "updatedAt" in runner ? runner.updatedAt : null,
    };
  },
});

import { v } from "convex/values";

import { query } from "../_generated/server";
import { assertAllowed } from "../_lib/authed";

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

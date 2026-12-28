import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { beforeEach, expect, test } from "vitest";

import { internal } from "../_generated/api";
import { ALLOWED_EMAIL } from "../_lib/authed";
import schema from "../schema";
import type { suggestionDoc } from "../schema/comma/validators";
import { normalizeModules } from "../test-utils.vitest";

const modules = normalizeModules(import.meta.glob("../**/*.*s"), import.meta.url);
const clearAllRef = makeFunctionReference<"mutation", Record<string, never>, { deleted: number; done: boolean }>("comma/suggestions:clearAll");
const getRef = makeFunctionReference<"query", { chatGuid: string; model: "opus" | "terra" }, typeof suggestionDoc.type | null>("comma/suggestions:getSuggestions");
const statusRef = makeFunctionReference<"query", Record<string, never>, { suggestions: boolean; reactionSuggestions: boolean; agentHeartbeatAt: number | null }>("comma/suggestions:aiStatus");
const CHAT = "iMessage;-;+15550001111";

beforeEach(() => { process.env.COMMA_BRIDGE_SECRET = "test"; });

async function fixture() {
  const t = convexTest(schema, modules);
  const conversationId = await t.run(async (ctx) => {
    const conversationId = await ctx.db.insert("comma_conversations", {
      conversationKey: "dm:test", primaryChatGuid: CHAT, chatGuids: [CHAT], displayName: "Alex", isGroup: false,
      participants: [{ address: "+15550001111", name: "Alex" }], isSpam: false, hasGroupPhoto: false,
      lastMessage: { guid: "m1", text: "hey?", dateCreated: 1, isFromMe: false, senderName: "Alex", hasAttachments: false },
      lastMessageAt: 1, updatedAt: 1,
    });
    await ctx.db.insert("comma_chat_aliases", { chatGuid: CHAT, conversationId, service: "iMessage" });
    return conversationId;
  });
  return { t, authed: t.withIdentity({ email: ALLOWED_EMAIL }), conversationId };
}

test("aiStatus always reports suggestions disabled while preserving agentHeartbeatAt", async () => {
  const h = await fixture();
  expect(await h.authed.query(statusRef, {})).toEqual({ suggestions: false, reactionSuggestions: false, agentHeartbeatAt: null });
  await h.t.run(async (ctx) => {
    await ctx.db.insert("comma_bridge_state", { key: "ai", connected: true, lastSeenAt: 1, capabilities: { executor: "ai" as const, suggestions: true, whisperAvailable: false } });
    await ctx.db.insert("comma_bridge_state", { key: "agent", updatedAt: 42 });
  });
  expect(await h.authed.query(statusRef, {})).toEqual({ suggestions: false, reactionSuggestions: false, agentHeartbeatAt: 42 });
  expect(await h.authed.query(getRef, { chatGuid: CHAT, model: "opus" })).toBeNull();
  await expect(h.t.query(statusRef, {})).rejects.toThrow("Unauthorized");
  await expect(h.t.query(getRef, { chatGuid: CHAT, model: "opus" })).rejects.toThrow("Unauthorized");
});

test("clearAll empties legacy comma_suggestions rows and removes the retired sync marker", async () => {
  const h = await fixture();
  await h.t.run(async (ctx) => {
    await ctx.db.insert("comma_suggestions", {
      conversationId: h.conversationId,
      model: "opus",
      anchorGuid: "m1",
      createdAt: 2,
      payload: {
        suggestions: [],
        event: null,
        recipeVersion: 3,
        selectedModel: "opus",
        servedModel: "opus",
        fallback: false,
        noReply: false,
      },
    });
    await ctx.db.insert("comma_sync_state", { key: "suggestion_learning_cleared", cursor: "clear-1", lastEventAt: 10, updatedAt: 10 });
  });
  expect(await h.t.mutation(clearAllRef, {})).toEqual({ deleted: 1, done: true });
  expect(await h.t.run((ctx) => ctx.db.query("comma_suggestions").collect())).toEqual([]);
  expect(await h.t.run((ctx) => ctx.db.query("comma_sync_state").withIndex("by_key", (q) => q.eq("key", "suggestion_learning_cleared")).unique())).toBeNull();
});

test("inbound messages do not enqueue suggestion precomputes", async () => {
  const h = await fixture();
  await h.t.run((ctx) => ctx.db.insert("comma_bridge_state", { key: "ai", connected: true, lastSeenAt: Date.now(), capabilities: { executor: "ai", suggestions: false, whisperAvailable: false } }));
  await h.t.mutation(internal.comma.internal.upsertMessages, {
    messages: [{
      guid: "m2", conversationId: h.conversationId, chatGuid: CHAT, dateCreated: Date.now(), isFromMe: false, text: "hey?", service: "iMessage" as const,
      sender: { address: "+15550001111", name: null }, error: 0, edited: false, retracted: false, isTapback: false, reactions: [],
      isGroupEvent: false, mentions: [], attachmentGuids: [], sourceVersion: 1,
    }],
  });
  const rows = await h.t.run((ctx) => ctx.db.query("comma_outbox").collect());
  expect(rows.filter((row) => row.payload.kind === "suggestions")).toEqual([]);
});

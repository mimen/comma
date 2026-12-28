import type { OptimisticLocalStore, OptimisticUpdate } from "convex/browser";
import type { FunctionArgs, FunctionReference, FunctionReturnType } from "convex/server";
import type { ConversationId } from "@shared/types";
import { agentApi } from "./agent-api";
import { laterApi, todayApi, triageApi } from "./convex-api";
import { watchCommandVia } from "./convex-commands";
import { withCopyOverlay } from "./copy-overlays";
import { copyIsBehind } from "./copy-start";
import { dropHeldRead, holdRead, type HeldReadClient } from "./held-reads";
import { rowAfter } from "./row-after";

/**
 * Conversation actions update the displayed rows through the shared overlay. Today's clear log and the agent list use
 * Convex's optimistic updates. Each change stays visible until its own answer includes it or the server refuses it.
 */

type Mutation = FunctionReference<"mutation">;

export interface ConversationStateClient extends HeldReadClient {
  mutation<Ref extends Mutation>(ref: Ref, args: FunctionArgs<Ref>, options?: { optimisticUpdate?: OptimisticUpdate<FunctionArgs<Ref>> }): Promise<FunctionReturnType<Ref>>;
}

/** Today reads its done gaps and Settled today off the clear log. A null `at` takes the conversation's clear back. */
function patchCleared(store: OptimisticLocalStore, conversationId: ConversationId, at: number | null): void {
  for (const { args, value } of store.getAllQueries(todayApi.get)) {
    if (!value) continue;
    const cleared = value.cleared.filter((row) => row.conversationId !== conversationId);
    store.setQuery(todayApi.get, args, { ...value, cleared: at === null ? cleared : [...cleared, { conversationId, at }] });
  }
}

/** A settle closes the conversation's open agent chats, so its row stops being in To review for them. */
function dropAgentChats(store: OptimisticLocalStore, conversationId: ConversationId): void {
  const open = store.getQuery(agentApi.listAgentChats, {});
  if (open) store.setQuery(agentApi.listAgentChats, {}, open.filter((chat) => chat.conversationId !== conversationId));
}

export const optimistic = {
  settle: ((store, { conversationId }) => {
    patchCleared(store, conversationId, Date.now());
    dropAgentChats(store, conversationId);
  }) satisfies OptimisticUpdate<FunctionArgs<typeof triageApi.settle>>,
  unsettle: ((store, { conversationId }) => {
    patchCleared(store, conversationId, null);
  }) satisfies OptimisticUpdate<FunctionArgs<typeof triageApi.unsettle>>,
  settleAgents: ((store, { conversationId }) => dropAgentChats(store, conversationId)) satisfies OptimisticUpdate<FunctionArgs<typeof agentApi.settleConversationAgents>>,
};

/** Writes against one conversation. */
export function conversationStateVia(client: ConversationStateClient) {
  return {
    /** An email thread's settle also archives it in Gmail: `archived` rejects when Gmail refused, which un-settled it again. */
    async settle(conversationId: ConversationId, anchor: string | undefined): Promise<{ archived: Promise<unknown> | null }> {
      const archive = await withCopyOverlay(
        conversationId,
        (row) => rowAfter.settle(row, anchor),
        () => client.mutation(triageApi.settle, { conversationId, ...(anchor !== undefined ? { anchor } : {}) }, { optimisticUpdate: optimistic.settle }),
      );
      return { archived: archive ? watchCommandVia(client, archive, "archive") : null };
    },
    async unsettle(conversationId: ConversationId): Promise<void> {
      await withCopyOverlay(
        conversationId,
        rowAfter.unsettle,
        () => client.mutation(triageApi.unsettle, { conversationId }, { optimisticUpdate: optimistic.unsettle }),
        { restoreEmail: true },
      );
    },
    async settleAgents(conversationId: ConversationId): Promise<void> {
      await client.mutation(agentApi.settleConversationAgents, { conversationId }, { optimisticUpdate: optimistic.settleAgents });
    },
    async reopenAgents(conversationId: ConversationId): Promise<void> {
      await client.mutation(agentApi.reopenConversationAgents, { conversationId });
    },
    async pin(conversationId: ConversationId, pinned: boolean): Promise<void> {
      await withCopyOverlay(
        conversationId,
        (row) => rowAfter.pin(row, pinned),
        () => client.mutation(triageApi.setPinned, { conversationId, pinned }),
      );
    },
    async markUnread(conversationId: ConversationId): Promise<void> {
      dropHeldRead(conversationId);
      await withCopyOverlay(
        conversationId,
        rowAfter.markUnread,
        () => client.mutation(triageApi.markUnread, { conversationId }),
      );
    },
    /** Later: out of every queue until `until`, or back early on a new message. */
    async snooze(conversationId: ConversationId, until: number): Promise<void> {
      await withCopyOverlay(
        conversationId,
        (row) => rowAfter.snooze(row, until),
        () => client.mutation(laterApi.snooze, { conversationId, until }),
      );
    },
    async unsnooze(conversationId: ConversationId): Promise<void> {
      await withCopyOverlay(
        conversationId,
        rowAfter.unsnooze,
        () => client.mutation(laterApi.unsnooze, { conversationId }),
        { restoreEmail: true },
      );
    },
    async followUp(conversationId: ConversationId, at: number): Promise<void> {
      await withCopyOverlay(
        conversationId,
        (row) => rowAfter.followUp(row, at),
        () => client.mutation(laterApi.setFollowUp, { conversationId, at }),
      );
    },
    async clearFollowUp(conversationId: ConversationId): Promise<void> {
      await withCopyOverlay(
        conversationId,
        rowAfter.clearFollowUp,
        () => client.mutation(laterApi.clearFollowUp, { conversationId }),
      );
    },
    /**
     * Reads in Convex at once; resolves when the Mini has sent iMessage's read receipt, and rejects if it could not.
     * While the screen shows a copy that is behind, the read waits, and `shownUntil`, the date of the newest message
     * shown, decides whether it may be sent (`holdRead`).
     */
    async read(conversationId: ConversationId, shownUntil: number): Promise<void> {
      const send = async (at: number) => {
        const receipt = await withCopyOverlay(
          conversationId,
          (row) => rowAfter.read(row, at),
          () => client.mutation(triageApi.markRead, { conversationId, at }),
        );
        await watchCommandVia(client, receipt, "markRead");
      };
      if (copyIsBehind(client)) return await holdRead(client, conversationId, shownUntil, send);
      dropHeldRead(conversationId);
      await send(Date.now());
    },
  };
}

/** The shared authenticated client, imported on first use like the command queue's. */
export async function conversationState(): Promise<ReturnType<typeof conversationStateVia>> {
  const { convexClient } = await import("./identity");
  return conversationStateVia(convexClient);
}

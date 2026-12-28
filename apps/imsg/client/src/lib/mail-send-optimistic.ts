import type { OptimisticUpdate } from "convex/browser";
import type { FunctionArgs, FunctionReference, FunctionReturnType } from "convex/server";
import { pendingClientKey } from "@shared/pending-send";
import { commaApi, commaDraftsApi, pendingSendsApi } from "./convex-api";
import { withMessagesOverlay } from "./copy-overlays";
import type { ConvexMessage } from "./convex-adapters";

/**
 * Optimistic updates for Mail's failed-reply actions (Discard and Retry).
 * The shared overlay stays until the thread reflects the write, or rolls back when the server refuses.
 */

type Mutation = FunctionReference<"mutation">;
export interface MailSendClient {
  mutation<Ref extends Mutation>(
    ref: Ref,
    args: FunctionArgs<Ref>,
    options?: { optimisticUpdate?: OptimisticUpdate<FunctionArgs<Ref>> },
  ): Promise<FunctionReturnType<Ref>>;
}

export const optimisticMailSend = {
  clearDraft: ((store, { conversationId }) => {
    if (store.getQuery(commaApi.getDraft, { conversationId }) !== undefined) {
      store.setQuery(commaApi.getDraft, { conversationId }, null);
    }
    const list = store.getQuery(commaApi.listDrafts, {});
    if (list) store.setQuery(commaApi.listDrafts, {}, list.filter((draft) => draft.conversationId !== conversationId));
  }) satisfies OptimisticUpdate<FunctionArgs<typeof commaDraftsApi.clearDraft>>,
};

const matchesSend = (row: ConvexMessage, clientKey: string) => pendingClientKey(row.guid) === clientKey;

export function mailSendActionsVia(client: MailSendClient) {
  return {
    async cancel(clientKey: string): Promise<void> {
      await withMessagesOverlay(
        (rows) => rows.some((row) => matchesSend(row, clientKey)) ? rows.filter((row) => !matchesSend(row, clientKey)) : rows,
        () => client.mutation(pendingSendsApi.cancelSend, { clientKey }),
      );
    },
    async retry(clientKey: string, retryKey: string): Promise<void> {
      await withMessagesOverlay(
        (rows) => rows.some((row) => matchesSend(row, clientKey))
          ? rows.map((row) => matchesSend(row, clientKey) ? { ...row, sendState: "queued" } : row) : rows,
        () => client.mutation(pendingSendsApi.retrySend, { clientKey, retryKey, clientSentAt: Date.now() }),
      );
    },
  };
}

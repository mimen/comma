import type { OptimisticLocalStore, OptimisticUpdate } from "convex/browser";
import type { FunctionArgs, FunctionReference, FunctionReturnType } from "convex/server";
import { useSyncExternalStore } from "react";
import { pendingClientKey } from "@shared/pending-send";
import { commaApi, commaDraftsApi, pendingSendsApi } from "./convex-api";

/**
 * Optimistic updates for Mail's failed-reply actions (Discard and Retry).
 * Convex holds each update until listMessages reflects the server write, and rolls it back if the server refuses.
 */

type Mutation = FunctionReference<"mutation">;
type SendState = "queued" | "sending" | "failed" | "notSent";

export interface MailSendClient {
  mutation<Ref extends Mutation>(
    ref: Ref,
    args: FunctionArgs<Ref>,
    options?: { optimisticUpdate?: OptimisticUpdate<FunctionArgs<Ref>> },
  ): Promise<FunctionReturnType<Ref>>;
}

function patchMessagePages(
  store: OptimisticLocalStore,
  clientKey: string,
  transform: <T extends { guid: string; sendState?: SendState }>(page: T[]) => T[],
): void {
  for (const { args, value } of store.getAllQueries(commaApi.listMessages)) {
    if (!value?.page.some((message) => pendingClientKey(message.guid) === clientKey)) continue;
    store.setQuery(commaApi.listMessages, args, { ...value, page: transform(value.page) });
  }
}

export const optimisticMailSend = {
  cancel: ((store, { clientKey }) => {
    patchMessagePages(store, clientKey, (page) => page.filter((message) => pendingClientKey(message.guid) !== clientKey));
  }) satisfies OptimisticUpdate<FunctionArgs<typeof pendingSendsApi.cancelSend>>,

  retry: ((store, { clientKey }) => {
    patchMessagePages(store, clientKey, (page) =>
      page.map((message) => (pendingClientKey(message.guid) === clientKey ? { ...message, sendState: "queued" as const } : message)),
    );
  }) satisfies OptimisticUpdate<FunctionArgs<typeof pendingSendsApi.retrySend>>,

  clearDraft: ((store, { conversationId }) => {
    if (store.getQuery(commaApi.getDraft, { conversationId }) !== undefined) {
      store.setQuery(commaApi.getDraft, { conversationId }, null);
    }
    const list = store.getQuery(commaApi.listDrafts, {});
    if (list) store.setQuery(commaApi.listDrafts, {}, list.filter((draft) => draft.conversationId !== conversationId));
  }) satisfies OptimisticUpdate<FunctionArgs<typeof commaDraftsApi.clearDraft>>,
};

/**
 * The same two actions while the server has not answered, by the send's key, for rows read from the device copy. The
 * updates above reach only live queries, and behind or offline those are not on screen.
 */
type Acts = ReadonlyMap<string, "cancel" | "retry">;
let acts: Acts = new Map();
const actListeners = new Set<() => void>();
const setActs = (next: Acts) => {
  acts = next;
  for (const run of actListeners) run();
};

async function shownWhile<T>(clientKey: string, act: "cancel" | "retry", run: () => Promise<T>): Promise<T> {
  setActs(new Map(acts).set(clientKey, act));
  try {
    return await run();
  } finally {
    const next = new Map(acts);
    next.delete(clientKey);
    setActs(next);
  }
}

const subscribeActs = (listener: () => void) => {
  actListeners.add(listener);
  return () => { actListeners.delete(listener); };
};
export const useMailSendActs = (): Acts => useSyncExternalStore(subscribeActs, () => acts, () => acts);

export function applyMailSendActs<Row extends { guid: string; sendState?: SendState }>(rows: Row[], pending: Acts): Row[] {
  if (pending.size === 0) return rows;
  return rows.flatMap((row) => {
    const act = pending.get(pendingClientKey(row.guid) ?? "");
    return act === "cancel" ? [] : [act === "retry" ? { ...row, sendState: "queued" as const } : row];
  });
}

export function mailSendActionsVia(client: MailSendClient) {
  return {
    /** False when it went out after all, so there is nothing to discard. */
    cancel: (clientKey: string): Promise<boolean> =>
      shownWhile(clientKey, "cancel", () => client.mutation(pendingSendsApi.cancelSend, { clientKey }, { optimisticUpdate: optimisticMailSend.cancel })),
    retry: (clientKey: string, retryKey: string): Promise<unknown> =>
      shownWhile(clientKey, "retry", () => client.mutation(pendingSendsApi.retrySend, { clientKey, retryKey, clientSentAt: Date.now() }, { optimisticUpdate: optimisticMailSend.retry })),
  };
}

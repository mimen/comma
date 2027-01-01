import type { ChatSummary, ConversationId } from "@shared/types";
import { useSyncExternalStore } from "react";
import { catchUpDone, catchUpItem, pickCatchUp, type CatchUpDone, type CatchUpItem } from "./catch-up";
import { showToast } from "./toast";

/** One sitting of Catch up. The five are fixed when it starts; it ends with the app, and only passes are stored. */
export interface CatchUp {
  readonly items: readonly CatchUpItem[];
  readonly done: CatchUpDone;
}

let current: CatchUp | null = null;
const listeners = new Set<() => void>();

function set(next: CatchUp | null): void {
  if (next === current) return;
  current = next;
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export function startCatchUp(chats: readonly ChatSummary[], now = Date.now()): readonly CatchUpItem[] {
  const items = pickCatchUp(chats, now).map((chat) => catchUpItem(chat, now));
  set({ items, done: new Map() });
  return items;
}

export const endCatchUp = (): void => set(null);

/** Reads the newest list into the sitting, and answers which conversations it just saw handled. */
export function trackCatchUp(chats: readonly ChatSummary[], now = Date.now()): ConversationId[] {
  if (!current) return [];
  const before = current.done;
  const done = catchUpDone(current.items, before, chats, now);
  if (done === before) return [];
  set({ items: current.items, done });
  return [...done.keys()].filter((id) => !before.has(id));
}

export const getCatchUp = (): CatchUp | null => current;

export const useCatchUp = (): CatchUp | null => useSyncExternalStore(subscribe, getCatchUp, () => null);

/** Whether the open conversation is one the sitting still waits on, which is when it offers Pass. */
export function useCanPass(conversationId: ConversationId): boolean {
  const waits = (): boolean => current !== null && !current.done.has(conversationId) &&
    current.items.some((item) => item.conversationId === conversationId);
  return useSyncExternalStore(subscribe, waits, () => false);
}

/** Moves on and leaves the conversation open and unanswered. */
export function passOn(conversationId: ConversationId): void {
  void import("./conversation-state").then((m) => m.conversationState()).then((state) => state.pass(conversationId))
    .catch(() => showToast("Couldn't pass on this one. Try again."));
}

import { useSyncExternalStore } from "react";
import type { ConversationId } from "@shared/types";
import type { ConvexConversation, ConvexMessage } from "./convex-adapters";
import { answersSettled } from "./copy-start";
import { sameValue } from "./same-rows";

export type RowPatch = (row: ConvexConversation) => ConvexConversation;
type MessagesPatch = (rows: ConvexMessage[]) => ConvexMessage[];

export interface CopyOverlayEntry {
  readonly token: number;
  readonly conversationId?: ConversationId;
  readonly apply?: RowPatch;
  readonly messages?: MessagesPatch;
  readonly restoreEmail?: boolean;
}

export interface CopyOverlayOptions {
  readonly restoreEmail?: boolean;
}

let nextToken = 0;
let entries: readonly CopyOverlayEntry[] = [];
const listeners = new Set<() => void>();
const confirmed = new Set<number>();
const knownEmails = new Map<ConversationId, ConvexConversation>();

const notify = () => {
  for (const fn of listeners) fn();
};

function rowEntry(conversationId: ConversationId, apply: RowPatch, opts?: CopyOverlayOptions): CopyOverlayEntry {
  return { token: ++nextToken, conversationId, apply, ...(opts?.restoreEmail ? { restoreEmail: true } : {}) };
}

/** Registers a local read that may still be held back from the server. */
export function addCopyOverlay(conversationId: ConversationId, apply: RowPatch): () => void {
  const entry = rowEntry(conversationId, apply);
  put(entry);
  return () => remove(entry.token);
}

/** A confirmed change stays over the active answers until they have caught up. */
async function heldUntilAnswered<T>(token: number, run: () => Promise<T>, close = () => {}): Promise<T> {
  try {
    const result = await run();
    const finished = () => { close(); confirm(token); };
    void answersSettled().then(finished, finished);
    return result;
  } catch (error) {
    close();
    remove(token);
    throw error;
  }
}

export function withCopyOverlay<T>(conversationId: ConversationId, apply: RowPatch, run: () => Promise<T>, opts?: CopyOverlayOptions): Promise<T> {
  const entry = rowEntry(conversationId, apply, opts);
  put(entry);
  return heldUntilAnswered(entry.token, run);
}

function put(entry: CopyOverlayEntry): void {
  const index = entries.findIndex((held) => held.token === entry.token);
  entries = index === -1 ? [...entries, entry].sort((a, b) => a.token - b.token) : entries.map((held, at) => at === index ? entry : held);
  notify();
}

function remove(token: number): void {
  if (!entries.some((entry) => entry.token === token)) return;
  confirmed.delete(token);
  entries = entries.filter((entry) => entry.token !== token);
  dropConfirmed();
  notify();
}

/** A newer intent must keep covering an older one when their confirmations arrive out of order. */
function dropConfirmed(): void {
  const held: CopyOverlayEntry[] = [];
  for (const entry of entries) {
    const blocked = held.some((older) => entry.messages ? older.messages !== undefined : older.apply &&
      (older.conversationId === undefined || entry.conversationId === undefined || older.conversationId === entry.conversationId));
    if (confirmed.has(entry.token) && !blocked) confirmed.delete(entry.token);
    else held.push(entry);
  }
  if (held.length !== entries.length) entries = held;
}

function confirm(token: number): void {
  if (!entries.some((entry) => entry.token === token)) return;
  confirmed.add(token);
  const before = entries;
  dropConfirmed();
  if (before !== entries) notify();
}

export function withRowPatch<T>(run: (show: (apply: RowPatch) => void) => Promise<T>): Promise<T> {
  const token = ++nextToken;
  let done = false;
  return heldUntilAnswered(token, () => run((apply) => {
    if (!done) put({ token, apply });
  }), () => { done = true; });
}

export function withMessagesOverlay<T>(messages: MessagesPatch, run: () => Promise<T>): Promise<T> {
  const token = ++nextToken;
  put({ token, messages });
  return heldUntilAnswered(token, run);
}

export function applyMessagesOverlays(rows: ConvexMessage[], overlays: readonly CopyOverlayEntry[]): ConvexMessage[] {
  return overlays.reduce((shown, entry) => entry.messages?.(shown) ?? shown, rows);
}

/** Remembers a Gmail row so optimistic `unsettle` / `unsnooze` can restore an archived email thread into `emailThreads`. */
export function rememberCopyEmailRow(row: ConvexConversation | null | undefined): void {
  if (row && row.platform === "gmail") {
    knownEmails.set(row._id, row);
  }
}

function subscribeCopyOverlays(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getCopyOverlays(): readonly CopyOverlayEntry[] {
  return entries;
}

const NONE: readonly CopyOverlayEntry[] = [];
const none = () => NONE;

/**
 * Subscribes to active in-flight conversation overlays via `useSyncExternalStore` (zero `useEffect`s). `needed` is false
 * for a reader whose row comes from the list, which has them applied: every read, settle and pin would draw it again.
 */
export function useCopyOverlays(needed = true): readonly CopyOverlayEntry[] {
  const read = needed ? getCopyOverlays : none;
  return useSyncExternalStore(subscribeCopyOverlays, read, read);
}

/** Applies all active overlays for `row._id` in registration order; returns `row` untouched when none match. */
export function applyCopyOverlayToRow(
  row: ConvexConversation | null | undefined,
  overlays: readonly CopyOverlayEntry[],
): ConvexConversation | null | undefined {
  if (!row) return row;
  rememberCopyEmailRow(row);
  if (overlays.length === 0) return row;
  let next = row;
  for (const overlay of overlays) {
    if (!overlay.apply || (overlay.conversationId !== undefined && overlay.conversationId !== row._id)) continue;
    const changed = overlay.apply(next);
    // A row that says it already stays the same object, so that nothing is made or drawn anew for it.
    if (!sameValue(next, changed)) next = changed;
  }
  return next;
}

/** Applies active overlays to a conversation list; untouched rows preserve object identity. */
export function applyCopyOverlays(
  rows: readonly ConvexConversation[] | null,
  overlays: readonly CopyOverlayEntry[],
): ConvexConversation[] | null {
  if (!rows) return null;
  if (overlays.length === 0) return rows as ConvexConversation[];
  let changed = false;
  const out = rows.map((row) => {
    const next = applyCopyOverlayToRow(row, overlays) as ConvexConversation;
    if (next !== row) changed = true;
    return next;
  });
  return changed ? out : (rows as ConvexConversation[]);
}

/**
 * Applies active overlays to `emailThreads`, matching `conversation-state.ts`'s `patchRow(..., restoreEmail)`:
 * patches listed threads in place and restores a known archived Gmail thread on `unsettle` / `unsnooze`.
 */
export function applyCopyEmailOverlays(
  rows: readonly ConvexConversation[] | null,
  overlays: readonly CopyOverlayEntry[],
): ConvexConversation[] | null {
  if (!rows) return null;
  rows.forEach(rememberCopyEmailRow);
  const base = applyCopyOverlays(rows, overlays)!;
  const listed = new Set(base.map((row) => row._id));
  const restored = overlays.flatMap(({ conversationId, restoreEmail }) => {
    const known = restoreEmail && conversationId && !listed.has(conversationId) && knownEmails.get(conversationId);
    if (!known || !conversationId) return [];
    listed.add(conversationId);
    return [applyCopyOverlayToRow(known, overlays)!];
  });
  if (restored.length === 0) return base;
  return [...restored, ...base].sort((a, b) => (b.lastMessage?.dateCreated ?? 0) - (a.lastMessage?.dateCreated ?? 0));
}

export function resetCopyOverlaysForTests(): void {
  entries = [];
  confirmed.clear();
  knownEmails.clear();
  notify();
}

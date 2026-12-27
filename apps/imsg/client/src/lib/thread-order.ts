import type { Message } from "@shared/types";

// What a waiting send needs before any thread is open. The rest is in message-window.ts, which the first visit doesn't load.

const inFlight = (m: Message): boolean => m.sendState === "queued" || m.sendState === "sending";

/**
 * Messages by date, then the sends still in flight in the order they were sent. A send lands with
 * the time the Mac sent it, later than the sends queued behind it, so date alone would drop each
 * one below the rest of its burst until all of them land. A send that did not go out has left the
 * queue: it takes the time it stopped and sorts among the rest.
 */
export function sortThread(messages: Message[]): Message[] {
  return [...messages].sort((a, b) => Number(inFlight(a)) - Number(inFlight(b)) || a.dateCreated - b.dateCreated);
}

/** `next` under `prev`'s row identity, so replacing a message never remounts its row. */
export function carryKey(prev: Message | undefined, next: Message): Message {
  return prev?.clientKey && next.clientKey !== prev.clientKey ? { ...next, clientKey: prev.clientKey } : next;
}

/** Slack for client/server clock skew when pairing a sent message with its temp. */
const TEMP_MATCH_SKEW_MS = 60_000;

/** The pending temp a real outgoing message is the delivery of, matched by text since BlueBubbles echoes no temp guid. */
export function pendingTempFor(current: Message[], message: Message): Message | undefined {
  // Only a landed outgoing message claims a pending bubble; two sends with identical text stay separate, whether waiting or failed.
  if (!message.isFromMe || isOwnUnsettledSend(message)) return undefined;
  return current.find(
    (m) =>
      inFlight(m) &&
      m.text === message.text &&
      message.dateCreated >= m.dateCreated - TEMP_MATCH_SKEW_MS,
  );
}

/** Live arrival (event stream, local edit, reaction). An outgoing echo takes over its pending temp's row. */
export function upsertMessage(current: Message[], message: Message): Message[] {
  if (message.retracted) return current.filter((m) => m.guid !== message.guid);
  const index = current.findIndex((m) => m.guid === message.guid);
  if (index >= 0) {
    const next = [...current];
    next[index] = carryKey(current[index], message);
    return next;
  }
  const temp = pendingTempFor(current, message);
  const rest = temp ? current.filter((m) => m !== temp) : current;
  return sortThread([...rest, carryKey(temp, message)]);
}

/** The send settled: the temp's row becomes the real message, whichever of response or echo landed first. */
export function settleTemp(current: Message[], tempGuid: string, message: Message): Message[] {
  const temp = current.find((m) => m.guid === tempGuid);
  const rest = current.filter((m) => m.guid !== tempGuid);
  const index = rest.findIndex((m) => m.guid === message.guid);
  if (index < 0) return sortThread([...rest, carryKey(temp, message)]);
  const next = [...rest];
  next[index] = carryKey(temp ?? rest[index], message);
  return sortThread(next);
}

/** A send that has not landed: a fetch may not contain it yet. */
export function isOwnUnsettledSend(m: Message): boolean {
  return m.sendState !== undefined;
}

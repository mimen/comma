import { afterEach, expect, test } from "bun:test";
import type { ConvexConversation as Row } from "./convex-adapters";
import {
  applyCopyEmailOverlays, applyCopyOverlays, applyCopyOverlayToRow, getCopyOverlays,
  rememberCopyEmailRow, resetCopyOverlaysForTests, withCopyOverlay, withRowPatch,
} from "./copy-overlays";
import { optimistic } from "./conversation-state";
import { todayApi } from "./convex-api";
import { rowAfter } from "./row-after";

const row = (id: string, more: Partial<Row> = {}): Row => ({
  _id: id as Row["_id"], primaryChatGuid: `iMessage;-;${id}`, displayName: id,
  participants: [{ address: `${id}@example.test` }], unreadCount: 2,
  lastMessage: { guid: `last-${id}`, text: "hi", dateCreated: 100 },
  flags: { unresponded: true, unread: true }, ...more,
});

function delayedWrite() {
  let takes!: () => void;
  let refuses!: (error: Error) => void;
  const run = () => new Promise<void>((resolve, reject) => { takes = resolve; refuses = reject; });
  return { run, finish: () => takes(), refuse: () => refuses(new Error("refused")) };
}

afterEach(resetCopyOverlaysForTests);

test.each([0, 1, 2])("a read shows at once wherever the row lies in the loaded pages (%i)", async (at) => {
  const rows = [row("a"), row("b"), row("c")];
  const { run, finish } = delayedWrite();
  const reading = withCopyOverlay(rows[at]!._id, (value) => rowAfter.read(value, 100), run);
  const shown = applyCopyOverlays(rows, getCopyOverlays())!;
  expect(shown.map((value, index) => index === at ? !value.flags?.unread : value === rows[index])).toEqual([true, true, true]);
  finish();
  await reading;
});

test("a read also covers the detail row and another copy of the row while pages shift", async () => {
  const original = row("thread");
  const unrelated = row("elsewhere");
  const { run, refuse } = delayedWrite();
  const reading = withCopyOverlay(original._id, (value) => rowAfter.read(value, 100), run);
  const shown = applyCopyOverlays([original, unrelated, { ...original }], getCopyOverlays())!;
  expect(shown.map((value) => Boolean(value.flags?.unread))).toEqual([false, true, false]);
  expect(shown[1]).toBe(unrelated);
  expect(applyCopyOverlayToRow(original, getCopyOverlays())?.unreadCount).toBeUndefined();
  refuse();
  await expect(reading).rejects.toThrow("refused");
  expect(applyCopyOverlayToRow(original, getCopyOverlays())).toBe(original);
});

test("unsettling restores an archived email in the shared inbox and removes its clear from Today", async () => {
  const archived = row("old", { platform: "gmail", flags: undefined });
  const inbox = [row("mail", { platform: "gmail" })];
  let today = { cleared: [{ conversationId: archived._id, at: 123 }] };
  rememberCopyEmailRow(archived);
  const { run, finish } = delayedWrite();
  const restoring = withCopyOverlay(archived._id, rowAfter.unsettle, run, { restoreEmail: true });
  optimistic.unsettle({
    getAllQueries: (ref: unknown) => ref === todayApi.get ? [{ args: {}, value: today }] : [],
    setQuery: (_ref: unknown, _args: unknown, value: typeof today) => { today = value; },
  } as never, { conversationId: archived._id });
  expect(applyCopyEmailOverlays(inbox, getCopyOverlays())?.map((value) => value._id)).toContain(archived._id);
  expect(today.cleared).toEqual([]);
  finish();
  await restoring;
});

test("a contact change leaves every unrelated row alone even when the list updates", async () => {
  const rows = [row("a"), row("b"), row("c")];
  const { run, refuse } = delayedWrite();
  const writing = withRowPatch((show) => {
    show((value) => value._id === rows[1]!._id ? { ...value, displayName: "Renamed contact" } : value);
    return run();
  });
  const next = [rows[0]!, { ...rows[1]!, unreadCount: 3 }, rows[2]!];
  const shown = applyCopyOverlays(next, getCopyOverlays())!;
  expect(shown[0]).toBe(rows[0]!);
  expect(shown[1]).toMatchObject({ displayName: "Renamed contact", unreadCount: 3 });
  expect(shown[2]).toBe(rows[2]!);
  refuse();
  await expect(writing).rejects.toThrow("refused");
  expect(applyCopyOverlays(next, getCopyOverlays())).toBe(next);
});

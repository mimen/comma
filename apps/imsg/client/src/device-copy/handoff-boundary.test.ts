import { expect, test } from "bun:test";
import { fakeClock } from "./clock.fixture";
import { createDeviceCopy } from "./index";
import { createLogReads } from "./log-reads";
import { nativeLink } from "./native-link";
import type { DeviceServer, DeviceStorage } from "./port";
import { createCopyRuntime } from "./runtime";
import { createSideBySide } from "./side-by-side";

test("a partial log catch-up is no proof that a displayed deletion is in the copy", async () => {
  const clock = fakeClock();
  const watchers = new Set<() => void>();
  const notify = () => { for (const listener of [...watchers]) listener(); };
  const row = {
    _id: "message", _creationTime: 1, conversationId: "thread", guid: "message",
    platform: "imessage", text: "fixture", dateCreated: 1, isFromMe: false,
    retracted: false, attachmentGuids: [],
  };
  let head = 0;
  let successorAnswered = false;
  const deletion = (id: string) => ({ id, table: "comma_messages", row: null });
  const log = (after: number) => {
    const more = after === 0 && head >= 2;
    const rows = more ? Array.from({ length: 400 }, (_, i) => deletion(`older-${i}`)) : [];
    if (!more && after < 2 && head >= 2) rows.push(deletion("unrelated"));
    if (!more && after < 3 && head >= 3) rows.push(deletion(row._id));
    return { version: 1, place: [more ? 1 : head], more, refill: false, urls: {}, rows };
  };
  const afterOf = (args: Record<string, unknown>) => (args.after as number[] | undefined)?.[0] ?? head;
  const reads = createLogReads({
    watchQuery: (_ref, args) => ({
      localQueryResult: () => afterOf(args) === 2 && !successorAnswered ? undefined : log(afterOf(args)),
      onUpdate: (listener) => { watchers.add(listener); return () => { watchers.delete(listener); }; },
    }),
  });
  reads.setConnected(true);
  const server: DeviceServer = {
    connected: () => true, onConnection: () => () => {},
    watch: (name, args, onValue, onError) => reads.watch(name, args, onValue, (error) => {
      onError(error instanceof Error ? error : new Error(String(error)));
    }),
    mutate: async () => null,
    query: async (name, args) => name === "comma/copy:fill"
      ? { rows: args.table === "comma_messages" && head < 3 ? [row] : [], cursor: "", done: true, urls: {} }
      : log(afterOf(args)),
  };
  const data = new Map<string, Uint8Array>();
  const commitStarted = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let paused = false;
  const storage: DeviceStorage = {
    get: async (store, key) => data.get(`${store}/${key}`) ?? null,
    entries: async () => [],
    commit: async (writes) => {
      if (paused) { commitStarted.resolve(); await resume.promise; }
      for (const { store, key, value } of writes) {
        if (value) data.set(`${store}/${key}`, value);
        else data.delete(`${store}/${key}`);
      }
      return true;
    },
    clear: async () => data.clear(), tellOthers: () => {}, onOthers: () => () => {},
  };
  const cipher = { seal: async (bytes: Uint8Array) => bytes, open: async (bytes: Uint8Array) => bytes };
  const copy = createDeviceCopy({ server, storage, cipher, now: clock.now, after: clock.after });
  const question = { ask: "messages", conversationId: "thread", count: 50 } as const;
  const compared = { key: "messages:thread:50", conversationIds: ["thread"] };
  let runtime: ReturnType<typeof createCopyRuntime> | undefined;
  try {
    await copy.start();
    await copy.idle();
    const link = nativeLink(copy, { reads, onConnection: server.onConnection });
    runtime = createCopyRuntime(link, createSideBySide({ store: null, now: clock.now, after: clock.after }), () => true);
    const rows = async () => {
      const answer = await link.ask(question);
      expect(answer.complete).toBe(true);
      return answer.value as { rows: { _id: string }[]; done: boolean };
    };
    const live = () => ({ rows: head < 3 ? [row] : [], done: true });
    const ids = (page: { rows: { _id: string }[] }) => page.rows.map(({ _id }) => _id);
    expect(ids(await rows())).toEqual([row._id]);
    paused = true;
    head = 2;
    notify();
    await commitStarted.promise;
    clock.advance(2_100);
    // The live message query and log see the same write. The partial log answer stays at line 1.
    head = 3;
    notify();
    expect(ids(live())).toEqual([]);
    expect(runtime.shouldUseCopy({ ...compared, copyValue: await rows(), liveValue: live() })).toBe(false);

    paused = false;
    resume.resolve();
    await copy.idle();
    const told = link.told?.();
    if (!told) throw new Error("expected a log position");
    expect(told).toEqual([1]);
    expect(copy.place()).toEqual([2]);
    expect(link.hasTaken?.(told)).toBe(true);
    expect(link.status()).toEqual({ loaded: true, filled: true, caughtUp: true });
    const recovered = await rows();
    expect(ids(recovered)).toEqual([row._id]);
    expect(runtime.shouldUseCopy({ ...compared, copyValue: recovered, liveValue: live() })).toBe(false);

    successorAnswered = true;
    notify();
    await copy.idle();
    expect(ids(await rows())).toEqual(ids(live()));
  } finally {
    resume.resolve();
    runtime?.dispose();
    copy.stop();
    reads.dispose();
  }
});

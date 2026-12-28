/** What the screens do with the real copy while it can't take in what the server has already answered. */
import { VIEWS_VERSION } from "../../../shared/views-version";
import { expect, test } from "bun:test";
import { fakeClock, fakeConnection, fakeServer, runtimeForLink } from "./fakes";
import { createCopyRuntime } from "./runtime";
import { createLogReads } from "./log-reads";
import { nativeLink } from "./native-link";
import { createDeviceCopy } from "./index";
import type { CopyLink } from "./link";
import type { DeviceServer, DeviceStorage, Question, StoredWrite } from "./port";

type Row = Record<string, unknown> & { _id: string };
const PAGE = 400;
const tick = () => new Promise((resolve) => setTimeout(resolve, 1));
/** Longer than anything here takes without waiting on the clock. */
const settled = async () => { for (let i = 0; i < 30; i++) await tick(); };

/** One conversation, and a log that is read in pages like the real one (convex/comma/copy.ts). */
function madeUpServer() {
  const rows = new Map<string, Row>();
  const log: string[] = [];
  const watches = new Set<() => void>();
  const listeners = new Set<() => void>();
  let up = true;
  /** The connection goes when a further page is asked for. */
  let dropsAtPage = false;
  const chat = { chatGuid: "iMessage;-;+15550100001", service: "iMessage", error: 0, isAssociatedMessage: false };
  rows.set("c1", { _id: "c1", _creationTime: 1, platform: "imessage", conversationKey: "dm:+15550100001", primaryChatGuid: chat.chatGuid, chatGuids: [chat.chatGuid], displayName: "Alex", kind: "dm", isGroup: false,
    participants: [{ address: "+15550100001", name: "Alex" }], lastMessageAt: 1, isSpam: false, updatedAt: 1 });
  const tableOf = (id: string) => id === "c1" ? "comma_conversations" : "comma_messages";
  const read = (name: string, args: Record<string, unknown>): unknown => {
    if (name === "comma/copy:fill") return { rows: [...rows.values()].filter(({ _id }) => tableOf(_id) === args.table), urls: {}, cursor: "", done: true };
    const [from] = args.after as number[] | undefined ?? [log.length];
    const page = log.slice(from, from! + PAGE);
    return { version: 1, place: [from! + page.length], rows: page.map((id) => ({ table: tableOf(id), id, row: rows.get(id) })), urls: {}, more: from! + page.length < log.length, refill: false };
  };
  const connect = (next: boolean) => {
    up = next;
    for (const run of listeners) run();
    if (up) for (const tell of watches) tell();
  };
  return {
    connect,
    dropAtPage: () => { dropsAtPage = true; },
    isUp: () => up,
    write: (count: number) => {
      for (let i = 0; i < count; i++) {
        const at = rows.size;
        rows.set(`m${at}`, { _id: `m${at}`, _creationTime: at, platform: "imessage", guid: `m${at}`, conversationId: "c1", dateCreated: at, isFromMe: true, text: `message ${at}`, edited: false, retracted: false,
          isGroupEvent: false, mentions: [], attachmentGuids: [], sourceVersion: 1, imessage: chat });
        log.push(`m${at}`);
      }
      if (up) for (const tell of watches) tell();
    },
    device: (fails: () => boolean = () => false): DeviceServer => ({
      query: async (name, args) => {
        if (fails()) throw new Error("Server Error");
        if (dropsAtPage && up) {
          dropsAtPage = false;
          connect(false);
        }
        if (!up) throw new Error("The connection dropped");
        return read(name, args);
      },
      watch: (name, args, onValue) => {
        const tell = () => queueMicrotask(() => { if (up && watches.has(tell)) onValue(read(name, args)); });
        watches.add(tell);
        tell();
        return () => { watches.delete(tell); };
      },
      mutate: async () => null,
      connected: () => up,
      onConnection: (run) => {
        listeners.add(run);
        return () => { listeners.delete(run); };
      },
    }),
  };
}

function memory(): DeviceStorage {
  const data = new Map<string, Uint8Array>();
  const at = ({ store, key }: Pick<StoredWrite, "store" | "key">) => `${store}\n${key}`;
  return {
    get: async (store, key) => data.get(at({ store, key })) ?? null,
    entries: async (store) => [...data].filter(([name]) => name.startsWith(`${store}\n`)).map(([name, value]) => [name.slice(store.length + 1), value]),
    commit: async (writes, only) => {
      if (only && data.get(at(only)) !== (only.value ?? undefined)) return false;
      for (const write of writes) if (write.value) data.set(at(write), write.value); else data.delete(at(write));
      return true;
    },
    clear: async () => { data.clear(); },
    tellOthers: () => {},
    onOthers: () => () => {},
  };
}

const cipher = { seal: async (bytes: Uint8Array) => bytes, open: async (bytes: Uint8Array) => bytes };

function movedClock() {
  let time = 0;
  const timers = new Map<() => void, number>();
  return {
    now: () => time,
    after: (ms: number, run: () => void) => {
      const timer = () => { timers.delete(timer); run(); };
      timers.set(timer, time + ms);
      return () => { timers.delete(timer); };
    },
    pass: async (seconds: number) => {
      for (let i = 0; i < seconds; i++) {
        time += 1_000;
        for (const [timer, at] of [...timers]) if (at <= time) timer();
        await settled();
      }
    },
  };
}

test("a connection lost while the further pages are read leaves on screen, and lets be opened, all that the device has", async () => {
  const { now, after, pass } = movedClock();
  const server = madeUpServer();
  server.write(5);
  const copy = createDeviceCopy({ server: server.device(), storage: memory(), cipher, now, after });
  await copy.start();
  await settled();
  const question: Question = { ask: "messages", conversationId: "c1", count: 50 };
  const told: boolean[] = [];
  copy.follow(question, ({ complete }) => { told.push(complete); });
  await settled();
  // A night asleep, and awake again the connection lasts for one answer.
  server.connect(false);
  server.write(PAGE + 20);
  server.dropAtPage();
  server.connect(true);
  await settled();
  expect(server.isUp()).toBe(false);
  await pass(30);
  expect({ told, opened: (await copy.ask(question)).complete, status: copy.status() }).toEqual({ told: [true], opened: true, status: { loaded: true, filled: true, caughtUp: false } });
  server.connect(true);
  await settled();
  expect(copy.status().caughtUp).toBe(true);
  expect(((await copy.ask(question)).value as { rows: unknown[] }).rows).toHaveLength(50);
  copy.stop();
}, 30_000);

test("after a slow log page, the copy takes over again when it has caught up", async () => {
  const { now, after, pass } = movedClock();
  const server = madeUpServer();
  server.write(5);
  let failing = false;
  const copy = createDeviceCopy({ server: server.device(() => failing), storage: memory(), cipher, now, after });
  // A second copy that nothing fails for says what the server would.
  const truth = createDeviceCopy({ server: server.device(), storage: memory(), cipher, now, after });
  await Promise.all([copy.start(), truth.start()]);
  await settled();
  const live = fakeServer();
  const link: CopyLink = { ask: (question) => copy.ask(question), act: (act) => copy.act(act), follow: (question, onAnswer) => copy.follow(question, onAnswer),
    status: () => copy.status(), onStatus: (run) => copy.onStatus(run), settled: () => copy.idle() };
  const runtime = runtimeForLink(link, { server: live.answers, after });
  const question: Question = { ask: "messages", conversationId: "c1", count: 50 };
  const key = JSON.stringify(question);
  runtime.subscribeFollow(key, () => {});
  await settled();
  expect(runtime.isCopyReady()).toBe(true);
  failing = true;
  server.write(PAGE + 20);
  await settled();
  await pass(3);
  live.say(question, (await truth.ask(question)).value);
  expect(runtime.isCopyReady()).toBe(false);
  expect(runtime.getFollow(key)?.value).toEqual((await truth.ask(question)).value);
  expect(copy.status().caughtUp).toBe(false);

  failing = false;
  await pass(32);
  expect(runtime.isCopyReady()).toBe(true);
  expect(runtime.getFollow(key)?.value).toEqual((await truth.ask(question)).value);
  runtime.dispose();
  copy.stop();
  truth.stop();
}, 30_000);

const task = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const thread = { ask: "messages", conversationId: "c", count: 25 } as const;
const key = JSON.stringify(thread);
const row = {
  _id: "m",
  _creationTime: 1,
  conversationId: "c",
  guid: "m",
  platform: "gmail",
  text: "v1",
  dateCreated: 1,
  isFromMe: false,
  retracted: false,
  attachmentGuids: [],
  gmail: { html: "<p>v1</p>" },
};
async function setup() {
  const clock = fakeClock(),
    net = fakeConnection(),
    live = fakeServer();
  let rev = 0;
  const message = () => ({ ...row, text: "v" + (rev + 1), gmail: { html: "<p>v" + (rev + 1) + "</p>" } });
  const log = (args: Record<string, unknown>) => ({
    views: VIEWS_VERSION,
    version: 1,
    place: [rev],
    rows:
      (args.after as number[] | undefined)?.[0] === 0 && rev > 0 ? [{ id: "m", table: "comma_messages", row: message() }] : [],
    urls: {},
    more: false,
    refill: false,
  });
  const watches = new Set<() => void>();
  const reads = createLogReads({
    watchQuery: (_ref, args) => ({
      localQueryResult: () => log(args),
      onUpdate: (run) => {
        watches.add(run);
        return () => watches.delete(run);
      },
    }),
  });
  reads.setConnected(true);
  const server: DeviceServer = {
    connected: net.connection.connected,
    onConnection: net.connection.onChange,
    mutate: async () => null,
    watch: (name, args, onValue, onError) => reads.watch(name, args, onValue, (error) => {
      onError(error instanceof Error ? error : new Error(String(error)));
    }),
    query: async (name, args) =>
      name === "comma/copy:fill"
        ? { rows: args.table === "comma_messages" ? [message()] : [], cursor: "", done: true, urls: {} }
        : log(args),
  };
  const disk = new Map<string, Uint8Array>();
  let block: Promise<void> | null = null;
  let errors = false;
  const storage: DeviceStorage = {
    get: async (store, k) => {
      if (errors && store === "html") throw new Error("read refused");
      return disk.get(store + "/" + k) ?? null;
    },
    entries: async () => [],
    commit: async (writes) => {
      if (block) await block;
      for (const w of writes) {
        if (w.value) disk.set(w.store + "/" + w.key, w.value);
        else disk.delete(w.store + "/" + w.key);
      }
      return true;
    },
    clear: async () => disk.clear(),
    tellOthers() {},
    onOthers: () => () => {},
  };
  const copy = createDeviceCopy({
    server,
    storage,
    cipher: { seal: async (x) => x, open: async (x) => x },
    now: Date.now,
    after: clock.after,
  });
  await copy.start();
  await copy.idle();
  await task();
  const link = nativeLink(copy, { reads, onConnection: server.onConnection });
  const rt = createCopyRuntime({ server: live.answers, connection: net.connection, after: clock.after });
  rt.attach(link);
  const closeThread = rt.subscribeFollow(key, () => {});
  const text = () => (rt.getFollow(key)?.value as { rows: { text: string }[] } | undefined)?.rows[0]?.text;
  await task();
  expect(text()).toBe("v1");
  expect(rt.isCopyCurrent()).toBe(true);
  clock.pass(1000);
  await task(); // past launch timers and first save
  const edit = () => {
    rev++;
    live.say(thread, { rows: [message()], done: true });
    for (const notify of [...watches]) notify();
  };
  return {
    closeThread,
    text,
    rt,
    live,
    clock,
    edit,
    reads,
    copy,
    stop() {
      rt.dispose();
      copy.stop();
      reads.dispose();
    },
    block() {
      block = new Promise<void>(() => {});
    },
    errors() {
      errors = true;
    },
    repair() {
      errors = false;
    },
  };
}
test("a single delivered edit blocked at commit starts the server timeout even when in-memory pings still work", async () => {
  const a = await setup();
  a.block();
  a.edit();
  await task();
  expect(a.reads.told()).toEqual([1]);
  expect(a.copy.place()).toEqual([0]);
  for (let i = 0; i < 6; i++) {
    a.clock.pass(60000);
    await task();
  }
  const got = { text: a.text(), old: a.rt.isOld(), queries: a.live.everFollowed.length };
  a.stop();
  expect(got).toEqual({ text: "v2", old: false, queries: 1 });
});
test("an already open Mail reader gets an edit after committed change even when reading html fails repeatedly", async () => {
  const a = await setup();
  a.errors();
  a.edit();
  await task();
  expect(a.copy.place()).toEqual([1]);
  expect(a.rt.isCopyCurrent()).toBe(true);
  for (let i = 0; i < 6; i++) {
    a.clock.pass(60000);
    await task();
  }
  const got = { text: a.text(), old: a.rt.isOld(), queries: a.live.everFollowed.length };
  a.stop();
  expect(got).toEqual({ text: "v2", old: false, queries: 1 });
});
test("a healthy list does not cancel live fallback for an inbox whose disk reads never work", async () => {
  const a = await setup();
  a.errors();
  a.closeThread();
  a.clock.pass(0);
  const second = thread;
  const secondKey = JSON.stringify(second);
  a.rt.subscribeFollow(JSON.stringify({ ask: "conversations" }), () => {});
  a.rt.subscribeFollow(secondKey, () => {});
  await task();
  for (let i = 0; i < 12; i++) {
    a.clock.pass(3100);
    await task();
    if (a.live.following().some((q) => JSON.stringify(q) === secondKey)) a.live.say(second, { rows: [row], done: true });
  }
  const actual = {
    seen: a.rt.getFollow(secondKey)?.complete ?? false,
    requests: a.live.everFollowed.filter((q) => JSON.stringify(q) === secondKey).length,
  };
  a.stop();
  expect(actual).toEqual({ seen: true, requests: 1 });
});

test.each(["new-server-view", undefined])("a log view version of %s makes the reader use live answers", async (version) => {
  const clock = fakeClock();
  const net = fakeConnection();
  const server = fakeServer();
  const callbacks = new Set<() => void>();
  let views: string | undefined = VIEWS_VERSION;
  const reads = createLogReads({ watchQuery: () => ({
    localQueryResult: () => ({ views, version: 1, place: [0], refill: false, more: false, rows: [] }),
    onUpdate: (run) => { callbacks.add(run); return () => { callbacks.delete(run); }; },
  }) });
  const stopLog = reads.watch("comma/copy:follow", {}, () => {}, () => {});
  const copy = createDeviceCopy({
    server: madeUpServer().device(), storage: memory(),
    cipher: { seal: async (bytes) => bytes, open: async (bytes) => bytes },
    now: Date.now, after: clock.after,
  });
  await copy.start();
  await copy.idle();
  const runtime = createCopyRuntime({ server: server.answers, connection: net.connection, after: clock.after });
  runtime.attach(nativeLink(copy, { reads, onConnection: net.connection.onChange }));
  const question = { ask: "conversations" } as const;
  const key = JSON.stringify(question);
  runtime.subscribeFollow(key, () => {});
  expect(runtime.isCopyReady()).toBe(true);
  views = version;
  for (const notify of [...callbacks]) notify();
  server.say(question, [{ _id: "correctly renamed" }]);
  expect(runtime.isCopyReady()).toBe(false);
  expect(runtime.getFollow(key)?.value).toEqual([{ _id: "correctly renamed" }]);
  runtime.dispose();
  copy.stop();
  stopLog();
  reads.dispose();
});

test("a cut log answer cannot forget an earlier position in a different shard", () => {
  const callbacks = new Set<() => void>();
  let place = [2, 4];
  const reads = createLogReads({ watchQuery: () => ({
    localQueryResult: () => ({ version: 1, place, refill: false, more: true, rows: [] }),
    onUpdate: (run) => { callbacks.add(run); return () => { callbacks.delete(run); }; },
  }) });
  reads.watch("comma/copy:follow", {}, () => {}, () => {});
  expect(reads.told()).toEqual([2, 4]);
  place = [5, 1];
  for (const notify of callbacks) notify();
  expect(reads.told()).toEqual([5, 4]);
  reads.dispose();
});

test("an unchanged answer closes its fallback watch when the disk recovers at the same position", async () => {
  const a = await setup();
  try {
    a.errors();
    await a.copy.act({ mutation: "comma/triage:setPinned", args: { conversationId: "c", pinned: true } });
    await task();
    a.clock.pass(3_100);
    await task();
    a.live.say(thread, { rows: [row], done: true });
    expect(a.live.following()).toEqual([thread]);
    a.repair();
    a.clock.pass(1_000);
    await task();
    expect(a.live.following()).toEqual([]);
    expect(a.text()).toBe("v1");
    expect(a.copy.place()).toEqual([0]);
  } finally {
    a.stop();
  }
});

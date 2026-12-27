/** What the screens do with the real copy while it can't take in what the server has already answered. */
import { expect, test } from "bun:test";
import { createCopyRuntime } from "./boot";
import { createDeviceCopy } from "./index";
import type { CopyLink } from "./link";
import type { DeviceServer, DeviceStorage, Question, StoredWrite } from "./port";
import { createSideBySide } from "./side-by-side";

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

test("a change whose further page the server can't give for half a minute is no difference, and the copy is used again once it is in", async () => {
  const { now, after, pass } = movedClock();
  const server = madeUpServer();
  server.write(5);
  let failing = false;
  const copy = createDeviceCopy({ server: server.device(() => failing), storage: memory(), cipher, now, after });
  // A second copy that nothing fails for says what the server would.
  const truth = createDeviceCopy({ server: server.device(), storage: memory(), cipher, now, after });
  await Promise.all([copy.start(), truth.start()]);
  await settled();
  const beside = createSideBySide({ store: null, now, after, flushAfterMs: 0 });
  const link: CopyLink = { ask: (question) => copy.ask(question), act: (act) => copy.act(act), follow: (question, onAnswer) => copy.follow(question, onAnswer),
    status: () => copy.status(), onStatus: (run) => copy.onStatus(run) };
  const runtime = createCopyRuntime(link, beside, () => true);
  const question: Question = { ask: "messages", conversationId: "c1", count: 50 };
  const key = JSON.stringify(question);
  runtime.subscribeFollow(key, () => {});
  await settled();
  /** What a screen does on every change of either answer. */
  const usesCopy = async () => {
    const live = await truth.ask(question);
    expect(live.complete).toBe(true);
    const mine = runtime.getFollow(key);
    return runtime.shouldUseCopy({ key, copyValue: mine?.value, liveValue: live.value }) && mine?.complete === true;
  };
  expect(await usesCopy()).toBe(true);

  failing = true;
  server.write(PAGE + 20);
  await settled();
  const used: boolean[] = [];
  for (let i = 0; i < 30; i++) {
    used.push(await usesCopy());
    await pass(1);
  }
  expect({ used: used.filter(Boolean).length, caughtUp: copy.status().caughtUp }).toEqual({ used: 0, caughtUp: false });
  failing = false;
  await pass(32);
  expect(await usesCopy()).toBe(true);
  expect((await copy.ask(question)).value).toEqual((await truth.ask(question)).value);
  const days = Object.values(beside.readRecord().days);
  expect({ long: days.reduce((sum, day) => sum + day.longDiffs, 0), gaveWay: days.reduce((sum, day) => sum + (day.gaveWay ?? 0), 0), forGood: beside.isFallenBack(), leftBehind: beside.isLeftBehind() })
    .toEqual({ long: 0, gaveWay: 1, forGood: false, leftBehind: false });
  runtime.dispose();
  copy.stop();
  truth.stop();
}, 30_000);

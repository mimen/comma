import { VIEWS_VERSION } from "../../../shared/views-version";
import { fakeServer, runtimeForLink } from "./fakes";
import { afterEach, describe, expect, mock, test } from "bun:test";
import { getFunctionName, type FunctionReference } from "convex/server";
import { FOLLOWED, SHARDS, type FollowedTable } from "../../../../../convex/comma/followed";
import { resetSignInForTests, signIn } from "@/lib/sign-in";
import { readTimings, summarizeWaits, TIMINGS_KEY } from "@/lib/timings";
import { startNativeCopy } from "./boot.native";
import { convexDeviceServer, type ConvexLikeClient, type ConvexWatchHandle } from "./native-server";
import type { CopyLink } from "./link";
import type { NativeFs } from "./native-storage";
import type { Answer } from "./port";
import { fold } from "./search";

afterEach(resetSignInForTests);

type Row = { _id: string; _creationTime: number } & Record<string, unknown>;

function makeMemoryFs(files = new Map<string, Uint8Array>()): NativeFs {
  const keyOf = (parts: readonly string[]) => parts.join("/");
  return {
    async readBytes(parts) {
      const found = files.get(keyOf(parts));
      return found ? found.slice() : null;
    },
    async writeBytes(parts, bytes) {
      files.set(keyOf(parts), bytes.slice());
    },
    async renameFile(from, to) {
      const bytes = files.get(keyOf(from));
      if (!bytes) throw new Error(`ENOENT ${keyOf(from)}`);
      files.set(keyOf(to), bytes.slice());
      files.delete(keyOf(from));
    },
    async removeFile(parts) {
      files.delete(keyOf(parts));
    },
    async removeDir(parts) {
      const prefix = parts.length === 0 ? "" : `${keyOf(parts)}/`;
      for (const key of [...files.keys()]) {
        if (prefix === "" || key.startsWith(prefix)) files.delete(key);
      }
    },
    async ensureDir() {},
    async listNames(parts) {
      const prefix = parts.length === 0 ? "" : `${keyOf(parts)}/`;
      const names = new Set<string>();
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const slash = rest.indexOf("/");
        names.add(slash === -1 ? rest : rest.slice(0, slash));
      }
      return [...names];
    },
  };
}

function makeConversationRow(id: string, title: string, lastMessageAt: number, lastText: string): Row {
  return {
    _id: id,
    _creationTime: lastMessageAt,
    platform: "imessage",
    accountId: "acc1",
    conversationKey: `imsg:${id}`,
    isGroup: false,
    displayName: title,
    participants: [{ address: `+1555000${id.slice(-4)}`, name: title }],
    lastMessageAt,
    lastMessage: {
      guid: `last-${id}-${lastMessageAt}`,
      text: lastText,
      isFromMe: false,
      dateCreated: lastMessageAt,
      senderName: title,
    },
  };
}

function makeMessageRow(opts: {
  id: string;
  conversationId: string;
  text: string;
  dateCreated: number;
  created?: number;
  isFromMe?: boolean;
  retracted?: boolean;
  isTapback?: boolean;
}): Row {
  return {
    _id: opts.id,
    _creationTime: opts.created ?? opts.dateCreated,
    conversationId: opts.conversationId,
    platform: "imessage",
    accountId: "acc1",
    guid: `guid-${opts.id}`,
    text: opts.text,
    dateCreated: opts.dateCreated,
    isFromMe: opts.isFromMe ?? false,
    retracted: opts.retracted ?? false,
    ...(opts.isTapback ? { isTapback: true } : {}),
  };
}

interface ChangeEntry {
  seq: number;
  table: FollowedTable;
  id: string;
  row: Row | null;
}

/**
 * In-memory Convex server implementing `comma/copy:fill` and `comma/copy:follow` plus connection
 * state transitions and live watches, exposing the exact `ConvexLikeClient` surface.
 */
function makeFakeConvexServer(initiallyConnected = true) {
  let connected = initiallyConnected;
  let version = 1;
  let refusesLog: string | null = null;
  let seq = 0;
  const tables = new Map<FollowedTable, Map<string, Row>>(
    FOLLOWED.map((t) => [t, new Map<string, Row>()]),
  );
  const log: ChangeEntry[] = [];
  const connListeners = new Set<(state: { isWebSocketConnected: boolean; connectionRetries: number }) => void>();
  const watches = new Set<{ args: Record<string, unknown>; notify: () => void }>();

  const placeOf = (n: number): number[] => {
    const place = Array<number>(SHARDS).fill(0);
    place[0] = n;
    return place;
  };

  const followResult = (args: Record<string, unknown>) => {
    if (refusesLog !== null) throw new Error(refusesLog);
    const after = args.after as number[] | undefined;
    if (!after) {
      return { views: VIEWS_VERSION, version, place: placeOf(seq), rows: [], urls: {}, more: false, refill: false };
    }
    const since = after[0] ?? 0;
    const rows = log
      .filter((entry) => entry.seq > since)
      .map((entry) => ({ table: entry.table, id: entry.id, row: entry.row }));
    return { views: VIEWS_VERSION, version, place: placeOf(seq), rows, urls: {}, more: false, refill: false };
  };

  const notifyWatches = () => {
    if (!connected) return;
    for (const w of watches) w.notify();
  };

  const upsert = (table: FollowedTable, row: Row) => {
    seq += 1;
    tables.get(table)!.set(row._id, row);
    log.push({ seq, table, id: row._id, row });
    notifyWatches();
  };

  const remove = (table: FollowedTable, id: string) => {
    seq += 1;
    tables.get(table)!.delete(id);
    log.push({ seq, table, id, row: null });
    notifyWatches();
  };

  let queriesServed = 0;

  const client: ConvexLikeClient = {
    async query(reference: FunctionReference<"query">, args: Record<string, unknown>) {
      if (!connected) throw new Error("Offline");
      queriesServed += 1;
      const name = getFunctionName(reference);
      if (name === "comma/copy:follow") return followResult(args);
      if (name === "comma/copy:fill") {
        const table = args.table as FollowedTable;
        const rows = [...(tables.get(table)?.values() ?? [])];
        return { rows, urls: {}, cursor: "", done: true };
      }
      throw new Error(`Unexpected query: ${name}`);
    },
    async mutation(_reference: FunctionReference<"mutation">, _args: Record<string, unknown>) {
      return { ok: true };
    },
    watchQuery(reference: FunctionReference<"query">, args: Record<string, unknown>): ConvexWatchHandle {
      const name = getFunctionName(reference);
      const listeners = new Set<() => void>();
      const entry = {
        args,
        notify: () => {
          for (const fn of listeners) fn();
        },
      };
      watches.add(entry);
      return {
        localQueryResult() {
          if (!connected) return undefined;
          if (name === "comma/copy:follow") return followResult(args);
          return undefined;
        },
        onUpdate(cb) {
          listeners.add(cb);
          return () => {
            listeners.delete(cb);
            if (listeners.size === 0) watches.delete(entry);
          };
        },
      };
    },
    connectionState() {
      return { isWebSocketConnected: connected, connectionRetries: 0 };
    },
    subscribeToConnectionState(cb) {
      connListeners.add(cb);
      return () => { connListeners.delete(cb); };
    },
  };

  return {
    client,
    tables,
    upsert,
    remove,
    setConnected(next: boolean) {
      if (next === connected) return;
      connected = next;
      const state = { isWebSocketConnected: connected, connectionRetries: 0 };
      for (const cb of connListeners) cb(state);
      if (connected) notifyWatches();
    },
    /** Connected, but what changed can't be had, as after a push that broke it. */
    setLogRefused(next: boolean, words = "Server Error") {
      refusesLog = next ? words : null;
      notifyWatches();
    },
    raiseVersion() {
      version += 1;
      notifyWatches();
    },
    queriesServed: () => queriesServed,
    resetQueryCount: () => { queriesServed = 0; },
  };
}

/** Simple deterministic xorshift32 PRNG for reproducible randomized sync history tests. */
function makeRng(seed: number) {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

describe("convexDeviceServer", () => {
  test("rejects queries offline and on disconnect, keeps mutations pending, and re-emits watches on reconnect", async () => {
    let connected = true;
    const connSubs = new Set<(s: { isWebSocketConnected: boolean; connectionRetries: number }) => void>();
    const watchSubs = new Set<() => void>();
    let resolveQuery!: (v: unknown) => void;
    let resolveMutation!: (v: unknown) => void;
    const answer = { version: 1, place: [1], rows: [], urls: {}, more: false, refill: false };
    let watchVal: unknown = answer;

    const client: ConvexLikeClient = {
      query: () => new Promise((r) => { resolveQuery = r; }),
      mutation: () => new Promise((r) => { resolveMutation = r; }),
      watchQuery: () => ({
        localQueryResult: () => watchVal,
        onUpdate: (cb) => {
          watchSubs.add(cb);
          return () => { watchSubs.delete(cb); };
        },
      }),
      connectionState: () => ({ isWebSocketConnected: connected, connectionRetries: 0 }),
      subscribeToConnectionState: (cb) => {
        connSubs.add(cb);
        return () => { connSubs.delete(cb); };
      },
    };

    const server = convexDeviceServer(client, { fillPauseMs: 0 });
    const seenWatches: unknown[] = [];
    const stopWatch = server.watch("comma/copy:follow", { after: [0] }, (v) => seenWatches.push(v), () => {});
    expect(seenWatches).toEqual([answer]);

    const pendingQuery = server.query("comma/copy:follow", {});
    const pendingMut = server.mutate("comma/triage:settle", { conversationId: "c1" });

    // Disconnect drops the in-flight query but leaves the mutation pending.
    connected = false;
    for (const cb of connSubs) cb({ isWebSocketConnected: false, connectionRetries: 0 });
    await expect(pendingQuery).rejects.toThrow("The connection dropped");
    await expect(server.query("comma/copy:follow", {})).rejects.toThrow("Not connected");

    // Reconnect re-delivers current watch value and lets the pending mutation resolve.
    connected = true;
    watchVal = { ...answer };
    for (const cb of connSubs) cb({ isWebSocketConnected: true, connectionRetries: 0 });
    expect(seenWatches).toEqual([answer, answer]);

    resolveMutation("done");
    expect(await pendingMut).toBe("done");
    resolveQuery("ignored");

    // The first part of a change with too many rows for one answer ends where the copy already is.
    const isLevel = () => server.reads.hasTaken(server.reads.told()!);
    server.reads.setTaken([1]);
    expect(isLevel()).toBe(true);
    watchVal = { ...answer, within: { shard: 0, rows: 400 }, more: true };
    for (const cb of watchSubs) cb();
    expect(isLevel()).toBe(false);
    server.reads.setTaken([2]);
    expect(isLevel()).toBe(true);

    stopWatch();
    server.dispose();
    expect(server.connected()).toBe(false);
    expect(connSubs.size).toBe(0);
    expect(watchSubs.size).toBe(0);
  });
});

describe("native in-process device copy boot, offline reopen, and search", () => {
  test("fills on nativeStorage, delivers live follow updates, reopens cold offline with 0 queries, and searches accurately", async () => {
    const fs = makeMemoryFs();
    const srv = makeFakeConvexServer(true);

    srv.upsert("comma_conversations", makeConversationRow("c1", "Alice", 2_000, "Meet at the café with lemonade"));
    srv.upsert("comma_conversations", makeConversationRow("c2", "Bob", 1_000, "Dinner tonight"));
    srv.upsert("comma_messages", makeMessageRow({ id: "m1", conversationId: "c1", text: "Meet at the café with lemonade", dateCreated: 2_000 }));
    srv.upsert("comma_messages", makeMessageRow({ id: "m2", conversationId: "c1", text: "Secret retracted lemon", dateCreated: 2_500, retracted: true }));
    srv.upsert("comma_messages", makeMessageRow({ id: "m3", conversationId: "c1", text: "Loved lemon", dateCreated: 2_600, isTapback: true }));
    srv.upsert("comma_messages", makeMessageRow({ id: "m4", conversationId: "c2", text: "Dinner tonight at 8", dateCreated: 1_000, isFromMe: true }));

    // 1. Online boot fills and persists to nativeStorage.
    const first = await startNativeCopy(srv.client, { fs, fillPauseMs: 0 });
    const followedConvs: Answer[] = [];
    const stopFollow = first.copy.follow({ ask: "conversations" }, (a) => followedConvs.push(a));
    await first.copy.idle();

    expect(first.copy.status().filled).toBe(true);
    expect(first.copy.status().caughtUp).toBe(true);
    expect(followedConvs.length).toBeGreaterThanOrEqual(1);
    const convsOnline = await first.copy.ask({ ask: "conversations" });
    expect(convsOnline.complete).toBe(true);
    expect((convsOnline.value as Array<{ _id: string }>).map((c) => c._id)).toEqual(["c1", "c2"]);

    // Live change arrives through watch.
    srv.upsert("comma_messages", makeMessageRow({ id: "m5", conversationId: "c2", text: "Fresh lemon tart", dateCreated: 3_000 }));
    await first.copy.idle();

    stopFollow();
    first.dispose();

    // 2. Cold offline restart on the SAME native filesystem while disconnected: 0 network queries!
    srv.setConnected(false);
    srv.resetQueryCount();

    const offline = await startNativeCopy(srv.client, { fs, fillPauseMs: 0 });
    expect(srv.queriesServed()).toBe(0);
    expect(offline.copy.status().loaded).toBe(true);
    expect(offline.copy.status().filled).toBe(true);

    const convsOffline = await offline.copy.ask({ ask: "conversations" });
    expect(convsOffline.complete).toBe(true);
    expect((convsOffline.value as Array<{ _id: string }>).map((c) => c._id)).toEqual(["c1", "c2"]);

    const msgsOffline = await offline.copy.ask({ ask: "messages", conversationId: "c1", count: 20 });
    expect(msgsOffline.complete).toBe(true);
    expect(((msgsOffline.value as { rows: Array<{ _id: string }> }).rows).map((m) => m._id)).toEqual(["m1"]);

    // Search works offline: accent-insensitive ("cafe" matches "café"), substring ("lem" matches "lemonade" & "lemon"),
    // excludes retracted (m2) and tapback (m3), newest first (m5 before m1).
    const searchLem = await offline.copy.ask({ ask: "search", query: "lem", count: 10 });
    expect(searchLem.complete).toBe(true);
    const lemVal = searchLem.value as { rows: Array<{ _id: string }>; total: number; conversationIds: string[] };
    expect(lemVal.total).toBe(2);
    expect(lemVal.rows.map((r) => r._id)).toEqual(["m5", "m1"]);
    expect(lemVal.conversationIds).toEqual(["c2", "c1"]);

    const searchCafe = await offline.copy.ask({ ask: "search", query: "cafe", count: 10 });
    expect(searchCafe.complete).toBe(true);
    expect((searchCafe.value as { rows: Array<{ _id: string }> }).rows.map((r) => r._id)).toEqual(["m1"]);

    expect(srv.queriesServed()).toBe(0);
    offline.dispose();
  });

  test("whatever iOS clears from the folder, nothing incomplete is called complete, and it fills again", async () => {
    const srv = makeFakeConvexServer(true);
    for (const c of ["c1", "c2", "c3"]) {
      srv.upsert("comma_conversations", makeConversationRow(c, c, 1_000, "word"));
      for (let i = 0; i < 4; i++) srv.upsert("comma_messages", makeMessageRow({ id: `${c}-${i}`, conversationId: c, text: `word ${i}`, dateCreated: 1_000 + i }));
    }
    const start = (files: Map<string, Uint8Array>) => startNativeCopy(srv.client, {
      fs: makeMemoryFs(files), fillPauseMs: 0,
      after: (ms, run) => { const timer = setTimeout(run, Math.min(ms, 5)); return () => clearTimeout(timer); },
    });
    type Copy = Awaited<ReturnType<typeof start>>["copy"];
    const look = async (copy: Copy) => {
      const list = await copy.ask({ ask: "conversations" });
      const found = await copy.ask({ ask: "search", query: "word", count: 50 });
      const threads = await Promise.all(["c1", "c2", "c3"].map((conversationId) => copy.ask({ ask: "messages", conversationId, count: 50 })));
      return { complete: [list, found, ...threads].every((answer) => answer.complete), shown: JSON.stringify([list, found, ...threads].map((answer) => answer.value)) };
    };
    const settle = async (copy: Copy) => {
      for (let i = 0; i < 200 && !copy.status().caughtUp; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      await copy.idle();
    };
    const whole = new Map<string, Uint8Array>();
    const first = await start(whole);
    await settle(first.copy);
    const right = await look(first.copy);
    first.dispose();
    expect(right.complete).toBe(true);

    const random = makeRng(20261224);
    const names = [...whole.keys()];
    const cleared = [names, ...names.map((name) => [name]), ...Array.from({ length: 40 }, () => names.filter(() => random() < 0.5))];
    for (const gone of cleared) for (const whileOpen of [false, true]) {
      const files = new Map([...whole].map(([name, bytes]) => [name, bytes.slice()] as const));
      srv.setConnected(false);
      if (!whileOpen) for (const name of gone) files.delete(name);
      const again = await start(files);
      if (whileOpen) for (const name of gone) files.delete(name);
      const offline = await look(again.copy);
      if (offline.complete) expect({ gone, whileOpen, shown: offline.shown }).toEqual({ gone, whileOpen, shown: right.shown });
      srv.setConnected(true);
      await settle(again.copy);
      expect({ gone, whileOpen, ...await look(again.copy) }).toEqual({ gone, whileOpen, ...right });
      again.dispose();
    }
  }, 60_000);

  test("the app gets turns while a big copy is read at launch", async () => {
    const fs = makeMemoryFs();
    const srv = makeFakeConvexServer(true);
    for (let c = 0; c < 60; c++) for (let m = 0; m < 200; m++) {
      const row = makeMessageRow({ id: `m${c}-${m}`, conversationId: `c${c}`, text: "made up words ".repeat(20), dateCreated: m });
      srv.tables.get("comma_messages")!.set(row._id, row);
    }
    const first = await startNativeCopy(srv.client, { fs, fillPauseMs: 0 });
    await first.copy.idle();
    first.dispose();
    srv.setConnected(false);

    let turns = 0;
    let timer = setTimeout(function tick() { turns++; timer = setTimeout(tick, 0); }, 0);
    // A slow phone, whatever runs this: every look at the clock finds it 5 ms later.
    const realNow = Date.now;
    let clock = realNow();
    Date.now = () => (clock += 5);
    const again = await startNativeCopy(srv.client, { fs, fillPauseMs: 0 });
    // Search needs every message, so it answers once all of them have been read.
    const found = await again.copy.ask({ ask: "search", query: "words", count: 1 }).finally(() => {
      clearTimeout(timer);
      Date.now = realNow;
    });
    expect((found.value as { total: number }).total).toBe(12_000);
    expect(turns).toBeGreaterThan(10);
    again.dispose();
  });

  test("matches ground truth across 50 randomized sync histories with disconnects and restarts on nativeStorage", async () => {
    const WORDS = ["alpha", "bravo", "café", "delta", "lemon", "mango", "pixel", "zebra"];

    for (let seed = 1; seed <= 50; seed++) {
      const rng = makeRng(seed * 7919);
      const fs = makeMemoryFs();
      const srv = makeFakeConvexServer(true);

      // Ground-truth model of conversations & messages.
      const truthConvs = new Map<string, { lastMessageAt: number }>();
      const truthMsgs = new Map<string, { conversationId: string; text: string; dateCreated: number; created: number; retracted: boolean }>();

      const convIds = ["c1", "c2", "c3"];
      let ts = 10_000;
      for (const cid of convIds) {
        ts += 100;
        truthConvs.set(cid, { lastMessageAt: ts });
        srv.upsert("comma_conversations", makeConversationRow(cid, `User ${cid}`, ts, "seed"));
      }

      let current = await startNativeCopy(srv.client, { fs, fillPauseMs: 0 });
      await current.copy.idle();

      const steps = 6 + Math.floor(rng() * 6);
      for (let step = 0; step < steps; step++) {
        const roll = rng();
        const cid = convIds[Math.floor(rng() * convIds.length)]!;
        ts += 100;

        if (roll < 0.45) {
          // Insert a new message.
          const mid = `m-${seed}-${step}`;
          const w1 = WORDS[Math.floor(rng() * WORDS.length)]!;
          const w2 = WORDS[Math.floor(rng() * WORDS.length)]!;
          const text = `${w1} ${w2} #${step}`;
          truthMsgs.set(mid, { conversationId: cid, text, dateCreated: ts, created: ts, retracted: false });
          truthConvs.set(cid, { lastMessageAt: ts });
          srv.upsert("comma_conversations", makeConversationRow(cid, `User ${cid}`, ts, text));
          srv.upsert("comma_messages", makeMessageRow({ id: mid, conversationId: cid, text, dateCreated: ts, created: ts }));
        } else if (roll < 0.65 && truthMsgs.size > 0) {
          // Retract or delete an existing message.
          const keys = [...truthMsgs.keys()];
          const mid = keys[Math.floor(rng() * keys.length)]!;
          const old = truthMsgs.get(mid)!;
          if (rng() < 0.5) {
            old.retracted = true;
            srv.upsert("comma_messages", makeMessageRow({ id: mid, conversationId: old.conversationId, text: old.text, dateCreated: old.dateCreated, created: old.created, retracted: true }));
          } else {
            truthMsgs.delete(mid);
            srv.remove("comma_messages", mid);
          }
        } else if (roll < 0.82) {
          // Disconnect, mutate while offline, then reconnect.
          srv.setConnected(false);
          const mid = `off-${seed}-${step}`;
          const text = `${WORDS[Math.floor(rng() * WORDS.length)]!} offline`;
          truthMsgs.set(mid, { conversationId: cid, text, dateCreated: ts, created: ts, retracted: false });
          truthConvs.set(cid, { lastMessageAt: ts });
          srv.upsert("comma_conversations", makeConversationRow(cid, `User ${cid}`, ts, text));
          srv.upsert("comma_messages", makeMessageRow({ id: mid, conversationId: cid, text, dateCreated: ts, created: ts }));
          srv.setConnected(true);
        } else {
          // Restart the native copy from disk mid-history.
          await current.copy.idle();
          current.dispose();
          current = await startNativeCopy(srv.client, { fs, fillPauseMs: 0 });
        }
      }

      await current.copy.idle();

      // Verify conversations order matches ground truth.
      const convAns = await current.copy.ask({ ask: "conversations" });
      expect(convAns.complete).toBe(true);
      const expectedConvOrder = [...truthConvs.entries()]
        .sort((a, b) => b[1].lastMessageAt - a[1].lastMessageAt)
        .map(([id]) => id);
      expect((convAns.value as Array<{ _id: string }>).map((c) => c._id)).toEqual(expectedConvOrder);

      // Verify messages order per conversation matches ground truth.
      for (const cid of convIds) {
        const msgAns = await current.copy.ask({ ask: "messages", conversationId: cid, count: 100 });
        expect(msgAns.complete).toBe(true);
        const expectedMsgs = [...truthMsgs.entries()]
          .filter(([, m]) => m.conversationId === cid && !m.retracted)
          .sort((a, b) => b[1].dateCreated - a[1].dateCreated || b[1].created - a[1].created)
          .map(([id]) => id);
        expect((msgAns.value as { rows: Array<{ _id: string }> }).rows.map((r) => r._id)).toEqual(expectedMsgs);
      }

      // Verify search for a chosen word matches ground truth (order + total).
      const probeWord = WORDS[seed % WORDS.length]!;
      const probeFolded = fold(probeWord);
      const expectedMatches = [...truthMsgs.entries()]
        .filter(([, m]) => !m.retracted && fold(m.text).includes(probeFolded))
        .sort((a, b) => b[1].dateCreated - a[1].dateCreated || b[1].created - a[1].created || (a[0] < b[0] ? 1 : -1))
        .map(([id]) => id);

      const searchAns = await current.copy.ask({ ask: "search", query: probeWord, count: 100 });
      expect(searchAns.complete).toBe(true);
      const searchVal = searchAns.value as { rows: Array<{ _id: string }>; total: number };
      expect(searchVal.total).toBe(expectedMatches.length);
      expect(searchVal.rows.map((r) => r._id)).toEqual(expectedMatches);

      current.dispose();
    }
  });
});

describe("phone timings read helper", () => {
  test("reads AsyncStorage timings and summarizes percentiles cleanly", async () => {
    const store = new Map<string, string>();
    store.set(
      TIMINGS_KEY,
      JSON.stringify({
        version: 1,
        days: {
          "2026-12-23": { open: [40, 20, 80, 100, 60], search: [5, 10] },
        },
      }),
    );

    const timings = await readTimings({
      getItem: async (k) => store.get(k) ?? null,
      setItem: async (k, v) => { store.set(k, v); },
    });
    expect(summarizeWaits(timings, "open")).toEqual({ count: 5, p50Ms: 60, p75Ms: 80, maxMs: 100 });
    expect(summarizeWaits(timings, "wake")).toEqual({ count: 0, p50Ms: null, p75Ms: null, maxMs: null });
  });
});

const soon = (ms: number, run: () => void) => { const timer = setTimeout(run, Math.min(ms, 5)); return () => clearTimeout(timer); };
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(done()).toBe(true);
}

test("on the iPhone too, a copy that stays behind gives way wherever the server has answered, and stays for the rest", async () => {
  signIn.set("answered");
  const srv = makeFakeConvexServer();
  srv.upsert("comma_conversations", makeConversationRow("c0001", "Alex", 1_000, "Hi"));
  const fs = makeMemoryFs();
  const first = await startNativeCopy(srv.client, { fs, fillPauseMs: 0, after: soon });
  await until(() => first.link.status().caughtUp);
  first.dispose();

  srv.setLogRefused(true);
  const { link, dispose } = await startNativeCopy(srv.client, { fs, fillPauseMs: 0, after: soon });
  const fallback = fakeServer();
  const runtime = runtimeForLink(link, { server: fallback.answers, after: soon });
  const list = { ask: "conversations" } as const;
  const question = JSON.stringify(list);
  runtime.subscribeFollow(question, () => undefined);
  await until(() => runtime.getFollow(question)?.complete === true);
  await until(() => fallback.following().length > 0);
  expect(link.status()).toMatchObject({ filled: true, caughtUp: false });
  expect(runtime.getFollow(question)?.complete, "for a question the server has not answered yet").toBe(true);
  fallback.say(list, [{ _id: "server-list" }]);
  expect(runtime.getFollow(question)?.value).toEqual([{ _id: "server-list" }]);

  srv.setLogRefused(false);
  await until(() => link.status().caughtUp && fallback.following().length === 0);
  srv.setConnected(false);
  await until(() => !link.status().caughtUp);
  expect(runtime.isCopyReady()).toBe(true);
  runtime.dispose();
  dispose();
});

/** An iPhone whose disk the test can hold up, so that a change has reached the app and its copy has yet to take it in. */
async function iPhoneWithAHeldDisk() {
  signIn.set("answered");
  const srv = makeFakeConvexServer();
  srv.upsert("comma_conversations", makeConversationRow("c0001", "Alex", 1_000, "Hi"));
  srv.upsert("comma_messages", makeMessageRow({ id: "m1", conversationId: "c0001", text: "still there", dateCreated: 1_000 }));
  srv.upsert("comma_messages", makeMessageRow({ id: "m2", conversationId: "c0001", text: "soon unsent", dateCreated: 1_001 }));
  const fs = makeMemoryFs();
  let held: Promise<void> | null = null;
  let release = () => {};
  const started = await startNativeCopy(srv.client, { fs: { ...fs, writeBytes: async (...args) => { await held; await fs.writeBytes(...args); } }, fillPauseMs: 0, after: soon });
  await until(() => started.link.status().caughtUp);
  const question = JSON.stringify({ ask: "messages", conversationId: "c0001", count: 50 });
  const runtime = runtimeForLink(started.link, {
    connection: {
      connected: () => srv.client.connectionState().isWebSocketConnected,
      onChange: (run) => srv.client.subscribeToConnectionState(run),
    },
  });
  return {
    ...started, srv, question, runtime,
    dispose: () => { runtime.dispose(); started.dispose(); },
    texts: () => (runtime.getFollow(question)?.value as { rows: { text: string }[] } | undefined)?.rows.map(({ text }) => text) ?? null,
    hold: () => { held = new Promise((resolve) => { release = () => { held = null; resolve(); }; }); },
    release: () => release(),
    unsend: () => srv.upsert("comma_messages", makeMessageRow({ id: "m2", conversationId: "c0001", text: "", dateCreated: 1_001, retracted: true })),
  };
}

test("on the iPhone a conversation can be opened while the copy is taking in a change", async () => {
  const phone = await iPhoneWithAHeldDisk();
  // A copy is no link: what it keeps to itself has the names of what the screens ask a link. Types only, so `typecheck` fails if this changes.
  const isNoLink: typeof phone.copy extends CopyLink ? false : true = true;
  expect(isNoLink).toBe(true);
  phone.hold();
  phone.unsend();
  await new Promise((resolve) => setTimeout(resolve, 20));
  phone.runtime.subscribeFollow(phone.question, () => undefined);
  phone.release();
  await until(() => phone.texts()?.length === 1);
  expect(phone.texts()).toEqual(["still there"]);
  phone.dispose();
});

test("on the iPhone too, a conversation opened just after a change shows nothing older, and none older when the connection goes right then", async () => {
  for (const cut of [false, true]) {
    const phone = await iPhoneWithAHeldDisk();
    const seen: (string[] | null)[] = [];
    phone.hold();
    phone.unsend();
    phone.runtime.subscribeFollow(phone.question, () => { seen.push(phone.texts()); });
    if (cut) phone.srv.setConnected(false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect({ cut, texts: phone.texts() }).toEqual({ cut, texts: null });
    phone.release();
    await until(() => phone.texts() !== null);
    expect({ cut, seen: seen.filter((texts) => texts?.includes("soon unsent")), texts: phone.texts() }).toEqual({ cut, seen: [], texts: ["still there"] });
    phone.dispose();
  }
});

test("an iPhone that has reached nobody to sign in with keeps its copy, however often its reads are refused", async () => {
  const srv = makeFakeConvexServer();
  srv.upsert("comma_conversations", makeConversationRow("c0001", "Alex", 1_000, "Hi"));
  const fs = makeMemoryFs();
  const first = await startNativeCopy(srv.client, { fs, fillPauseMs: 0, after: soon });
  await until(() => first.link.status().caughtUp);
  first.dispose();

  // Convex says the same to a read without a sign-in as to one by somebody who may not read. `soon` makes each minute 5 ms.
  srv.setLogRefused(true, "[CONVEX Q(comma/copy:follow)] Server Error Uncaught ConvexError: Unauthorized");
  signIn.set("unreachable");
  const { link, dispose } = await startNativeCopy(srv.client, { fs, fillPauseMs: 0, after: soon });
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(link.status().filled).toBe(true);
  expect((await link.ask({ ask: "conversations" })).complete).toBe(true);

  signIn.set("answered");
  await until(() => !link.status().filled);
  dispose();
});

// Starting the app's own copy means standing in for its modules, and those stay replaced for the rest of a process.
const ALONE = "on the iPhone, Today's saved ranking goes when the copy erases itself";
const isAlone = process.env.COMMA_NATIVE_BOOT_CHILD === "1";
test.if(!isAlone)(ALONE, async () => {
  const child = Bun.spawn([process.execPath, "test", import.meta.filename, "-t", ALONE], {
    cwd: import.meta.dir, env: { ...process.env, COMMA_NATIVE_BOOT_CHILD: "1" }, stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ exit, output: exit ? stdout + stderr : "" }).toEqual({ exit: 0, output: "" });
}, 20_000);
test.if(isAlone)(ALONE, async () => {
  const srv = makeFakeConvexServer();
  srv.upsert("comma_conversations", makeConversationRow("c0001", "Alex", 1_000, "Hi"));
  const kept = new Map<string, string>([
    ["imsg.drafts.v2", "an unsent draft"],
    ["comma.sideBySide.v1", '{"version":1}'],
  ]);
  const items = {
    getItem: async (key: string) => kept.get(key) ?? null,
    setItem: async (key: string, value: string) => { kept.set(key, value); },
    removeItem: async (key: string) => { kept.delete(key); },
  };
  const native = { ...await import("./native-storage") };
  const fs = makeMemoryFs();
  mock.module("@react-native-async-storage/async-storage", () => ({ default: items }));
  mock.module("react-native", () => ({ AppState: { addEventListener: () => ({ remove: () => undefined }) } }));
  mock.module("@/lib/identity", () => ({ convexClient: srv.client }));
  mock.module("./native-storage", () => ({ ...native, nativeStorage: () => native.nativeStorage(fs) }));
  const { getCachedTodayRow, noteTodaySnapshot, setTodaySnapshotStorageForTests, TODAY_SNAPSHOT_KEY } = await import("@/lib/today-snapshot");
  setTodaySnapshotStorageForTests(items);
  const { bootCopy } = await import("./boot.native");

  const link = await bootCopy(srv.client);
  await until(() => !kept.has("comma.sideBySide.v1"));
  await until(() => link.status().caughtUp);
  noteTodaySnapshot("2026-12-24", null);
  await until(() => kept.has(TODAY_SNAPSHOT_KEY));

  srv.raiseVersion();
  await until(() => !kept.has(TODAY_SNAPSHOT_KEY));
  expect(getCachedTodayRow("2026-12-24")).toBeUndefined();
  expect(kept.get("imsg.drafts.v2")).toBe("an unsent draft");

  // It has filled again, so the server still answers this device, and the next ranking is kept.
  await until(() => link.status().caughtUp && link.status().filled);
  noteTodaySnapshot("2026-12-25", null);
  await until(() => kept.has(TODAY_SNAPSHOT_KEY));
  link.dispose?.();
}, 20_000);

/**
 * The device's copy (apps/imsg/client/src/device-copy) against the real functions: random histories written by the
 * real mutations, with the connection, the disk and the app failing in between. Once a history goes quiet, every
 * answer must equal the server's own.
 */
import { makeFunctionReference, type FunctionReference } from "convex/server";
import { compareValues as convexOrder } from "convex/values";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createDeviceCopy } from "../../apps/imsg/client/src/device-copy";
import { fakeIndexedDb } from "../../apps/imsg/client/src/device-copy/indexed-db.fixture";
import { Lines } from "../../apps/imsg/client/src/device-copy/lines";
import { compareValues, Table } from "../../apps/imsg/client/src/device-copy/local-db";
import { toldTo } from "../../apps/imsg/client/src/device-copy/place";
import type { DeviceCopy, DeviceServer, DeviceStorage, Question, StoredWrite } from "../../apps/imsg/client/src/device-copy/port";
import { SAVED_LIST } from "../../apps/imsg/client/src/device-copy/saved-list";
import { openDatabase, webStorage } from "../../apps/imsg/client/src/device-copy/web-storage";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { ALLOWED_EMAIL } from "../_lib/authed";
import schema from "../schema";
import { normalizeModules } from "../test-utils.vitest";

import { loggedDb } from "./changeLog";
import { SHARDS } from "./followed";

const modules = normalizeModules(import.meta.glob("../**/*.*s"), import.meta.url);
const NOW = Date.UTC(2026, 11, 23, 12);
const SELF = "+15550009999";

// convex-test runs scheduled functions on timers, outside any transaction of ours, so those timers never fire.
const realTimeout = globalThis.setTimeout;
beforeEach(() => vi.useFakeTimers({ toFake: ["Date", "setTimeout"], now: NOW }));
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
};

const tick = (ms = 0) => new Promise((resolve) => realTimeout(resolve, ms));

/** Answers the server was asked for on a watch, and how many of them have come back. */
const asks = { begun: 0, over: 0 };

function world(random: () => number = () => 0.5) {
  const t = convexTest(schema, modules);
  const me = t.withIdentity({ subject: "me", email: ALLOWED_EMAIL });
  const connections = new Set<{ up: boolean; push: () => Promise<void> }>();
  /** Every moment a device was told about, as the server's own answers looked then, in order. */
  const moments: { at: number; said: Record<string, string> }[] = [];
  const misfiled = { count: 0 };
  const tracked: Question[] = [{ ask: "conversations" }];
  const moment = async () => Object.fromEntries(await Promise.all(tracked.map(async (question) => [JSON.stringify(question), textOf(await serverSays({ me }, question))] as const)));

  /** How many lines the server's log has. */
  const written = async () => (await me.query(api.comma.copy.follow, {})).place.reduce((sum, seq) => sum + seq, 0);

  /** One device's connection. `late` keeps some answers back and delivers them after newer ones. */
  const connect = (late = false) => {
    const watches = new Map<number, { name: string; args: Record<string, unknown>; onValue: (value: unknown) => void; onError: (error: Error) => void; last: string | null }>();
    const listeners = new Set<() => void>();
    let next = 0;
    const state = { late, fills: 0, up: true, fail: 0, refuse: null as string | null, denied: false, slow: null as Promise<void> | null, held: [] as (() => void)[], push: async () => {}, watching: () => watches.size };
    const query = async (name: string, args: Record<string, unknown>) => {
      if (!state.up || state.fail-- > 0) throw new Error("no connection");
      if (state.denied) throw new Error("Unauthorized");
      if (name === "comma/copy:fill") state.fills++;
      state.fail = Math.max(0, state.fail);
      const ask = async () => JSON.parse(JSON.stringify(await me.query(makeFunctionReference(name) as FunctionReference<"query">, args))) as unknown;
      if (name !== "comma/copy:follow") return await ask();
      for (;;) {
        // The answer counts only if nothing was written while this looked. The log tells: a message that came and was
        // unsent meanwhile leaves the lists as they were.
        const before = await written();
        const said = await moment();
        const answer = await ask();
        if (await written() !== before) continue;
        // Two devices can ask at once and be answered out of turn, so a moment is filed by its place in the log.
        const at = (answer as { place: number[] }).place.reduce((sum, seq) => sum + seq, 0);
        const after = moments.findIndex((moment) => moment.at > at);
        moments.splice(after < 0 ? moments.length : after, 0, { at, said });
        if (after >= 0) misfiled.count++;
        return answer;
      }
    };
    const answer = async (id: number) => {
      asks.begun++;
      try { await tell(id); } finally { asks.over++; }
    };
    const tell = async (id: number) => {
      if (state.slow) await state.slow;
      const watch = watches.get(id);
      if (!watch || !state.up) return;
      if (state.denied) return watch.onError(new Error("Unauthorized"));
      const value = await query(watch.name, watch.args).catch(() => undefined);
      const text = JSON.stringify(value);
      if (value === undefined || !watches.has(id) || text === watch.last) return;
      watch.last = text;
      if (state.late && random() < 0.3) state.held.push(() => watch.onValue(value));
      else {
        watch.onValue(value);
        if (state.late && random() < 0.2) watch.onValue(JSON.parse(text));
      }
      if (state.late && random() < 0.5) for (const deliver of state.held.splice(0)) deliver();
    };
    state.push = async () => { await Promise.all([...watches.keys()].map(answer)); };
    const server: DeviceServer = {
      query,
      watch: (name, args, onValue, onError) => {
        const id = next++;
        watches.set(id, { name, args, onValue, onError, last: null });
        void answer(id);
        return () => { watches.delete(id); };
      },
      mutate: async (name, args) => {
        if (state.refuse) throw new Error(state.refuse);
        const result = await me.mutation(makeFunctionReference(name) as FunctionReference<"mutation">, args);
        void state.push();
        return result;
      },
      connected: () => state.up,
      onConnection: (run) => { listeners.add(run); return () => { listeners.delete(run); }; },
    };
    connections.add(state);
    return Object.assign(state, {
      server,
      set: async (up: boolean) => {
        state.up = up;
        for (const watch of watches.values()) watch.last = null;
        for (const listener of listeners) listener();
        if (up) await state.push();
      },
    });
  };
  return { t, me, connect, moments, tracked, misfiled };
}

function disk() {
  const data = new Map<string, Uint8Array>();
  const others = new Set<() => void>();
  const at = (store: string, key: string) => `${store}\n${key}`;
  /** One window's view of the disk. After `crash`, nothing it does reaches the disk. */
  const open = () => {
    const state = { crashed: false, crashNext: false, full: false, cleared: 0, messageReads: 0 };
    const storage: DeviceStorage = {
      get: async (store, key) => { if (store === "messages") state.messageReads++; await tick(); return data.get(at(store, key)) ?? null; },
      entries: async (store) => [...data].filter(([key]) => key.startsWith(`${store}\n`)).map(([key, value]) => [key.slice(store.length + 1), value]),
      commit: async (writes: readonly StoredWrite[], only?: StoredWrite) => {
        await tick();
        if (state.crashed || state.crashNext) { state.crashed = true; return await new Promise<boolean>(() => {}); }
        if (state.full) throw new Error("QuotaExceededError");
        if (only) {
          const now = data.get(at(only.store, only.key)) ?? null;
          if (now !== only.value && String(now) !== String(only.value)) return false;
        }
        for (const { store, key, value } of writes) if (value) data.set(at(store, key), value); else data.delete(at(store, key));
        return true;
      },
      clear: async () => { state.cleared++; if (!state.crashed) data.clear(); },
      tellOthers: () => { for (const other of others) other(); },
      onOthers: (run) => { others.add(run); return () => { others.delete(run); }; },
    };
    return Object.assign(state, { storage });
  };
  return { data, open };
}

function frozen<Value>(value: Value): Value {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(frozen);
  }
  return value;
}

/**
 * Every time a list uses a line it remembered, makes that line from nothing as well, and says which differ. Nobody may
 * change a remembered line either, so all of them are frozen.
 */
function checkedLines() {
  const wrong: string[] = [];
  const checks: Promise<void>[] = [];
  let used = 0;
  const real = Lines.prototype.get;
  const spy = vi.spyOn(Lines.prototype, "get").mockImplementation(function (this: Lines, id, source, make) {
    const had = this.has(id);
    const line = real.call(this, id, source, make).then(frozen) as ReturnType<typeof make>;
    if (had) checks.push(Promise.all([line, make(source)]).then(([kept, made]) => {
      // Forgotten meanwhile: a change landed, and the list that asked is not used.
      if (!this.has(id)) return;
      used++;
      if (textOf(kept) !== textOf(made)) wrong.push(`${id}: ${textOf(kept)} is now ${textOf(made)}`);
    }, () => {}));
    return line;
  });
  return { settle: async () => { while (checks.length) await Promise.all(checks.splice(0)); return { wrong, used }; }, stop: () => spy.mockRestore() };
}

const plain = { seal: async (bytes: Uint8Array) => bytes, open: async (bytes: Uint8Array) => bytes };
/** Waits are cut short: a test's ten seconds pass in a few milliseconds. */
const after = (ms: number, run: () => void) => { const timer = realTimeout(run, ms / 500); return () => clearTimeout(timer); };

/**
 * Holds every pause within a list until the test lets it go on. A pause ends with a message the copy sends itself, which
 * is held here, or with a timer of 0 ms, which the test's own `after` leaves out.
 */
function heldPauses() {
  const turns: (() => void)[] = [];
  vi.stubGlobal("MessageChannel", class {
    port1 = { onmessage: null as (() => void) | null, close: () => {} };
    port2 = { postMessage: () => { turns.push(() => this.port1.onmessage?.()); } };
  });
  return turns;
}

type World = ReturnType<typeof world>;

/** So many new messages in one conversation, in one change. */
async function bulk(w: World, chat: ReturnType<typeof life>["chats"][number], count: number, at: number): Promise<void> {
  await w.t.mutation(internal.comma.internal.upsertMessages, { messages: Array.from({ length: count }, (_, i) => ({ guid: `bulk ${at + i}`, conversationId: chat.id, dateCreated: NOW + at + i, isFromMe: true, text: `row ${at + i}`, edited: false, retracted: false,
    isGroupEvent: false, mentions: [], attachmentGuids: [], sourceVersion: 1, imessage: { chatGuid: chat.guids[0]!, service: "iMessage" as const, error: 0, isAssociatedMessage: false } })) as never });
}

const everything = { numItems: 100_000, cursor: null };
/** What the server says to each question, in the shape the copy answers. */
async function serverSays({ me }: Pick<World, "me">, question: Question): Promise<unknown> {
  switch (question.ask) {
    case "conversations": return (await me.query(api.comma.queries.listConversations, { paginationOpts: everything })).page;
    case "emailThreads": return (await me.query(api.comma.queries.listEmailThreads, { paginationOpts: everything })).page;
    case "conversation": return await me.query(api.comma.queries.getConversation, { conversationId: question.conversationId });
    case "messages": {
      const { page, isDone } = await me.query(api.comma.queries.listMessages, { conversationId: question.conversationId, paginationOpts: { numItems: question.count, cursor: null } });
      return { rows: page, done: isDone };
    }
    case "window": { const { ask: _, ...args } = question; return await me.query(api.comma.history.messageWindow, args); }
    case "search": throw new Error("checked apart");
  }
}
const seen = (value: unknown) => JSON.parse(JSON.stringify(value, (key, inner: unknown) => key === "historyId" ? undefined : inner)) as unknown;
/** The same answer always gives the same text, whatever order its fields are in. */
const textOf = (value: unknown) => JSON.stringify(seen(value), (_, inner: unknown) => inner !== null && typeof inner === "object" && !Array.isArray(inner)
  ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1))) : inner);

/** An older answer also makes a copy say that it has caught up, and it then asks again from there. So no answer may be on its way. */
async function quiet(copy: DeviceCopy) {
  for (let i = 0; i < 2_000; i++) {
    const { begun, over } = asks;
    await copy.idle();
    if (begun === over && begun === asks.begun && copy.status().caughtUp && copy.status().filled) return;
    await tick(1);
  }
  throw new Error(`The copy never caught up: ${JSON.stringify(copy.status())}`);
}

async function expectSame(w: World, copy: DeviceCopy) {
  const conversations = await w.t.run(async (ctx) => (await ctx.db.query("comma_conversations").collect()).map((row) => row._id as string));
  const questions: Question[] = [{ ask: "conversations" }, { ask: "emailThreads" },
    ...conversations.flatMap((conversationId): Question[] => [
      { ask: "conversation", conversationId }, { ask: "messages", conversationId, count: 100_000 }, { ask: "messages", conversationId, count: 3 },
      { ask: "window", conversationId, around: NOW + 40_000 },
    ])];
  // Convex can't tell that a full page was the last one. The copy can, and then already adds a thread's root, which the
  // server gives with its next, empty page. So of a short page only the rows it was asked for are compared.
  const page = (question: Question, value: unknown) => question.ask === "messages" && question.count === 3
    ? (seen(value) as { rows: unknown[] }).rows.slice(0, 3) : seen(value);
  for (const question of questions) {
    const [answer, truth] = [await copy.ask(question), await serverSays(w, question)];
    expect({ question, complete: answer.complete, value: page(question, answer.value) }).toEqual({ question, complete: true, value: page(question, truth) });
  }
  const texts = await w.t.run(async (ctx) => (await ctx.db.query("comma_messages").collect())
    .filter((row) => !row.retracted && !row.isTapback && !row.imessage?.isAssociatedMessage && /o/i.test(row.text)).map((row) => row._id as string).sort());
  const found = await copy.ask({ ask: "search", query: "O", count: 100_000 });
  expect((found.value as { rows: { _id: string }[] }).rows.map((row) => row._id).sort()).toEqual(texts);
  expect((found.value as { total: number }).total).toBe(texts.length);
}

/** Random things the server hears, through its real mutations. */
function life({ t, me }: World, random: () => number) {
  const pick = <T>(from: readonly T[]) => from[Math.floor(random() * from.length)]!;
  const chats: { key: string; guids: string[]; id: Id<"comma_conversations">; people: string[]; group: boolean }[] = [];
  const sent: { guid: string; chat: (typeof chats)[number]; version: number; at: number; fromMe: boolean; text: string }[] = [];
  let clock = 0;
  let moves = 0;
  const chatInput = (chat: Pick<(typeof chats)[number], "key" | "guids" | "people" | "group">) => ({
    conversationKey: chat.key, chats: chat.guids.map((chatGuid) => ({ chatGuid, lastMessageAt: NOW })), displayName: chat.group ? "Group" : chat.people[0]!, rawDisplayName: "",
    isGroup: chat.group, participants: chat.people.map((address) => ({ address, name: null })), isSpam: false, hasGroupPhoto: false, lastMessageAt: NOW,
  });
  const post = async (message: (typeof sent)[number], patch: Record<string, unknown> = {}, tapback?: Record<string, unknown>) => await t.mutation(internal.comma.internal.upsertMessages, { messages: [{
    guid: message.guid, conversationId: message.chat.id, dateCreated: message.at, isFromMe: message.fromMe, text: message.text, edited: false, retracted: false,
    isGroupEvent: false, mentions: [], attachmentGuids: [], sourceVersion: message.version, ...(message.fromMe ? {} : { sender: { address: message.chat.people[0]!, name: null } }),
    ...patch, imessage: { chatGuid: message.chat.guids[0]!, service: "iMessage" as const, error: 0, isAssociatedMessage: tapback !== undefined, ...(tapback ? { tapback } : {}) },
  } as never] });
  const words = ["hello", "tomorrow", "ok", "lemon", "Café", "no", "good", "ticket"];
  const does = {
    async chat() {
      const n = chats.length;
      const group = random() < 0.3;
      const people = Array.from({ length: group ? 3 : 1 }, (_, i) => `+1555${String(1_000_000 + n * 10 + i)}`);
      const chat = { key: group ? `g:${n}` : `dm:${people[0]}`, guids: [group ? `iMessage;+;chat${n}` : `iMessage;-;${people[0]}`], people, group };
      const ids = await t.mutation(internal.comma.internal.upsertConversations, { conversations: [chatInput(chat)] });
      chats.push({ ...chat, id: ids[chat.guids[0]!]! });
      await does.message();
    },
    async message() {
      if (!chats.length) return await does.chat();
      clock += random() < 0.15 ? 0 : Math.floor(random() * 5_000);
      const message = { guid: `m${sent.length}`, chat: pick(chats), version: sent.length * 100 + 1, at: NOW + clock, fromMe: random() < 0.4, text: `${pick(words)} ${pick(words)}` };
      sent.push(message);
      await post(message);
    },
    async edit() { if (!sent.length) return; const message = pick(sent); message.version++; message.text = `${pick(words)} edited`; await post(message, { edited: true }); },
    /** An older version arriving late, which the server ignores. */
    async stale() { if (!sent.length) return; const message = pick(sent); await post({ ...message, version: message.version - 1, text: "older text" }); },
    async unsend() { if (!sent.length) return; const message = pick(sent); message.version++; await post(message, { retracted: true, text: "" }); },
    async react() {
      if (!sent.length) return;
      const target = pick(sent);
      const tapback = { guid: `t${Math.floor(random() * 1e9)}`, chat: target.chat, version: 1, at: NOW + clock, fromMe: random() < 0.5, text: "" };
      await post(tapback, {}, { targetGuid: target.guid, reaction: pick(["love", "like"]), remove: random() < 0.3 });
    },
    async attach() {
      if (!sent.length) return;
      const message = pick(sent);
      await t.mutation(internal.comma.internal.upsertAttachments, { attachments: [{ guid: `a${Math.floor(random() * 1e9)}`, messageGuid: message.guid, conversationId: message.chat.id,
        hideAttachment: random() < 0.1, sourceVersion: 1, imessage: { isSticker: false, isOnDisk: true } }] });
    },
    async rename() {
      if (!chats.length) return;
      const address = pick(pick(chats).people);
      const display_name = `${pick(["Ann", "Bo", "Cy"])} ${Math.floor(random() * 100)}`;
      const known = await t.run(async (ctx) => (await ctx.db.query("identities").withIndex("by_normalized", (q) => q.eq("normalized", address)).collect()).find((row) => row.person_id)?.person_id ?? null);
      if (known) await me.mutation(api.identity.mutations.renamePerson, { personId: known, display_name });
      else await me.mutation(api.identity.mutations.createPerson, { handle: address, display_name });
    },
    async settle() { if (chats.length) await me.mutation(api.comma.triage.settle, { conversationId: pick(chats).id }).catch(() => undefined); },
    async unsettle() { if (chats.length) await me.mutation(api.comma.triage.unsettle, { conversationId: pick(chats).id }).catch(() => undefined); },
    async pin() { if (chats.length) await me.mutation(api.comma.triage.setPinned, { conversationId: pick(chats).id, pinned: random() < 0.5 }).catch(() => undefined); },
    async unread() { if (chats.length) await me.mutation(api.comma.triage.markUnread, { conversationId: pick(chats).id }).catch(() => undefined); },
    /** What Milad keeps of a person or a group. */
    async crm() {
      if (!chats.length) return;
      const chat = pick(chats);
      const tag = pick(["vip", "venue"]);
      const people = await t.run(async (ctx) => (await ctx.db.query("people").collect()).filter((row) => !row.merged_into).map((row) => row._id));
      const personId = people.length ? pick(people) : null;
      const what = random();
      if (chat.group) {
        if (what < 0.6) await me.mutation(api.identity.crm.setChatFavorite, { conversationId: chat.id, is_favorite: random() < 0.6 } as never).catch(() => undefined);
        else await me.mutation(random() < 0.6 ? api.identity.crm.addChatTag : api.identity.crm.removeChatTag, { conversationId: chat.id, tag } as never).catch(() => undefined);
      } else if (personId) {
        if (what < 0.6) await me.mutation(api.identity.crm.setFavorite, { personId, is_favorite: random() < 0.6 });
        else await me.mutation(random() < 0.6 ? api.identity.crm.addTag : api.identity.crm.removeTag, { personId, tag });
      }
    },
    /** Two one-to-one chats turn out to be one person's. */
    async merge() {
      const singles = chats.filter((chat) => !chat.group);
      if (singles.length < 2) return;
      const [keep, gone] = singles as [(typeof chats)[number], (typeof chats)[number]];
      keep.guids = [...new Set([...keep.guids, ...gone.guids])];
      const ids = await t.mutation(internal.comma.internal.upsertConversations, { conversations: [chatInput(keep)] });
      keep.id = ids[keep.guids[0]!]!;
      chats.splice(chats.indexOf(gone), 1);
      for (const message of sent) if (message.chat === gone) message.chat = keep;
    },
    async remove() {
      if (chats.length < 2) return;
      const chat = pick(chats);
      chats.splice(chats.indexOf(chat), 1);
      for (let i = sent.length - 1; i >= 0; i--) if (sent[i]!.chat === chat) sent.splice(i, 1);
      for (const chatGuid of chat.guids) {
        for (let page: { done: boolean; phase?: never; cursor?: string } = { done: false }; !page.done;) {
          page = await t.mutation(internal.comma.deletions.deleteChat, { chatGuid, ...(page.phase ? { phase: page.phase } : {}), ...(page.cursor ? { cursor: page.cursor } : {}) }) as never;
        }
      }
    },
    /** Slack reads arrive in any order, so a message can be stored in its channel and belong in a thread, or the other way round. */
    async slack() {
      const accountId = await t.run(async (ctx) => (await ctx.db.query("comma_accounts").collect()).find((row) => row.platform === "slack")?._id
        ?? await ctx.db.insert("comma_accounts", { platform: "slack", externalId: "T1", label: "Slack", selfHandles: ["slack:U0ME"], health: "ok", createdAt: 1 }));
      const homes = async () => new Map((await t.run(async (ctx) => await ctx.db.query("comma_messages").collect())).filter((row) => row.platform === "slack").map((row) => [row.guid, row.conversationId]));
      const before = await homes();
      const at = (n: number) => `${Math.floor(NOW / 1000) + n}.000000`;
      const said = (ts: string, threadTs?: string) => ({ ts, user: pick(["U0SAM", "U0ME"]), text: `${pick(words)} slack`, ...(threadTs ? { threadTs } : {}),
        ...(random() < 0.3 ? { editedTs: at(100 + Math.floor(random() * 1_000)) } : {}) });
      const root = at(Math.floor(random() * 2));
      const reply = said(at(10 + Math.floor(random() * 4)), random() < 0.6 ? root : undefined);
      const inThread = random() < 0.5;
      await t.mutation(internal.comma.slackSync.ingestBatch, { accountId, users: [{ id: "U0SAM", name: "Sam" }], conversations: [{
        ref: inThread ? { type: "thread", channel: "C0A", threadTs: root } : { type: "channel", channel: "C0A" }, name: "bookings",
        messages: [...(random() < 0.5 ? [said(root, random() < 0.5 ? root : undefined)] : []), reply],
      }] });
      const now = await homes();
      moves += [...before].filter(([guid, home]) => now.get(guid) !== home).length;
    },
    async mail() {
      const accountId = await t.run(async (ctx) => (await ctx.db.query("comma_accounts").collect()).find((row) => row.platform === "gmail")?._id
        ?? await ctx.db.insert("comma_accounts", { platform: "gmail", externalId: SELF, label: "Mail", selfHandles: ["me@example.test"], health: "ok", createdAt: 1 }));
      const thread = `thread-${Math.floor(random() * 3)}`;
      clock += 1_000;
      await t.mutation(internal.comma.gmailSync.ingestThread, { accountId, threadId: thread, quiet: false, historyId: String(100 + clock), messages: [{
        id: `${thread}-${Math.floor(random() * 4)}`, threadId: thread, internalDate: NOW + clock, labelIds: random() < 0.8 ? ["INBOX", "UNREAD"] : [], from: { address: "sender@example.test", name: "Sender" },
        to: [{ address: "me@example.test", name: null }], cc: [], subject: "Subject", snippet: "s", bulk: false, text: `${pick(words)} mail`, model: {}, html: `<p>${pick(words)}</p>`,
      }] });
    },
  };
  const names = Object.keys(does) as (keyof typeof does)[];
  const weights: Partial<Record<keyof typeof does, number>> = { message: 6, react: 3, edit: 2, mail: 2, slack: 4, crm: 3 };
  const bag = names.flatMap((name) => Array.from({ length: weights[name] ?? 1 }, () => name));
  const done: Partial<Record<keyof typeof does, number>> = {};
  return { done, chats, sent, does, moved: () => moves, step: async () => { const name = pick(bag); done[name] = (done[name] ?? 0) + 1; await does[name](); } };
}

/** Everything a window shows as complete must be a moment the server was in, and time in it never runs backwards. */
function watchScreen(w: World, copy: DeviceCopy) {
  const wrong: string[] = [];
  const stops = w.tracked.map((question) => {
    const key = JSON.stringify(question);
    let shown = -1;
    return copy.follow(question, (answer) => {
      if (!answer.complete) return;
      const text = textOf(answer.value);
      const places = w.moments.filter((moment) => moment.said[key] === text).map((moment) => moment.at);
      const next = places.find((at) => at >= shown);
      if (places.length === 0) wrong.push(`${key} showed what the server never said: ${text.slice(0, 160)}`);
      else if (next === undefined) wrong.push(`${key} went back from place ${shown} to ${places[places.length - 1]}`);
      else shown = next;
    });
  });
  return { wrong, stop: () => { for (const stop of stops) stop(); } };
}

/** A clock that only the test moves, and every wait of a second or more that was asked of it, in order. */
function movedClock() {
  let time = 0;
  const timers = new Map<() => void, number>();
  const waits: number[] = [];
  return {
    waits,
    after: (ms: number, run: () => void) => {
      if (ms < 1_000) return after(ms, run);
      waits.push(ms);
      const timer = () => { timers.delete(timer); run(); };
      timers.set(timer, time + ms);
      return () => { timers.delete(timer); };
    },
    waiting: () => timers.size,
    /** `settled` after every timer that goes off: what it set going has ended. */
    pass: async (ms: number, settled: () => Promise<void>) => {
      const end = time + ms;
      for (;;) {
        const [next] = [...timers].filter(([, at]) => at <= end).sort(([, a], [, b]) => a - b);
        if (!next) break;
        time = Math.max(time, next[1]);
        next[0]();
        await settled();
      }
      time = end;
    },
  };
}

/** What goes through it is counted, and `settled` waits until nothing has been asked for a while. */
function counted(server: DeviceServer, storage: DeviceStorage) {
  let [reads, busy, asked] = [0, 0, 0];
  const during = async <T>(run: Promise<T>) => {
    busy++;
    asked++;
    try { return await run; } finally { busy--; }
  };
  return {
    reads: () => reads,
    server: { ...server, query: (name: string, args: Record<string, unknown>) => { reads++; return during(server.query(name, args)); } } satisfies DeviceServer,
    storage: { ...storage, get: (store, key) => during(storage.get(store, key)), entries: (store) => during(storage.entries(store)), commit: (...args) => during(storage.commit(...args)) } satisfies DeviceStorage,
    settled: async () => { for (let still = 0; still < 5;) { const before = asked; await tick(1); still = busy === 0 && asked === before ? still + 1 : 0; } },
  };
}

const start = async (w: World, storage: DeviceStorage, server: DeviceServer, later = after) => {
  const copy = createDeviceCopy({ server, storage, cipher: plain, now: () => Date.now(), after: later });
  await copy.start();
  return copy;
};

const HISTORIES = Number(process.env.COPY_HISTORIES ?? 25);
const FIRST_SEED = Number(process.env.COPY_SEED ?? 1);

const until = async (done: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 2_000; i++) { if (await done()) return; await tick(1); }
  throw new Error("It never happened");
};

describe("the device copy ends where the server is", () => {
  test(`${HISTORIES} random histories, with the connection, the disk and the app failing`, async () => {
    const done: Record<string, number> = {};
    const lines = checkedLines();
    let used = 0;
    for (let seed = FIRST_SEED; seed < FIRST_SEED + HISTORIES; seed++) {
      const random = rng(seed);
      const w = world(random);
      const { step, done: did, does, chats, moved } = life(w, random);
      for (let i = 0; i < 6; i++) await step();
      if (!chats.length) { await step(); }
      // In every other history there are enough conversations for a change to leave most of the lists alone.
      if (seed % 2) for (let i = 0; i < 7; i++) await does.chat();
      for (const chat of chats.slice(0, 2)) w.tracked.push({ ask: "messages", conversationId: chat.id, count: 100_000 });
      const stored = disk();
      const windows = [0, 1].slice(0, random() < 0.4 ? 2 : 1).map(() => ({ disk: stored.open(), net: w.connect(true) }));
      const copies = await Promise.all(windows.map(({ disk, net }) => start(w, disk.storage, net.server)));
      const screens = copies.map((copy) => watchScreen(w, copy));
      const disks = windows.map(({ disk }) => disk);
      try {
        for (let i = 0; i < 30; i++) {
          await step();
          const at = Math.floor(random() * windows.length);
          const chance = random();
          if (chance < 0.1) await windows[at]!.net.set(!windows[at]!.net.up);
          else if (chance < 0.15) windows[at]!.net.fail = 2;
          else if (chance < 0.2) windows[at]!.disk.full = !windows[at]!.disk.full;
          else if (chance < 0.27) {
            // The app dies, in the middle of a write or not, and opens again from what the disk holds.
            if (random() < 0.5) { windows[at]!.disk.crashNext = true; await windows[at]!.net.push(); await tick(1); }
            windows[at]!.disk.crashed = true;
            copies[at]!.stop();
            windows[at] = { disk: stored.open(), net: w.connect(true) };
            copies[at] = await start(w, windows[at]!.disk.storage, windows[at]!.net.server);
            screens.push(watchScreen(w, copies[at]!));
            disks.push(windows[at]!.disk);
          }
          if (random() < 0.6) await Promise.all(windows.map(({ net }) => net.push()));
          // Both lists after every step, so that a remembered line that should have gone is used, and found. A copy that has
          // nothing left to do when the end comes has to have stored it all by itself.
          if (seed % 2) await Promise.race([tick(40), Promise.all(copies.map(async (copy) => {
            await copy.idle();
            await Promise.all([copy.ask({ ask: "conversations" }), copy.ask({ ask: "emailThreads" })]);
          }))]);
        }
        for (const [i, { disk, net }] of windows.entries()) {
          disk.full = false;
          net.fail = 0;
          net.late = false;
          await net.set(true);
          for (const deliver of net.held.splice(0)) deliver();
          await net.push();
          await quiet(copies[i]!);
        }
        for (const copy of copies) await expectSame(w, copy);
        const kept = await lines.settle();
        expect(kept.wrong).toEqual([]);
        used = kept.used;
        expect(screens.flatMap(({ wrong }) => wrong)).toEqual([]);
        // Nothing here damages the disk or resets the server, so no window may ever throw the copy away.
        expect(disks.reduce((sum, disk) => sum + disk.cleared, 0)).toBe(0);
        // And again from the disk alone, with no connection at all.
        for (const copy of copies) copy.stop();
        const cold = w.connect();
        cold.up = false;
        const reopened = await start(w, stored.open().storage, cold.server);
        await expectSame(w, reopened);
        reopened.stop();
      } catch (error) {
        (error as Error).message = `seed ${seed}: ${(error as Error).message}`;
        throw error;
      }
      done.misfiled = (done.misfiled ?? 0) + w.misfiled.count;
      done.moved = (done.moved ?? 0) + moved();
      for (const [name, count] of Object.entries(did)) done[name] = (done[name] ?? 0) + count;
    }
    lines.stop();
    done.linesUsedAgain = used;
    if (process.env.COPY_SAY) console.log(JSON.stringify(done));
    // A history that never did something proves nothing about it.
    if (HISTORIES >= 25) expect(used).toBeGreaterThan(HISTORIES);
    if (HISTORIES >= 25) for (const name of ["message", "edit", "unsend", "react", "attach", "rename", "settle", "merge", "remove", "mail", "slack", "moved", "crm"]) expect(done[name] ?? 0, name).toBeGreaterThan(0);
  }, 600_000);

  test("a device whose access was taken away keeps nothing, and one that is only offline keeps everything", async () => {
    const w = world(rng(3));
    const { step } = life(w, rng(3));
    for (let i = 0; i < 20; i++) await step();
    const stored = disk();
    const net = w.connect();
    const copy = await start(w, stored.open().storage, net.server);
    await net.push();
    await quiet(copy);
    const size = stored.data.size;
    expect(size).toBeGreaterThan(5);

    await net.set(false);
    await tick(600);
    expect(stored.data.size).toBe(size);
    expect((await copy.ask({ ask: "conversations" })).complete).toBe(true);

    net.denied = true;
    await net.set(true);
    await tick(600);
    expect(stored.data.size).toBe(0);
    expect(await copy.ask({ ask: "conversations" })).toEqual({ value: [], complete: false });
    // Nothing is on its way while the server refuses, so this must not wait for it.
    expect(await Promise.race([copy.idle().then(() => "idle"), tick(1_500).then(() => "stuck")])).toBe("idle");

    net.denied = false;
    await net.push();
    await quiet(copy);
    await expectSame(w, copy);
    copy.stop();
  }, 30_000);

  test("access taken away during the first fill leaves nothing on the disk", async () => {
    const w = world(rng(31));
    const { step } = life(w, rng(31));
    for (let i = 0; i < 20; i++) await step();
    const stored = disk();
    const net = w.connect();
    let follows = 0;
    // The first tells the fill where it starts. The second comes once every row is stored, and is refused.
    const server: DeviceServer = { ...net.server, query: (name, args) => {
      if (name === "comma/copy:follow" && ++follows === 2) net.denied = true;
      return net.server.query(name, args);
    } };
    const copy = await start(w, stored.open().storage, server);
    for (let i = 0; i < 500 && !net.denied; i++) await tick(1);
    expect(net.denied).toBe(true);
    expect(stored.data.size).toBeGreaterThan(5);
    await tick(900);
    expect(stored.data.size).toBe(0);
    expect(await copy.ask({ ask: "conversations" })).toEqual({ value: [], complete: false });

    net.denied = false;
    await quiet(copy);
    await expectSame(w, copy);
    copy.stop();
  }, 30_000);

  test("a device refused before it has a copy still erases what lies beside one, and asks no more often for it", async () => {
    const w = world(rng(36));
    const { step } = life(w, rng(36));
    for (let i = 0; i < 20; i++) await step();
    const window = disk().open();
    const net = w.connect();
    net.denied = true;
    let asked = 0;
    const copy = await start(w, window.storage, { ...net.server, query: (name, args) => { asked++; return net.server.query(name, args); } });
    await tick(900);
    expect(window.cleared).toBeGreaterThan(0);
    // One try a minute, and a minute here is 120 ms.
    expect(asked).toBeLessThan(10);
    net.denied = false;
    await quiet(copy);
    await expectSame(w, copy);
    copy.stop();
  }, 30_000);

  test("access taken away while a change is being read leaves nothing on the disk", async () => {
    for (const told of [false, true]) {
      const w = world(rng(32));
      const { step } = life(w, rng(32));
      for (let i = 0; i < 20; i++) await step();
      const stored = disk();
      const net = w.connect();
      let deny = false;
      const server: DeviceServer = { ...net.server, query: (name, args) => {
        if (deny) net.denied = true;
        return net.server.query(name, args);
      } };
      const copy = await start(w, stored.open().storage, server);
      await net.push();
      await quiet(copy);
      expect(stored.data.size).toBeGreaterThan(5);
      // The live read brings news that takes another read to settle, and that one is refused.
      deny = true;
      await w.t.mutation(internal.comma.copy.raiseVersion, {});
      await net.push();
      for (let i = 0; i < 500 && !net.denied; i++) await tick(1);
      expect(net.denied).toBe(true);
      // Convex says no more on a live read until something it read changes, so the copy may not count on hearing of it.
      for (let i = 0; i < 9; i++) { if (told) await net.push(); await tick(100); }
      expect({ told, records: stored.data.size }).toEqual({ told, records: 0 });
      copy.stop();
    }
  }, 30_000);

  test("access taken away while a change is being saved leaves nothing on the disk", async () => {
    const w = world(rng(33));
    const { step, does } = life(w, rng(33));
    for (let i = 0; i < 20; i++) await step();
    const stored = disk();
    const [one, two] = [stored.open().storage, stored.open().storage];
    let hold: Promise<void> | null = null;
    let writing = false;
    const [net, otherNet] = [w.connect(), w.connect()];
    const copy = await start(w, { ...one, commit: async (...args) => { if (hold) { writing = true; await hold; } return await one.commit(...args); } }, net.server);
    await net.push();
    await quiet(copy);
    const other = await start(w, two, otherNet.server);
    await quiet(other);
    let land = () => {};
    hold = new Promise<void>((resolve) => { land = resolve; });
    await does.chat();
    await net.push();
    for (let i = 0; i < 500 && !writing; i++) await tick(1);
    expect(writing).toBe(true);
    for (const one of [net, otherNet]) { one.denied = true; await one.push(); }
    // The other window erases the disk while this one's write is still on its way.
    for (let i = 0; i < 9; i++) { await net.push(); await otherNet.push(); await tick(100); }
    expect(stored.data.size).toBe(0);
    hold = null;
    land();
    for (let i = 0; i < 9; i++) { await net.push(); await tick(100); }
    expect(stored.data.size).toBe(0);
    copy.stop();
    other.stop();
  }, 30_000);

  test("records an older format or a lost place left behind are removed, with no connection", async () => {
    const w = world(rng(34));
    const { step, does, chats } = life(w, rng(34));
    for (let i = 0; i < 20; i++) await step();
    const stored = disk();
    const net = w.connect();
    const first = await start(w, stored.open().storage, net.server);
    await net.push();
    await quiet(first);
    first.stop();
    const whole = new Map(stored.data);
    const meta = JSON.parse(new TextDecoder().decode(whole.get("meta\nmeta"))) as { format: number };
    const keep = "secrets\nthe device's own login";
    const erased = async (what: string) => {
      stored.data.set(keep, new Uint8Array([1]));
      const offline = w.connect();
      offline.up = false;
      const copy = await start(w, stored.open().storage, offline.server);
      await tick(50);
      expect({ what, left: [...stored.data.keys()] }).toEqual({ what, left: [keep] });
      copy.stop();
      stored.data.clear();
      for (const [key, value] of whole) stored.data.set(key, value);
    };
    stored.data.set("meta\nmeta", new TextEncoder().encode(JSON.stringify({ ...meta, format: meta.format - 1 })));
    await erased("an older format");
    stored.data.delete("meta\nmeta");
    await erased("a lost place");

    // And a conversation deleted since is not on the disk once the copy has filled again.
    stored.data.delete("meta\nmeta");
    while (chats.length < 3) await does.chat();
    await does.remove();
    const online = w.connect();
    const copy = await start(w, stored.open().storage, online.server);
    await online.push();
    await quiet(copy);
    await expectSame(w, copy);
    const homes = await w.t.run(async (ctx) => (await ctx.db.query("comma_messages").collect()).map((row) => row.conversationId as string));
    expect([...stored.data.keys()].filter((key) => key.startsWith("messages\n")).map((key) => key.slice("messages\n".length)).sort()).toEqual([...new Set(homes)].sort());
    copy.stop();
  }, 30_000);

  test("an erase cut short is finished when Comma starts again", async () => {
    // The iPhone removes a copy file by file, in whatever order the folder lists them.
    for (const first of ["meta", "messages"]) {
      const w = world(rng(35));
      const { step } = life(w, rng(35));
      for (let i = 0; i < 20; i++) await step();
      const stored = disk();
      const { storage } = stored.open();
      const net = w.connect();
      let erasing = false;
      const copy = await start(w, { ...storage, clear: async () => {
        erasing = true;
        for (const key of [...stored.data.keys()]) if (key.startsWith(`${first}\n`)) stored.data.delete(key);
        await new Promise(() => {});
      } }, net.server);
      await net.push();
      await quiet(copy);
      net.denied = true;
      for (let i = 0; i < 20 && !erasing; i++) { await net.push(); await tick(50); }
      expect(erasing).toBe(true);
      copy.stop();
      expect(stored.data.size).toBeGreaterThan(0);
      const later = w.connect();
      later.up = false;
      const again = await start(w, stored.open().storage, later.server);
      await tick(50);
      expect({ first, left: stored.data.size }).toEqual({ first, left: 0 });
      again.stop();
    }
  }, 30_000);

  test("a sign-in refused a few times in a moment, as while it renews, erases nothing", async () => {
    const w = world(rng(5));
    const { step } = life(w, rng(5));
    for (let i = 0; i < 20; i++) await step();
    const stored = disk();
    const window = stored.open();
    const net = w.connect();
    const copy = await start(w, window.storage, net.server);
    await net.push();
    await quiet(copy);
    net.denied = true;
    for (let i = 0; i < 6; i++) { await net.push(); await net.set(false); await net.set(true); await tick(2); }
    net.denied = false;
    await step();
    await net.push();
    await quiet(copy);
    await expectSame(w, copy);
    expect(window.cleared).toBe(0);
    copy.stop();
  }, 30_000);

  test("changes that come while the list is being saved are never saved as part of the older place", async () => {
    const w = world(rng(9));
    const { does, chats } = life(w, rng(9));
    for (let i = 0; i < 120; i++) await does.chat();
    const stored = disk();
    const first = await start(w, stored.open().storage, w.connect().server);
    await quiet(first);
    await until(() => String(placeOnDisk(stored, "views")) === String(placeOnDisk(stored)));
    first.stop();
    // Without a saved list, the start works one out and saves it.
    stored.data.delete("meta\nviews");
    const { storage } = stored.open();
    const saved: { place: number[]; conversations: unknown[] }[] = [];
    const net = w.connect();
    // No line has been made after a start, so the first list takes several turns, and each waits until it is let go.
    const turns = heldPauses();
    const copy = createDeviceCopy({ server: net.server, cipher: plain, now: () => Date.now(),
      after: (ms, run) => ms > 0 ? after(ms, run) : () => {},
      storage: { ...storage, commit: async (writes, only) => {
        for (const { key, value } of writes) if (key === "views" && value) saved.push(JSON.parse(new TextDecoder().decode(value)) as (typeof saved)[number]);
        return await storage.commit(writes, only);
      } } });
    await copy.start();
    await until(() => turns.length > 0);
    await tick(50);
    const listed = await serverSays(w, { ask: "conversations" }) as { _id: string }[];
    const last = chats.find(({ id }) => id === listed.filter(({ _id }) => chats.some((chat) => chat.id === _id && !chat.group)).pop()!._id)!;
    // A message for a line that may be made already, and a name for one that is made last.
    await does.message();
    await net.push();
    await w.me.mutation(api.identity.mutations.createPerson, { handle: last.people[0]!, display_name: "Named meanwhile" });
    await net.push();
    await tick(50);
    expect(saved).toEqual([]);
    // Every list that was held is made to its end, the older ones too.
    for (let quietFor = 0; quietFor < 50; quietFor++) {
      if (turns.length > 0) quietFor = 0;
      for (const turn of turns.splice(0)) turn();
      await tick(1);
    }
    await until(() => {
      for (const turn of turns.splice(0)) turn();
      const last = saved[saved.length - 1];
      return !!last && String(last.place) === String(placeOnDisk(stored)) && textOf(last.conversations).includes("Named meanwhile");
    });
    copy.stop();
    expect(saved.length).toBeGreaterThan(1);
    const conversations = JSON.stringify({ ask: "conversations" });
    for (const { place, conversations: list } of saved) {
      const at = place.reduce((sum, seq) => sum + seq, 0);
      expect(w.moments.filter((moment) => moment.at === at).map((moment) => moment.said[conversations])).toContain(textOf(list));
    }
  }, 30_000);

  test("a change that lands between two parts of a list leaves no line from before it", async () => {
    const w = world(rng(10));
    const { does } = life(w, rng(10));
    for (let i = 0; i < 200; i++) await does.chat();
    const stored = disk();
    const first = await start(w, stored.open().storage, w.connect().server);
    await quiet(first);
    first.stop();
    const net = w.connect();
    // The pauses within a list are held, and so is the save after a change, which would ask for a newer list meanwhile.
    const turns = heldPauses();
    const saves: (() => void)[] = [];
    const copy = createDeviceCopy({ server: net.server, cipher: plain, now: () => Date.now(), storage: stored.open().storage,
      after: (ms, run) => {
        if (ms > 0 && ms !== 500) return after(ms, run);
        if (ms === 500) saves.push(run);
        return () => {};
      } });
    await copy.start();
    await until(() => turns.length > 0);
    const list = async () => await serverSays(w, { ask: "conversations" }) as { _id: string }[];
    const before = new Map((await list()).map((row) => [row._id, textOf(row)]));
    expect(before.size).toBeGreaterThan(100);
    // An edit of the newest message changes the conversation itself, and leaves it where it is on the list.
    for (let i = 0; i < 25; i++) await does.edit();
    const edited = (await list()).filter((row) => before.get(row._id) !== textOf(row));
    expect(edited.length).toBeGreaterThan(5);
    await net.push();
    for (const row of edited) await until(async () => textOf((await copy.ask({ ask: "conversation", conversationId: row._id })).value) === textOf(row));
    // The change is in, its save is asked for, and the only list in the making is the one from before the edits.
    expect(saves.length).toBeGreaterThan(0);
    expect(turns.length).toBe(1);
    // It goes on first, then a new one is asked for.
    for (let quietFor = 0; quietFor < 20; quietFor++) {
      if (turns.length > 0) quietFor = 0;
      for (const turn of turns.splice(0)) turn();
      await tick(1);
    }
    vi.unstubAllGlobals();
    expect(seen((await copy.ask({ ask: "conversations" })).value)).toEqual(seen(await list()));
    copy.stop();
  }, 30_000);

  test("a copy whose timers run only between its steps still starts, answers, saves and erases itself", async () => {
    const w = world(rng(12));
    const { does } = life(w, rng(12));
    for (let i = 0; i < 130; i++) await does.chat();
    const stored = disk();
    const net = w.connect();
    const timers = new Set<() => void>();
    const runTimers = () => { for (const run of [...timers]) { timers.delete(run); run(); } };
    const ends = async <T>(what: string, step: Promise<T>): Promise<T> => {
      const late = Symbol();
      const first = await Promise.race([step, tick(5_000).then(() => late)]);
      expect(first === late, `${what} waits for a timer`).toBe(false);
      return first as T;
    };
    const conversations = { ask: "conversations" } as const;
    const truth = seen(await serverSays(w, conversations));
    // The first copy fills. The second starts from what that one stored, without a saved list, so it makes every line.
    for (const copyIs of ["filled", "started again"]) {
      const copy = createDeviceCopy({ server: net.server, storage: stored.open().storage, cipher: plain, now: () => Date.now(),
        after: (_, run) => { timers.add(run); return () => { timers.delete(run); }; } });
      await ends(`${copyIs}: start`, copy.start());
      await ends(`${copyIs}: idle`, copy.idle());
      expect(seen((await ends(`${copyIs}: ask`, copy.ask(conversations))).value)).toEqual(truth);
      expect(placeOnDisk(stored, "views")).toBeNull();
      runTimers();
      await ends(`${copyIs}: save`, copy.idle());
      expect(String(placeOnDisk(stored, "views"))).toBe(String(placeOnDisk(stored)));
      if (copyIs === "filled") {
        copy.stop();
        timers.clear();
        stored.data.delete("meta\nviews");
        continue;
      }
      net.denied = true;
      for (let refusal = 0; refusal < 3; refusal++) {
        expect(stored.data.size).toBeGreaterThan(5);
        runTimers();
        await net.push();
        await tick(5);
        await ends(`refusal ${refusal + 1}`, copy.idle());
      }
      expect(stored.data.size).toBe(0);
      expect(await ends("ask after the erase", copy.ask(conversations))).toEqual({ value: [], complete: false });
      copy.stop();
    }
  }, 60_000);

  test("on an iPhone, a list that is being saved when the app goes to the background goes on when it is back", async () => {
    const w = world(rng(13));
    const { does, chats, sent } = life(w, rng(13));
    for (let i = 0; i < 130; i++) await does.chat();
    const stored = disk();
    const first = await start(w, stored.open().storage, w.connect().server);
    await quiet(first);
    first.stop();
    stored.data.delete("meta\nviews");
    // Its engine can't send a message to itself, so a pause ends with a timer. In the background no timer runs.
    vi.stubGlobal("MessageChannel", undefined);
    const waiting = new Map<() => void, number>();
    let away = true;
    const net = w.connect();
    const window = stored.open();
    const copy = createDeviceCopy({ server: net.server, storage: window.storage, cipher: plain, now: () => Date.now(),
      after: (ms, run) => { if (!away) return after(ms, run); waiting.set(run, ms); return () => { waiting.delete(run); }; } });
    await copy.start();
    const pauses = () => [...waiting.values()].filter((ms) => ms === 0).length;
    await until(() => pauses() === 1);
    // The save is the last thing that began, and a message comes behind it.
    const save = [...waiting].find(([, ms]) => ms === 500)![0];
    waiting.delete(save);
    save();
    await tick(20);
    await does.message();
    const { chat, text } = sent[sent.length - 1]!;
    expect(chats).toContain(chat);
    await net.push();
    let idle = false;
    void copy.idle().then(() => { idle = true; });
    await tick(300);
    const messages: Question = { ask: "messages", conversationId: chat.id, count: 5 };
    expect({ idle, pauses: pauses(), saved: placeOnDisk(stored, "views") }).toEqual({ idle: false, pauses: 1, saved: null });
    expect(textOf((await copy.ask(messages)).value)).not.toContain(text);
    // The app is back, and so are its timers.
    away = false;
    for (const [run, ms] of waiting) after(ms, run);
    await until(() => idle);
    await quiet(copy);
    expect(textOf((await copy.ask(messages)).value)).toContain(text);
    await until(() => String(placeOnDisk(stored, "views")) === String(placeOnDisk(stored)));
    expect({ cleared: window.cleared, fills: net.fills }).toEqual({ cleared: 0, fills: 0 });
    expect(seen((await copy.ask({ ask: "conversations" })).value)).toEqual(seen(await serverSays(w, { ask: "conversations" })));
    copy.stop();
  }, 60_000);

  test("a change makes only the lines it touches again, also the first one after a start", async () => {
    const w = world(rng(8));
    const { does } = life(w, rng(8));
    for (let i = 0; i < 170; i++) await does.chat();
    const stored = disk();
    const first = await start(w, stored.open().storage, w.connect().server);
    await quiet(first);
    await tick(30);
    first.stop();
    const net = w.connect();
    const copy = await start(w, stored.open().storage, net.server);
    let lists = 0;
    const stop = copy.follow({ ask: "conversations" }, () => { lists++; });
    await quiet(copy);
    await tick(60);
    const lookups = vi.spyOn(Table.prototype, "find");
    for (let i = 0; i < 3; i++) {
      lookups.mockClear();
      const before = lists;
      await does.message();
      await net.push();
      await quiet(copy);
      await tick(30);
      expect(lists).toBeGreaterThan(before);
      expect(lookups.mock.calls.length, "with 170 conversations").toBeLessThan(60);
    }
    lookups.mockRestore();
    expect(seen((await copy.ask({ ask: "conversations" })).value)).toEqual(seen(await serverSays(w, { ask: "conversations" })));
    stop();
    copy.stop();
  }, 30_000);

  test("a new message doesn't reopen every conversation on the list", async () => {
    const w = world(rng(8));
    const { does, chats, sent } = life(w, rng(8));
    for (let i = 0; i < 170; i++) await does.chat();
    for (let i = 0; i < 6; i++) await does.mail();
    expect(chats.filter((chat) => chat.group).length).toBeGreaterThan(40);
    const window = disk().open();
    const net = w.connect();
    const copy = await start(w, window.storage, net.server);
    const stop = copy.follow({ ask: "conversations" }, () => {});
    const stopMail = copy.follow({ ask: "emailThreads" }, () => {});
    await net.push();
    await quiet(copy);
    await tick(30);
    window.messageReads = 0;
    const before = sent.length;
    await does.message();
    expect(sent.length).toBe(before + 1);
    await net.push();
    await quiet(copy);
    await tick(30);
    expect(window.messageReads).toBeLessThanOrEqual(1);
    stop();
    stopMail();
    copy.stop();
  }, 30_000);

  test("a window that hears of a change after another window stored it reads the disk again, and never fills again", async () => {
    const w = world(rng(11));
    const { does, chats, sent } = life(w, rng(11));
    for (let i = 0; i < 12; i++) await does.chat();
    const stored = disk();
    const windows = [stored.open(), stored.open()] as const;
    const nets = [w.connect(), w.connect()] as const;
    const first = await start(w, windows[0].storage, nets[0].server);
    await nets[0].push();
    await quiet(first);
    const second = await start(w, windows[1].storage, nets[1].server);
    await nets[1].push();
    await quiet(second);
    nets[0].fills = nets[1].fills = 0;
    for (let i = 0; i < 8; i++) {
      await does.message();
      const { chat, text } = sent[sent.length - 1]!;
      expect(chats).toContain(chat);
      const [ahead, behind] = i % 2 ? [1, 0] as const : [0, 1] as const;
      const copies = [first, second] as const;
      await nets[ahead].push();
      await quiet(copies[ahead]);
      // The user opens it in the window that hasn't heard yet.
      const question: Question = { ask: "messages", conversationId: chat.id, count: 5 };
      expect((await copies[behind].ask(question)).complete).toBe(true);
      await nets[behind].push();
      await quiet(copies[behind]);
      for (const copy of copies) expect(JSON.stringify((await copy.ask(question)).value)).toContain(text);
    }
    expect({ cleared: windows[0].cleared + windows[1].cleared, fills: nets[0].fills + nets[1].fills }).toEqual({ cleared: 0, fills: 0 });
    await expectSame(w, first);
    await expectSame(w, second);
    first.stop();
    second.stop();
  }, 30_000);

  test("a conversation asked for before the disk has been read is not shown as empty", async () => {
    const w = world(rng(21));
    const { does, chats } = life(w, rng(21));
    for (let i = 0; i < 4; i++) await does.chat();
    const stored = disk();
    const net = w.connect();
    const first = await start(w, stored.open().storage, net.server);
    await net.push();
    await quiet(first);
    first.stop();
    // The worker hands over what the page asked while it was loading, and only then starts the copy.
    const cold = w.connect();
    cold.up = false;
    const copy = createDeviceCopy({ server: cold.server, storage: stored.open().storage, cipher: plain, now: () => Date.now(), after });
    const question: Question = { ask: "messages", conversationId: chats[0]!.id, count: 5 };
    const asked = copy.ask(question);
    await copy.start();
    const truth = { complete: true, value: seen(await serverSays(w, question)) };
    expect((truth.value as { rows: unknown[] }).rows.length).toBeGreaterThan(0);
    const early = await asked;
    expect({ ...early, value: seen(early.value) }).toEqual(truth);
    const later = await copy.ask(question);
    expect({ ...later, value: seen(later.value) }).toEqual(truth);
    copy.stop();
  }, 30_000);

  test("a conversation opened while a change is being written shows one moment, not two mixed", async () => {
    const w = world(rng(23));
    const { does, chats } = life(w, rng(23));
    await does.chat();
    const stored = disk();
    const { storage } = stored.open();
    let hold: Promise<void> | null = null;
    let writing = false;
    const net = w.connect();
    const copy = await start(w, { ...storage, commit: async (...args) => { if (hold) { writing = true; await hold; } return await storage.commit(...args); } }, net.server);
    await net.push();
    await quiet(copy);
    // A reaction and then an edit, both told in one answer. No moment had the edit without the reaction.
    await net.set(false);
    const question: Question = { ask: "messages", conversationId: chats[0]!.id, count: 5 };
    const before = seen(await serverSays(w, question));
    await does.react();
    await does.edit();
    const now = seen(await serverSays(w, question));
    expect(now).not.toEqual(before);
    let land = () => {};
    hold = new Promise<void>((resolve) => { land = resolve; });
    await net.set(true);
    for (let i = 0; i < 500 && !writing; i++) await tick(1);
    expect(writing).toBe(true);
    const during = await copy.ask(question);
    expect({ ...during, value: seen(during.value) }).toEqual({ complete: true, value: before });
    hold = null;
    land();
    await quiet(copy);
    const later = await copy.ask(question);
    expect({ ...later, value: seen(later.value) }).toEqual({ complete: true, value: now });
    copy.stop();
  }, 30_000);

  test("a conversation on screen gets its answer though the disk failed once", async () => {
    const w = world(rng(41));
    const { does, chats } = life(w, rng(41));
    await does.chat();
    const stored = disk();
    const net = w.connect();
    const first = await start(w, stored.open().storage, net.server);
    await net.push();
    await quiet(first);
    first.stop();
    const { storage } = stored.open();
    let failures = 0;
    const offline = w.connect();
    offline.up = false;
    const copy = await start(w, { ...storage, get: async (store, key) => {
      if (store === "messages" && failures++ === 0) throw new Error("The disk could not be read");
      return await storage.get(store, key);
    } }, offline.server);
    // Starting asks for everything once more, so the conversation is opened after that.
    await copy.idle();
    await tick(50);
    const question: Question = { ask: "messages", conversationId: chats[0]!.id, count: 5 };
    const told: { value: unknown; complete: boolean }[] = [];
    copy.follow(question, (answer) => { told.push(answer); });
    await tick(100);
    expect(failures).toBeGreaterThan(0);
    expect(told.map((answer) => ({ ...answer, value: seen(answer.value) }))).toEqual([{ complete: true, value: seen(await serverSays(w, question)) }]);
    copy.stop();
  }, 30_000);

  test("a conversation the disk can't read holds back later changes: the copy says that it is behind, and shows what it has without a connection", async () => {
    const w = world(rng(42));
    const { does, chats, sent } = life(w, rng(42));
    for (let i = 0; i < 3; i++) await does.chat();
    const [open, broken] = chats as [(typeof chats)[number], (typeof chats)[number]];
    const question: Question = { ask: "messages", conversationId: open.id, count: 50 };
    w.tracked.push(question);
    const { storage } = disk().open();
    const net = w.connect();
    let readable = true;
    const copy = await start(w, { ...storage, get: async (store, key) => {
      if (!readable && store === "messages" && key === broken.id) throw new Error("The record could not be read");
      return await storage.get(store, key);
    } }, net.server);
    await net.push();
    await quiet(copy);
    await copy.ask(question);
    const screen = watchScreen(w, copy);
    const last: Record<string, boolean> = {};
    for (const ask of w.tracked) copy.follow(ask, ({ complete }) => { last[ask.ask] = complete; });
    await until(() => last.messages === true && last.conversations === true);

    readable = false;
    const first = (chat: (typeof chats)[number]) => sent.find((message) => message.chat === chat)!;
    const change = async (chat: (typeof chats)[number], patch: Record<string, unknown>) => {
      const message = first(chat);
      await w.t.mutation(internal.comma.internal.upsertMessages, { messages: [{ guid: message.guid, conversationId: chat.id, dateCreated: message.at, isFromMe: true, text: "", edited: false, retracted: false,
        isGroupEvent: false, mentions: [], attachmentGuids: [], sourceVersion: 1_000_000, ...patch, imessage: { chatGuid: chat.guids[0]!, service: "iMessage" as const, error: 0, isAssociatedMessage: false } } as never] });
      await net.push();
    };
    await change(broken, { text: "changed", edited: true });
    await until(() => !copy.status().caughtUp);
    await change(open, { retracted: true });
    await tick(50);
    const whole = { messages: true, conversations: true };
    expect({ last, status: copy.status() }).toEqual({ last: whole, status: { loaded: true, filled: true, caughtUp: false } });
    await net.set(false);
    await tick(50);
    expect({ last, opened: (await copy.ask(question)).complete }).toEqual({ last: whole, opened: true });
    // The one it can't read is told as an error, and never as empty.
    await expect(copy.ask({ ask: "messages", conversationId: broken.id, count: 50 })).rejects.toThrow("could not be read");

    readable = true;
    await net.set(true);
    await quiet(copy);
    await until(() => last.messages === true && last.conversations === true);
    await expectSame(w, copy);
    expect(screen.wrong).toEqual([]);
    copy.stop();
  }, 30_000);

  test("a copy made anew over a log with another number of shards is whole again, though its place no longer compares with the one it showed", async () => {
    const w = world(rng(45));
    const { does } = life(w, rng(45));
    for (let i = 0; i < 3; i++) await does.chat();
    const net = w.connect();
    const { length: shards } = (await w.me.query(api.comma.copy.follow, {})).place;
    let more: number[] = [];
    const ask = (args: Record<string, unknown>) => Array.isArray(args.after) ? { ...args, after: args.after.slice(0, shards) } : args;
    const said = (value: unknown) => value && typeof value === "object" && "place" in value ? { ...value, place: [...value.place as number[], ...more] } : value;
    const copy = await start(w, disk().open().storage, { ...net.server, query: async (name, args) => said(await net.server.query(name, ask(args))),
      watch: (name, args, onValue, onError) => net.server.watch(name, ask(args), (value) => { onValue(said(value)); }, onError) });
    await net.push();
    await quiet(copy);
    expect(copy.place()).toHaveLength(shards);
    more = [0];
    await w.t.mutation(internal.comma.copy.raiseVersion, {});
    await net.push();
    await until(() => !copy.status().filled);
    await quiet(copy);
    expect(copy.place()).toHaveLength(shards + 1);
    expect((await copy.ask({ ask: "conversations" })).complete).toBe(true);
    copy.stop();
  }, 30_000);

  test("a step that fails for want of a connection just as that comes back runs again at once", async () => {
    const w = world(rng(42));
    const { does } = life(w, rng(42));
    await does.chat();
    const net = w.connect();
    net.up = false;
    const clock = movedClock();
    let comesBack = false;
    const { server, storage, settled } = counted({ ...net.server, query: async (name, args) => {
      if (!comesBack) return await net.server.query(name, args);
      // The connection is there again before this step has heard that it failed.
      comesBack = false;
      await net.set(true);
      throw new Error("no connection");
    } }, disk().open().storage);
    const copy = await start(w, storage, server, clock.after);
    await settled();
    await clock.pass(20_000, settled);
    expect(clock.waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000]);
    comesBack = true;
    await clock.pass(15_000, settled);
    expect(comesBack).toBe(false);
    // Without waiting for the clock.
    await quiet(copy);
    await expectSame(w, copy);
    copy.stop();
  }, 30_000);

  for (const held of ["reads what is left on the disk", "waits for the server", "seals what it stores"] as const) test(`a copy stopped while it ${held} writes nothing more and asks nothing more`, async () => {
    const w = world(rng(43));
    const { does } = life(w, rng(43));
    await does.chat();
    const net = w.connect();
    const stored = disk();
    // Left behind by an older format, so a first fill removes it.
    stored.data.set("rows\nold", new Uint8Array([1]));
    const { storage } = stored.open();
    let [release, reached, stopped, late] = [() => {}, false, false, 0];
    const hold = async (what: typeof held) => {
      if (what !== held || reached) return;
      reached = true;
      await new Promise<void>((resolve) => { release = resolve; });
    };
    const count = () => { if (stopped) late++; };
    const copy = createDeviceCopy({
      server: { ...net.server, query: async (name, args) => { count(); await hold("waits for the server"); return await net.server.query(name, args); } },
      storage: {
        ...storage,
        entries: async (store) => {
          const found = await storage.entries(store);
          if (store === "html") await hold("reads what is left on the disk");
          return found;
        },
        commit: async (writes, only) => { count(); return await storage.commit(writes, only); },
        clear: async () => { count(); await storage.clear(); },
      },
      cipher: { ...plain, seal: async (bytes) => { await hold("seals what it stores"); return await plain.seal(bytes); } },
      now: () => Date.now(), after,
    });
    void copy.start();
    await until(() => reached);
    copy.stop();
    stopped = true;
    release();
    await tick(50);
    expect(late).toBe(0);
  }, 30_000);

  test("a change that can't be taken in is tried less and less often, however many come after it, and at once with a new connection", async () => {
    const w = world(rng(42));
    const { does, chats } = life(w, rng(42));
    for (let i = 0; i < 3; i++) await does.chat();
    const [open, broken] = chats as [(typeof chats)[number], (typeof chats)[number]];
    const net = w.connect();
    const stored = disk().open().storage;
    let readable = true;
    let refuses: string | null = null;
    const clock = movedClock();
    const { server, storage, reads, settled } = counted({ ...net.server, query: async (name, args) => {
      if (refuses) throw new Error(refuses);
      return await net.server.query(name, args);
    } }, { ...stored, get: async (store, key) => {
      if (!readable && store === "messages" && key === broken.id) throw new Error("The record could not be read");
      return await stored.get(store, key);
    } });
    const copy = await start(w, storage, server, clock.after);
    await settled();
    await quiet(copy);
    readable = false;
    for (let i = 0; i < 5; i++) await bulk(w, broken, 100, i * 100);
    await net.push();
    await settled();
    for (let i = 0; i < 20; i++) {
      await bulk(w, open, 1, 1_000 + i);
      await net.push();
      await settled();
    }
    const [before, waits] = [reads(), clock.waits.length];
    const minutes = Number(process.env.COPY_MINUTES ?? 10);
    await clock.pass(minutes * 60_000, settled);
    if (process.env.COPY_SAY) console.log(JSON.stringify({ minutes, reads: reads() - before, waiting: clock.waiting(), waits: clock.waits.length - waits }));
    expect(clock.waits).toEqual([1, 2, 4, 8, 16, 32, ...Array.from({ length: 9 }, () => 60)].map((seconds) => seconds * 1_000));
    expect(clock.waiting()).toBe(1);
    // One page more than the live answer brought, once per try.
    expect(reads() - before).toBe(clock.waits.length - 1);

    readable = true;
    await net.set(false);
    await net.set(true);
    await settled();
    // Without waiting for the clock.
    await quiet(copy);
    await expectSame(w, copy);
    // What fails next is tried again after a second, as always.
    const { length: tried } = clock.waits;
    refuses = "no answer";
    for (let i = 0; i < 5; i++) await bulk(w, broken, 100, 2_000 + i * 100);
    await net.push();
    await settled();
    expect(clock.waits.slice(tried)).toEqual([1_000]);
    // Refused for a moment, as while a sign-in is renewed, it doesn't wait out its minute once the server answers again.
    refuses = "Unauthorized";
    const first = reads();
    await clock.pass(1_000, settled);
    expect(reads() - first).toBe(1);
    refuses = null;
    await clock.pass(30_000, settled);
    expect(reads() - first).toBe(1);
    // The first page of so many changes doesn't always hold the newest one, and then the live read says nothing new.
    for (let i = 0; i < 40 && reads() - first < 2; i++) {
      await bulk(w, open, 1, 3_000 + i);
      await net.push();
      await settled();
    }
    expect(reads() - first).toBe(2);
    await quiet(copy);
    await expectSame(w, copy);
    copy.stop();
    expect(clock.waiting()).toBe(0);
  }, 60_000);

  test("a first fill that the disk refuses reads its pages less and less often, and goes on from what is stored", async () => {
    const w = world(rng(43));
    const { does } = life(w, rng(43));
    for (let i = 0; i < 40; i++) await does.chat();
    for (let i = 0; i < 100; i++) await does.message();
    const net = w.connect();
    const stored = disk().open().storage;
    let [commits, room] = [0, 1];
    const clock = movedClock();
    const { server, storage, reads, settled } = counted(net.server, { ...stored, commit: async (...args) => {
      if (commits === room) throw new Error("no space left");
      commits++;
      return await stored.commit(...args);
    } });
    const copy = await start(w, storage, server, clock.after);
    await settled();
    const before = reads();
    await clock.pass(100_000, settled);
    if (process.env.COPY_SAY) console.log(JSON.stringify({ reads: reads() - before, waits: clock.waits }));
    expect(clock.waits).toEqual([1, 2, 4, 8, 16, 32, 60].map((seconds) => seconds * 1_000));
    // Once per try.
    expect((reads() - before) % 6).toBe(0);
    room = Infinity;
    await clock.pass(60_000, settled);
    await quiet(copy);
    await expectSame(w, copy);
    copy.stop();
  }, 60_000);

  test("something done while Comma starts changes nothing before the disk has been read", async () => {
    const w = world(rng(42));
    const { does, chats, step } = life(w, rng(42));
    for (let i = 0; i < 4; i++) await does.chat();
    const stored = disk();
    const net = w.connect();
    const first = await start(w, stored.open().storage, net.server);
    await net.push();
    await quiet(first);
    first.stop();
    // Comma quit before it had saved the list it shows first.
    stored.data.delete("meta\nviews");
    for (let i = 0; i < 10; i++) await step();
    const { storage } = stored.open();
    const again = w.connect();
    let reading = () => {};
    const rowsAreRead = new Promise<void>((resolve) => { reading = resolve; });
    const copy = createDeviceCopy({ cipher: plain, now: () => Date.now(), after,
      storage: { ...storage, entries: async (store) => { const found = await storage.entries(store); reading(); await tick(50); return found; } },
      // The server is done with it while the disk is still being read.
      server: { ...again.server, mutate: async (name, args) => { await rowsAreRead; return await again.server.mutate(name, args); } } });
    // The worker hands over what the page asked while it was loading, and starts the copy at once.
    const done = copy.act({ mutation: "comma/triage:markUnread", args: { conversationId: chats[0]!.id } });
    await copy.start();
    await done;
    await quiet(copy);
    await expectSame(w, copy);
    copy.stop();
    // And the disk is as whole as the screen.
    const offline = w.connect();
    offline.up = false;
    const cold = await start(w, stored.open().storage, offline.server);
    await expectSame(w, cold);
    cold.stop();
  }, 30_000);

  test("a cancelled message does not come back after a restart, though one window heard of it late", async () => {
    const w = world(rng(45));
    const { does, chats } = life(w, rng(45));
    await does.chat();
    const stored = disk();
    const [net, slowNet] = [w.connect(), w.connect()];
    const quick = await start(w, stored.open().storage, net.server);
    await net.push();
    await quiet(quick);
    const late = stored.open();
    const slow = await start(w, late.storage, slowNet.server);
    await quiet(slow);

    // One window stores the message while it waits to be sent. The other, in the background, hears nothing yet.
    await w.me.mutation(api.comma.outbox.enqueue, { clientKey: "key-1", conversationId: chats[0]!.id, payload: { kind: "send", text: "never mind" } });
    await net.push();
    await quiet(quick);
    expect(((await quick.ask({ ask: "messages", conversationId: chats[0]!.id, count: 5 })).value as { rows: unknown[] }).rows).toHaveLength(2);
    // It is cancelled, and the other window hears of both in one answer.
    await w.me.mutation(api.comma.pendingSends.cancelSend, { clientKey: "key-1" });
    await slowNet.push();
    await quiet(slow);
    quick.stop();

    const offline = w.connect();
    offline.up = false;
    const cold = await start(w, stored.open().storage, offline.server);
    await expectSame(w, cold);
    cold.stop();
    // Nor does the window that was late take it for damage and throw the whole copy away.
    await expectSame(w, slow);
    expect(late.cleared).toBe(0);
    slow.stop();
  }, 30_000);

  test("the saved lists are shown at once, but not when other view code drew them, as after an update", async () => {
    const w = world(rng(41));
    const { does } = life(w, rng(41));
    for (let i = 0; i < 4; i++) await does.chat();
    const stored = disk();
    const net = w.connect();
    const first = await start(w, stored.open().storage, net.server);
    await net.push();
    await quiet(first);
    const place = "meta\nviews";
    for (let i = 0; i < 2_000 && !stored.data.has(place); i++) await tick(1);
    first.stop();
    const saved = JSON.parse(new TextDecoder().decode(stored.data.get(place))) as { conversations: { displayName: string }[] };
    for (const row of saved.conversations) row.displayName = "As it was drawn";
    /** What a cold start without a network lists, with this on the disk. */
    const listed = async (entry: object) => {
      stored.data.set(place, new TextEncoder().encode(JSON.stringify(entry)));
      const cold = w.connect();
      cold.up = false;
      const copy = await start(w, stored.open().storage, cold.server);
      const answer = await copy.ask({ ask: "conversations" });
      copy.stop();
      return seen(answer.value);
    };
    expect(await listed(saved)).toEqual(seen(saved.conversations));
    expect(await listed({ ...saved, code: "older" })).toEqual(seen(await serverSays(w, { ask: "conversations" })));
  }, 30_000);

  test("a copy is only quiet once the answer it asked for after an older one has come back", async () => {
    const w = world(rng(58));
    const { does } = life(w, rng(58));
    for (let i = 0; i < 3; i++) await does.chat();
    const net = w.connect();
    const copy = await start(w, disk().open().storage, net.server);
    await quiet(copy);
    await does.message();
    await net.push();
    // The copy applies that, asks again from there, and is not answered while the server hears of one more message.
    let release = () => {};
    net.slow = new Promise((resolve) => { release = resolve; });
    await does.message();
    const early = await Promise.race([quiet(copy).then(() => true), tick(100).then(() => false)]);
    net.slow = null;
    release();
    expect(early).toBe(false);
    await quiet(copy);
    await expectSame(w, copy);
    copy.stop();
  }, 30_000);

  describe("whatever order the answers of one live read come in", () => {
    type Told = { place: number[]; within?: { shard: number; rows: number }; more: boolean; refill: boolean };
    /** A copy that is level, and whose live read hands its next answers to the test. `later` is the one it had last. */
    const heard = async (seed: number) => {
      const w = world(rng(seed));
      const { does, chats } = life(w, rng(seed));
      for (let i = 0; i < 3; i++) await does.chat();
      const net = w.connect();
      const stored = disk();
      let [holds, meanwhile] = [false, null as (() => void) | null];
      let last: { value: Told; give: () => void } | null = null;
      const copy = await start(w, stored.open().storage, { ...net.server,
        query: async (name, args) => {
          const failed = args.within ? meanwhile : null;
          if (!failed) return await net.server.query(name, args);
          meanwhile = null;
          failed();
          throw new Error("no connection");
        },
        watch: (name, args, onValue, onError) => net.server.watch(name, args, (value) => {
          last = { value: value as Told, give: () => { onValue(value); } };
          if (!holds) last.give();
        }, onError) });
      await net.push();
      await quiet(copy);
      const before = last!;
      return {
        w, does, chats, net, stored, copy, before,
        /** From now on the test has every answer first, and this is the last one. */
        hold: (does = true) => { holds = does; },
        held: () => last!,
        /** What the live read says after this change, which goes into one part of the server's log. */
        after: async (part: number, change: () => Promise<unknown>) => {
          const random = vi.spyOn(Math, "random").mockReturnValue((part + 0.5) / SHARDS);
          holds = true;
          try { await change(); } finally { random.mockRestore(); }
          await net.push();
          holds = false;
          return last!;
        },
        /** The next time the copy asks for the rest of an answer, this happens and it gets none. */
        failOnce: (run: () => void) => { meanwhile = run; },
        level: async () => { await quiet(copy); await expectSame(w, copy); copy.stop(); },
      };
    };

    test.each(["at once", "while the rest is read", "when all is in"])("one from before a change with many rows, heard %s, doesn't take the place of the one that has the first of them", async (when) => {
      const { w, chats, copy, before, after: says, failOnce, level } = await heard(61);
      const change = await says(7, async () => { await bulk(w, chats[0]!, 410, 0); });
      expect(change.value).toMatchObject({ place: before.value.place, within: { shard: 7, rows: 400 }, more: true });
      expect(before.value.more).toBe(false);
      expect(toldTo(change.value), "it has told of that change").toEqual((await w.me.query(api.comma.copy.follow, {})).place);
      if (when === "while the rest is read") failOnce(before.give);
      change.give();
      if (when === "at once") before.give();
      if (when === "when all is in") {
        await quiet(copy);
        before.give();
      }
      await level();
    }, 30_000);

    const orders = [["first", true], ["last", false]] as const;
    test.each(orders)("of two that were cut in the same change either will do, though the newer one, heard %s, gave less of it", async (_, isNewerFirst) => {
      const { w, chats, after: says, level } = await heard(62);
      const change = await says(7, async () => { await bulk(w, chats[0]!, 410, 0); });
      // Four of its rows are now so long that they fill an answer by themselves.
      const longer = await says(9, async () => { await w.t.mutation(internal.comma.internal.upsertMessages, { messages: Array.from({ length: 4 }, (_, i) => ({ guid: `bulk ${i}`, conversationId: chats[0]!.id,
        dateCreated: NOW + i, isFromMe: true, text: `long ${i} ${"o".repeat(900_000)}`, edited: true, retracted: false, isGroupEvent: false, mentions: [], attachmentGuids: [], sourceVersion: 2,
        imessage: { chatGuid: chats[0]!.guids[0]!, service: "iMessage" as const, error: 0, isAssociatedMessage: false } })) as never }); });
      expect(longer.value.place).toEqual(change.value.place);
      expect([change.value.within?.rows, longer.value.within?.rows]).toEqual([400, 4]);
      for (const { give } of isNewerFirst ? [longer, change] : [change, longer]) give();
      await level();
    }, 30_000);

    test.each(orders)("a newer one that was cut early in the log, heard %s, and an older one that got further lose nothing of each other", async (_, isNewerFirst) => {
      const { w, does, chats, after: says, level } = await heard(63);
      const further = await says(20, does.message);
      await says(3, does.message);
      const cut = await says(3, async () => { await bulk(w, chats[0]!, 410, 0); });
      expect(further.value.place[20]).toBeGreaterThan(cut.value.place[20]!);
      expect(cut.value.place[3]).toBeGreaterThan(further.value.place[3]!);
      for (const { give } of isNewerFirst ? [cut, further] : [further, cut]) give();
      await level();
    }, 30_000);

    test.each(["with", "without"])("a copy that heard more than it has isn't level before its next live read has answered, %s reading the disk again", async (how) => {
      const { w, does, chats, copy, stored, after: says, hold, held, level } = await heard(66);
      const theirs = w.connect();
      const second = await start(w, stored.open().storage, theirs.server);
      await quiet(second);
      const further = await says(20, does.message);
      if (how === "with") {
        // The other window stores that one first, so this one finds the disk where the answer in its hand would bring it.
        await theirs.push();
        await quiet(second);
      }
      const cut = await says(3, async () => { await bulk(w, chats[0]!, 410, 0); });
      hold();
      const said: boolean[] = [];
      copy.onStatus(() => { said.push(copy.status().caughtUp); });
      further.give();
      cut.give();
      await until(() => held() !== cut);
      await copy.idle();
      const behind = said.indexOf(false);
      expect({ now: copy.status().caughtUp, before: said.slice(behind).includes(true) }).toEqual({ now: false, before: false });
      hold(false);
      held().give();
      await level();
      second.stop();
    }, 30_000);

    test.each(orders)("one that says the log was trimmed, heard %s, does no harm and is never taken for a late one", async (_, isNewerFirst) => {
      const { w, does, net, after: says, level } = await heard(64);
      const change = await says(7, does.message);
      vi.setSystemTime(NOW + 31 * 24 * 60 * 60 * 1000);
      const trimmed = await says(7, async () => { await w.t.mutation(internal.comma.copy.trim, { shard: 7 }); });
      expect(trimmed.value).toMatchObject({ refill: true, place: change.value.place });
      const { fills } = net;
      for (const { give } of isNewerFirst ? [trimmed, change] : [change, trimmed]) give();
      if (!isNewerFirst) await until(() => net.fills > fills);
      await level();
    }, 30_000);

    test.each(orders)("one that says the log began anew, heard %s, is never taken for a late one", async (_, isNewerFirst) => {
      const { w, net, copy, before, after: says } = await heard(65);
      const anew = await says(7, async () => { await w.t.run(async (ctx) => {
        for (const table of ["comma_copy_log", "comma_copy_heads"] as const) for (const row of await ctx.db.query(table).collect()) await ctx.db.delete(row._id);
      }); });
      expect(anew.value).toMatchObject({ refill: true, place: before.value.place.map(() => 0) });
      const { fills } = net;
      for (const { give } of isNewerFirst ? [anew, before] : [before, anew]) give();
      await until(() => net.fills > fills);
      copy.stop();
    }, 30_000);
  });

  const placeOnDisk = (stored: ReturnType<typeof disk>, record = "meta") => {
    const bytes = stored.data.get(`meta\n${record}`);
    return bytes ? (JSON.parse(new TextDecoder().decode(bytes)) as { place: number[] }).place : null;
  };
  /** A few conversations on the server, and how to unsend the last message of the first one. */
  const unsendable = async (seed: number) => {
    const w = world(rng(seed));
    const { does, chats } = life(w, rng(seed));
    for (let i = 0; i < 4; i++) await does.chat();
    const rows = async () => await w.t.run(async (ctx) => await ctx.db.query("comma_messages").collect());
    const gone = (await rows())[0]!;
    const question: Question = { ask: "messages", conversationId: gone.conversationId, count: 100 };
    const unsend = async () => {
      await w.t.mutation(internal.comma.internal.upsertMessages, { messages: [{ guid: gone.guid, conversationId: gone.conversationId, dateCreated: gone.dateCreated, isFromMe: gone.isFromMe,
        text: "", edited: false, retracted: true, isGroupEvent: false, mentions: [], attachmentGuids: [], sourceVersion: 1_000, imessage: gone.imessage } as never] });
    };
    /** Whether an answer to `question` still shows the message's text. */
    const shows = (value: unknown) => JSON.stringify(value).includes(gone.text);
    return { w, does, chats, question, unsend, shows };
  };

  test("a message unsent while the disk was full stays gone after a restart without a connection", async () => {
    const { w, question, unsend, shows } = await unsendable(51);
    const stored = disk();
    const window = stored.open();
    const net = w.connect();
    const copy = await start(w, window.storage, net.server);
    await net.push();
    await quiet(copy);
    expect(shows((await copy.ask(question)).value)).toBe(true);
    window.full = true;
    await unsend();
    await net.push();
    await until(async () => !shows((await copy.ask(question)).value));
    // There is room again, and the server has nothing more to say.
    window.full = false;
    await copy.idle();
    await until(() => String(placeOnDisk(stored, "views")) === String(placeOnDisk(stored)));
    copy.stop();

    const offline = w.connect();
    offline.up = false;
    const cold = await start(w, stored.open().storage, offline.server);
    expect(shows((await cold.ask(question)).value)).toBe(false);
    await expectSame(w, cold);
    cold.stop();
  }, 30_000);

  /** The Mac app's own storage, over a database whose connections can be closed under it. */
  const closable = () => {
    const idb = fakeIndexedDb();
    vi.stubGlobal("indexedDB", idb.api);
    return { idb, window: async () => webStorage(await openDatabase()), records: () => [...idb.disk.get("comma-copy")?.values() ?? []].reduce((sum, rows) => sum + rows.size, 0) };
  };

  test("a copy whose database was closed under it takes the next changes and stores them", async () => {
    const { w, does, chats, question, unsend, shows } = await unsendable(54);
    const { idb, window } = closable();
    const net = w.connect();
    const { after: later, waits } = movedClock();
    const copy = await start(w, await window(), net.server, later);
    await net.push();
    await quiet(copy);
    // Opened before, so its messages are in memory. The others were never opened, and are read for the next change.
    expect(shows((await copy.ask(question)).value)).toBe(true);
    idb.closeAll();
    for (const chat of chats) expect((await copy.ask({ ask: "messages", conversationId: chat.id, count: 5 })).complete).toBe(true);
    idb.closeAll();
    for (let i = 0; i < 8; i++) await does.message();
    await unsend();
    await net.push();
    await quiet(copy);
    expect(shows((await copy.ask(question)).value)).toBe(false);
    await expectSame(w, copy);
    // Nothing had to be tried again.
    expect(waits).toEqual([]);
    copy.stop();

    const offline = w.connect();
    offline.up = false;
    const cold = await start(w, await window(), offline.server);
    expect(shows((await cold.ask(question)).value)).toBe(false);
    await expectSame(w, cold);
    cold.stop();
  }, 30_000);

  test(`${HISTORIES} random histories in one window or two, with the database closing under them`, async () => {
    const did = { closed: 0, midWrite: 0, landed: 0, filling: 0 };
    for (let seed = FIRST_SEED; seed < FIRST_SEED + HISTORIES; seed++) {
      const random = rng(1_000 + seed);
      const w = world(random);
      const { step, does, chats } = life(w, random);
      for (let i = 0; i < 8; i++) await step();
      while (chats.length < 3) await does.chat();
      for (const chat of chats.slice(0, 2)) w.tracked.push({ ask: "messages", conversationId: chat.id, count: 100_000 });
      const { idb, window } = closable();
      /** At once, or once the next write has only its answer left to come, whether that write lands or not. */
      const close = (filling = false) => {
        did.closed++;
        if (filling) did.filling++;
        const told = (["at once", "late", "never"] as const)[Math.floor(random() * 3)]!;
        if (random() < 0.3) return idb.closeAll(false, told);
        const landed = random() < 0.5;
        idb.onLanding(() => {
          idb.onLanding(null);
          did.midWrite++;
          if (landed) did.landed++;
          idb.closeAll(landed, told);
        });
      };
      const nets = [0, 1].slice(0, random() < 0.5 ? 2 : 1).map(() => w.connect(true));
      if (random() < 0.5) close(true);
      const copies = await Promise.all(nets.map(async (net) => await start(w, await window(), net.server)));
      const screens = copies.map((copy) => watchScreen(w, copy));
      try {
        for (let i = 0; i < 20; i++) {
          await step();
          if (random() < 0.3) close();
          if (random() < 0.7) await Promise.all(nets.map((net) => net.push()));
          if (random() < 0.3) await tick(2);
        }
        for (const [i, net] of nets.entries()) {
          net.late = false;
          for (const deliver of net.held.splice(0)) deliver();
          await net.push();
          await quiet(copies[i]!);
        }
        for (const copy of copies) await expectSame(w, copy);
        expect(screens.flatMap(({ wrong }) => wrong)).toEqual([]);
        for (const copy of copies) copy.stop();
        const cold = w.connect();
        cold.up = false;
        const reopened = await start(w, await window(), cold.server);
        await expectSame(w, reopened);
        reopened.stop();
      } catch (error) {
        (error as Error).message = `seed ${seed}: ${(error as Error).message}`;
        throw error;
      }
    }
    if (process.env.COPY_SAY) console.log(JSON.stringify(did));
    if (HISTORIES >= 25) for (const [what, count] of Object.entries(did)) expect(count, what).toBeGreaterThan(5);
  }, 600_000);

  for (const when of ["before the erase", "during it, before it landed", "during it, after it landed"]) test(`access taken away leaves nothing on the disk, without a restart, though the database closed ${when}`, async () => {
    const { w } = await unsendable(55);
    const { idb, window, records } = closable();
    const net = w.connect();
    const copy = await start(w, await window(), net.server);
    await net.push();
    await quiet(copy);
    await tick(20);
    expect(records()).toBeGreaterThan(0);
    if (when === "before the erase") idb.closeAll();
    else idb.onLanding(() => { idb.onLanding(null); idb.closeAll(when.endsWith("after it landed")); });
    await net.set(false);
    net.denied = true;
    await net.set(true);
    await until(() => records() === 0);
    expect(await copy.ask({ ask: "conversations" })).toEqual({ value: [], complete: false });
    copy.stop();
  }, 30_000);

  test("a place that moved without a row while the disk was full is stored too", async () => {
    const { w, unsend } = await unsendable(52);
    const stored = disk();
    const window = stored.open();
    const net = w.connect();
    let bare = false;
    const copy = await start(w, window.storage, { ...net.server, watch: (name, args, onValue, onError) =>
      net.server.watch(name, args, (value) => { onValue(bare ? { ...value as object, rows: [], urls: {} } : value); }, onError) });
    await net.push();
    await quiet(copy);
    const before = String(placeOnDisk(stored));
    [bare, window.full] = [true, true];
    await unsend();
    await net.push();
    await tick(20);
    expect(String(placeOnDisk(stored))).toBe(before);
    window.full = false;
    await copy.idle();
    copy.stop();
    const { place } = await w.me.query(api.comma.copy.follow, {});
    expect(placeOnDisk(stored)).toEqual(place);
  }, 30_000);

  test("a window whose disk was full takes over what another one stored since", async () => {
    const { w, does, unsend } = await unsendable(53);
    const stored = disk();
    const windows = [stored.open(), stored.open()] as const;
    const nets = [w.connect(), w.connect()] as const;
    const late = await start(w, windows[0].storage, nets[0].server);
    await quiet(late);
    const other = await start(w, windows[1].storage, nets[1].server);
    await quiet(other);
    windows[0].full = true;
    await unsend();
    await nets[0].push();
    await tick(20);
    // From here on only the other window hears of anything.
    nets[0].up = false;
    await does.message();
    await nets[1].push();
    await quiet(other);
    windows[0].full = false;
    await late.idle();
    await expectSame(w, late);
    expect(placeOnDisk(stored)).toEqual((await w.me.query(api.comma.copy.follow, {})).place);
    late.stop();
    other.stop();
  }, 30_000);

  /** One window shows an unsent message as gone, the disk holds what another window stored before that, and nobody is connected. */
  const aheadOfTheDisk = async (seed: number) => {
    const world = await unsendable(seed);
    const { w, does, question, unsend, shows } = world;
    const stored = disk();
    const windows = [stored.open(), stored.open()] as const;
    const nets = [w.connect(), w.connect()] as const;
    const copy = await start(w, windows[0].storage, nets[0].server);
    await quiet(copy);
    const other = await start(w, windows[1].storage, nets[1].server);
    await quiet(other);
    await copy.ask(question);
    windows[0].full = true;
    await does.message();
    await nets[1].push();
    await quiet(other);
    other.stop();
    await unsend();
    await nets[0].push();
    await until(async () => !shows((await copy.ask(question)).value));
    await nets[0].set(false);
    expect(placeOnDisk(stored)).not.toEqual((await w.me.query(api.comma.copy.follow, {})).place);
    const wrong: unknown[] = [];
    copy.follow(question, ({ value, complete }) => { if (complete && shows(value)) wrong.push(value); });
    return { ...world, stored, window: windows[0], net: nets[0], copy, wrong };
  };
  const endsLevel = async ({ w, copy, net, stored, wrong }: Awaited<ReturnType<typeof aheadOfTheDisk>>) => {
    await net.set(true);
    await quiet(copy);
    await expectSame(w, copy);
    expect(wrong).toEqual([]);
    expect(placeOnDisk(stored)).toEqual((await w.me.query(api.comma.copy.follow, {})).place);
    copy.stop();
  };

  test("a window ahead of what another one stored keeps what it shows until it has a connection", async () => {
    const all = await aheadOfTheDisk(54);
    const { copy, question, shows, window } = all;
    window.full = false;
    await copy.idle();
    await tick(50);
    const { value, complete } = await copy.ask(question);
    expect({ shows: shows(value), complete }).toEqual({ shows: false, complete: true });
    await endsLevel(all);
  }, 30_000);

  test("a change that finds an older disk from another window never brings an unsent message back", async () => {
    const all = await aheadOfTheDisk(59);
    // No other try comes first, so storing the change is what finds the other window's place.
    vi.spyOn(all.copy as unknown as { saveAgain: () => Promise<void> }, "saveAgain").mockResolvedValue();
    all.window.full = false;
    await all.does.message();
    await endsLevel(all);
  }, 30_000);

  test("reading the older disk again for another conversation never shows an unsent message as the whole answer", async () => {
    const all = await aheadOfTheDisk(55);
    const { copy, question, shows, chats } = all;
    for (const { id } of chats.slice(1)) expect((await copy.ask({ ask: "messages", conversationId: id, count: 100 })).complete).toBe(false);
    const { value, complete } = await copy.ask(question);
    // This is the older disk, and the answer says so.
    expect({ shows: shows(value), complete }).toEqual({ shows: true, complete: false });
    all.window.full = false;
    await endsLevel(all);
  }, 30_000);

  test("a disk that is ahead in one part and behind in another is read again and never shown as whole", async () => {
    const all = await aheadOfTheDisk(56);
    const { copy, question, stored, window, w } = all;
    const { place } = await w.me.query(api.comma.copy.follow, {});
    const meta = JSON.parse(new TextDecoder().decode(stored.data.get("meta\nmeta"))) as { place: number[] };
    const even = meta.place.findIndex((seq, shard) => seq === place[shard]);
    meta.place[even]!++;
    stored.data.set("meta\nmeta", new TextEncoder().encode(JSON.stringify(meta)));
    window.full = false;
    await copy.idle();
    expect((await copy.ask(question)).complete).toBe(false);
    await endsLevel(all);
  }, 30_000);

  test("a full disk is tried less and less often, and not at all once the copy is closed or erased", async () => {
    const { w, unsend } = await unsendable(57);
    for (const end of ["closed", "erased"] as const) {
      const stored = disk();
      const window = stored.open();
      let tries = 0;
      const net = w.connect();
      const copy = await start(w, { ...window.storage, commit: async (writes, only) => {
        if (window.full) tries++;
        return await window.storage.commit(writes, only);
      } }, net.server);
      await net.push();
      await quiet(copy);
      window.full = true;
      await unsend();
      await w.me.mutation(api.comma.triage.markUnread, { conversationId: (await w.t.run(async (ctx) => await ctx.db.query("comma_conversations").first()))!._id });
      await net.push();
      await tick(600);
      expect(tries).toBeGreaterThan(4);
      expect(tries).toBeLessThan(16);
      if (end === "closed") copy.stop();
      else {
        net.denied = true;
        for (let i = 0; i < 9; i++) { await net.push(); await tick(100); }
        expect(stored.data.size).toBe(0);
      }
      const before = [...stored.data.values()];
      const tried = tries;
      await tick(300);
      expect(tries).toBe(tried);
      window.full = false;
      await tick(300);
      expect([...stored.data.values()]).toEqual(before);
      copy.stop();
    }
  }, 30_000);

  test("marking unread waits for the new version when another window stored the old one", async () => {
    const w = world(rng(46));
    const { does, chats } = life(w, rng(46));
    await does.chat();
    const stored = disk();
    const [net, slowNet] = [w.connect(), w.connect()];
    const quick = await start(w, stored.open().storage, net.server);
    await net.push();
    await quiet(quick);
    // Let catchUp see the new version before a live answer can process it.
    const slow = await start(w, stored.open().storage, { ...slowNet.server,
      mutate: async () => await w.me.mutation(api.comma.triage.markUnread, { conversationId: chats[0]!.id }),
    });
    await quiet(slow);
    await does.message();
    await net.push();
    await quiet(quick);
    quick.stop();
    // The slow window will find the version raised, and on the disk a copy newer than its own and older than that.
    await w.t.mutation(internal.comma.copy.raiseVersion, {});
    const conversationId = chats[0]!.id;
    await slow.act({ mutation: "comma/triage:markUnread", args: { conversationId } });
    const answer = await slow.ask({ ask: "conversation", conversationId });
    const expected = await serverSays(w, { ask: "conversation", conversationId });
    await quiet(slow);
    slow.stop();
    expect({ ...answer, value: seen(answer.value) }).toEqual({ complete: true, value: seen(expected) });
  }, 30_000);

  test("a damaged conversation is never shown as whole, and comes back without a restart once connected", async () => {
    for (const damage of ["missing", "changed", "fewer"]) {
      const w = world(rng(43));
      const { does, chats } = life(w, rng(43));
      for (let i = 0; i < 4; i++) await does.chat();
      const stored = disk();
      const net = w.connect();
      const first = await start(w, stored.open().storage, net.server);
      await net.push();
      await quiet(first);
      first.stop();
      const beside = "secrets\n" + SAVED_LIST;
      stored.data.set(beside, new Uint8Array([1]));
      const window = stored.open();
      const later = w.connect();
      later.up = false;
      const copy = await start(w, window.storage, later.server);
      await copy.idle();
      const key = `messages\n${chats[0]!.id}`;
      if (damage === "missing") stored.data.delete(key);
      else if (damage === "fewer") stored.data.set(key, new TextEncoder().encode("[]"));
      else stored.data.set(key, stored.data.get(key)!.slice(0, 40));
      const question: Question = { ask: "messages", conversationId: chats[0]!.id, count: 5 };
      const told: { value: unknown; complete: boolean }[] = [];
      copy.follow(question, (answer) => { told.push(answer); });
      await tick(100);
      expect(told.length).toBeGreaterThan(0);
      expect({ damage, whole: told.filter((answer) => answer.complete) }).toEqual({ damage, whole: [] });
      // One damaged record costs the whole copy. What the page keeps beside it stays: `clear` would have it dropped.
      expect((await copy.ask({ ask: "conversations" })).complete).toBe(false);
      expect({ damage, left: [...stored.data.keys()], cleared: window.cleared }).toEqual({ damage, left: [beside], cleared: 0 });
      await later.set(true);
      await quiet(copy);
      await tick(20);
      const last = told[told.length - 1]!;
      expect({ damage, ...last, value: seen(last.value) }).toEqual({ damage, complete: true, value: seen(await serverSays(w, question)) });
      await expectSame(w, copy);
      copy.stop();
    }
  }, 30_000);

  test("a window that knows of no place takes the disk as it finds it: empty, filled by another window, or in an older format", async () => {
    for (const found of ["nothing", "another window's copy", "an older format"]) {
      const w = world(rng(59));
      const { step } = life(w, rng(59));
      for (let i = 0; i < 12; i++) await step();
      const stored = disk();
      const late = w.connect();
      late.up = false;
      const window = stored.open();
      const copy = await start(w, window.storage, late.server);
      await tick(10);
      expect({ found, ...copy.status() }).toEqual({ found, loaded: true, filled: false, caughtUp: false });
      // Only now does the disk hold something, and this window has not heard of it.
      const net = w.connect();
      const made = found === "an older format" ? disk() : stored;
      const other = made.open();
      const first = found === "nothing" ? null : await start(w, other.storage, net.server);
      if (first) {
        await net.push();
        await quiet(first);
      }
      if (found === "an older format") {
        first!.stop();
        const meta = JSON.parse(new TextDecoder().decode(made.data.get("meta\nmeta"))) as { format: number };
        made.data.set("meta\nmeta", new TextEncoder().encode(JSON.stringify({ ...meta, format: meta.format - 1 })));
        made.data.set("messages\nkept by the older format", new Uint8Array([1]));
        for (const [key, value] of made.data) stored.data.set(key, value);
      }
      await late.set(true);
      await quiet(copy);
      await expectSame(w, copy);
      expect({ found, fillsAgain: late.fills > 0, cleared: window.cleared + other.cleared, left: stored.data.has("messages\nkept by the older format") })
        .toEqual({ found, fillsAgain: found !== "another window's copy", cleared: 0, left: false });
      if (found === "another window's copy") await expectSame(w, first!);
      await tick(20);
      first?.stop();
      copy.stop();
    }
  }, 30_000);

  test("a conversation read from the disk while it changes does not stay old", async () => {
    const w = world(rng(44));
    const { does, chats } = life(w, rng(44));
    await does.chat();
    const stored = disk();
    const net = w.connect();
    const first = await start(w, stored.open().storage, net.server);
    await net.push();
    await quiet(first);
    first.stop();
    const { storage } = stored.open();
    const mine = w.connect();
    let bringOver = () => {};
    let reads = 0;
    // The first read finds the old rows, and they take their time to arrive.
    const copy = await start(w, { ...storage, get: async (store, key) => {
      const bytes = await storage.get(store, key);
      if (store === "messages" && reads++ === 0) await new Promise<void>((resolve) => { bringOver = resolve; });
      return bytes;
    } }, mine.server);
    await quiet(copy);
    const question: Question = { ask: "messages", conversationId: chats[0]!.id, count: 5 };
    const asked = copy.ask(question);
    for (let i = 0; i < 100 && reads === 0; i++) await tick(1);
    const before = seen(await serverSays(w, question));
    await does.edit();
    const now = seen(await serverSays(w, question));
    expect(now).not.toEqual(before);
    await mine.push();
    await quiet(copy);
    bringOver();
    await asked;
    const answer = await copy.ask(question);
    expect({ ...answer, value: seen(answer.value) }).toEqual({ complete: true, value: now });
    copy.stop();
  }, 30_000);

  test("a window that starts while another one stores something shows one moment, not two mixed", async () => {
    const w = world(rng(57));
    const { does, chats } = life(w, rng(57));
    await does.chat();
    // With one other person the row needs no message, so it is answered before the messages have been read.
    expect(chats[0]!.group).toBe(false);
    const stored = disk();
    const net = w.connect();
    const quick = await start(w, stored.open().storage, net.server);
    await net.push();
    await quiet(quick);
    const question: Question = { ask: "conversation", conversationId: chats[0]!.id };
    const { storage } = stored.open();
    let reading = true;
    let goOn = () => {};
    const messagesRead = new Promise<void>((resolve) => { goOn = resolve; });
    const offline = w.connect();
    offline.up = false;
    const late = await start(w, { ...storage, entries: async (store) => {
      // The place has been read and the rows have not: the other window pins the conversation, which is a new record, and
      // then stores a message, which changes one that was there.
      if (store === "rows" && reading) {
        reading = false;
        await w.me.mutation(api.comma.triage.setPinned, { conversationId: chats[0]!.id, pinned: true });
        await does.message();
        await net.push();
        await quiet(quick);
      }
      if (store === "messages") await messagesRead;
      return await storage.entries(store);
    } }, offline.server);
    const answer = await late.ask(question);
    expect(reading).toBe(false);
    expect({ ...answer, value: seen(answer.value) }).toEqual({ complete: true, value: seen(await serverSays(w, question)) });
    goOn();
    await late.idle();
    late.stop();
    quick.stop();
  }, 30_000);

  test("a copy whose live read fails is not caught up until it hears from the server again", async () => {
    const w = world(rng(52));
    const { does } = life(w, rng(52));
    await does.chat();
    const net = w.connect();
    const copy = await start(w, disk().open().storage, net.server);
    await net.push();
    await quiet(copy);
    expect(copy.status()).toEqual({ loaded: true, filled: true, caughtUp: true });
    const heard: boolean[] = [];
    copy.onStatus(() => { heard.push(copy.status().caughtUp); });
    // The connection is up all along.
    net.denied = true;
    await net.push();
    await does.message();
    expect(copy.status()).toEqual({ loaded: true, filled: true, caughtUp: false });
    expect(heard).toEqual([false]);
    net.denied = false;
    await quiet(copy);
    expect(heard[heard.length - 1]).toBe(true);
    await expectSame(w, copy);
    copy.stop();
  }, 30_000);

  test("a sign-in refused now and then, with answers in between, erases nothing", async () => {
    const w = world(rng(58));
    const { does } = life(w, rng(58));
    await does.chat();
    const window = disk().open();
    const net = w.connect();
    const copy = await start(w, window.storage, net.server);
    await net.push();
    await quiet(copy);
    for (let i = 0; i < 5; i++) {
      net.denied = true;
      await does.message();
      await net.push();
      net.denied = false;
      await quiet(copy);
      // Over a minute goes by, so the next refusal counts again.
      await tick(150);
    }
    expect(window.cleared).toBe(0);
    await expectSame(w, copy);
    copy.stop();
  }, 30_000);

  test("what changed while a window was away comes in parts, and none is shown before the last", async () => {
    const w = world(rng(57));
    const { does, chats } = life(w, rng(57));
    await does.chat();
    const window = disk().open();
    const net = w.connect();
    const copy = await start(w, window.storage, net.server);
    await net.push();
    await quiet(copy);
    const fills = net.fills;
    const question: Question = { ask: "messages", conversationId: chats[0]!.id, count: 100_000 };
    const before = seen(await serverSays(w, question));
    const said: { value: unknown; complete: boolean }[] = [];
    copy.follow(question, (answer) => { said.push(answer); });
    await net.set(false);
    // One answer holds 400 rows.
    for (let batch = 0; batch < 5; batch++) await bulk(w, chats[0]!, 100, 10_000 + batch * 100);
    await net.set(true);
    await quiet(copy);
    await tick(20);
    const now = seen(await serverSays(w, question));
    expect((now as { rows: unknown[] }).rows.length).toBeGreaterThan(500);
    expect(said.length).toBeGreaterThan(1);
    for (const answer of said.filter(({ complete }) => complete)) expect([before, now]).toContainEqual(seen(answer.value));
    expect({ fills: net.fills, cleared: window.cleared }).toEqual({ fills, cleared: 0 });
    await expectSame(w, copy);
    copy.stop();
  }, 30_000);

  test("answers that come again after newer ones change nothing", async () => {
    const w = world(rng(60));
    const { does, sent, chats } = life(w, rng(60));
    await does.chat();
    const net = w.connect();
    const again: (() => void)[] = [];
    const window = disk().open();
    const copy = await start(w, window.storage, { ...net.server, watch: (name, args, onValue, onError) =>
      net.server.watch(name, args, (value) => {
        // An answer that says to fill again may be an old one too, and is asked about before anything is thrown away.
        again.push(() => { onValue(value); }, () => { onValue({ ...value as object, refill: true }); });
        onValue(value);
      }, onError) });
    await net.push();
    await quiet(copy);
    const next = async () => { await net.push(); await quiet(copy); };
    // The same message gets a reaction, an edit and another edit, and then the reaction is taken back.
    const react = async (removed: boolean, at: number) => await w.t.mutation(internal.comma.internal.upsertMessages, { messages: [{
      guid: `reaction-${at}`, conversationId: chats[0]!.id, dateCreated: NOW + at, isFromMe: true, text: "", edited: false, retracted: false, isGroupEvent: false, mentions: [], attachmentGuids: [], sourceVersion: 1,
      imessage: { chatGuid: chats[0]!.guids[0]!, service: "iMessage" as const, error: 0, isAssociatedMessage: true, tapback: { targetGuid: sent[0]!.guid, reaction: "love", remove: removed } },
    } as never] });
    const question: Question = { ask: "messages", conversationId: chats[0]!.id, count: 100_000 };
    const reactions = async () => ((await copy.ask(question)).value as { rows: { reactions: unknown[] }[] }).rows[0]!.reactions.length;
    await react(false, 60_000);
    await next();
    expect(await reactions()).toBe(1);
    for (let i = 0; i < 2; i++) { await does.edit(); await next(); }
    await react(true, 70_000);
    await next();
    expect(await reactions()).toBe(0);
    await expectSame(w, copy);
    for (const deliver of again.splice(0)) {
      deliver();
      await copy.idle();
      await expectSame(w, copy);
    }
    expect(window.cleared).toBe(0);
    await tick(20);
    copy.stop();
  }, 30_000);

  test("the list a window started with goes when it reads the disk again", async () => {
    const w = world(rng(57));
    const { does, chats } = life(w, rng(57));
    for (let i = 0; i < 2; i++) await does.chat();
    const stored = disk();
    const net = w.connect();
    const other = await start(w, stored.open().storage, net.server);
    await net.push();
    await quiet(other);
    for (let i = 0; i < 2_000 && !stored.data.has("meta\nviews"); i++) await tick(1);
    const offline = w.connect();
    offline.up = false;
    const copy = await start(w, stored.open().storage, offline.server);
    const question: Question = { ask: "conversations" };
    const before = seen(await serverSays(w, question));
    expect(await copy.ask(question).then((answer) => ({ ...answer, value: seen(answer.value) }))).toEqual({ complete: true, value: before });
    await w.me.mutation(api.comma.triage.setPinned, { conversationId: chats[0]!.id, pinned: true });
    await net.push();
    await quiet(other);
    // A conversation nobody opened has it read the disk again, where the other window has stored the pin.
    await copy.ask({ ask: "messages", conversationId: chats[0]!.id, count: 5 });
    const now = seen(await serverSays(w, question));
    expect(now).not.toEqual(before);
    expect(await copy.ask(question).then((answer) => ({ ...answer, value: seen(answer.value) }))).toEqual({ complete: true, value: now });
    copy.stop();
    other.stop();
  }, 30_000);

  test("a conversation that lost all its messages is no damage at the next start", async () => {
    const w = world(rng(62));
    const { does, chats } = life(w, rng(62));
    for (let i = 0; i < 3; i++) await does.chat();
    const stored = disk();
    const net = w.connect();
    const copy = await start(w, stored.open().storage, net.server);
    await net.push();
    await quiet(copy);
    const conversationId = chats[0]!.id;
    await w.t.run(async (ctx) => {
      const { db, flush } = loggedDb(ctx.db);
      const messages = await db.query("comma_messages").filter((q) => q.eq(q.field("conversationId"), conversationId)).collect();
      expect(messages.length).toBeGreaterThan(0);
      for (const { _id } of messages) await db.delete(_id);
      await flush();
    });
    await net.push();
    await quiet(copy);
    await expectSame(w, copy);
    copy.stop();
    const offline = w.connect();
    offline.up = false;
    const cold = await start(w, stored.open().storage, offline.server);
    await cold.idle();
    await expectSame(w, cold);
    cold.stop();
  }, 30_000);

  test("a reaction stored as a message is not found by its text, however it is marked", async () => {
    const w = world(rng(57));
    const { does } = life(w, rng(57));
    await does.chat();
    // Older rows say it one way and newer ones the other.
    await w.t.run(async (ctx) => {
      const { _id, _creationTime, ...row } = (await ctx.db.query("comma_messages").first())!;
      await ctx.db.insert("comma_messages", { ...row, guid: "old-reaction", text: "Loved one", isTapback: true });
      await ctx.db.insert("comma_messages", { ...row, guid: "new-reaction", text: "Loved one", imessage: { ...row.imessage!, isAssociatedMessage: true } });
    });
    const net = w.connect();
    const copy = await start(w, disk().open().storage, net.server);
    await net.push();
    await quiet(copy);
    expect(((await copy.ask({ ask: "search", query: "loved", count: 5 })).value as { total: number }).total).toBe(0);
    copy.stop();
  }, 30_000);

  test("however much changes, one live read is open, and none once the copy stops", async () => {
    const w = world(rng(58));
    const { does } = life(w, rng(58));
    await does.chat();
    const net = w.connect();
    const copy = await start(w, disk().open().storage, net.server);
    await net.push();
    await quiet(copy);
    for (let i = 0; i < 5; i++) {
      await does.message();
      await net.push();
      await quiet(copy);
    }
    // Let what is on its way arrive, so nothing of this runs into the next test.
    await tick(20);
    expect(net.watching()).toBe(1);
    copy.stop();
    expect(net.watching()).toBe(0);
  }, 30_000);

  test("a copy that another window erased is filled again", async () => {
    const w = world(rng(58));
    const { does, chats } = life(w, rng(58));
    await does.chat();
    const stored = disk();
    const net = w.connect();
    const copy = await start(w, stored.open().storage, net.server);
    await net.push();
    await quiet(copy);
    stored.data.clear();
    // A pin is stored without reading a conversation first, so only the write can find out.
    await w.me.mutation(api.comma.triage.setPinned, { conversationId: chats[0]!.id, pinned: true });
    await net.push();
    await quiet(copy);
    await expectSame(w, copy);
    copy.stop();
    const offline = w.connect();
    offline.up = false;
    const cold = await start(w, stored.open().storage, offline.server);
    await expectSame(w, cold);
    cold.stop();
  }, 30_000);

  test("values are in Convex's own order", () => {
    const values = [undefined, null, -1, 0, 2.5, 10, false, true, "", "B", "a", "a b", "b", "é"];
    for (const a of values) for (const b of values) expect({ a, b, order: Math.sign(compareValues(a, b)) }).toEqual({ a, b, order: Math.sign(convexOrder(a, b)) });
  });

  test("a damaged copy that could not be erased at once is never built upon", async () => {
    const w = world(rng(47));
    const { does, chats } = life(w, rng(47));
    for (let i = 0; i < 40; i++) await does.chat();
    for (const chat of chats) await w.me.mutation(api.comma.triage.setPinned, { conversationId: chat.id, pinned: true });
    const stored = disk();
    const [net, slowNet] = [w.connect(), w.connect()];
    const quick = await start(w, stored.open().storage, net.server);
    await net.push();
    await quiet(quick);
    const { storage } = stored.open();
    let failures = 0;
    /** The disk is full just when the damaged copy should go. */
    const fail = () => { if (failures++ === 0) throw new Error("QuotaExceededError"); };
    const clock = movedClock();
    const slowly = counted(slowNet.server, { ...storage,
      clear: async () => { fail(); await storage.clear(); },
      commit: async (writes, only) => { if (writes.length > 1 && writes.every(({ value }) => value === null)) fail(); return await storage.commit(writes, only); },
    });
    const slow = await start(w, slowly.storage, slowly.server, clock.after);
    await quiet(slow);
    // The other window stores something, so this one has to read the disk again, and one record of several rows is gone.
    await does.message();
    await net.push();
    await quiet(quick);
    quick.stop();
    const [key, rows] = [...stored.data].filter(([name]) => name.startsWith("rows\ncomma_conversation_state:"))
      .map(([name, bytes]) => [name, JSON.parse(new TextDecoder().decode(bytes)) as { conversationId: Id<"comma_conversations"> }[]] as const).find(([, some]) => some.length > 1)!;
    stored.data.delete(key);
    await w.me.mutation(api.comma.triage.setPinned, { conversationId: rows[0]!.conversationId, pinned: false });
    await slowNet.push();
    await until(() => failures > 0);
    await slowly.settled();
    // A second later it puts that right by itself.
    expect(clock.waits).toEqual([1_000]);
    await clock.pass(1_000, slowly.settled);
    await quiet(slow);
    slow.stop();

    // Whatever the window did meanwhile, the next start is right or says that it is not.
    const offline = w.connect();
    offline.up = false;
    const cold = await start(w, stored.open().storage, offline.server);
    const question: Question = { ask: "conversations" };
    const answer = await cold.ask(question);
    if (answer.complete) expect(seen(answer.value)).toEqual(seen(await serverSays(w, question)));
    cold.stop();
    expect(answer.complete).toBe(true);
  }, 30_000);

  test("a reload that fails halfway is done again before anything is built upon it", async () => {
    const w = world(rng(48));
    const { does } = life(w, rng(48));
    for (let i = 0; i < 12; i++) await does.chat();
    const stored = disk();
    const [net, slowNet] = [w.connect(), w.connect()];
    const quick = await start(w, stored.open().storage, net.server);
    await net.push();
    await quiet(quick);
    const { storage } = stored.open();
    let failing = 0;
    let failed = 0;
    // A large read fails where the small ones go through.
    const slow = await start(w, { ...storage, entries: async (store) => {
      if (store === "rows" && failing > 0) { failing--; failed++; throw new Error("The disk could not be read"); }
      return await storage.entries(store);
    } }, slowNet.server);
    await quiet(slow);
    // The other window stores something, so this one has to read the disk again.
    await does.message();
    await net.push();
    await quiet(quick);
    quick.stop();
    failing = 2;
    await does.message();
    await slowNet.push();
    await tick(300);
    expect(failed).toBe(2);
    slow.stop();

    const offline = w.connect();
    offline.up = false;
    const cold = await start(w, stored.open().storage, offline.server);
    await expectSame(w, cold);
    cold.stop();
  }, 30_000);

  test("a device that gets its access back fills again, though the erase failed at first", async () => {
    const w = world(rng(49));
    const { step } = life(w, rng(49));
    for (let i = 0; i < 20; i++) await step();
    const stored = disk();
    const { storage } = stored.open();
    let failures = 0;
    const net = w.connect();
    const copy = await start(w, { ...storage, clear: async () => { if (failures++ === 0) throw new Error("The disk could not be written"); await storage.clear(); } }, net.server);
    await net.push();
    await quiet(copy);
    net.denied = true;
    for (let i = 0; i < 9; i++) { await net.push(); await tick(100); }
    expect({ failed: failures > 1, left: stored.data.size }).toEqual({ failed: true, left: 0 });
    net.denied = false;
    await net.push();
    await quiet(copy);
    await expectSame(w, copy);
    copy.stop();
  }, 30_000);

  test("damage a change comes across is put right, though the erase failed at first", async () => {
    const w = world(rng(50));
    const { does, chats } = life(w, rng(50));
    for (let i = 0; i < 4; i++) await does.chat();
    const stored = disk();
    const net = w.connect();
    const first = await start(w, stored.open().storage, net.server);
    await net.push();
    await quiet(first);
    first.stop();
    const { storage } = stored.open();
    let failures = 0;
    const fail = () => { if (failures++ === 0) throw new Error("QuotaExceededError"); };
    const later = w.connect();
    const copy = await start(w, { ...storage,
      clear: async () => { fail(); await storage.clear(); },
      commit: async (writes, only) => { if (writes.length > 1 && writes.every(({ value }) => value === null)) fail(); return await storage.commit(writes, only); },
    }, later.server);
    await quiet(copy);
    for (const chat of chats) stored.data.delete(`messages\n${chat.id}`);
    const said: { value: unknown; complete: boolean }[] = [];
    const question: Question = { ask: "conversations" };
    copy.follow(question, (answer) => { said.push(answer); });
    await tick(5);
    const before = seen(await serverSays(w, question));
    await does.edit();
    await later.push();
    await tick(20);
    await quiet(copy);
    await tick(20);
    expect(failures).toBeGreaterThan(1);
    const now = seen(await serverSays(w, question));
    for (const answer of said.filter(({ complete }) => complete)) expect([before, now]).toContainEqual(seen(answer.value));
    await expectSame(w, copy);
    copy.stop();
  }, 30_000);

  test("a search reads each conversation it found something in once, however many results it has there", async () => {
    const w = world(rng(31));
    const { does, chats } = life(w, rng(31));
    await does.chat();
    for (let i = 0; i < 30; i++) await does.message();
    const stored = disk();
    const net = w.connect();
    const first = await start(w, stored.open().storage, net.server);
    await net.push();
    await quiet(first);
    first.stop();
    const { storage } = stored.open();
    const reads: string[] = [];
    const cold = w.connect();
    cold.up = false;
    const copy = createDeviceCopy({ server: cold.server, storage: { ...storage, get: async (store, key) => { if (store === "messages") reads.push(key); return await storage.get(store, key); } }, cipher: plain, now: () => Date.now(), after });
    await copy.start();
    const { value } = await copy.ask({ ask: "search", query: "o", count: 50 });
    const { rows } = value as { rows: { conversationId: string }[] };
    expect(rows.length).toBeGreaterThan(5);
    expect(chats.length).toBeGreaterThan(0);
    expect([...reads].sort()).toEqual([...new Set(rows.map((row) => row.conversationId))].sort());
    copy.stop();
  }, 30_000);

  test("revocation still erases the device copy when another window wrote meta last", async () => {
    const w = world(rng(12));
    const { does } = life(w, rng(12));
    for (let i = 0; i < 6; i++) await does.chat();
    const stored = disk();
    const windows = [stored.open(), stored.open()] as const;
    const nets = [w.connect(), w.connect()] as const;
    const first = await start(w, windows[0].storage, nets[0].server);
    await nets[0].push();
    await quiet(first);
    const second = await start(w, windows[1].storage, nets[1].server);
    await nets[1].push();
    await quiet(second);
    // Second window advances disk meta ahead of first window.
    await does.message();
    await nets[1].push();
    await quiet(second);
    // Access is revoked on first window: three connected refusals a minute apart must erase shared disk.
    await nets[0].set(false);
    nets[0].denied = true;
    await nets[0].set(true);
    await tick(600);
    expect(stored.data.size).toBe(0);
    expect(windows[0].cleared).toBeGreaterThanOrEqual(1);
    expect(await first.ask({ ask: "conversations" })).toEqual({ value: [], complete: false });
    first.stop();
    second.stop();
  }, 30_000);
});

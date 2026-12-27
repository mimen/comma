/**
 * The server in the truth tests: Comma's real Convex functions over convex-test, what can happen to it, and what it
 * would have answered at any moment it was ever in. Nothing here imitates a rule of the server's; the one answer worked
 * out here is search, because the server's own stops at 50 rows.
 */
import { makeFunctionReference, type FunctionReference } from "convex/server";
import { convexTest } from "convex-test";

import type { Question } from "../../apps/imsg/client/src/device-copy/port";
import { tapbackKey } from "../../apps/imsg/shared/platform-profile";
import type { Doc, Id, TableNames } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { ALLOWED_EMAIL } from "../_lib/authed";
import schema from "../schema";

import { pick, type Backend, type Random, type Sim } from "./deviceCopySim.vitest";

export type Modules = Record<string, () => Promise<unknown>>;
type Args = Record<string, unknown>;
type AnyDoc = { _id: string; _creationTime: number } & Record<string, unknown>;

/** The part of convex-test's database the tests reach into: to look at rows at once, and to go back to an earlier moment. */
interface FakeDb {
  _documents: Record<string, AnyDoc>;
  _writes: Record<string, AnyDoc | null>[];
  _lastCreationTime: number;
  _iterateDocs: (table: string, each: (doc: AnyDoc) => void) => void;
  get: (id: string) => AnyDoc | null;
}

/** One moment the server was in, with every row as it was. */
export interface Moment { docs: Record<string, AnyDoc>; what: string }

const tableOf = (id: string) => id.slice(id.indexOf(";") + 1);
const EVERYTHING = { numItems: 1_000_000, cursor: null };

const plain = (_key: string, value: unknown): unknown => value !== null && typeof value === "object" && !Array.isArray(value)
  ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== "historyId").sort(([a], [b]) => (a < b ? -1 : 1))) : value;
/** An answer as text: the same rows always give the same text. `historyId` is left out, as port.ts agrees. */
export const textOf = (value: unknown): string => JSON.stringify(value, plain) ?? "undefined";
/** The answer as it looks after that. */
export const seen = (value: unknown): unknown => JSON.parse(textOf(value));

const folded = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

export interface MessageRow { _id: string; _creationTime: number; guid: string; dateCreated: number; sourceVersion: number; text: string }

export class Server implements Backend {
  readonly moments: Moment[] = [];
  /** Something was done that a device can only learn of by filling again. */
  mayRefill = false;
  /** Runs when the server has changed. */
  onChange: () => void = () => {};
  private readonly db: FakeDb;
  private readonly me: ReturnType<ReturnType<typeof convexTest>["withIdentity"]>;
  private readonly t: ReturnType<typeof convexTest>;
  private readonly said = new Map<Moment, Map<string, Promise<unknown>>>();
  /** Rows by table, for whichever moment the database stands at. */
  private tables = new Map<string, Map<string, AnyDoc>>();
  /** The database stands at an earlier moment. */
  private away = false;

  constructor(readonly sim: Sim, modules: Modules) {
    this.t = convexTest(schema, modules);
    this.me = this.t.withIdentity({ subject: "me", email: ALLOWED_EMAIL });
    this.db = (globalThis as unknown as { Convex: { components: Record<string, { db: FakeDb }> } }).Convex.components[""]!.db;
    // convex-test walks every row of every table for each query. This walks the one table asked about.
    this.db._iterateDocs = (table, each) => {
      const written = new Set<string>();
      for (const writes of this.db._writes) for (const id of Object.keys(writes)) if (tableOf(id) === table) written.add(id);
      for (const [id, doc] of this.table(table)) if (!written.has(id)) each(doc);
      for (const id of written) { const doc = this.db.get(id); if (doc) each(doc); }
    };
    this.moments.push({ docs: {}, what: "nothing" });
  }

  private table(name: string): Map<string, AnyDoc> {
    if (this.tables.size === 0) {
      for (const [id, doc] of Object.entries(this.db._documents)) {
        const table = tableOf(id);
        let rows = this.tables.get(table);
        if (!rows) this.tables.set(table, rows = new Map());
        rows.set(id, doc);
      }
      if (this.tables.size === 0) this.tables.set("", new Map());
    }
    return this.tables.get(name) ?? new Map();
  }

  rows<T extends TableNames>(table: T): Doc<T>[] {
    return [...this.table(table).values()] as unknown as Doc<T>[];
  }

  private note(what: string): void {
    this.tables = new Map();
    this.moments.push({ docs: { ...this.db._documents }, what });
    this.onChange();
  }

  async query(name: string, args: Args): Promise<unknown> {
    // Over the wire: what is undefined is gone.
    return JSON.parse(JSON.stringify(await this.me.query(makeFunctionReference(name) as FunctionReference<"query">, args))) as unknown;
  }

  async mutate(name: string, args: Args): Promise<unknown> {
    const result = await this.me.mutation(makeFunctionReference(name) as FunctionReference<"mutation">, args);
    this.note(name);
    return result;
  }

  /** A write no mutation of ours makes: the dashboard's, or a file's upload. The change log doesn't hear of it. */
  async directly<T>(write: (ctx: MutationCtx) => Promise<T>, quiet = false): Promise<T> {
    const result = await this.t.run(async (ctx) => await write(ctx as unknown as MutationCtx));
    if (quiet) {
      // Part of a larger step: no device may have to match the moment in between.
      this.tables = new Map();
    } else this.note("a direct write");
    return result;
  }

  /** Runs `write` as a mutation that began `ms` ago and lands only now, after others that began later. */
  async late<T>(ms: number, write: () => Promise<T>): Promise<T> {
    const { sim, db } = this;
    const last = db._lastCreationTime;
    const { now } = sim;
    sim.now = now - ms;
    db._lastCreationTime = 0;
    try {
      return await write();
    } finally {
      sim.now = now;
      db._lastCreationTime = Math.max(last, db._lastCreationTime);
    }
  }

  /** Runs what the server scheduled for a time that has come, for the functions named. Anything else would reach a network. */
  async runScheduled(names: readonly string[]): Promise<void> {
    const jobs = () => this.rows("_scheduled_functions" as TableNames) as unknown as { _id: string; name: string; args: Args[]; scheduledTime: number; state: { kind: string } }[];
    for (let left = 200; left > 0; left--) {
      const job = jobs().find((one) => one.state.kind === "pending" && one.scheduledTime <= this.sim.now && names.includes(one.name));
      if (!job) return;
      await this.directly(async (ctx) => { await (ctx.db as unknown as { patch(id: string, value: unknown): Promise<void> }).patch(job._id, { state: { kind: "success" } }); }, true);
      await this.mutate(job.name, job.args[0] ?? {});
    }
  }

  /* -------------------------------------------------------------- what it said */

  /** What the server answers at an earlier moment. The real query runs over the rows of then. */
  private async then<T>(moment: Moment, ask: () => Promise<T>): Promise<T> {
    // Two at once would put the wrong rows back, and the server would be left in the past.
    if (this.away) throw new Error("The truth tests asked about two moments at once");
    this.away = true;
    const { _documents } = this.db;
    this.db._documents = moment.docs;
    this.tables = new Map();
    try {
      return await ask();
    } finally {
      this.db._documents = _documents;
      this.tables = new Map();
      this.away = false;
    }
  }

  /** The whole truth about a question at one moment, once per moment. */
  async truth(index: number, question: Question): Promise<unknown> {
    const moment = this.moments[index]!;
    const asked = question.ask === "messages" ? { ...question, count: 0 } : question;
    const key = JSON.stringify(asked);
    let said = this.said.get(moment);
    if (!said) this.said.set(moment, said = new Map());
    let answer = said.get(key);
    if (!answer) said.set(key, answer = this.ask(index, question));
    return await answer;
  }

  private async ask(index: number, question: Question): Promise<unknown> {
    const moment = this.moments[index]!;
    const missing = "conversationId" in question && question.conversationId !== undefined && !(question.conversationId in moment.docs);
    switch (question.ask) {
      case "conversations":
        return seen((await this.then(moment, () => this.query("comma/queries:listConversations", { paginationOpts: EVERYTHING })) as { page: unknown }).page);
      case "emailThreads":
        return seen((await this.then(moment, () => this.query("comma/queries:listEmailThreads", { paginationOpts: EVERYTHING })) as { page: unknown }).page);
      case "conversation":
        return missing ? null : seen(await this.then(moment, () => this.query("comma/queries:getConversation", { conversationId: question.conversationId })));
      case "messages":
        return seen((await this.then(moment, () => this.query("comma/queries:listMessages", { conversationId: question.conversationId, paginationOpts: EVERYTHING })) as { page: unknown }).page);
      case "window": {
        const { ask: _ask, ...args } = question;
        return seen(await this.then(moment, () => this.query("comma/history:messageWindow", args)));
      }
      case "search": return await this.search(index, question);
    }
  }

  /** Every message holding all the words, by a plain look at each: port.ts's own rule for search. */
  private async search(index: number, question: Extract<Question, { ask: "search" }>): Promise<unknown> {
    const { docs } = this.moments[index]!;
    const words = folded(question.query).split(/\s+/).filter(Boolean);
    const matches = (Object.values(docs).filter((doc) => tableOf(doc._id) === "comma_messages") as unknown as Doc<"comma_messages">[]).filter((row) => {
      const platform = row.platform ?? "imessage";
      return words.length > 0 && !row.retracted && row.isTapback !== true && row.imessage?.isAssociatedMessage !== true
        && words.every((word) => folded(row.text).includes(word))
        && (question.conversationId === undefined || row.conversationId === question.conversationId)
        && (question.from === undefined || row.isFromMe === (question.from === "me"))
        && (question.platform === undefined || platform === question.platform)
        && (question.exceptPlatform === undefined || platform !== question.exceptPlatform);
    }).sort((a, b) => b.dateCreated - a.dateCreated || b._creationTime - a._creationTime);
    // Each row as its conversation shows it, without what only a conversation adds.
    const rows: unknown[] = [];
    for (const row of matches) {
      const shown = await this.truth(index, { ask: "messages", conversationId: row.conversationId, count: 0 }) as (MessageRow & { attachments?: unknown; thread?: unknown })[];
      const { attachments: _attachments, thread: _thread, ...rest } = shown.find(({ _id }) => _id === row._id) ?? { _id: row._id, missing: true };
      rows.push(rest);
    }
    return { rows, total: matches.length, conversationIds: [...new Set(matches.map((row) => row.conversationId as string))] };
  }
}

/* ---------------------------------------------------------------- what can happen */

const SLACK_ME = "UME";
const SLACK_PEOPLE = ["UANN", "UBO"];
const WORDS = ["hello", "tomorrow", "ok", "lemon", "Café", "no", "good", "ticket", "ÉTÉ", "melon"];
const TRIAGE = ["comma/triage:settle", "comma/triage:unsettle", "comma/triage:setPinned", "comma/triage:setMuted", "comma/triage:markUnread", "comma/triage:markRead", "comma/later:snooze", "comma/later:unsnooze"];
/** Stands in for a sealed login. It never leaves the server, so no device may hold it. */
export const CREDENTIAL = "credential-that-never-leaves";
const DAY = 24 * 60 * 60 * 1000;

/** What a person or a platform does to Comma. Each takes its own dice and names what it makes after `id`, so a step can be left out of a replay. */
export function life(server: Server, random: Random, id: string, between: () => Promise<void>) {
  const { sim } = server;
  const any = <T>(from: readonly T[]): T | undefined => from.length ? pick(random, from) : undefined;
  const said = (words = 1 + Math.floor(random() * 3)) => Array.from({ length: words }, () => pick(random, WORDS)).join(" ");
  const quietly = async (run: () => Promise<unknown>) => { await run().catch((error: Error) => { if (!/not found|no last message|latest message changed|Pick a time|last one|different contacts/i.test(error.message)) throw error; }); };
  const chats = () => server.rows("comma_conversations").filter((row) => (row.platform ?? "imessage") === "imessage" && (row.chatGuids?.length ?? 0) > 0);
  const mine = (platform: string) => server.rows("comma_messages").filter((row) => (row.platform ?? "imessage") === platform);
  const real = () => mine("imessage").filter((row) => !row.guid.startsWith("temp-") && chats().some((chat) => chat._id === row.conversationId));
  const chatInput = (key: string, guids: readonly string[], people: readonly string[], name: string) => ({
    conversationKey: key, chats: guids.map((chatGuid) => ({ chatGuid, lastMessageAt: sim.now })), displayName: name, rawDisplayName: "",
    isGroup: key.startsWith("g:"), participants: people.map((address) => ({ address, name: null })), isSpam: false, hasGroupPhoto: false, lastMessageAt: sim.now,
  });
  const posted = (row: Pick<Doc<"comma_messages">, "guid" | "conversationId" | "dateCreated" | "isFromMe" | "text" | "sourceVersion">, patch: Args = {}, own: Args = {}) => {
    const chat = chats().find((one) => one._id === row.conversationId)!;
    return {
      guid: row.guid, conversationId: row.conversationId, dateCreated: row.dateCreated, isFromMe: row.isFromMe, text: row.text, edited: false, retracted: false,
      isGroupEvent: false, mentions: [], attachmentGuids: [], sourceVersion: row.sourceVersion,
      ...(row.isFromMe ? {} : { sender: { address: chat.participants[0]?.address ?? "+15550000000", name: null } }), ...patch,
      imessage: { chatGuid: chat.primaryChatGuid ?? chat.chatGuids![0]!, service: "iMessage", error: 0, isAssociatedMessage: false, ...own },
    };
  };
  const post = (messages: unknown[]) => server.mutate("comma/internal:upsertMessages", { messages });
  const file = async () => {
    const name = `file ${id} ${random()}`;
    return await server.directly((ctx) => (ctx.storage as unknown as { store(blob: Blob): Promise<string> }).store(new Blob([name])), true);
  };
  const account = async (platform: "slack" | "gmail") => {
    const held = server.rows("comma_accounts").find((row) => row.platform === platform);
    if (held) return held._id as string;
    const made = await server.mutate("comma/accounts:ensure", { platform, externalId: `${platform}-1`, label: platform, selfHandles: [platform === "slack" ? `slack:${SLACK_ME}` : "me@example.test"] }) as string;
    await server.directly((ctx) => ctx.db.patch(made as Id<"comma_accounts">, { credentials: { keyVersion: 1, iv: "iv", ciphertext: CREDENTIAL } }), true);
    return made;
  };
  const slackBatch = async (conversations: unknown[]) => server.mutate("comma/slackSync:ingestBatch", {
    accountId: await account("slack"), users: SLACK_PEOPLE.map((user) => ({ id: user, name: `Slack ${user}` })), conversations,
  });
  const slackTs = () => (sim.now / 1000 + random() / 1000).toFixed(6);
  const slackEvent = async (event: Args) => { await account("slack"); await server.mutate("comma/slackEvents:receive", { eventId: `event ${id} ${random()}`, teamId: "slack-1", event }); };
  const someone = () => any(server.rows("people").filter((row) => !row.merged_into));

  const does = {
    async chat() {
      const group = random() < 0.3;
      const digits = id.replace(/\D/g, "").padStart(5, "0").slice(-5);
      const people = Array.from({ length: group ? 3 : 1 }, (_, i) => `+155${digits}${String(i + 20)}`);
      const key = group ? `g:${id}` : `dm:${people[0]}`;
      await server.mutate("comma/internal:upsertConversations", { conversations: [chatInput(key, [group ? `iMessage;+;chat${id}` : `iMessage;-;${people[0]}`], people, group ? "Group" : people[0]!)] });
      await between();
      const chat = chats().find((row) => row.conversationKey === key);
      if (chat) await post([posted({ guid: `m${id}`, conversationId: chat._id, dateCreated: sim.now, isFromMe: random() < 0.4, text: said(), sourceVersion: 1 })]);
    },
    async message() {
      const chat = any(chats());
      if (!chat) return await does.chat();
      const newest = Math.max(0, ...real().filter((row) => row.conversationId === chat._id).map((row) => row.dateCreated)) || sim.now;
      const messages = Array.from({ length: random() < 0.7 ? 1 : 1 + Math.floor(random() * 4) }, (_, i) => {
        const when = random();
        return posted({ guid: `m${id}-${i}`, conversationId: chat._id, isFromMe: random() < 0.4, text: said(), sourceVersion: 1,
          dateCreated: when < 0.6 ? sim.now : when < 0.85 ? newest : newest - Math.floor(random() * 100_000) });
      });
      if (random() < 0.15) await server.late(1 + random() * 3_000, () => post(messages));
      else await post(messages);
    },
    async burst() {
      const chat = any(chats());
      if (!chat) return;
      await post(Array.from({ length: 20 + Math.floor(random() * 30) }, (_, i) =>
        posted({ guid: `m${id}-${i}`, conversationId: chat._id, isFromMe: random() < 0.4, text: said(), sourceVersion: 1, dateCreated: sim.now - Math.floor(random() * 50) * 1_000 })));
    },
    async edit() { const row = any(real().filter((one) => !one.retracted)); if (row) await post([posted({ ...row, text: `${said()} edited`, sourceVersion: row.sourceVersion + 1 }, { edited: true })]); },
    /** An older version, or the same one again, which the server ignores. */
    async stale() { const row = any(real()); if (row) await post([posted({ ...row, text: "older text", sourceVersion: row.sourceVersion - Math.floor(random() * 2) })]); },
    async unsend() {
      const row = any(real().filter((one) => !one.retracted));
      // The bridge keeps an unsent message's text on some versions of macOS.
      if (row) await post([posted({ ...row, text: random() < 0.5 ? "" : row.text, sourceVersion: row.sourceVersion + 1 }, { retracted: true })]);
    },
    async react() {
      const row = any(real());
      if (!row) return;
      // Half the time someone changes their mind about a reaction already there.
      const other = any(server.rows("comma_reactions").filter((one) => (one.platform ?? "imessage") === "imessage"));
      const target = other && random() < 0.5 ? real().find((one) => other.targetKey.endsWith(`:${one.guid}`)) ?? row : row;
      const again = other?.targetKey.endsWith(`:${target.guid}`) ? other : null;
      const reaction = (["love", "like"] as const).find((one) => again && tapbackKey(one) === again.key) ?? pick(random, ["love", "like"] as const);
      await post([posted({ guid: `t${id}`, conversationId: target.conversationId, dateCreated: sim.now - (random() < 0.25 ? 60_000 : 0), isFromMe: again ? again.isFromMe : random() < 0.5, text: "", sourceVersion: 1 }, {},
        { isAssociatedMessage: true, tapback: { targetGuid: target.guid, reaction, remove: again ? !again.removed : random() < 0.2 } })]);
    },
    async attach() {
      const row = any(real());
      if (!row) return;
      await server.mutate("comma/internal:upsertAttachments", { attachments: [{ guid: `a${id}`, messageGuid: row.guid, conversationId: row.conversationId,
        hideAttachment: random() < 0.15, sourceVersion: 1, imessage: { isSticker: false, isOnDisk: true } }] });
    },
    /** A picture's file arrives after the picture. */
    async file() {
      const row = any(server.rows("comma_attachments").filter((one) => !one.thumbStorageId));
      if (!row) return await does.attach();
      await server.mutate("comma/internal:setAttachmentStorage", { guid: row.guid, thumbStorageId: await file(), ...(random() < 0.5 ? { originalStorageId: await file() } : {}) });
    },
    async photo() {
      const group = any(chats().filter((row) => row.isGroup));
      const address = any(chats().flatMap((row) => row.participants))?.address;
      const storageId = await file();
      if (group && random() < 0.5) await server.mutate("comma/groupPhotos:setGroupPhoto", { chatGuid: group.chatGuids![0], ...(random() < 0.2 ? { guid: null } : { guid: `p${id}`, storageId }) });
      else if (address) await server.mutate("comma/photos:setContactPhoto", { address, storageId, hash: id.replace(/\D/g, "").padStart(64, "0") });
    },
    async unread() {
      const some = chats().filter(() => random() < 0.3);
      await server.mutate("comma/internal:replaceUnread", { chats: some.map((row) => ({ chatGuid: row.chatGuids![0], count: 1 + Math.floor(random() * 4), firstAt: sim.now })) });
    },

    /* people */
    async rename() {
      const address = any(chats().flatMap((row) => row.participants))?.address;
      const known = server.rows("identities").find((row) => row.normalized === address && row.person_id)?.person_id;
      const display_name = `${pick(random, ["Ann", "Bo", "Cy"])} ${Math.floor(random() * 1_000)}`;
      if (known) await server.mutate("identity/mutations:renamePerson", { personId: known, display_name });
      else if (address) await server.mutate("identity/mutations:createPerson", { handle: address, display_name });
    },
    async mergePeople() {
      const [keep, gone] = [someone(), someone()];
      if (keep && gone && keep._id !== gone._id) await quietly(() => server.mutate("identity/mutations:mergePeople", { keepId: keep._id, mergeId: gone._id }));
    },
    async tag() {
      const [person, group] = [someone(), any(chats().filter((row) => row.isGroup))];
      const tag = pick(random, ["crew", "family"]);
      const verb = random() < 0.6 ? "add" : "remove";
      if (group && random() < 0.5) await server.mutate(`identity/crm:${verb}ChatTag`, { conversationId: group._id, tag });
      else if (person) await server.mutate(`identity/crm:${verb}Tag`, { personId: person._id, tag });
    },
    async favorite() {
      const [person, group] = [someone(), any(chats().filter((row) => row.isGroup))];
      const is_favorite = random() < 0.6;
      if (group && random() < 0.5) await server.mutate("identity/crm:setChatFavorite", { conversationId: group._id, is_favorite });
      else if (person) await server.mutate("identity/crm:setFavorite", { personId: person._id, is_favorite });
    },

    /* conversations */
    /** Two chats turn out to be one person's: the bridge names both under one key, and the repair moves the messages over. */
    async merge() {
      const singles = () => chats().filter((row) => !row.isGroup);
      if (singles().length < 2) await does.chat();
      await between();
      const [keep, gone] = [any(singles()), any(singles())];
      if (!keep || !gone || keep._id === gone._id) return;
      await server.mutate("comma/internal:upsertConversations", { conversations: [chatInput(keep.conversationKey, [...new Set([...keep.chatGuids!, ...gone.chatGuids!])], keep.participants.map(({ address }) => address), keep.displayName)] });
      await between();
      await server.mutate("comma/internal:mergeDuplicateConversations", { dryRun: false });
    },
    async remove() {
      const chat = any(chats());
      if (!chat || chats().length < 2) return;
      for (const chatGuid of chat.chatGuids!) {
        for (let page: { done: boolean; phase?: string; cursor?: string } = { done: false }; !page.done;) {
          page = await server.mutate("comma/deletions:deleteChat", { chatGuid, ...(page.phase ? { phase: page.phase } : {}), ...(page.cursor ? { cursor: page.cursor } : {}) }) as typeof page;
          if (random() < 0.3) await between();
        }
        if (random() < 0.4) break;
      }
    },
    /** Another device settles, pins, snoozes or reads something. */
    async triage() {
      const chat = any(server.rows("comma_conversations"));
      if (chat) await quietly(async () => { const act = instant(chat._id, random, sim.now); await server.mutate(act.mutation, act.args); });
    },
    async followUp() {
      const chat = any(chats().filter((row) => row.lastMessage?.isFromMe));
      if (chat) await quietly(() => server.mutate("comma/later:setFollowUp", { conversationId: chat._id, at: sim.now + 60_000 + Math.floor(random() * 3_600_000) }));
    },
    /** Hours pass, and what was snoozed until then comes back. */
    async wake() {
      sim.now += Math.floor(random() * 3) * 3_600_000;
      await server.runScheduled(["comma/later:wake", "comma/later:followUpDue"]);
    },

    /* sending: a pending row, then the platform's own copy of it */
    async send() {
      const chat = any(chats());
      if (chat) await server.mutate("comma/outbox:enqueue", { clientKey: `k${id}`, conversationId: chat._id, payload: { kind: "send", text: `${said()} sent` } });
    },
    /** Taken back before it goes out. Nothing else in the conversation changes, so nothing else tells of it. */
    async cancel() {
      const row = any(server.rows("comma_messages").filter((one) => one.guid.startsWith("temp-")));
      if (!row) return await does.send();
      await server.mutate("comma/pendingSends:cancelSend", { clientKey: row.guid.slice("temp-".length) });
    },
    async land() {
      const row = any(server.rows("comma_messages").filter((one) => one.guid.startsWith("temp-") && chats().some((chat) => chat._id === one.conversationId)));
      if (!row) return await does.send();
      await post([posted({ ...row, guid: `m${id}`, dateCreated: sim.now, sourceVersion: 1 }, { clientKey: row.guid.slice("temp-".length) })]);
    },
    /** The bridge takes what waits and stops before it says how that went. The Mac may report a copy later, which names no send. */
    async lose() {
      const row = any(server.rows("comma_messages").filter((one) => one.sendState === "queued" && chats().some((chat) => chat._id === one.conversationId)));
      if (!row) return await does.send();
      const claim = (limit: number) => server.mutate("comma/outbox:claimOutbox", { now: sim.now, leaseMs: 1, limit, lane: "imessage" });
      await claim(50);
      sim.now += 2;
      await between();
      await claim(0);
      if (random() < 0.7) await post([posted({ ...row, guid: `m${id}`, dateCreated: sim.now, sourceVersion: 1 })]);
    },

    /* mail */
    async mail() {
      const accountId = await account("gmail");
      const thread = `thread-${Math.floor(random() * 3)}`;
      const held = server.rows("comma_conversations").find((row) => row.gmail?.threadId === thread);
      const kept = mine("gmail").filter((row) => row.conversationId === held?._id && !row.retracted);
      const inbox = random() < 0.75 ? ["INBOX"] : [];
      const old = (row: Doc<"comma_messages">) => ({ ...row.gmail!, id: row.guid, internalDate: row.dateCreated, text: row.text, model: {}, blockedImages: undefined });
      const fresh = random() < 0.7 ? [{
        id: `e${id}`, internalDate: sim.now, from: { address: pick(random, ["sender@example.test", "other@example.test", "me@example.test"]), name: "Sender" },
        to: [{ address: "me@example.test", name: null }], cc: [], bulk: random() < 0.1, text: `${said()} mail`, model: {},
        ...(random() < 0.8 ? { html: `<p>${said()}</p>` } : {}),
      }] : [];
      const messages = [...kept.filter(() => random() < 0.9).map(old), ...fresh].map((message) => {
        const { id: guid, internalDate, from, to, cc, bulk, text, model, html } = message as { id: string; internalDate: number; from: unknown; to: unknown; cc: unknown; bulk: boolean; text: string; model: object; html?: string };
        return { id: guid, threadId: thread, internalDate, labelIds: [...inbox, ...(random() < 0.5 ? ["UNREAD"] : [])], from, to, cc, subject: `Subject ${thread}`, snippet: "s", bulk, text, model, ...(html !== undefined ? { html } : {}) };
      });
      // Read out of order now and then: an older bookmark is dropped by the server.
      const historyId = String(Math.floor(sim.now / 1000) - (random() < 0.15 ? 100_000 : 0));
      await server.mutate("comma/gmailSync:ingestThread", { accountId, threadId: thread, quiet: random() < 0.3, historyId, messages });
    },
    async mailGone() {
      const thread = any(server.rows("comma_conversations").filter((row) => row.gmail));
      if (thread) await server.mutate("comma/gmailSync:forgetThread", { accountId: thread.accountId, threadId: thread.gmail!.threadId });
    },

    /* Slack */
    async slack() {
      const channel = pick(random, ["CONE", "CTWO", "DONE"]);
      const ts = slackTs();
      await slackBatch([{ ref: { type: channel.startsWith("D") ? "im" : "channel", channel }, ...(channel.startsWith("D") ? { members: ["UANN"] } : { name: channel.toLowerCase() }),
        messages: [{ ts, user: pick(random, [SLACK_ME, ...SLACK_PEOPLE]), text: random() < 0.3 ? `<@${SLACK_ME}> ${said()}` : said() }] }]);
    },
    async reply() {
      const root = any(mine("slack").filter((row) => !row.retracted && !server.rows("comma_conversations").find((one) => one._id === row.conversationId)?.slack?.threadTs));
      if (!root) return await does.slack();
      const [channel, threadTs] = root.guid.split(":") as [string, string];
      await slackBatch([{ ref: { type: "thread", channel, threadTs }, messages: [{ ts: slackTs(), threadTs, user: pick(random, [SLACK_ME, ...SLACK_PEOPLE]), text: `${said()} reply` }] }]);
    },
    /** A message Comma stored in its channel turns out to be a reply, and moves to its thread. */
    async move() {
      const inChannel = mine("slack").filter((row) => !row.retracted && !server.rows("comma_conversations").find((one) => one._id === row.conversationId)?.slack?.threadTs);
      const row = any(inChannel);
      const root = any(inChannel.filter((one) => one.guid.split(":")[0] === row?.guid.split(":")[0] && one._id !== row?._id && !one.replyCount));
      if (!row || !root || row.replyCount) {
        // Two messages in one channel, and time for a device to store them there.
        const ref = { type: "channel", channel: pick(random, ["CONE", "CTWO"]) };
        const [first, second] = [slackTs(), (sim.now / 1000 + 0.5 + random() / 1000).toFixed(6)];
        const user = pick(random, SLACK_PEOPLE);
        await slackBatch([{ ref, name: ref.channel.toLowerCase(), messages: [{ ts: first, user, text: said() }, { ts: second, user, text: said() }] }]);
        await between();
        await slackBatch([{ ref: { ...ref, type: "thread", threadTs: first }, messages: [{ ts: second, threadTs: first, user, text: said() }] }]);
        return;
      }
      const [channel, ts] = row.guid.split(":") as [string, string];
      const threadTs = root.guid.split(":")[1]!;
      await slackBatch([{ ref: { type: "thread", channel, threadTs }, messages: [{ ts, threadTs, user: row.sender!.address.slice("slack:".length), text: row.text }] }]);
    },
    async slackEdit() {
      const row = any(mine("slack").filter((one) => !one.retracted));
      if (!row) return await does.slack();
      const [channel, ts] = row.guid.split(":") as [string, string];
      const threadTs = server.rows("comma_conversations").find((one) => one._id === row.conversationId)?.slack?.threadTs;
      await slackBatch([{ ref: threadTs ? { type: "thread", channel, threadTs } : { type: channel.startsWith("D") ? "im" : "channel", channel },
        messages: [{ ts, ...(threadTs && threadTs !== ts ? { threadTs } : {}), user: row.sender!.address.slice("slack:".length), text: `${said()} edited`, editedTs: slackTs() }] }]);
    },
    async slackGone() {
      const row = any(mine("slack").filter((one) => !one.retracted));
      if (row) await slackEvent({ kind: "deleted", channel: row.guid.split(":")[0], ts: row.guid.split(":")[1] });
    },
    async slackReact() {
      const row = any(mine("slack").filter((one) => !one.retracted));
      if (!row) return await does.slack();
      await slackEvent({ kind: "reaction", channel: row.guid.split(":")[0], ts: row.guid.split(":")[1], user: pick(random, SLACK_PEOPLE), name: pick(random, ["thumbsup", "eyes"]), removed: random() < 0.4, at: sim.now - (random() < 0.25 ? 60_000 : 0) });
    },

    /* the log itself */
    /** Rows changed behind the log's back, and then the version that makes every device fill again. */
    async raise() {
      server.mayRefill = true;
      await server.directly(async (ctx) => {
        for (const row of await ctx.db.query("comma_messages").collect()) if (random() < 0.3 && !row.retracted) await ctx.db.patch(row._id, { text: `${row.text} imported` });
      }, true);
      await server.mutate("comma/copy:raiseVersion", {});
    },
    /** A month passes. The log forgets, so a device that slept through it has to fill again. */
    async month() {
      server.mayRefill = true;
      sim.now += 31 * DAY;
      const chat = any(chats());
      if (chat) await post([posted({ guid: `m${id}`, conversationId: chat._id, dateCreated: sim.now, isFromMe: false, text: said(), sourceVersion: 1 })]);
      await server.mutate("comma/copy:trim", { shard: 0 });
      await server.runScheduled(["comma/copy:trim"]);
    },
  };
  return does;
}
export type Deed = keyof ReturnType<typeof life>;

/** Something a person does to a conversation that shows at once. */
export function instant(conversationId: string, random: Random, now: number): { mutation: string; args: Args } {
  const mutation = pick(random, TRIAGE);
  const extra: Args = mutation.endsWith("setPinned") ? { pinned: random() < 0.6 } : mutation.endsWith("setMuted") ? { muted: random() < 0.6 }
    : mutation.endsWith("markRead") ? { at: now } : mutation.endsWith("later:snooze") ? { until: now + 60_000 + Math.floor(random() * 7_200_000) } : {};
  return { mutation, args: { conversationId, ...extra } };
}

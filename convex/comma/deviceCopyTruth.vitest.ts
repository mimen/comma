/**
 * Plays random histories against the device's copy of Comma (apps/imsg/client/src/device-copy) and checks every answer
 * it gives. The rule is one sentence: a complete answer is what the server itself would have said at some moment, and
 * that moment never moves back. So a deleted message can't return, an older edit can't win, the order is the server's,
 * and nothing is missing without the copy saying so.
 *
 * A history is a list of steps drawn from a seed. A failure prints the seed and the fewest steps that still fail.
 */
import { createDeviceCopy } from "../../apps/imsg/client/src/device-copy";
import type { Answer, CreateDeviceCopy, DeviceCopy, Question } from "../../apps/imsg/client/src/device-copy/port";
import { rowAfter } from "../../apps/imsg/client/src/lib/row-after";

import { Disk, DiskView, Net, pick, readRecord, seeded, Sim, simCipher, START, writeRecord, Wrong, type Random } from "./deviceCopySim.vitest";
import { CREDENTIAL, instant, life, Server, textOf, type Deed, type MessageRow, type Modules } from "./deviceCopyWorld.vitest";

export interface Engine { create: CreateDeviceCopy; modules: Modules }
export const realEngine = (modules: Modules): Engine => ({ create: createDeviceCopy, modules });

/* ---------------------------------------------------------------- the plan */

const DEEDS: Record<Deed, number> = {
  chat: 3, message: 10, burst: 1, edit: 4, stale: 2, unsend: 3, react: 5, attach: 2, file: 2, photo: 1, unread: 1, rename: 2, mergePeople: 1, tag: 1, favorite: 1,
  merge: 2, remove: 2, triage: 3, followUp: 1, wake: 1, send: 3, land: 2, lose: 1, cancel: 2, mail: 4, mailGone: 1, slack: 3, reply: 3, move: 2, slackEdit: 1, slackGone: 1, slackReact: 1,
  raise: 0.4, month: 0.4,
};
/** What happens to the device rather than to the server. */
const TROUBLES = {
  act: 8, look: 5, open: 3, close: 1, crash: 5, cut: 6, serverFails: 2, full: 2, unreadable: 1.5, damage: 1, olderApp: 0.5, refusedBriefly: 0.7, revoked: 0.4, sleep: 2, lag: 3, away: 1, twice: 4,
};
type Trouble = keyof typeof TROUBLES;
/** What can leave something behind for a window that misses it. */
const WHILE_AWAY: readonly Deed[] = ["send", "send", "cancel", "cancel", "land", "lose", "message", "message", "edit", "unsend", "react", "attach", "remove", "merge", "chat", "mail", "mail", "mailGone", "slack", "reply", "move", "slackGone", "rename", "mergePeople"];
export interface Step { id: number; seed: number; what: Deed | Trouble; pause: number }
export interface Plan { seed: number; size: number; keep?: readonly number[] }

const BAG = Object.entries({ ...DEEDS, ...TROUBLES }) as [Step["what"], number][];
const WEIGHT = BAG.reduce((sum, [, weight]) => sum + weight, 0);
const PAUSES = [0, 0, 0, 5, 20, 60, 200, 600, 3_000, 15_000];

export function stepsOf({ seed, size, keep }: Plan): Step[] {
  const random = seeded(seed);
  const kept = keep && new Set(keep);
  return Array.from({ length: size }, (_, id): Step => {
    let left = random() * WEIGHT;
    const what = BAG.find(([, weight]) => (left -= weight) < 0)?.[0] ?? "message";
    return { id, what, seed: Math.floor(random() * 0xffffffff), pause: random() * pick(random, PAUSES) };
  }).filter(({ id }) => !kept || kept.has(id));
}

const replayOf = ({ seed, size, keep }: Plan) => `${seed}:${size}${keep ? `:${keep.join(",")}` : ""}`;
export function planFrom(replay: string): Plan {
  const [seed, size, keep] = replay.split(":");
  return { seed: Number(seed), size: Number(size), ...(keep ? { keep: keep.split(",").map(Number) } : {}) };
}

/* ---------------------------------------------------------------- what a person can say about it without the server */

/** The four promises read straight off the screen, with no idea what the server holds. */
class Witness {
  constructor(private readonly gone = new Set<string>(), private readonly held = new Map<string, Set<string>>(), private readonly versions = new Map<string, number>()) {}

  copy(): Witness {
    return new Witness(new Set(this.gone), new Map([...this.held].map(([key, ids]) => [key, new Set(ids)])), new Map(this.versions));
  }

  sees(conversationId: string, rows: readonly MessageRow[], done: boolean): void {
    const own = rows.filter((row) => (row as unknown as { conversationId: string }).conversationId === conversationId);
    for (const [i, row] of own.entries()) {
      const at = `${conversationId} ${row._id}`;
      if (this.gone.has(at)) throw new Wrong(`message ${row.guid} came back after its deletion was shown`);
      if ((this.versions.get(at) ?? row.sourceVersion) > row.sourceVersion) throw new Wrong(`an older edit of message ${row.guid} replaced a newer one`);
      this.versions.set(at, row.sourceVersion);
      const before = own[i - 1];
      if (before && (before.dateCreated < row.dateCreated || (before.dateCreated === row.dateCreated && before._creationTime < row._creationTime))) {
        throw new Wrong(`messages ${before.guid} and ${row.guid} are in the wrong order`);
      }
    }
    if (!done) return;
    const now = new Set(own.map((row) => row._id));
    for (const id of this.held.get(conversationId) ?? []) if (!now.has(id)) this.gone.add(`${conversationId} ${id}`);
    this.held.set(conversationId, now);
  }
}

/* ---------------------------------------------------------------- one window */

type Row = Parameters<typeof rowAfter.settle>[0];
/** What each act shows before the server has answered. */
const SHOWS: Record<string, (row: Row, args: Record<string, unknown>) => Row> = {
  "comma/triage:settle": (row, args) => rowAfter.settle(row, args.anchor as string | undefined),
  "comma/triage:unsettle": (row) => rowAfter.unsettle(row),
  "comma/triage:setPinned": (row, args) => rowAfter.pin(row, args.pinned as boolean),
  "comma/triage:markUnread": (row) => rowAfter.markUnread(row),
  "comma/triage:markRead": (row, args) => rowAfter.read(row, args.at as number),
  "comma/later:snooze": (row, args) => rowAfter.snooze(row, args.until as number),
};

interface Act { conversationId: string; show: (row: Row) => Row; ended: boolean }
interface Follower { question: Question; stop: () => void; last: Answer | null; stopped: boolean }
interface Look { window: Window; question: Question; answer: Answer; upTo: number; acts: Act[] }

interface Window {
  name: string;
  copy: DeviceCopy;
  net: Net;
  view: DiskView;
  /** The earliest moment that agrees with everything this window has shown. It may only move on. */
  shown: number;
  witness: Witness;
  acts: Act[];
  followers: Follower[];
  started: boolean;
  stopped: boolean;
}

export interface Tally { events: number; answers: number; incomplete: number; moments: number; did: Record<string, number> }

function firstDifference(a: unknown, b: unknown, path = ""): string | null {
  if (a === b) return null;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return `${path || "it"} is ${JSON.stringify(a)?.slice(0, 80)}, the server says ${JSON.stringify(b)?.slice(0, 80)}`;
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const found = firstDifference((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], path ? `${path}.${key}` : key);
    if (found) return found;
  }
  return null;
}

/** Whether an answer is what the server said at one moment. `truth` is the whole answer, however few rows were asked for. */
function agrees(question: Question, answer: string, value: unknown, truth: unknown, acts: readonly Act[]): boolean {
  switch (question.ask) {
    case "messages": {
      const { rows, done } = value as { rows: unknown[]; done: boolean };
      const all = truth as MessageRow[];
      const own = all.filter((row) => (row as unknown as { conversationId: string }).conversationId === question.conversationId).length;
      return done === (own <= question.count) && textOf(rows) === JSON.stringify(done ? all : all.slice(0, question.count));
    }
    case "search": {
      const { rows, ...rest } = truth as { rows: unknown[] };
      return answer === textOf({ rows: rows.slice(0, question.count), ...rest });
    }
    case "window": return answer === JSON.stringify(truth);
    default: {
      if (answer === JSON.stringify(truth)) return acts.every((act) => act.ended) || textOf(shownWith(truth, acts.filter((act) => !act.ended))) === answer;
      // An act that ended just now may or may not have been in this answer.
      return acts.length > 0 && (textOf(shownWith(truth, acts)) === answer || textOf(shownWith(truth, acts.filter((act) => !act.ended))) === answer);
    }
  }
}

function shownWith(truth: unknown, acts: readonly Act[]): unknown {
  const show = (row: unknown) => acts.reduce((shown, act) => (shown as { _id: string })._id === act.conversationId ? act.show(shown as Row) : shown, row);
  return Array.isArray(truth) ? truth.map(show) : truth === null ? null : show(truth);
}

/* ---------------------------------------------------------------- playing a plan */

/** Plays one history to its end. Throws `Wrong`, or whatever the copy threw, with the step it was at. */
export async function play(plan: Plan, engine: Engine, trace?: (line: string) => void): Promise<Tally> {
  const sim = new Sim();
  const told = trace && ((line: string) => trace(`${(sim.now - START).toFixed(1).padStart(10)} ${line}`));
  sim.random = seeded(plan.seed ^ 0x5bd1e995);
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => { unhandled.push(error); };
  const mine = process.listeners("unhandledRejection");
  process.removeAllListeners("unhandledRejection");
  process.on("unhandledRejection", onUnhandled);
  let at = "at the start";
  try {
    const nothingUnhandled = () => { if (unhandled.length > 0) throw unhandled[0] as Error; };
    return await sim.inside(() => playInside(plan, engine, sim, (step) => { at = step; told?.(`== ${step}`); }, nothingUnhandled, told));
  } catch (error) {
    const { message, stack } = error as Error;
    throw Object.assign(new Error(`${at}: ${error instanceof Wrong ? message : `the copy threw ${stack ?? message}`}`), { at });
  } finally {
    process.off("unhandledRejection", onUnhandled);
    for (const listener of mine) process.on("unhandledRejection", listener);
  }
}

async function playInside(plan: Plan, engine: Engine, sim: Sim, say: (at: string) => void, nothingUnhandled: () => void, trace?: (line: string) => void): Promise<Tally> {
  const { random: setup } = sim;
  const server = new Server(sim, engine.modules);
  const disk = new Disk();
  /** What a window opened now may not fall behind: it was shown, so it was stored first. */
  let kept = { shown: 0, witness: new Witness() };
  const windows: (Window | null)[] = [null, null];
  const looks: Look[] = [];
  const cipher = simCipher(sim, setup() < 0.3);
  const tally: Tally = { events: 0, answers: 0, incomplete: 0, moments: 0, did: {} };
  const refusedArgs = new Set<unknown>();
  const doneAt = new Map<unknown, number>();
  const open = () => windows.filter((window) => window !== null);
  server.onChange = () => { trace?.(`moment ${server.moments.length - 1}: ${server.moments[server.moments.length - 1]!.what}`); for (const { net } of open()) net.changed(); };

  /* ------------------------------------------------------------ checking */

  const check = async ({ window, question, answer, upTo, acts }: Look): Promise<void> => {
    tally.answers++;
    if (!answer.complete) {
      tally.incomplete++;
      return;
    }
    const text = textOf(answer.value);
    const value: unknown = JSON.parse(text);
    if (question.ask === "messages") {
      const { rows, done } = value as { rows: MessageRow[]; done: boolean };
      window.witness.sees(question.conversationId, rows, done);
    }
    for (let moment = window.shown; moment <= upTo; moment++) {
      if (!agrees(question, text, value, await server.truth(moment, question), acts)) continue;
      window.shown = moment;
      trace?.(`${window.name} showed moment ${moment} of ${JSON.stringify(question)}`);
      return;
    }
    for (let moment = window.shown - 1; moment >= 0; moment--) {
      if (agrees(question, text, value, await server.truth(moment, question), acts)) {
        throw new Wrong(`window ${window.name} went back: ${JSON.stringify(question)} shows moment ${moment} (${server.moments[moment]!.what}) after moment ${window.shown} (${server.moments[window.shown]!.what})`);
      }
    }
    const truth = await server.truth(upTo, question);
    const shown = question.ask === "messages" ? (value as { rows: unknown }).rows : value;
    throw new Wrong(`window ${window.name} answered ${JSON.stringify(question)} as complete with what the server never said. Against its latest, ${firstDifference(shown, truth) ?? "only how much there is differs"}`);
  };

  /** Whether the disk held a whole copy, by the record that says so. */
  let whole = false;
  let damaged = false;
  let lastMeta: Uint8Array | undefined;
  sim.afterEvent = async () => {
    nothingUnhandled();
    tally.events++;
    for (let look = looks.shift(); look; look = looks.shift()) await check(look);
    for (const window of open()) {
      window.acts = window.acts.filter((act) => !act.ended);
      if (window.copy.status().caughtUp && !window.net.up) throw new Wrong(`window ${window.name} says it is caught up while it has no connection`);
    }
    const meta = disk.data.get("meta\nmeta");
    if (meta === lastMeta) return;
    lastMeta = meta;
    trace?.(`disk: ${meta ? JSON.stringify({ ...readRecord(meta) as object, rows: undefined, counts: undefined, place: (readRecord(meta) as { place: number[] }).place.reduce((a, b) => a + b, 0) }) : "empty"}`);
    const now = meta !== undefined && (readRecord(meta) as { filled: boolean }).filled;
    if (whole && !now && !server.mayRefill) throw new Wrong("a whole, undamaged copy was thrown away");
    whole = now;
  };

  const look = (window: Window, question: Question, answer: Answer) => {
    looks.push({ window, question, answer: globalThis.structuredClone(answer), upTo: server.moments.length - 1, acts: window.acts.map((act) => ({ ...act })) });
  };
  const ask = (window: Window, question: Question) => {
    window.copy.ask(question).then((answer) => { if (!window.stopped) look(window, question, answer); },
      // A disk that can't be read is the one reason not to answer.
      (error: Error) => { if (!/could not be (read|written)/.test(error.message)) throw error; });
  };
  const follow = (window: Window, question: Question) => {
    const follower: Follower = { question, last: null, stopped: false, stop: () => {} };
    const stop = window.copy.follow(question, (answer) => {
      if (window.stopped || follower.stopped) throw new Wrong("a stopped window still hears answers");
      follower.last = globalThis.structuredClone(answer);
      look(window, question, answer);
    });
    follower.stop = () => { follower.stopped = true; stop(); window.followers = window.followers.filter((one) => one !== follower); };
    window.followers.push(follower);
  };

  /* ------------------------------------------------------------ what a window does */

  const anyQuestion = (random: Random): Question => {
    const conversationId = pick(random, server.rows("comma_conversations").map((row) => row._id as string).concat(server.rows("comma_conversations").length ? [] : ["10000;comma_conversations"]));
    const kind = random();
    if (kind < 0.2) return { ask: "conversations" };
    if (kind < 0.3) return { ask: "emailThreads" };
    if (kind < 0.4) return { ask: "conversation", conversationId };
    if (kind < 0.7) return { ask: "messages", conversationId, count: pick(random, [1, 3, 8, 100_000]) };
    if (kind < 0.8) return { ask: "window", conversationId, [pick(random, ["around", "before", "after"] as const)]: sim.now - random() * 100_000 } as Question;
    const filter = pick(random, [{}, {}, { conversationId }, { from: "me" as const }, { from: "them" as const }, { platform: "slack" as const }, { platform: "imessage" as const }, { exceptPlatform: "gmail" as const }]);
    return { ask: "search", query: pick(random, ["o", "lem", "CAFE", "ete", "good t", "l", "le", "edited", "mail", "older", " "]), count: pick(random, [2, 100_000]), ...filter };
  };

  const act = (window: Window, random: Random) => {
    const conversation = pick(random, [...server.rows("comma_conversations"), null]);
    if (!conversation) return;
    const doing = instant(conversation._id, random, sim.now);
    if (random() < 0.25) refusedArgs.add(doing.args);
    const show = SHOWS[doing.mutation];
    const shown: Act | null = show ? { conversationId: conversation._id, show: (row) => show(row, doing.args), ended: false } : null;
    if (shown) window.acts.push(shown);
    const filled = () => !window.stopped && window.copy.status().filled;
    window.copy.act(doing).then(() => {
      if (window.stopped) return;
      if (shown) shown.ended = true;
      const moment = doneAt.get(doing.args);
      if (moment === undefined) throw new Wrong(`${doing.mutation} was said to be done, and the server never did it`);
      if (!shown || !filled()) return;
      window.shown = Math.max(window.shown, moment);
      ask(window, { ask: "conversation", conversationId: conversation._id });
    }, () => {
      if (window.stopped) return;
      if (shown) shown.ended = true;
      if (doneAt.has(doing.args)) throw new Wrong(`${doing.mutation} was said to be refused, and the server did it`);
      ask(window, { ask: "conversation", conversationId: conversation._id });
    });
    ask(window, { ask: "conversation", conversationId: conversation._id });
  };

  const openWindow = (slot: number, random: Random) => {
    const view = new DiskView(sim, disk);
    view.slowness = pick(random, [1, 2, 2, 20, 200]);
    const net = new Net(sim, {
      query: (name, args) => server.query(name, args),
      mutate: async (name, args) => {
        if (refusedArgs.has(args)) throw new Error("The server refused it");
        const result = await server.mutate(name, args);
        doneAt.set(args, server.moments.length - 1);
        return result;
      },
    });
    net.slowness = pick(random, [2, 60, 60, 400]);
    net.hostile = random() < 0.4;
    net.up = random() < 0.85;
    const wrongBy = pick(random, [0, -1, 1]) * 24 * 60 * 60 * 1000;
    const copy = engine.create({ server: net.server, storage: view.storage, cipher, now: () => sim.now + wrongBy, after: (ms, run) => sim.after(ms, run) });
    const window: Window = { name: "AB"[slot]!, copy, net, view, shown: kept.shown, witness: kept.witness.copy(), acts: [], followers: [], started: false, stopped: false };
    windows[slot] = window;
    // The worker passes on what the page asked while it was loading, all before it starts the copy.
    if (random() < 0.7) follow(window, { ask: "conversations" });
    if (random() < 0.3) follow(window, anyQuestion(random));
    if (random() < 0.3) act(window, random);
    copy.start().then(() => { window.started = true; });
    if (random() < 0.3) act(window, random);
    return window;
  };

  const shut = (slot: number, killed: boolean) => {
    const window = windows[slot];
    if (!window) return;
    window.stopped = true;
    if (killed) { window.view.crash(); window.net.close(); window.copy.stop(); }
    else { window.copy.stop(); window.view.crash(); window.net.close(); }
    if (window.view.refused === 0 && window.shown >= kept.shown) kept = { shown: window.shown, witness: window.witness };
    windows[slot] = null;
  };

  const troubles: Record<Trouble, (random: Random, slot: number, id: string) => void | Promise<void>> = {
    act: (random, slot) => { const window = windows[slot]; if (window) act(window, random); },
    /** Someone opens another conversation, and closes the one they had open. */
    look: (random, slot) => {
      const window = windows[slot];
      if (!window) return;
      if (window.followers.length > 2) pick(random, window.followers).stop();
      follow(window, anyQuestion(random));
    },
    open: (random, slot) => { if (!windows[slot]) openWindow(slot, random); },
    close: (_, slot) => shut(slot, false),
    crash: async (random, slot, id) => {
      const window = windows[slot];
      if (!window) return;
      if (random() < 0.6) {
        // In the middle of a write, or between two that should have been one.
        await life(server, random, `${id}y`, async () => {})[pick(random, ["message", "edit", "unsend", "react", "move", "cancel"] as const)]();
        for (let ms = 0; ms < 2_000 && !window.view.writing(); ms++) await sim.runFor(1);
        for (let more = Math.floor(random() * 3); more > 0; more--) await sim.runFor(random() * window.view.slowness);
      }
      shut(slot, true);
      await sim.runFor(random() < 0.5 ? 0 : random() * 500);
      openWindow(slot, random);
    },
    cut: (_, slot) => { const window = windows[slot]; window?.net.set(!window.net.up); },
    serverFails: (random, slot) => { const window = windows[slot]; if (window) window.net.failing = 1 + Math.floor(random() * 3); },
    full: (_, slot) => { const window = windows[slot]; if (window) window.view.full = !window.view.full; },
    unreadable: (random, slot) => { const window = windows[slot]; if (window) window.view.failing = 1 + Math.floor(random() * 5); },
    /** A record is gone, cut short or changed. */
    damage: (random) => {
      server.mayRefill = true;
      damaged = true;
      for (let i = 1 + Math.floor(random() * 2); i > 0 && disk.data.size > 0; i--) {
        const key = pick(random, [...disk.data.keys()]);
        const bytes = disk.data.get(key)!;
        const how = random();
        if (how < 0.5) disk.data.delete(key);
        else if (how < 0.75) disk.data.set(key, bytes.slice(0, Math.floor(bytes.length * random())));
        else { const changed = bytes.slice(); changed[8 + Math.floor(random() * (bytes.length - 8))]! ^= 1; disk.data.set(key, changed); }
      }
      lastMeta = disk.data.get("meta\nmeta");
      whole = false;
    },
    /** The app was replaced by a version that keeps its copy another way. What is stored was written by the other one. */
    olderApp: async (random) => {
      server.mayRefill = true;
      for (const slot of windows.keys()) shut(slot, true);
      // A record that was damaged and not read since stays as it is.
      const kept = (bytes: Uint8Array | undefined) => { try { return bytes && readRecord(bytes); } catch { return undefined; } };
      const meta = kept(disk.data.get("meta\nmeta"));
      if (!meta) return;
      const { format, ...rest } = meta as { format: number };
      for (const [key, bytes] of disk.data) {
        const record = kept(bytes);
        if (key === "meta\nmeta" || record === undefined) continue;
        disk.data.set(key, writeRecord(JSON.parse(JSON.stringify(record).replaceAll('"text":"', '"text":"kept another way: '))));
      }
      lastMeta = writeRecord({ ...rest, format: format + pick(random, [-1, 1]) * (1 + Math.floor(random() * 1_000_000)) });
      disk.data.set("meta\nmeta", lastMeta);
      whole = false;
      openWindow(0, random);
    },
    refusedBriefly: async (random, slot) => {
      const window = windows[slot];
      if (!window) return;
      window.net.denied = true;
      for (let i = 0; i < 4; i++) {
        await sim.runFor(random() * 8_000);
        if (random() < 0.5) { window.net.set(false); window.net.set(true); }
      }
      window.net.denied = false;
      window.net.changed();
    },
    /** Access is taken away for good, as far as this device knows. It keeps nothing, and fills again if access returns. */
    revoked: async (random) => {
      const some = open();
      if (!some.length) return;
      server.mayRefill = true;
      for (const { net, view } of some) { net.failing = 0; view.failing = 0; view.full = false; net.set(true); net.denied = true; net.changed(); }
      // The erase itself may fail, more than once.
      const shaky = random() < 0.5 ? 0.6 : 0;
      for (const { view } of some) view.shaky = shaky;
      await sim.runFor(5 * 60_000);
      for (const { view } of some) view.shaky = 0;
      await sim.runFor(5 * 60_000);
      if (disk.data.size > 0) throw new Wrong(`access was taken away ten minutes ago, and ${disk.data.size} records are still on the disk`);
      for (const { net } of some) { net.denied = false; net.changed(); }
    },
    sleep: async (random) => { await sim.runFor(random() * 120_000); },
    /** Two things go wrong together: the disk fails now and then just while the copy is being put right. */
    twice: async (random, slot, id) => {
      const window = windows[slot] ?? openWindow(slot, random);
      const other = windows[1 - slot] ?? (random() < 0.7 ? openWindow(1 - slot, random) : null);
      await sim.runFor(random() * 3_000);
      const shaky = [0.2, 0.4, 0.6][Math.floor(random() * 3)]!;
      const others = other !== null && random() < 0.3;
      window.view.shaky = shaky;
      if (others) other.view.shaky = shaky;
      const what = pick(random, ["another window writes", "another window writes", "raise", "damage", "a new fill"] as const);
      trace?.(`the disk of ${window.name} fails while: ${what}`);
      const deeds = async (many: number) => {
        for (let i = many; i > 0; i--) {
          await life(server, random, `${id}y${sim.events}`, async () => { await sim.runFor(random() * 500); })[pick(random, WHILE_AWAY)]();
          await sim.runFor(random() * 1_500);
        }
      };
      if (what === "another window writes") { window.net.set(false); await deeds(2); window.net.set(true); }
      else if (what === "raise") await life(server, random, `${id}y`, async () => {}).raise();
      else {
        if (what === "a new fill") { server.mayRefill = true; for (const key of [...disk.data.keys()]) if (key.startsWith("meta")) disk.data.delete(key); lastMeta = undefined; whole = false; }
        else troubles.damage(random, slot, id);
        if (random() < 0.5) { shut(slot, true); openWindow(slot, random).view.shaky = shaky; }
      }
      await deeds(1 + Math.floor(random() * 3));
      await sim.runFor(random() * 5_000);
      for (const { view } of open()) view.shaky = 0;
    },
    /** The device is off for over a month. The log no longer says what changed, so only a new fill can. */
    away: async (random, _, id) => {
      for (const { net } of open()) net.set(false);
      for (const slot of windows.keys()) if (random() < 0.4) shut(slot, false);
      for (let i = 3; i > 0; i--) await life(server, random, `${id}y${i}`, async () => {})[pick(random, WHILE_AWAY)]();
      await life(server, random, `${id}y0`, async () => {}).month();
      for (const { net } of open()) net.set(true);
      await sim.runFor(random() * 3_000);
    },
    /**
     * A second window in the background hears nothing while the first follows along and stores things that come, change
     * and go. Then it hears of all of it in one answer, and must not write over what it never knew.
     */
    lag: async (random, slot, id) => {
      const [ahead, behind] = [windows[slot] ?? openWindow(slot, random), windows[1 - slot] ?? openWindow(1 - slot, random)];
      ahead.net.set(true);
      behind.net.set(true);
      await sim.runFor(5_000);
      // Away, or only slow: then it stores moments the first has long passed.
      const { slowness } = behind.net;
      if (random() < 0.6) behind.net.set(false);
      else behind.net.slowness = 4_000;
      // One that can't write runs ahead of the disk in memory, and reading the disk again must not take it back.
      const noRoom = random() < 0.3 ? pick(random, [ahead, behind]) : null;
      if (noRoom) noRoom.view.full = true;
      for (let i = 2 + Math.floor(random() * 6); i > 0; i--) {
        const deed = pick(random, WHILE_AWAY);
        trace?.(`while ${behind.name} is away: ${deed}`);
        await life(server, random, `${id}y${i}`, async () => { await sim.runFor(random() * 2_000); })[deed]();
        await sim.flush();
        await sim.runFor(random() * 2_000);
      }
      // Now and then the first window is gone before the other is back, so nobody else puts the disk right.
      if (random() < 0.5) shut(slot, random() < 0.5);
      behind.net.slowness = slowness;
      behind.net.set(true);
      await sim.runFor(random() * 5_000);
      if (noRoom) noRoom.view.full = false;
    },
  };

  /* ------------------------------------------------------------ the history */

  const steps = stepsOf(plan);
  for (const [index, { id, seed, what, pause }] of steps.entries()) {
    say(`step ${index + 1} of ${steps.length} (${id} ${what})`);
    const random = seeded(seed);
    sim.random = seeded(seed ^ 0x2545f491);
    if (index === 0 || (what !== "olderApp" && open().length === 0 && random() < 0.5)) openWindow(0, random);
    tally.did[what] = (tally.did[what] ?? 0) + 1;
    if (what in troubles) await troubles[what as Trouble](random, random() < 0.6 ? 0 : 1, `${plan.seed}x${id}`);
    else await life(server, random, `${plan.seed}x${id}`, async () => { await sim.runFor(random() * 100); })[what as Deed]();
    await sim.flush();
    await sim.runFor(pause * random());
    for (const window of open()) if (random() < 0.5) ask(window, anyQuestion(random));
    await sim.flush();
    await sim.runFor(pause * random());
  }

  /* ------------------------------------------------------------ and once it is quiet */

  say("once it is quiet");
  if (open().length === 0) openWindow(0, seeded(plan.seed));
  for (const { net, view } of open()) { net.denied = false; net.failing = 0; view.failing = 0; view.shaky = 0; view.full = false; net.set(true); net.changed(); }
  await sim.runOut(50_000, 30 * 60_000);
  if (open().some(({ view }) => view.refused > 0)) {
    // What a full disk missed goes with the next change that fits.
    await life(server, seeded(plan.seed), `${plan.seed}xlast`, async () => {}).chat();
    await sim.runOut(50_000, 30 * 60_000);
  }
  const conversations = server.rows("comma_conversations").map((row) => row._id as string);
  const everything: Question[] = [{ ask: "conversations" }, { ask: "emailThreads" }, ...conversations.flatMap((conversationId): Question[] => [
    { ask: "conversation", conversationId }, { ask: "messages", conversationId, count: 100_000 }, { ask: "messages", conversationId, count: 2 }, { ask: "window", conversationId, around: sim.now - 60_000 },
  ]), ...["o", "le", "lem", "cafe", "text"].map((query): Question => ({ ask: "search", query, count: 100_000 }))];
  const latest = server.moments.length - 1;

  const expectTruth = async (window: Window, when: string) => {
    // An on-demand read may find damage or a copy another window rebuilt after a disk read failed.
    // It may answer incomplete once, then every answer must be whole.
    let mayRecover = damaged || disk.readFailed;
    for (let i = 0; i < everything.length; i++) {
      const question = everything[i]!;
      let answer: Answer | null = null;
      window.copy.ask(question).then((said) => { answer = said; });
      await sim.runOut(5_000, 60_000);
      if (!answer) throw new Wrong(`${when}, window ${window.name} never answers ${JSON.stringify(question)}`);
      if (!(answer as Answer).complete) {
        if (!mayRecover) throw new Wrong(`${when}, window ${window.name} still calls ${JSON.stringify(question)} incomplete`);
        mayRecover = false;
        i = -1;
        continue;
      }
      window.shown = latest;
      await check({ window, question, answer, upTo: latest, acts: [] });
    }
    for (const { question, last } of window.followers) {
      if (!last?.complete) throw new Wrong(`${when}, window ${window.name} left ${JSON.stringify(question)} on screen as ${last ? "incomplete" : "never answered"}`);
      await check({ window, question, answer: last, upTo: latest, acts: [] });
    }
  };

  for (const window of open()) {
    const { name, copy, followers, started } = window;
    const status = copy.status();
    if (!started) throw new Wrong(`window ${name} never finished starting`);
    if (!status.loaded || !status.filled || !status.caughtUp) throw new Wrong(`window ${name} never caught up: ${JSON.stringify(status)}`);
    let idle = false;
    copy.idle().then(() => { idle = true; });
    await sim.flush();
    if (!idle) throw new Wrong(`window ${name} is at rest and says it is not`);
    // A screen that was never told is a stale screen.
    window.shown = latest;
    for (const { question, last } of followers) {
      if (!last?.complete) throw new Wrong(`window ${name} left ${JSON.stringify(question)} on screen as ${last ? "incomplete" : "never answered"}`);
      await check({ window, question, answer: last, upTo: latest, acts: [] });
    }
    await expectTruth(window, "once it is quiet");
  }

  if (damaged) {
    // A window that held a conversation in memory had no need of its damaged record. The next start does, and repairs it.
    say("opened again after damage");
    for (const slot of windows.keys()) shut(slot, false);
    const next = openWindow(0, seeded(2));
    next.net.set(true);
    next.acts = [];
    await sim.runOut(50_000, 30 * 60_000);
    await expectTruth(next, "after damage and a restart");
  }

  // The disk holds the server's rows and nothing that is gone.
  const messages = server.rows("comma_messages");
  const expected = { messages: new Set(messages.map((row) => row.conversationId as string)), html: new Set(messages.filter((row) => row.gmail?.html !== undefined).map((row) => row._id as string)) };
  for (const store of ["messages", "html"] as const) {
    const [held, wanted] = [disk.keys(store).sort(), [...expected[store]].sort()];
    const extra = held.filter((key) => !expected[store].has(key));
    if (extra.length) throw new Wrong(`the disk still holds ${extra.length} ${store} records of what is gone`);
    // Nothing reads the page of an email that is no longer shown, so nothing can find out that it was damaged.
    const hidden = new Set(damaged && store === "html" ? messages.filter((row) => row.retracted).map((row) => row._id as string) : []);
    const missing = wanted.filter((key) => !held.includes(key) && !hidden.has(key));
    if (missing.length) throw new Wrong(`the disk lacks ${missing.length} ${store} records`);
  }
  for (const bytes of disk.data.values()) if (new TextDecoder().decode(bytes).includes(CREDENTIAL)) throw new Wrong("an account's credentials are on the disk");

  // And again from the disk alone, with no connection at all.
  say("opened again with no connection");
  for (const slot of windows.keys()) shut(slot, false);
  damaged = false;
  disk.readFailed = false;
  const cold = openWindow(0, seeded(1));
  cold.net.set(false);
  for (const follower of [...cold.followers]) follower.stop();
  cold.acts = [];
  await sim.runOut(5_000, 60_000);
  await expectTruth(cold, "with no connection");
  shut(0, false);
  tally.moments = server.moments.length;
  return tally;
}

/* ---------------------------------------------------------------- when one fails */

/** What went wrong, without the step, the names and the numbers. */
const kindOf = (message: string) => message.replace(/^[^:]*: /, "").replace(/\{.*?\}|".*?"|[\w:.+-]*\d[\w:.+-]*|window [AB]/g, "").replace(/\s+/g, " ").slice(0, 40);

/** Leaves out steps for as long as what is left still fails in the same way. */
export async function shrink(plan: Plan, engine: Engine, ms = 20_000): Promise<{ plan: Plan; why: string }> {
  const until = globalThis.performance.now() + ms;
  const fails = async (keep: readonly number[]) => await play({ ...plan, keep }, engine).then(() => null, (error: Error) => error.message);
  let keep = stepsOf(plan).map(({ id }) => id);
  let why = await fails(keep) ?? "It passed when played again, so something here depends on more than the seed.";
  const kind = kindOf(why);
  for (let size = Math.ceil(keep.length / 2); size >= 1; size = size === 1 ? 0 : Math.ceil(size / 2)) {
    for (let from = 0; from < keep.length && globalThis.performance.now() < until;) {
      const fewer = [...keep.slice(0, from), ...keep.slice(from + size)];
      const still = fewer.length ? await fails(fewer) : null;
      if (still && kindOf(still) === kind) [keep, why] = [fewer, still];
      else from += size;
    }
  }
  return { plan: { ...plan, keep }, why };
}

export async function report(plan: Plan, engine: Engine, first: string): Promise<string> {
  const least = await shrink(plan, engine);
  const steps = stepsOf(least.plan);
  return [
    `Seed ${plan.seed}: ${first}`,
    `The fewest steps found that still fail, ${steps.length} of ${plan.size}: ${steps.map(({ what }) => what).join(", ")}`,
    `They end with: ${least.why}`,
    `Play them again: COPY_REPLAY='${replayOf(least.plan)}' bunx vitest run convex/comma/deviceCopyTruth.test.ts`,
  ].join("\n");
}

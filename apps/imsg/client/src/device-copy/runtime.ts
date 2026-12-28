/**
 * Decides who answers the app's questions, in one place, so a screen follows a question and never asks who spoke.
 *
 * The device's copy answers whenever it is whole. Until then the server does (from-server.ts): in a browser tab, which
 * keeps no copy; while the shell is slow to hand over the key; during a first fill; and after the copy was erased. It
 * also answers for a copy that stays behind while connected, or that no longer says anything.
 *
 * What is on screen never goes back in time. A copy takes over from the server only once it has caught up with everything
 * the server had said by then, and an answer stays on screen until the next source has a better one. While what is on
 * screen may be old, `isOld` says so.
 */
import { serverAnswers, type FollowedQuestion, type ReadingClient, type SearchQuestion, type ServerAnswers } from "./from-server";
import type { Answer } from "./port";
import type { CopyLink } from "./link";
import type { Place } from "./place";

export type { CopyLink } from "./link";

/** A stored copy answers well inside this. One that hasn't is stuck on its key or its disk, so the server is asked too. */
export const COPY_GRACE_MS = 500;
/** How long a copy may leave a question, or stay behind while connected, before the server is asked instead. */
export const COPY_PATIENCE_MS = 3_000;
/** A copy with nothing new to say and one that died look the same, so it is asked for a sign of life this often. */
export const COPY_PING_MS = 60_000;
/** Answered from memory, connected or not. */
const PING: FollowedQuestion = { ask: "conversation", conversationId: "" };

/** The page's own connection to the server. */
export interface Connection {
  /** Connected, and everything asked for has been answered since. */
  connected(): boolean;
  onChange(run: () => void): () => void;
}

export interface RuntimeDeps {
  readonly server: ServerAnswers;
  readonly connection: Connection;
  /** Runs once, later. Returns a function that cancels it. */
  readonly after: (ms: number, run: () => void) => () => void;
}

/** Keeps the runtime and server adapter behind the same deferred import on the web. */
export function startReading(client: ReadingClient, deps: Pick<RuntimeDeps, "connection" | "after">): CopyRuntime {
  return createCopyRuntime({ ...deps, server: serverAnswers(client) });
}

export interface SearchOptions {
  readonly onAskServer?: () => void;
  readonly cancelled?: () => boolean;
  readonly inTurn?: (ask: () => Promise<Answer | null>) => Promise<Answer | null>;
}

export interface CopyRuntime {
  /** The device's copy, once it runs, or null when this device can't have one. */
  attach(link: CopyLink | null): void;
  /** The copy is whole and answering. */
  isCopyReady(): boolean;
  isCopyCurrent(): boolean;
  /** This device has a copy, or may yet have one. */
  hasCopy(): boolean;
  /** There may be a copy that has not said yet how far it is, whose older rows are what comes on screen first. */
  isCopyLoading(): boolean;
  /**
   * The screens may lack something the server has: they show a copy that has not caught up, or wait for one without a
   * connection. Without a copy, while it first fills and once the server has answered for it, they show the server's own.
   */
  isCopyBehind(connected: () => boolean): boolean;
  /** What a question shows may be old, and has been for longer than a start or a reconnect takes. */
  isOld(key?: string): boolean;
  subscribeState(listener: () => void): () => void;
  /** Follows a question, given as its JSON, for as long as anyone listens. */
  subscribeFollow(key: string, listener: () => void): () => void;
  /** Its latest answer, null before the first. Throws what the server refused it with, as Convex's own hooks do. */
  getFollow(key: string): Answer | null;
  search(question: SearchQuestion, options?: SearchOptions): Promise<Answer>;
  /** Resolves once the answers include everything this page has heard from the server so far. */
  settled(): Promise<void>;
  dispose(): void;
}

type Source = "waiting" | "copy" | "convex";

interface Slot {
  readonly key: string;
  readonly question: FollowedQuestion;
  readonly listeners: Set<() => void>;
  readonly after: Place | null;
  readonly hadLink: boolean;
  /** What is on screen. It outlives the source it came from until the next one has something. */
  answer: Answer | null;
  showsCopy: boolean;
  error: Error | null;
  /** The server has answered all of it since it was last asked, so `answer` is as current as the connection. */
  live: boolean;
  /** Why the server won't answer. It reaches the screen only when there is no copy to show instead. */
  refused: Error | null;
  /** "settling" is between the two: the server has stopped, and the copy isn't known to have caught up with it yet. */
  from: "copy" | "settling" | "convex" | null;
  /** The server's latest answer, and the copy's while it stands in for what the server hasn't said. */
  said: Answer | null;
  held: Answer | null;
  stop: (() => void) | null;
  stopStandIn: (() => void) | null;
  stopPatience: (() => void) | null;
}

/** The first pages of a list from the server, and below them the rows only the copy has so far. */
function joinedList(said: Answer, held: Answer): Answer {
  if (!Array.isArray(said.value) || !Array.isArray(held.value)) return said;
  const rows = said.value as { _id: string }[];
  const listed = new Set(rows.map((row) => row._id));
  return { value: [...rows, ...(held.value as { _id: string }[]).filter((row) => !listed.has(row._id))], complete: false };
}

export function createCopyRuntime({ server, connection, after }: RuntimeDeps): CopyRuntime {
  let link: CopyLink | null = null;
  let filled = false;
  let erased = false;
  let source: Source = "waiting";
  let noCopy = false;
  let late = false;
  /** The copy left a question unanswered. Its next sign of life clears this. */
  let silent = false;
  /** The server's answers are on screen, so a copy behind them may not replace them. */
  let serverSpoke = false;
  /**
   * What the server said since the copy last answered. A question asked again may not fall back on an older copy, where a
   * message deleted since would be back. Not kept where no copy will ever take over.
   */
  const remembered = new Map<string, Answer>();
  /** Counts take-overs; the copy's answers are followed only once the latest one has settled. */
  let takeover = 0;
  let settling = false;
  let taken: Promise<void> = Promise.resolve();
  let disposed = false;
  let stopStatus: (() => void) | null = null;
  let stopErase: (() => void) | null = null;
  const stateListeners = new Set<() => void>();
  const slots = new Map<string, Slot>();

  const emit = (listeners: ReadonlySet<() => void>) => { for (const listener of [...listeners]) listener(); };

  const isFilled = () => !erased && (link?.status().filled ?? false);
  const isBehind = () => isFilled() && (!link!.status().caughtUp || !hasTaken(link!.told?.() ?? null));
  const hasTaken = (place: Place | null) => place === null || (link?.hasTaken?.(place) ?? true);
  const neededFor = (question: FollowedQuestion) =>
    "conversationId" in question && link?.concerns?.(question.conversationId) === false ? null : link?.told?.() ?? null;
  // A question opened just after the page heard a deletion waits for that change. Triage of another conversation
  // cannot affect it, and an offline copy that needs a connection has already given its best answer.
  const canAnswer = (slot: Slot) => hasTaken(slot.hadLink ? slot.after : neededFor(slot.question)) ||
    (!connection.connected() && !(link?.isArriving?.() ?? false));

  /** Whether something has been so for COPY_PATIENCE_MS without a break. */
  const lasting = (is: () => boolean) => {
    let stop: (() => void) | null = null;
    const state = {
      lasted: false,
      check() {
        if (!is()) {
          stop?.();
          stop = null;
          state.lasted = false;
        } else if (!state.lasted) {
          stop ??= after(COPY_PATIENCE_MS, () => {
            stop = null;
            state.lasted = true;
            refresh();
          });
        }
      },
      stop: () => stop?.(),
    };
    return state;
  };
  /** Connected and still behind. The time without a connection doesn't count: a copy gets its chance to catch up. */
  const stuck = lasting(() => connection.connected() && isBehind());
  const cutOff = lasting(() => !connection.connected() || isBehind());

  const choose = (): Source => {
    const status = link?.status();
    if (!erased && status?.filled && !silent) return !isBehind() || !(serverSpoke || stuck.lasted) ? "copy" : "convex";
    return noCopy || late || silent || status?.loaded ? "convex" : "waiting";
  };

  /** What the work comes to, or null if it fails or takes too long. */
  const soon = <T>(work: Promise<T>) => new Promise<T | null>((resolve) => {
    const stop = after(COPY_PATIENCE_MS, () => resolve(null));
    const done = (value: T | null) => { stop(); resolve(value); };
    work.then(done, () => done(null));
  });

  const show = (slot: Slot, answer: Answer | null, error: Error | null = null, showsCopy = false) => {
    slot.answer = answer;
    slot.showsCopy = showsCopy;
    slot.error = error;
    emit(slot.listeners);
  };

  const giveUpOnCopy = () => {
    silent = true;
    refresh();
  };

  const letGo = (slot: Slot) => {
    slot.stop?.();
    slot.stopStandIn?.();
    slot.stopPatience?.();
    slot.stop = slot.stopStandIn = slot.stopPatience = null;
    slot.said = slot.held = slot.refused = null;
    slot.live = false;
  };

  /**
   * The connection can drop after the server has answered some questions and before the copy has caught up. What the server
   * never got to then comes from the copy, instead of waiting for a network that isn't there.
   */
  const standIn = (slot: Slot) => {
    if (slot.from !== "convex" || slot.stopStandIn || slot.said?.complete || !isFilled() || !canAnswer(slot)) return;
    slot.stopStandIn = link!.follow(slot.question, (answer) => {
      if (!slot.stopStandIn || !answer.complete) return;
      slot.held = answer;
      show(slot, slot.said ? joinedList(slot.said, answer) : answer, null, true);
      if (silent) {
        silent = false;
        refresh();
      }
    });
  };

  const followServer = (slot: Slot) => {
    const before = remembered.get(slot.key);
    if (before && !slot.answer) {
      slot.said = before;
      show(slot, before);
    }
    // If the copy already showed more of the inbox, the server must answer at least that much on handoff.
    const question = slot.question.ask === "emailThreads" && Array.isArray(slot.answer?.value)
      ? { ...slot.question, count: Math.max(slot.question.count ?? 0, slot.answer.value.length) } : slot.question;
    slot.stop = server.follow(question, (answer) => {
      if (slot.from !== "convex") return;
      serverSpoke = true;
      // Part of a list says less than the whole one it said before.
      if (!answer.complete && (slot.said?.complete || slot.answer?.complete)) return;
      slot.said = answer;
      slot.refused = null;
      const news = answer.complete && !slot.live;
      if (answer.complete) {
        slot.live = true;
        if (!noCopy) remembered.set(slot.key, answer);
        slot.stopStandIn?.();
        slot.stopStandIn = slot.held = null;
      }
      show(slot, slot.held ? joinedList(answer, slot.held) : answer, null, slot.held !== null);
      if (news) emit(stateListeners);
    }, (error) => {
      if (slot.from !== "convex") return;
      slot.refused = error;
      slot.live = false;
      surface(slot);
    });
    standIn(slot);
  };

  /** A refusal is an error screen, unless a whole copy still has something to show. An erased one doesn't. */
  const surface = (slot: Slot) => {
    if (slot.refused && slot.error !== slot.refused && (!isFilled() || (silent && !slot.answer))) {
      show(slot, null, slot.refused);
    }
  };

  const discardCopyAnswers = () => {
    for (const slot of slots.values()) {
      if (slot.showsCopy) show(slot, slot.said ?? { value: null, complete: false });
    }
  };

  const followCopy = (slot: Slot) => {
    slot.stop = link!.follow(slot.question, (answer) => {
      // An answer with a gap is not shown: the copy says next that it isn't whole, and the server takes over.
      if (slot.from !== "copy" || !answer.complete) return;
      slot.stopPatience?.();
      slot.stopPatience = null;
      show(slot, answer, null, true);
    });
  };

  /** Points a slot at the current source. Its last answer stays until that source has one. */
  const aim = (slot: Slot) => {
    const from = source === "convex" ? "convex" : !link ? null : settling ? "settling" : "copy";
    if (slot.from === from) {
      surface(slot);
      if (from === "copy" && !slot.stop && canAnswer(slot)) followCopy(slot);
      return standIn(slot);
    }
    letGo(slot);
    slot.from = from;
    if (from === "convex") return followServer(slot);
    if (from === null) return;
    slot.stopPatience = after(COPY_PATIENCE_MS, giveUpOnCopy);
    if (from === "copy" && canAnswer(slot)) followCopy(slot);
  };

  const aimAll = () => { for (const slot of [...slots.values()]) aim(slot); };

  /** Resolves once every slot follows the copy, or once another change of source has overruled this one. */
  const takeOver = async (next: CopyLink, mine: number): Promise<void> => {
    const settled = await soon(next.settled().then(() => true));
    if (disposed || mine !== takeover) return;
    settling = false;
    if (!settled || isBehind()) return giveUpOnCopy();
    remembered.clear();
    aimAll();
  };

  function refresh(): void {
    if (disposed) return;
    stuck.check();
    cutOff.check();
    const next = choose();
    if (next !== source) {
      const mine = ++takeover;
      // The server's answers stop here. Whatever the page heard by now has already been passed on to the copy, so once
      // that is settled the copy is at or past everything on screen.
      settling = next === "copy" && serverSpoke;
      source = next;
      if (next === "copy") serverSpoke = false;
      taken = settling ? takeOver(link!, mine) : Promise.resolve();
    }
    aimAll();
    emit(stateListeners);
  }

  const stopGrace = after(COPY_GRACE_MS, () => {
    late = true;
    refresh();
  });

  const stopConnection = connection.onChange(refresh);

  let stopPing = () => {};
  /**
   * Finds out that a copy died, or that one given up on was only slow. It takes two misses in a row: right after the
   * machine slept, the wait can end before the answer that was there is read.
   */
  const ping = () => {
    stopPing = after(COPY_PING_MS, () => {
      const asked = link;
      if (!asked || !(silent || source === "copy")) return ping();
      void (async () => await soon(asked.ask(PING)) ?? await soon(asked.ask(PING)))().then((sign) => {
        if (disposed) return;
        if (asked === link && (sign ? silent : source === "copy")) {
          silent = !sign;
          refresh();
        }
        ping();
      });
    });
  };
  ping();

  const drop = (slot: Slot) => {
    if (slot.listeners.size > 0 || slots.get(slot.key) !== slot) return;
    letGo(slot);
    slots.delete(slot.key);
    emit(stateListeners);
  };

  const noSearch: Answer = { value: null, complete: false };
  function waitForPlace(asked: CopyLink, place: Place | null, current = false): Promise<boolean> {
    const ready = () => asked === link && isFilled() && hasTaken(place) && (!current || asked.status().caughtUp);
    if (ready()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const finish = (took: boolean) => { stopStatus(); stopTimer(); resolve(took); };
      const stopStatus = asked.onStatus(() => {
        if (ready()) finish(true);
      });
      const stopTimer = after(COPY_PATIENCE_MS, () => finish(false));
    });
  }

  async function askCopy(question: SearchQuestion): Promise<Answer | null> {
    const asked = link;
    if (!asked || !isFilled()) return null;
    const place = neededFor({ ask: "conversations" });
    if (!hasTaken(place) && (connection.connected() || asked.isArriving?.())) {
      if (!await waitForPlace(asked, place)) return null;
    }
    const answer = await soon(asked.ask(question));
    return answer?.complete && asked === link ? answer : null;
  }

  return {
    attach(next) {
      if (disposed) return next?.dispose?.();
      stopStatus?.();
      stopErase?.();
      if (next !== link) link?.dispose?.();
      erased = false;
      link = next;
      noCopy = next === null;
      if (noCopy) remembered.clear();
      filled = isFilled();
      stopErase = next?.onErase?.(() => {
        erased = true;
        discardCopyAnswers();
        refresh();
      }) ?? null;
      stopStatus = next ? next.onStatus(() => {
        const wasFilled = filled;
        const status = next.status();
        filled = status.filled;
        // Erasure is announced just before the worker reports an incomplete copy.
        if (erased && !filled) erased = false;
        if (!next.onErase && wasFilled && !filled) discardCopyAnswers();
        if (filled && !wasFilled) silent = false;
        refresh();
      }) : null;
      refresh();
    },
    isCopyReady: () => source === "copy" && isFilled(),
    isCopyCurrent: () => source === "copy" && !settling && !isBehind(),
    hasCopy: () => !noCopy,
    isCopyLoading: () => !noCopy && !silent && !link?.status().loaded,
    isCopyBehind(connected) {
      if (noCopy) return false;
      if (silent) return [...slots.values()].some((slot) => slot.answer?.complete && !slot.live);
      // The server answers for a copy that is stuck, and what is on screen is its own once it has.
      if (stuck.lasted && connected()) return [...slots.values()].some((slot) => !slot.live);
      if (isFilled()) return isBehind() || !connected() || settling;
      return !link?.status().loaded && !connected();
    },
    isOld(key) {
      if (!cutOff.lasted) return false;
      const isOld = (slot: Slot) => slot.answer?.value != null &&
        (!connection.connected() || (slot.from === "convex" ? !slot.live : isBehind() || settling));
      if (key === undefined) return [...slots.values()].some((slot) =>
        (slot.question.ask === "conversations" || slot.question.ask === "messages" ||
          (slot.question.ask === "window" && slot.question.around !== undefined)) && isOld(slot));
      const slot = slots.get(key);
      return slot ? isOld(slot) : false;
    },
    subscribeState(listener) {
      stateListeners.add(listener);
      return () => { stateListeners.delete(listener); };
    },
    subscribeFollow(key, listener) {
      let slot = slots.get(key);
      if (!slot) {
        const question = JSON.parse(key) as FollowedQuestion;
        slot = { key, question, after: neededFor(question), hadLink: link !== null, listeners: new Set(), answer: null, showsCopy: false, error: null, live: false, refused: null, from: null,
          said: null, held: null, stop: null, stopStandIn: null, stopPatience: null };
        slots.set(key, slot);
        aim(slot);
      }
      const mine = slot;
      mine.listeners.add(listener);
      return () => {
        mine.listeners.delete(listener);
        // Whoever asks for the next page asks in the same moment, and shares the pages this one already has.
        if (mine.listeners.size === 0) after(0, () => drop(mine));
      };
    },
    getFollow(key) {
      const slot = slots.get(key);
      if (slot?.error) throw slot.error;
      return slot?.answer ?? null;
    },
    async search(question, { onAskServer, cancelled, inTurn = (ask) => ask() }: SearchOptions = {}) {
      if (source === "copy") {
        await taken;
        if (source === "copy") {
          const answer = await inTurn(() => askCopy(question));
          if (answer && source === "copy") return answer;
        }
      }
      if (cancelled?.()) return noSearch;
      if (isFilled() && !connection.connected() && source !== "copy") {
        const stored = await inTurn(() => askCopy(question));
        if (stored || cancelled?.()) return stored ?? noSearch;
      }
      if (question.query.trim().length < 2) return noSearch;
      onAskServer?.();
      const asked = server.search(question).catch(() => noSearch);
      if (isFilled() && source !== "copy" && connection.connected()) {
        return await soon(asked) ?? await inTurn(() => askCopy(question)) ?? await asked;
      }
      return await asked;
    },
    async settled() {
      while (!disposed) {
        const current = link;
        if (source === "copy" && current) {
          await taken;
          const place = current.told?.() ?? null;
          if (source === "copy" && current === link) {
            const caughtUp = await waitForPlace(current, place, connection.connected());
            const ready = caughtUp && await soon(current.settled().then(() => true));
            if (source === "copy" && current === link) {
              if (ready && hasTaken(place)) return;
              giveUpOnCopy();
            }
          }
          continue;
        }
        // Convex resolves a mutation after advancing its watches. A watch just started for fallback may still be loading.
        if (![...slots.values()].some((slot) => slot.from === "convex" && slot.answer?.complete && !slot.live)) return;
        await new Promise<void>((resolve) => {
          const changed = () => { stateListeners.delete(changed); resolve(); };
          stateListeners.add(changed);
        });
      }
    },
    dispose() {
      disposed = true;
      stopGrace();
      stopPing();
      stopConnection();
      stuck.stop();
      cutOff.stop();
      stopStatus?.();
      stopErase?.();
      for (const slot of slots.values()) letGo(slot);
      link?.dispose?.();
      slots.clear();
      emit(stateListeners);
      stateListeners.clear();
    },
  };
}

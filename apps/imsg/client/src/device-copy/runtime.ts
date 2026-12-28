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
import { reaches, type Place } from "./place";
import type { SideBySide, SideBySidePlatform } from "./side-by-side";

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
  isConnected(): boolean;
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
  settled(conversationId?: string): Promise<void>;
  compareWith(check: SideBySide, cleanup?: () => void): void;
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
  copyFailed: boolean;
  copyAnswer: Answer | null;
  stopProbe: (() => void) | null;
  generation: number;
  shadow: Answer | null;
  stopShadow: (() => void) | null;
}

/** The first pages of a list from the server, and below them the rows only the copy has so far. */
function joinedList(said: Answer, held: Answer): Answer {
  if (!Array.isArray(said.value) || !Array.isArray(held.value)) return said;
  type Row = { _id: string; lastMessageAt?: number; lastMessage?: { dateCreated?: number }; _creationTime?: number };
  const time = (row: Row) => row.lastMessageAt ?? row.lastMessage?.dateCreated;
  const rows = said.value as Row[];
  const edge = rows.at(-1);
  const oldest = edge && time(edge);
  const listed = new Set(rows.map((row) => row._id));
  const older = (held.value as Row[]).filter((row) => {
    if (listed.has(row._id)) return false;
    const at = time(row);
    if (oldest === undefined || at === undefined) return true;
    return at < oldest || (at === oldest && (row._creationTime ?? 0) < (edge?._creationTime ?? 0));
  });
  return { value: [...rows, ...older], complete: false };
}

export function createCopyRuntime({ server, connection, after }: RuntimeDeps): CopyRuntime {
  let link: CopyLink | null = null;
  let filled = false;
  let erased = false;
  let source: Source = "waiting";
  let noCopy = false;
  let late = false;
  /** The worker did not answer its health check or could not settle a handoff. */
  let silent = false;
  /** The server's answers are on screen, so a copy behind them may not replace them. */
  let serverSpoke = false;
  // A disconnect does not make the copy newer than an answer the server already displayed.
  let superseded = false;
  let generation = 0;
  const rememberedSearches = new Map<string, { answer: Answer; place: Place | null }>();
  const searches = new Map<string, object>();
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
  let comparison: SideBySide | null = null;
  const differences = new Map<string, Set<string>>();
  let stopComparison: (() => void) | null = null;
  let stopErase: (() => void) | null = null;
  const stateListeners = new Set<() => void>();
  const slots = new Map<string, Slot>();

  const emit = (listeners: ReadonlySet<() => void>) => { for (const listener of [...listeners]) listener(); };

  const compatible = () => link?.compatible?.() !== false;
  const isFilled = () => !erased && compatible() && (link?.status().filled ?? false);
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
    if (comparison?.isFallenBack()) return "convex";
    if (compatible() && !erased && status?.filled && !silent) return !isBehind() || !(superseded || serverSpoke || stuck.lasted) ? "copy" : "convex";
    return !compatible() || noCopy || late || silent || status?.loaded ? "convex" : "waiting";
  };

  /** What the work comes to, or null if it fails or takes too long. */
  const soon = <T>(work: Promise<T>) => new Promise<T | null>((resolve) => {
    const stop = after(COPY_PATIENCE_MS, () => resolve(null));
    const done = (value: T | null) => { stop(); resolve(value); };
    work.then(done, () => done(null));
  });

  const show = (slot: Slot, answer: Answer | null, error: Error | null = null, showsCopy = false) => {
    if (slot.answer?.value === answer?.value && slot.answer?.complete === answer?.complete &&
        slot.answer?.loading === answer?.loading && slot.answer?.more === answer?.more && slot.error === error && slot.showsCopy === showsCopy) return;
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
    slot.generation++;
    slot.stop = slot.stopStandIn = slot.stopPatience = null;
    slot.said = slot.held = slot.refused = null;
    slot.live = false;
  };

  /**
   * The connection can drop after the server has answered some questions and before the copy has caught up. What the server
   * never got to then comes from the copy, instead of waiting for a network that isn't there.
   */
  const standIn = (slot: Slot) => {
    if (comparison?.isFallenBack() || superseded || slot.copyFailed || slot.from !== "convex" || slot.stopStandIn ||
        (slot.answer?.complete && !slot.showsCopy) || !isFilled() || !canAnswer(slot)) return;
    const mine = slot.generation;
    slot.stopStandIn = link!.follow(slot.question, (answer) => {
      if (mine !== slot.generation || superseded || !answer.complete) return;
      slot.held = answer;
      show(slot, slot.said ? joinedList(slot.said, answer) : answer, null, true);
    });
  };

  const followServer = (slot: Slot) => {
    const before = recalled(slot);
    if (before && !slot.answer) show(slot, before);
    // If the copy already showed more of the inbox, the server must answer at least that much on handoff.
    const question = slot.question.ask === "emailThreads" && Array.isArray(slot.answer?.value)
      ? { ...slot.question, count: Math.max(slot.question.count ?? 0, slot.answer.value.length) } : slot.question;
    const mine = slot.generation;
    slot.stop = server.follow(question, (reply) => {
      const place = reply.place ?? link?.told?.();
      const answer = place ? { ...reply, place } : reply;
      if (mine !== slot.generation) return;
      if (!connection.connected() && generation !== 0 && !slot.said) return;
      if (!atLeastShown(slot, answer)) return;
      serverSpoke = true;
      if (!noCopy && answer.complete && (!isFilled() || isBehind() || silent)) superseded = true;
      // Part of a list says less than the whole one it said before.
      if (!answer.complete && (slot.said?.complete || slot.answer?.complete)) return;
      slot.said = answer;
      noteShown(slot, answer);
      slot.refused = null;
      const news = answer.complete && !answer.loading && !slot.live;
      if (answer.complete) {
        slot.live = !answer.loading;
        remember(slot, answer);
        slot.stopStandIn?.();
        slot.stopStandIn = slot.held = null;
      }
      const page = answer.loading ? recalled(slot) ?? answer : answer;
      show(slot, slot.held ? joinedList(page, slot.held) : page, null, slot.held !== null);
      if (news) emit(stateListeners);
    }, (error) => {
      if (mine !== slot.generation) return;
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

  // Counts are different views of the same newest-first history. A short page corrects its overlap
  // with a longer one, and a longer page can replace any shorter one.
  type MessageRow = { _id: string; dateCreated: number; _creationTime?: number; conversationId?: string };
  type Messages = { rows: MessageRow[]; done: boolean };
  type Window = Extract<FollowedQuestion, { ask: "window" }>;
  const windows = new Map<string, Map<string, Answer>>();
  const history = new Map<string, Answer>();
  const shownPlaces = new Map<string, Place>();
  const scopeOf = (slot: Slot) => "conversationId" in slot.question ? slot.question.conversationId : slot.key;
  const atLeastShown = (slot: Slot, answer: Answer) => {
    const shown = shownPlaces.get(scopeOf(slot));
    return !shown || !answer.place || shown.length !== answer.place.length || reaches(answer.place, shown);
  };
  const noteShown = (slot: Slot, answer: Answer) => {
    if (answer.place) shownPlaces.set(scopeOf(slot), answer.place);
  };
  const messages = (answer: Answer): Messages | null => {
    const value = answer.value as Messages | null;
    return Array.isArray(value?.rows) ? value : null;
  };
  const project = (answer: Answer, count: number): Answer => {
    const page = messages(answer);
    if (!page || page.rows.length <= count) return answer;
    return { ...answer, value: { rows: page.rows.slice(0, count), done: false } };
  };
  function recalled(slot: Slot): Answer | undefined {
    const q = slot.question;
    const page = q.ask === "messages" ? history.get(q.conversationId) : undefined;
    if (page && q.ask === "messages") return project(page, q.count);
    if (q.ask === "window") return windows.get(q.conversationId)?.get(slot.key);
    return remembered.get(slot.key);
  }
  const correctRows = (earlier: MessageRow[], later: MessageRow[], coversRow: (row: MessageRow) => boolean): MessageRow[] => {
    const byId = new Map(later.map((row) => [row._id, row]));
    let changed = false;
    const rows = earlier.flatMap((row) => {
      const current = byId.get(row._id) ?? (coversRow(row) ? null : row);
      if (current !== row) changed = true;
      return current ? [current] : [];
    });
    return changed ? rows : earlier;
  };

  const windowCoverage = (q: Window, rows: MessageRow[]) => {
    const before = q.around ?? q.before;
    const after = q.around ?? q.after;
    const older = before === undefined ? [] : rows.filter((row) => q.around === undefined ? row.dateCreated < before : row.dateCreated <= before);
    const newer = after === undefined ? [] : rows.filter((row) => row.dateCreated > after);
    const lower = older.length < 40 ? -Infinity : older[0]!.dateCreated;
    const upper = newer.length < 40 ? Infinity : newer.at(-1)!.dateCreated;
    return ({ dateCreated, conversationId }: MessageRow) => {
      if (conversationId && conversationId !== q.conversationId) return false;
      return (before !== undefined && dateCreated > lower && (q.around === undefined ? dateCreated < before : dateCreated <= before)) ||
        (after !== undefined && dateCreated > after && dateCreated < upper);
    };
  };

  const correctWindows = (slot: Slot, id: string, rows: MessageRow[], coversRow: (row: MessageRow) => boolean, fromCopy: boolean) => {
    for (const [key, prior] of windows.get(id) ?? []) {
      if (key === slot.key) continue;
      const before = prior.value as MessageRow[];
      const after = correctRows(before, rows, coversRow);
      if (after === before) continue;
      const answer = { ...prior, value: after };
      windows.get(id)!.set(key, answer);
      const other = slots.get(key);
      if (other && (!fromCopy || other.from === "copy")) show(other, answer, null, fromCopy);
    }
  };

  const showPages = (slot: Slot, id: string, current: Answer, fromCopy: boolean) => {
    for (const other of slots.values()) {
      const q = other.question;
      if (other === slot || q.ask !== "messages" || q.conversationId !== id) continue;
      if (!fromCopy || other.from === "copy") show(other, project(current, q.count), null, fromCopy);
    }
  };

  function remember(slot: Slot, answer: Answer, fromCopy = false): void {
    const q = slot.question;
    if (q.ask === "window" && Array.isArray(answer.value)) {
      const rows = answer.value as MessageRow[];
      const coversRow = windowCoverage(q, rows);
      const related = windows.get(q.conversationId) ?? new Map<string, Answer>();
      related.set(slot.key, answer);
      windows.set(q.conversationId, related);
      correctWindows(slot, q.conversationId, rows, coversRow, fromCopy);
      const known = history.get(q.conversationId);
      const page = known && messages(known);
      if (known && page) {
        const corrected = correctRows(page.rows, rows, coversRow);
        if (corrected !== page.rows) {
          const current = { ...known, value: { ...page, rows: corrected } };
          history.set(q.conversationId, current);
          showPages(slot, q.conversationId, current, fromCopy);
        }
      }
      return;
    }
    const page = q.ask === "messages" ? messages(answer) : null;
    if (q.ask !== "messages" || !page) {
      if (!noCopy) remembered.set(slot.key, answer);
      return;
    }
    const prior = history.get(q.conversationId);
    const old = prior && messages(prior);
    const edge = page.rows.at(-1);
    const ids = new Set(page.rows.map((row) => row._id));
    const suffix = !page.done && old && edge ? old.rows.filter((row) => !ids.has(row._id) &&
      (row.dateCreated < edge.dateCreated || (row.dateCreated === edge.dateCreated &&
        (row._creationTime ?? 0) < (edge._creationTime ?? 0)))) : [];
    const current = suffix.length ? { ...answer, value: { rows: [...page.rows, ...suffix], done: old!.done } } : answer;
    history.set(q.conversationId, current);
    // Refresh the overlap in all views in the same turn, even if their watches haven't called back yet.
    showPages(slot, q.conversationId, current, fromCopy);
    correctWindows(slot, q.conversationId, page.rows,
      (row) => page.done || (edge !== undefined && row.dateCreated > edge.dateCreated), fromCopy);
  }

  const clearAnswers = () => {
    generation++;
    remembered.clear();
    rememberedSearches.clear();
    searches.clear();
    history.clear();
    windows.clear();
    differences.clear();
    for (const slot of slots.values()) {
      stopShadow(slot);
      slot.stopProbe?.();
      slot.stopProbe = null;
      slot.copyAnswer = null;
      slot.copyFailed = false;
      const refused = slot.refused ?? slot.error;
      letGo(slot);
      slot.from = null;
      show(slot, { value: null, complete: false }, refused);
    }
    if (erased) superseded = true;
  };

  const covers = (slot: Slot, answer: Answer) => {
    const place = answer.place === undefined ? neededFor(slot.question) : link?.told?.() ?? null;
    return place === null || (answer.place === undefined ? hasTaken(place) : answer.place !== null && reaches(answer.place, place));
  };
  const waitForCopy = (slot: Slot) => {
    const pending = slot.from === "copy" && connection.connected() &&
      (!slot.copyAnswer || !slot.copyAnswer.complete || !covers(slot, slot.copyAnswer) || !atLeastShown(slot, slot.copyAnswer));
    if (!pending) {
      slot.stopPatience?.();
      slot.stopPatience = null;
    } else {
      slot.stopPatience ??= after(COPY_PATIENCE_MS, () => {
        slot.stopPatience = null;
        slot.copyFailed = true;
        refresh();
      });
    }
  };

  const followCopy = (slot: Slot) => {
    if (slot.stopProbe) return;
    const attached = link;
    const epoch = generation;
    slot.stopProbe = link!.follow(slot.question, (answer) => {
      if (epoch !== generation || attached !== link || slots.get(slot.key) !== slot) return;
      const previous = slot.copyAnswer;
      if (answer.place && previous?.place && !reaches(answer.place, previous.place)) return;
      slot.copyAnswer = answer;
      const corrected = compare(slot);
      if (comparison?.isFallenBack()) return;
      if (answer.complete && covers(slot, answer) && atLeastShown(slot, answer) && slot.copyFailed && !isBehind() && !settling) {
        slot.copyFailed = false;
        refresh();
        return;
      }
      waitForCopy(slot);
      if (corrected || slot.from !== "copy" || !answer.complete || superseded || !atLeastShown(slot, answer)) return;
      noteShown(slot, answer);
      if (slot.question.ask === "messages" || slot.question.ask === "window") remember(slot, answer, true);
      if (slot.answer?.value !== answer.value || !slot.showsCopy) show(slot, answer, null, true);
    });
  };

  /** Each question keeps its server watch until that question can answer from the copy. */
  const aim = (slot: Slot) => {
    const from = source === "convex" || (slot.copyFailed && !settling) ? "convex" : !link ? null : settling ? "settling" : "copy";
    if (slot.from !== from && !(from === "settling" && slot.from === "convex")) {
      letGo(slot);
      slot.from = from;
      if (from === "convex") followServer(slot);
      if (from === "copy" && slot.copyAnswer?.complete && !superseded && atLeastShown(slot, slot.copyAnswer) && !compare(slot)) {
        noteShown(slot, slot.copyAnswer);
        if (slot.question.ask === "messages" || slot.question.ask === "window") remember(slot, slot.copyAnswer, true);
        show(slot, slot.copyAnswer, null, true);
      }
    }
    if (from === "convex") {
      surface(slot);
      standIn(slot);
    }
    if ((from === "copy" || slot.copyFailed || settling) && isFilled() && canAnswer(slot)) followCopy(slot);
    watchShadow(slot);
    waitForCopy(slot);
  };

  const comparisonKey = (slot: Slot) => {
    const q = slot.question;
    switch (q.ask) {
      case "conversations":
      case "emailThreads": return q.ask;
      case "conversation": return `conversation:${q.conversationId}`;
      case "messages": return `messages:${q.conversationId}:${q.count}`;
      case "window": return q.around !== undefined ? `window:${q.conversationId}:${q.around}` : slot.key;
    }
  };
  const stopShadow = (slot: Slot) => {
    slot.stopShadow?.();
    slot.stopShadow = null;
    slot.shadow = null;
    comparison?.clearKey(comparisonKey(slot));
  };
  const compare = (slot: Slot) => {
    if (!comparison) return false;
    const scope = scopeOf(slot);
    const held = differences.get(scope);
    if (!slot.shadow?.complete || slot.shadow.loading || !slot.copyAnswer?.complete) return !!held?.size;
    const q = slot.question;
    const copyValue = slot.copyAnswer.value;
    const liveValue = q.ask === "messages" ? project(slot.shadow, q.count).value : slot.shadow.value;
    const rows = (q.ask === "messages" ? messages(slot.copyAnswer)?.rows : copyValue) as
      readonly { _id: string; platform?: SideBySidePlatform }[] | null;
    const conversationIds = "conversationId" in q ? [q.conversationId]
      : () => Array.isArray(rows) ? rows.map((row) => row._id) : [];
    const platforms = q.ask === "messages" && rows?.length
      ? [...new Set(rows.map((row) => row.platform ?? "imessage"))] : undefined;
    const ready = connection.connected() && isFilled() && !isBehind();
    const result = comparison.compare({
      key: comparisonKey(slot),
      conversationIds,
      platforms,
      copyValue,
      liveValue,
      ready,
    });
    if (!ready) return !!held?.size;
    const key = comparisonKey(slot);
    if (!result.differed) {
      held?.delete(key);
      if (!held?.size) differences.delete(scope);
      return false;
    }
    const keys = held ?? new Set<string>();
    keys.add(key);
    differences.set(scope, keys);
    if (slot.from !== "copy") return false;
    const place = link?.told?.();
    const correction = { ...slot.shadow, value: liveValue, place };
    if (!atLeastShown(slot, correction)) return false;
    noteShown(slot, correction);
    remember(slot, correction);
    show(slot, correction);
    return true;
  };
  const watchShadow = (slot: Slot) => {
    if (!comparison) return;
    if (comparison.isFallenBack()) {
      if (slot.stopShadow) stopShadow(slot);
      return;
    }
    // Keep an existing witness through ordinary recovery. Its disagreement must remain visible to the counter.
    if (!slot.stopShadow && slot.from === "copy") {
      const question = slot.question.ask === "emailThreads" ? { ask: "emailThreads" } as const : slot.question;
      const epoch = generation;
      const active = () => epoch === generation && slots.get(slot.key) === slot && !disposed;
      slot.stopShadow = server.follow(question, (answer) => {
        if (!active()) return;
        slot.shadow = answer;
        compare(slot);
      }, () => {
        if (!active()) return;
        slot.shadow = null;
        comparison?.clearKey(comparisonKey(slot));
      });
    }
    compare(slot);
  };

  const aimAll = () => { for (const slot of [...slots.values()]) aim(slot); };

  /** Resolves once every slot follows the copy, or once another change of source has overruled this one. */
  const takeOver = async (next: CopyLink, mine: number): Promise<void> => {
    const settled = await soon(next.settled().then(() => true));
    if (disposed || mine !== takeover) return;
    settling = false;
    if (!settled || isBehind()) return giveUpOnCopy();
    superseded = false;
    remembered.clear();
    rememberedSearches.clear();
    for (const slot of slots.values()) {
      // An earlier callback is only usable if it covers the log cut we just settled.
      if (!slot.copyAnswer?.complete || !covers(slot, slot.copyAnswer) || !atLeastShown(slot, slot.copyAnswer)) slot.copyFailed = true;
    }
    aimAll();
    emit(stateListeners);
  };

  function refresh(): void {
    if (disposed) return;
    stuck.check();
    cutOff.check();
    if (!connection.connected()) comparison?.setReady(false);
    if (isBehind() && connection.connected() && serverSpoke) comparison?.behind(() => connection.connected() && isBehind());
    else if (!isBehind()) comparison?.caughtUp();
    const next = choose();
    if (next !== source || (next === "copy" && superseded && !settling && !isBehind())) {
      const mine = ++takeover;
      // Keep the live answers while the copy catches up. Each question changes over only when its own answer is ready.
      settling = next === "copy" && superseded;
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
    stopShadow(slot);
    slot.stopProbe?.();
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
    const epoch = generation;
    const { allWords: _allWords, ...copyQuestion } = question;
    const answer = await soon(asked.ask(copyQuestion));
    return answer?.complete && asked === link && epoch === generation ? answer : null;
  }

  return {
    attach(next) {
      if (disposed) return next?.dispose?.();
      stopStatus?.();
      stopErase?.();
      if (next !== link && link) { clearAnswers(); link.dispose?.(); }
      erased = false;
      link = next;
      noCopy = next === null;
      if (noCopy) remembered.clear();
      filled = next?.status().filled ?? false;
      stopErase = next?.onErase?.(() => {
        erased = true;
        clearAnswers();
        refresh();
      }) ?? null;
      stopStatus = next ? next.onStatus(() => {
        const wasFilled = filled;
        const status = next.status();
        filled = status.filled;
        // Erasure is announced just before the worker reports an incomplete copy.
        if (erased && !filled) erased = false;
        if (!next.onErase && wasFilled && !filled) clearAnswers();
        if (filled && !wasFilled) silent = false;
        refresh();
      }) : null;
      refresh();
    },
    isCopyReady: () => source === "copy" && isFilled(),
    isCopyCurrent: () => source === "copy" && !settling && !isBehind(),
    hasCopy: () => !noCopy,
    isConnected: connection.connected,
    isCopyLoading: () => !noCopy && !silent && !link?.status().loaded,
    isCopyBehind(connected) {
      if (noCopy) return false;
      if (!connected()) return true;
      if ([...slots.values()].some((slot) => slot.copyFailed && !slot.live)) return true;
      if (silent) return [...slots.values()].some((slot) => slot.answer?.complete && !slot.live);
      // The server answers for a copy that is stuck, and what is on screen is its own once it has.
      if (stuck.lasted && connected()) return [...slots.values()].some((slot) => !slot.live);
      if (isFilled()) return isBehind() || !connected() || settling;
      return !link?.status().loaded && !connected();
    },
    isOld(key) {
      const isOld = (slot: Slot) => slot.answer?.value != null && (cutOff.lasted || slot.copyFailed) &&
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
          said: null, held: null, stop: null, stopStandIn: null, stopPatience: null, copyFailed: false, copyAnswer: null, stopProbe: null, generation: 0, shadow: null, stopShadow: null };
        slots.set(key, slot);
        const before = recalled(slot);
        if (before) slot.answer = before;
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
      const epoch = generation;
      const { count: _count, ...scope } = question;
      const key = JSON.stringify(scope);
      const cached = () => {
        const answer = rememberedSearches.get(key)?.answer;
        if (!answer) return noSearch;
        const value = answer.value as { rows: unknown[] };
        return { ...answer, value: { ...value, rows: value.rows.slice(0, question.count) } };
      };
      if (source === "copy" && !superseded) {
        await taken;
        if (source === "copy" && !superseded) {
          const answer = await inTurn(() => askCopy(question));
          const previous = rememberedSearches.get(key);
          const position = answer?.place;
          if (answer && generation === epoch && source === "copy" && !superseded &&
              (!previous || (position && previous.place && reaches(position, previous.place) && !reaches(previous.place, position)))) {
            rememberedSearches.delete(key);
            return answer;
          }
        }
      }
      if (cancelled?.() || epoch !== generation) return noSearch;
      if (!connection.connected()) return cached();
      if (question.query.trim().length < 2) return noSearch;
      onAskServer?.();
      const request = {};
      searches.set(key, request);
      // An active Convex query can legitimately take longer than the local disk deadline.
      const asked = await server.search({ ...question, count: Math.max(50, question.count) }).catch(() => null);
      if (epoch !== generation) return noSearch;
      if (searches.get(key) !== request) return cached();
      searches.delete(key);
      if (!asked?.value) return cached();
      if (!noCopy && (!isFilled() || isBehind() || silent)) superseded = true;
      if (rememberedSearches.size >= 64) rememberedSearches.delete(rememberedSearches.keys().next().value!);
      rememberedSearches.set(key, { answer: asked, place: link?.told?.() ?? null });
      return cached();
    },
    async settled(conversationId) {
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
        if (![...slots.values()].some((slot) => slot.from === "convex" && slot.answer?.complete && !slot.live &&
          (conversationId === undefined || slot.question.ask === "conversations" || slot.question.ask === "emailThreads" ||
            (slot.question.ask === "conversation" && slot.question.conversationId === conversationId)))) return;
        await new Promise<void>((resolve) => {
          const changed = () => { stateListeners.delete(changed); resolve(); };
          stateListeners.add(changed);
        });
      }
    },
    compareWith(check, cleanup) {
      if (disposed) { cleanup?.(); return; }
      comparison = check;
      check.countWhile(() => (link?.levelFor?.() ?? 250) >= 250);
      const stop = check.subscribe(refresh);
      stopComparison = () => { stop(); check.setReady(false); check.flush(); cleanup?.(); };
      refresh();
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
      for (const slot of slots.values()) { stopShadow(slot); slot.stopProbe?.(); letGo(slot); }
      stopComparison?.();
      link?.dispose?.();
      slots.clear();
      emit(stateListeners);
      stateListeners.clear();
    },
  };
}

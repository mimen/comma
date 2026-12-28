/**
 * The copy's live reads of the server's log, kept on the side that feeds the screens. The Mac's page and the iPhone both use
 * it. A change reaches the screens first and the copy a moment later, and this side knows through these reads what the copy
 * still has to take in.
 */
import { makeFunctionReference, type FunctionReference } from "convex/server";
import { VIEWS_VERSION } from "../../../shared/views-version";
import { reaches, toldTo, type Place } from "./place";

export interface LogClient {
  watchQuery(reference: FunctionReference<"query">, args: Record<string, unknown>): { localQueryResult(): unknown; onUpdate(callback: () => void): () => void };
}

export interface LogReads {
  /**
   * Starts a live read for the copy and returns what ends it. The copy ends one only to ask from further on, and until the
   * next has its first answer, the ended one still tells this side what the server has.
   */
  watch(name: string, args: Record<string, unknown>, onValue: (value: unknown) => void, onError: (error: unknown) => void): () => void;
  /** The connection came or went. After a reconnect Convex only reports what changed; the copy has to hear that nothing did. */
  setConnected(connected: boolean): void;
  /** How far the copy says it is. */
  setTaken(place: Place | null): void;
  /** The copy has erased itself or can't run, so no next read will take the place of an ended one. */
  letGo(): void;
  /** Ends every read. */
  dispose(): void;
  /** The newest place in its log that the server has told this side, or null before the first. Screens may show it already. */
  told(): Place | null;
  /**
   * Whether the copy's answers are as new as that. It still says in between that it has caught up. A place of a log with
   * another number of shards can't be waited for.
   */
  hasTaken(place: Place): boolean;
  /**
   * Whether what the copy has yet to take in may show in this conversation. Reading, pinning or settling another one never
   * does, and every conversation that is opened is also read. Of anything else this side can't tell.
   */
  concerns(conversationId: string): boolean;
  /**
   * Whether the copy is still taking in what the server told last, and needs no connection for it: it has been told all of
   * it, less than two seconds ago. A disk can refuse, and nobody waits longer than that.
   */
  isArriving(): boolean;
  /** Runs `run` once nobody has to wait any more for what the copy was told before the connection went. */
  onArrived(run: () => void): void;
  /** Once the server answers, whether it certifies the bundled view version. */
  compatible(): boolean;
  levelFor(): number;
}

const ARRIVES_MS = 2_000;

interface LiveRead { stop: () => void; tell: () => void; peek: () => Told | undefined }

interface Told { version?: number; views?: string; place: Place; within?: { shard: number }; more: boolean; refill: boolean; rows: readonly { table: string; row: { conversationId?: string } | null }[] }

function further(a: Place, b: Place): Place {
  return a.length === b.length ? a.map((seq, shard) => Math.max(seq, b[shard]!)) : b;
}

/** The conversations an answer is about, if it holds nothing but their triage. Each row of that table is about one, and no other shows it. */
function triaged({ rows, more, refill }: Told): ReadonlySet<string> | null {
  const about = new Set<string>();
  for (const { table, row } of rows) {
    if (table !== "comma_conversation_state" || !row?.conversationId) return null;
    about.add(row.conversationId);
  }
  return more || refill ? null : about;
}

export function createLogReads(client: LogClient): LogReads {
  const arrivals = new Set<() => void>();
  const watches = new Set<LiveRead>();
  const leaving = new Set<LiveRead>();
  let connected = false;
  /** Where the newest answer of the log had got to, whether it was all of it, and when it came. It tells of every change since `after`. */
  let told: { version: number | undefined; place: Place; after: Place | undefined; isWhole: boolean; triaged: ReadonlySet<string> | null; at: number } | null = null;
  let compatible = true;
  let taken: Place | null = null;

  const letGo = () => {
    for (const read of leaving) read.stop();
    leaving.clear();
  };
  const hasTaken = (place: Place) => taken === null || taken.length !== place.length || reaches(taken, place);
  let levelSince: number | null = Date.now();
  const noteLevel = () => { levelSince = told === null || hasTaken(told.place) ? levelSince ?? Date.now() : null; };
  const isArriving = () => told !== null && told.isWhole && !hasTaken(told.place) && Date.now() - told.at < ARRIVES_MS;
  const concerns = (conversationId: string) => {
    if (!told || hasTaken(told.place)) return false;
    const { after, triaged: about } = told;
    // The copy may lack more than this answer tells of, if it is not yet where the answer was asked from.
    return !about || !taken || !after || !reaches(taken, after) || about.has(conversationId);
  };
  /** Whoever waits for that hears of its end, also when nothing else happens any more. */
  const tellWhenArrived = () => {
    if (isArriving()) setTimeout(tellWhenArrived, told!.at + ARRIVES_MS - Date.now() + 1);
    else for (const run of arrivals) run();
  };

  return {
    watch(name, args, onValue, onError) {
      const watch = client.watchQuery(makeFunctionReference<"query">(name), args);
      const peek = () => watch.localQueryResult() as Told | undefined;
      const read: LiveRead = { peek, stop: () => undefined, tell: () => {
        const isLeaving = leaving.has(read);
        if (!isLeaving && !watches.has(read)) return;
        try {
          const value = peek();
          if (value === undefined) return;
          const place = toldTo(value);
          const nextCompatible = value.views === VIEWS_VERSION;
          const prior = told;
          const newLog = prior?.version !== value.version || value.refill;
          const changed = !prior || newLog || !reaches(prior.place, place) || compatible !== nextCompatible;
          compatible = nextCompatible;
          if (changed) {
            // Two cut answers can each report a newer position in a different shard.
            const complete = !prior || newLog || reaches(place, prior.place);
            const newest = !prior || newLog ? place : further(prior.place, place);
            told = {
              version: value.version, place: newest, after: args.after as Place | undefined,
              isWhole: complete && !value.more && !value.refill, triaged: complete ? triaged(value) : null, at: Date.now(),
            };
          }
          noteLevel();
          if (changed) for (const run of arrivals) run();
          if (isLeaving) return;
          letGo();
          onValue(value);
        } catch (error) {
          if (!isLeaving) return onError(error);
          read.stop();
          leaving.delete(read);
        }
      } };
      watches.add(read);
      read.stop = watch.onUpdate(read.tell);
      read.tell();
      return () => {
        if (!watches.delete(read)) return;
        leaving.add(read);
        read.tell();
        // Without a connection it hears nothing, and with the next one the copy's own read is answered anew.
        if (!connected) letGo();
      };
    },
    setConnected(next) {
      connected = next;
      if (connected) {
        for (const { tell } of [...watches]) tell();
        return;
      }
      letGo();
      if (isArriving()) tellWhenArrived();
    },
    setTaken(place) {
      taken = place;
      noteLevel();
    },
    letGo,
    dispose() {
      letGo();
      for (const read of watches) read.stop();
      watches.clear();
    },
    compatible: () => compatible,
    levelFor: () => levelSince === null ? 0 : Date.now() - levelSince,
    told() {
      // Convex installs the whole transition before notifying the watches. The server's message
      // callback can run before the log's callback, but the log's position is already available.
      let newest = told?.place ?? null;
      for (const read of watches) {
        try {
          const value = read.peek();
          if (!value || (told?.version !== undefined && value.version !== undefined && value.version < told.version)) continue;
          const place = toldTo(value);
          newest = newest ? further(newest, place) : place;
        } catch {
          // The watch's ordinary callback handles refusal.
        }
      }
      return newest;
    },
    hasTaken,
    concerns,
    isArriving,
    onArrived: (run) => { arrivals.add(run); },
  };
}

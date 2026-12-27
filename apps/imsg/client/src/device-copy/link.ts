/** The page's end of the device copy: starts the worker, lends it the app's Convex connection, and holds its answers. */
import type { ConvexReactClient } from "convex/react";
import { makeFunctionReference } from "convex/server";

import { clearPlaintextSnapshots, forgetChatSnapshot, keepChatSnapshot } from "@/lib/chat-snapshot";
import { clearCopyThumbnails, dropCopyThumbnails } from "@/lib/copy-start";
import { messageCopyKey } from "@/lib/desktop-shell";
import { isCaughtUp } from "@/lib/live-socket";
import { signIn } from "@/lib/sign-in";
import { forgetTodaySnapshot, keepTodaySnapshot } from "@/lib/today-snapshot";

import { reaches, toldTo, type Place } from "./place";
import type { Act, Answer, CopyStatus, Question } from "./port";
import { joined, type FromWorker, type ToWorker } from "./wire";

export interface CopyLink {
  ask(question: Question): Promise<Answer>;
  act(act: Act): Promise<unknown>;
  follow(question: Question, onAnswer: (answer: Answer) => void): () => void;
  status(): CopyStatus;
  /**
   * The newest place in its log that the server has told this page, or null before the first. Screens may show it already.
   * Of a link that can't say this or the next, nobody waits for anything.
   */
  told?(): Place | null;
  /**
   * Whether the copy's answers are as new as that. It hears of a change a moment after the screens have shown it, and still
   * says in between that it has caught up. A place of a log with another number of shards can't be waited for.
   */
  hasTaken?(place: Place): boolean;
  /**
   * Whether what the copy has yet to take in may show in this conversation. Reading, pinning or settling another one never
   * does, and every conversation that is opened is also read. Of anything else the page can't tell.
   */
  concerns?(conversationId: string): boolean;
  /**
   * Whether the copy is still taking in what the server told last, and needs no connection for it: it has been told all of
   * it, less than two seconds ago. A disk can refuse, and nobody waits longer than that.
   */
  isArriving?(): boolean;
  /** For how many milliseconds the copy has had everything the server told this page. Zero while it lacks something. */
  levelFor?(): number;
  /** Runs `run` on every change of the status, whenever the copy has taken something in, and when the connection comes or goes. */
  onStatus(run: () => void): () => void;
  /** A copy says this, and a copy is no link: what it keeps to itself can have the name of something above. */
  place?: never;
}

const ARRIVES_MS = 2_000;

interface LiveRead { stop: () => void; tell: () => void }

interface Told { place: Place; within?: { shard: number }; more: boolean; refill: boolean; rows: readonly { table: string; row: { conversationId?: string } | null }[] }

/** The conversations an answer is about, if it holds nothing but their triage. Each row of that table is about one, and no other shows it. */
function triaged({ rows, more, refill }: Told): ReadonlySet<string> | null {
  const about = new Set<string>();
  for (const { table, row } of rows) {
    if (table !== "comma_conversation_state" || !row?.conversationId) return null;
    about.add(row.conversationId);
  }
  return more || refill ? null : about;
}

/** A page of the first fill is about a megabyte to parse, so typing gets a turn between them. */
const FILL_PAUSE_MS = 40;

/** What the copy is told of a failed read. It erases itself when refused often enough, and a missing sign-in is no refusal. */
const reasonOf = (error: unknown) => signIn.state() !== "answered" ? "Not signed in yet" : error instanceof Error ? error.message : String(error);

const IDLE: CopyStatus = { loaded: false, filled: false, caughtUp: false };

/** Null where the copy can't run: iOS, the fixture, and any browser, which has nowhere safe to keep a key. */
export async function startCopy(client: ConvexReactClient, WorkerClass = typeof Worker === "undefined" ? undefined : Worker): Promise<CopyLink | null> {
  const url = typeof document === "undefined" ? null : document.querySelector<HTMLMetaElement>('meta[name="comma-copy-worker"]')?.content;
  if (!url || !WorkerClass) return null;
  clearPlaintextSnapshots();
  const key = await messageCopyKey();
  if (typeof key === "string") return null;
  // Asked once; without it a browser short of space may drop the copy, which would then fill again.
  void navigator.storage?.persist?.().catch(() => false);
  const worker = new WorkerClass(url);
  const send = (message: ToWorker) => worker.postMessage(message);
  send({ type: "key", key });
  let next = 0;
  let status = IDLE;
  const listeners = new Set<() => void>();
  const waiting = new Map<number, { resolve: (value: never) => void; reject: (error: Error) => void }>();
  const follows = new Map<number, { onAnswer: (answer: Answer) => void; rows: Map<string, unknown> }>();
  const watches = new Map<number, LiveRead>();
  /** Ones the copy no longer needs. Until the next has its first answer, they still tell this page what the server has. */
  const leaving = new Set<LiveRead>();
  const letGo = () => {
    for (const read of leaving) read.stop();
    leaving.clear();
  };
  /** `after` is the place it was asked from: it tells of every change since then. */
  let told: { place: Place; after: Place | undefined; isWhole: boolean; triaged: ReadonlySet<string> | null; at: number } | null = null;
  let taken: Place | null = null;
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
    else for (const listener of listeners) listener();
  };

  worker.onmessage = ({ data: message }: MessageEvent<FromWorker>) => {
    switch (message.type) {
      case "query":
      case "mutate": {
        const { id, name, args } = message;
        const done = message.type === "query" ? client.query(makeFunctionReference<"query">(name), args) : client.mutation(makeFunctionReference<"mutation">(name), args);
        const reply = (value: unknown) => send({ type: "value", id, value });
        done.then((value: unknown) => name === "comma/copy:fill" ? void setTimeout(reply, FILL_PAUSE_MS, value) : reply(value), (error: unknown) => send({ type: "error", id, message: reasonOf(error) }));
        return;
      }
      case "watch_log": {
        const { id } = message;
        const watch = client.watchQuery(makeFunctionReference<"query">(message.name), message.args);
        const read: LiveRead = { stop: () => undefined, tell: () => {
          const isLeaving = leaving.has(read);
          try {
            const value = watch.localQueryResult() as Told | undefined;
            if (value === undefined) return;
            const place = toldTo(value);
            if (!told || !reaches(told.place, place)) {
              told = { place, after: message.args.after as Place | undefined, isWhole: !value.more && !value.refill, triaged: triaged(value), at: Date.now() };
            }
            noteLevel();
            if (isLeaving) return;
            letGo();
            send({ type: "value", id, value });
          } catch (error) {
            if (!isLeaving) return send({ type: "error", id, message: reasonOf(error) });
            read.stop();
            leaving.delete(read);
          }
        } };
        read.stop = watch.onUpdate(read.tell);
        watches.set(id, read);
        return read.tell();
      }
      case "unwatch": {
        const read = watches.get(message.id);
        if (!read) return;
        watches.delete(message.id);
        leaving.add(read);
        read.tell();
        // Without a connection it hears nothing, and with the next one the copy's own read is answered anew.
        if (!connected) letGo();
        return;
      }
      case "status": {
        if (message.status.filled && !status.filled) {
          keepChatSnapshot();
          keepTodaySnapshot();
        }
        const { loaded, filled, caughtUp } = message.status;
        // The same object while it says the same, so a screen that shows it isn't drawn for every place.
        if (loaded !== status.loaded || filled !== status.filled || caughtUp !== status.caughtUp) status = message.status;
        taken = message.place;
        noteLevel();
        for (const listener of listeners) listener();
        return;
      }
      case "answer":
        if (follows.has(message.id)) return follows.get(message.id)!.onAnswer(message.answer);
        waiting.get(message.id)?.resolve(message.answer as never);
        waiting.delete(message.id);
        return;
      case "rows": {
        const follow = follows.get(message.id);
        if (!follow) return;
        for (const row of message.changed) follow.rows.set(row._id, row);
        if (follow.rows.size > message.ids.length) {
          const kept = new Set(message.ids);
          for (const id of [...follow.rows.keys()]) if (!kept.has(id)) follow.rows.delete(id);
        }
        return follow.onAnswer({ value: joined(message.ids.map((id) => follow.rows.get(id)), message.rest), complete: message.complete });
      }
      case "failed":
        waiting.get(message.id)?.reject(new Error(message.message));
        waiting.delete(message.id);
        return;
      case "erased":
        letGo();
        void clearCopyThumbnails();
        void forgetChatSnapshot();
        void forgetTodaySnapshot();
        return;
      case "photos_gone":
        void dropCopyThumbnails(message.guids);
        return;
      case "unavailable":
        console.warn(`[comma] no device copy: ${message.message}`);
        if (message.neverOpens) void import("./side-by-side").then(({ sharedSideBySide }) => sharedSideBySide().count("neverOpens"));
        letGo();
        status = IDLE;
        for (const listener of listeners) listener();
    }
  };

  let connected = false;
  const connection = () => {
    const now = isCaughtUp(client.connectionState());
    if (now === connected) return;
    connected = now;
    send({ type: "connected", connected });
    // After a reconnect Convex only reports what changed; the copy has to hear that nothing did.
    if (connected) for (const { tell } of watches.values()) tell();
    else letGo();
    for (const listener of listeners) listener();
    if (!connected && isArriving()) tellWhenArrived();
  };
  client.subscribeToConnectionState(connection);
  connection();

  const request = <T>(message: (id: number) => ToWorker) => new Promise<T>((resolve, reject) => {
    const id = next++;
    waiting.set(id, { resolve, reject });
    send(message(id));
  });
  return {
    ask: (question) => request<Answer>((id) => ({ type: "ask", id, question })),
    act: async (act) => (await request<Answer>((id) => ({ type: "act", id, act }))).value,
    follow: (question, onAnswer) => {
      const id = next++;
      follows.set(id, { onAnswer, rows: new Map() });
      send({ type: "follow", id, question });
      return () => {
        follows.delete(id);
        send({ type: "unfollow", id });
      };
    },
    status: () => status,
    told: () => told?.place ?? null,
    hasTaken,
    concerns,
    isArriving,
    levelFor: () => levelSince === null ? 0 : Date.now() - levelSince,
    onStatus: (run) => {
      listeners.add(run);
      return () => { listeners.delete(run); };
    },
  };
}

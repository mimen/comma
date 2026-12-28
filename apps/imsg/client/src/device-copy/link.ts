/** The page's end of the device copy: starts the worker, lends it the app's Convex connection, and holds its answers. */
import type { ConvexReactClient } from "convex/react";
import { makeFunctionReference } from "convex/server";

import { clearCopyThumbnails, dropCopyThumbnails } from "@/lib/copy-start";
import { messageCopyKey } from "@/lib/desktop-shell";
import { isCaughtUp } from "@/lib/live-socket";
import { signIn } from "@/lib/sign-in";
import { forgetTodaySnapshot, keepTodaySnapshot } from "@/lib/today-snapshot";

import { createLogReads, type LogReads } from "./log-reads";
import type { Act, Answer, CopyStatus, Question } from "./port";
import { joined, type FromWorker, type ToWorker } from "./wire";

/** What the screens ask the copy through. `told` and `hasTaken` say what it still has to take in; of a link that can't say them, nobody waits for anything. */
export interface CopyLink extends Partial<Pick<LogReads, "told" | "hasTaken" | "concerns" | "isArriving" | "compatible" | "levelFor">> {
  ask(question: Question): Promise<Answer>;
  act(act: Act): Promise<unknown>;
  follow(question: Question, onAnswer: (answer: Answer) => void): () => void;
  status(): CopyStatus;
  /** Runs `run` on every change of the status, whenever the copy has taken something in, and when the connection comes or goes. */
  onStatus(run: () => void): () => void;
  settled(): Promise<void>;
  onErase?(run: () => void): () => void;
  dispose?(): void;
  /** A copy says this, and a copy is no link: what it keeps to itself can have the name of something above. */
  place?: never;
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
  const erased = new Set<() => void>();
  const waiting = new Map<number, { resolve: (value: never) => void; reject: (error: Error) => void }>();
  /** The runtime passes over a silent worker. Drop the request here too, even if that worker never replies. */
  const REPLY_MS = 3_000;
  const follows = new Map<number, { onAnswer: (answer: Answer) => void; rows: Map<string, unknown> }>();
  const watches = new Map<number, () => void>();
  const tellListeners = () => { for (const listener of listeners) listener(); };
  const reads = createLogReads(client);
  reads.onArrived(tellListeners);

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
        const failed = (error: unknown) => send({ type: "error", id, message: reasonOf(error) });
        watches.set(id, reads.watch(message.name, message.args, (value) => send({ type: "value", id, value }), failed));
        return;
      }
      case "unwatch":
        watches.get(message.id)?.();
        watches.delete(message.id);
        return;
      case "status": {
        if (message.status.filled && !status.filled) {
          keepTodaySnapshot();
        }
        const { loaded, filled, caughtUp } = message.status;
        // The same object while it says the same, so a screen that shows it isn't drawn for every place.
        if (loaded !== status.loaded || filled !== status.filled || caughtUp !== status.caughtUp) status = message.status;
        reads.setTaken(message.place);
        return tellListeners();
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
        return follow.onAnswer({ value: joined(message.ids.map((id) => follow.rows.get(id)), message.rest), complete: message.complete, place: message.place });
      }
      case "failed":
        waiting.get(message.id)?.reject(new Error(message.message));
        waiting.delete(message.id);
        return;
      case "erased":
        status = { ...status, filled: false, caughtUp: false };
        reads.letGo();
        for (const run of erased) run();
        tellListeners();
        void clearCopyThumbnails();
        void forgetTodaySnapshot();
        return;
      case "photos_gone":
        void dropCopyThumbnails(message.guids);
        return;
      case "unavailable":
        console.warn(`[comma] no device copy: ${message.message}`);
        reads.letGo();
        status = IDLE;
        if (message.neverOpens) void import("./side-by-side")
          .then(({ sharedSideBySide }) => sharedSideBySide().count("neverOpens")).catch(() => undefined);
        tellListeners();
    }
  };

  let connected = false;
  const connection = () => {
    const now = isCaughtUp(client.connectionState());
    if (now === connected) return;
    connected = now;
    send({ type: "connected", connected });
    reads.setConnected(connected);
    tellListeners();
  };
  const stopConnection = client.subscribeToConnectionState(connection);
  connection();

  const request = <T>(message: (id: number) => ToWorker, wait?: number) => new Promise<T>((resolve, reject) => {
    const id = next++;
    const timer = wait === undefined ? undefined : setTimeout(() => {
      waiting.delete(id);
      reject(new Error("Device copy did not answer"));
    }, wait);
    waiting.set(id, {
      resolve: (value) => { clearTimeout(timer); resolve(value); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
    send(message(id));
  });
  return {
    ask: (question) => request<Answer>((id) => ({ type: "ask", id, question }), REPLY_MS),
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
    settled: async () => { await request<Answer>((id) => ({ type: "settle", id }), REPLY_MS); },
    onErase(run) {
      erased.add(run);
      return () => { erased.delete(run); };
    },
    dispose() {
      stopConnection();
      reads.dispose();
      worker.terminate();
      for (const pending of waiting.values()) pending.reject(new Error("Device copy stopped"));
      waiting.clear();
    },
    status: () => status,
    compatible: reads.compatible,
    levelFor: reads.levelFor,
    told: reads.told,
    hasTaken: reads.hasTaken,
    concerns: reads.concerns,
    isArriving: reads.isArriving,
    onStatus: (run) => {
      listeners.add(run);
      return () => { listeners.delete(run); };
    },
  };
}

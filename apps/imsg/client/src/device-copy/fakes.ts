/** Stand-ins for tests: a device's copy and a server whose answers the test sets, and a clock it moves. */
import type { FollowedQuestion, SearchQuestion, ServerAnswers } from "./from-server";
import type { Place } from "./place";
import type { Answer, CopyStatus, Question } from "./port";
import { createCopyRuntime, type Connection, type CopyLink } from "./runtime";

const keyOf = (question: Question) => JSON.stringify(question);

export const WHOLE: CopyStatus = { loaded: true, filled: true, caughtUp: true };
/** Read from the disk, and not yet told what changed since. */
export const BEHIND: CopyStatus = { loaded: true, filled: true, caughtUp: false };
export const FILLING: CopyStatus = { loaded: true, filled: false, caughtUp: false };

export function fakeCopy(initial: CopyStatus = WHOLE) {
  let status = initial;
  let held: (() => void)[] | null = null;
  let stuck = false;
  let taken: Place | undefined;
  let told: Place | null = null;
  const notify = () => { for (const listener of [...statusListeners]) listener(); };
  const statusListeners = new Set<() => void>();
  const followers = new Map<string, Set<(answer: Answer) => void>>();
  const answers = new Map<string, Answer>();
  const asked: Question[] = [];
  const link: CopyLink = {
    ask: async (question) => {
      asked.push(question);
      if (stuck) return await new Promise<Answer>(() => {});
      return answers.get(keyOf(question)) ?? { value: null, complete: false };
    },
    act: async () => null,
    follow: (question, onAnswer) => {
      const key = keyOf(question);
      const mine = followers.get(key) ?? new Set();
      followers.set(key, mine.add(onAnswer));
      const known = answers.get(key);
      if (known) queueMicrotask(() => { if (mine.has(onAnswer) && !stuck) onAnswer(known); });
      return () => { mine.delete(onAnswer); };
    },
    status: () => status,
    told: () => told,
    hasTaken: (place) => !!taken && taken[0]! >= place[0]!,
    onStatus: (run) => {
      statusListeners.add(run);
      return () => { statusListeners.delete(run); };
    },
    settled: () => new Promise((resolve) => { if (held) held.push(resolve); else resolve(); }),
  };
  return {
    link,
    asked,
    following: () => [...followers].filter(([, listeners]) => listeners.size > 0).map(([key]) => JSON.parse(key) as Question),
    answer(question: Question, value: unknown, complete = true) {
      const answer = { value, complete, place: taken };
      answers.set(keyOf(question), answer);
      if (!stuck) for (const listener of [...followers.get(keyOf(question)) ?? []]) listener(answer);
    },
    /** It goes on saying it is ready, and answers nothing. */
    hang() { stuck = true; },
    recover() { stuck = false; },
    become(next: CopyStatus) { status = next; notify(); },
    tell(revision: number) { told = [revision]; notify(); },
    take(revision: number) { taken = [revision]; notify(); },
    /** From now on what the page heard takes a while to reach the answers, until the returned function is called. */
    lag() {
      held = [];
      return () => {
        const waiting = held ?? [];
        held = null;
        for (const resolve of waiting) resolve();
      };
    },
  };
}

export function fakeServer() {
  const followers = new Map<string, Set<{ onAnswer: (answer: Answer) => void; onError: (error: Error) => void }>>();
  const said = new Map<string, Answer>();
  let reachable = true;
  const everFollowed: FollowedQuestion[] = [];
  const searched: SearchQuestion[] = [];
  let found: unknown = { rows: [], total: 0, conversationIds: [] };
  const answers: ServerAnswers = {
    follow(question, onAnswer, onError) {
      const key = keyOf(question);
      const mine = followers.get(key) ?? new Set();
      const listener = { onAnswer, onError };
      followers.set(key, mine.add(listener));
      everFollowed.push(question);
      if (reachable && said.has(key)) onAnswer(said.get(key)!);
      return () => { mine.delete(listener); };
    },
    async search(question) {
      searched.push(question);
      if (!reachable) return await new Promise<Answer>(() => {});
      return { value: found, complete: false };
    },
  };
  return {
    answers,
    /** Every question ever put to it, answered or not. */
    everFollowed,
    searched,
    following: () => [...followers].filter(([, listeners]) => listeners.size > 0).map(([key]) => JSON.parse(key) as Question),
    say(question: FollowedQuestion, value: unknown, complete = true, place?: Place) {
      const answer = { value, complete, place };
      if (complete) said.set(keyOf(question), answer);
      for (const { onAnswer } of [...followers.get(keyOf(question)) ?? []]) onAnswer(answer);
    },
    /** The network goes: nothing asked from here on is answered, until it is back. */
    cutOff() { reachable = false; },
    back() { reachable = true; },
    refuse(question: FollowedQuestion, error: Error) {
      for (const { onError } of [...followers.get(keyOf(question)) ?? []]) onError(error);
    },
    finds(value: { rows: unknown[]; total: number; conversationIds: string[] }) { found = value; },
  };
}

export function fakeClock() {
  let now = 0;
  const timers = new Set<{ at: number; run: () => void }>();
  return {
    after: (ms: number, run: () => void) => {
      const timer = { at: now + ms, run };
      timers.add(timer);
      return () => { timers.delete(timer); };
    },
    pass(ms: number) {
      now += ms;
      for (const timer of [...timers]) {
        if (timer.at > now || !timers.delete(timer)) continue;
        timer.run();
      }
    },
  };
}

/** The page's own connection, up until the test cuts it. */
export function fakeConnection(up = true) {
  const listeners = new Set<() => void>();
  const connection: Connection = {
    connected: () => up,
    onChange: (run) => { listeners.add(run); return () => { listeners.delete(run); }; },
  };
  return { connection, set(next: boolean) { up = next; for (const run of [...listeners]) run(); } };
}

/** A runtime over the two, already told about its copy. With `copy: null` there is none on this device. */
export function fakeRuntime({ copy, server = fakeServer(), clock = fakeClock(), net = fakeConnection() }: {
  copy: ReturnType<typeof fakeCopy> | null; server?: ReturnType<typeof fakeServer>; clock?: ReturnType<typeof fakeClock>; net?: ReturnType<typeof fakeConnection>;
}) {
  const runtime = createCopyRuntime({ server: server.answers, connection: net.connection, after: clock.after });
  runtime.attach(copy?.link ?? null);
  return { runtime, server, clock, net };
}

/** Wires a test's link into the same runtime used by the screens. */
export function runtimeForLink(
  link: CopyLink | null,
  { server = fakeServer().answers, connection = fakeConnection().connection, after = (ms, run) => {
    const timer = setTimeout(run, ms);
    if (typeof timer === "object") timer.unref();
    return () => clearTimeout(timer);
  } }: Partial<Parameters<typeof createCopyRuntime>[0]> = {},
) {
  const runtime = createCopyRuntime({ server, connection, after });
  runtime.attach(link);
  return runtime;
}

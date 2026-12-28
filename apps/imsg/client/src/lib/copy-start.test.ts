import { afterEach, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { fakeClock, fakeConnection, fakeServer, runtimeForLink, WHOLE } from "@/device-copy/fakes";
import type { CopyLink } from "@/device-copy/link";
import type { Answer, CopyStatus, Question } from "@/device-copy/port";
import { followAnswer, resetCopyForTests, setCopyReaderLoaderForTests, setCopyRuntimeForTests, useAnswer, useCopyReady } from "./copy-start";

function makeFakeLink() {
  let status: CopyStatus = WHOLE;
  const statusListeners = new Set<() => void>();
  const followers = new Map<string, (answer: Answer) => void>();
  let unfollowed = 0;
  let told: number | null = null;
  let taken = 0;
  let arriving = false;
  let triaged: string | null = null;

  const link: CopyLink = {
    ask: async () => ({ value: [], complete: true }),
    act: async () => null, settled: async () => undefined,
    follow: (question, onAnswer) => {
      const key = JSON.stringify(question);
      followers.set(key, onAnswer);
      return () => {
        followers.delete(key);
        unfollowed++;
      };
    },
    status: () => status,
    told: () => told === null ? null : [told],
    hasTaken: ([seq]) => taken >= seq!,
    concerns: (conversationId) => told !== null && taken < told && (triaged === null || triaged === conversationId),
    isArriving: () => arriving && told !== null && taken < told,
    onStatus: (run) => {
      statusListeners.add(run);
      return () => { statusListeners.delete(run); };
    },
  };

  return {
    link,
    emitStatus(next: CopyStatus) {
      status = next;
      for (const listener of statusListeners) listener();
    },
    /** A change reaches the page, and a moment later the copy has taken it in. */
    tell(seq: number, whole = false, triageOf: string | null = null) {
      told = seq;
      triaged = triageOf;
      arriving = whole;
    },
    /** Two seconds later it still hasn't. */
    giveUp() {
      arriving = false;
      for (const listener of statusListeners) listener();
    },
    take(seq: number) {
      taken = seq;
      for (const listener of statusListeners) listener();
    },
    /** The connection came or went, which the link also tells. */
    tellConnection() {
      for (const listener of statusListeners) listener();
    },
    emitAnswer(question: Question, answer: Answer) {
      followers.get(JSON.stringify(question))?.(answer);
    },
    followerCount: () => followers.size,
    unfollowedCount: () => unfollowed,
  };
}

afterEach(() => {
  resetCopyForTests();
});


test("React follows a question across the source handoff and releases it on unmount", async () => {
  const dom = new JSDOM("<div id='root'></div>");
  const globals = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, { window: dom.window, document: dom.window.document });
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(dom.window.document.getElementById("root")!);
  const fake = makeFakeLink();
  const server = fakeServer();
  const clock = fakeClock();
  const runtime = runtimeForLink(null, { server: server.answers, after: clock.after });
  const question = { ask: "conversations" } as const;
  server.say(question, ["server"]);
  setCopyRuntimeForTests(runtime);
  function Probe() {
    const answer = useAnswer(question);
    const ready = useCopyReady();
    return createElement("div", null, `${ready} ${String(answer?.value)}`);
  }
  try {
    await act(async () => { root.render(createElement(Probe)); });
    expect(dom.window.document.body.textContent).toBe("false server");
    await act(async () => { runtime.attach(fake.link); });
    await act(async () => { fake.emitAnswer(question, { value: ["copy"], complete: true }); });
    expect(dom.window.document.body.textContent).toBe("true copy");
    expect(server.following()).toEqual([]);
  } finally {
    await act(async () => { root.unmount(); clock.pass(0); });
    expect(fake.followerCount()).toBe(0);
    Object.assign(globalThis, globals);
    dom.window.close();
  }
});

function copyWithIncomingChange() {
  const fake = makeFakeLink();
  const net = fakeConnection();
  const clock = fakeClock();
  const runtime = runtimeForLink(fake.link, { connection: net.connection, after: clock.after });
  const open = (conversationId: string) => {
    const question = { ask: "conversation", conversationId } as const;
    const key = JSON.stringify(question);
    runtime.subscribeFollow(key, () => undefined);
    return {
      answer: () => runtime.getFollow(key)?.value ?? null,
      say: (value: string) => fake.emitAnswer(question, { value, complete: true }),
    };
  };
  return { runtime, fake, net, open };
}

test("an open waits for the change already reported to the page, even if another arrives meanwhile", () => {
  const { runtime, fake, open } = copyWithIncomingChange();
  const before = open("before");
  before.say("old");
  fake.tell(1, true);
  const next = open("next");
  next.say("stale");
  expect([before.answer(), next.answer()]).toEqual(["old", null]);
  fake.tell(2, true);
  fake.take(1);
  next.say("current when opened");
  expect(next.answer()).toBe("current when opened");
  const later = open("later");
  later.say("stale");
  expect(later.answer()).toBeNull();
  runtime.dispose();
});

test("triage of another conversation never holds up a new open, even offline", () => {
  const { runtime, fake, net, open } = copyWithIncomingChange();
  fake.tell(1, true, "read");
  net.set(false);
  const other = open("other");
  const read = open("read");
  other.say("unaffected");
  read.say("before the read");
  expect([other.answer(), read.answer()]).toEqual(["unaffected", null]);
  runtime.dispose();
});

test("a dropped connection waits for a change already arriving, then shows the stored answer if the disk refuses", () => {
  const { runtime, fake, net, open } = copyWithIncomingChange();
  fake.tell(1, true);
  net.set(false);
  const thread = open("thread");
  thread.say("with a message already gone");
  expect(thread.answer()).toBeNull();
  fake.giveUp();
  thread.say("last stored");
  expect(thread.answer()).toBe("last stored");
  runtime.dispose();
});

test("a reader chunk rejection notifies waiting readers and the next open retries", async () => {
  const document = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { value: {}, configurable: true });
  let attempts = 0;
  setCopyReaderLoaderForTests(async () => {
    attempts++;
    throw new Error("reader chunk failed");
  });
  try {
    for (let open = 1; open <= 2; open++) {
      let stop = () => {};
      await new Promise<void>((resolve) => {
        stop = followAnswer({ ask: "conversations" }, () => {}, resolve);
      });
      stop();
      expect(attempts).toBe(open);
    }
  } finally {
    if (document) Object.defineProperty(globalThis, "document", document);
    else Reflect.deleteProperty(globalThis, "document");
  }
});

import { expect, test } from "bun:test";
import type { TranscriptState } from "../../../shared/types";
import { createAiHandlers, type AiCommandDeps } from "./ai";
import type { postMedia } from "./media";
import type { AiContext } from "./types";

function fixture(deps: Partial<AiCommandDeps> = {}) {
  const context = {
    conversationId: "conversation", row: { conversationId: "conversation", clientKey: "client-key" }, signal: new AbortController().signal,
    withLeaseRenewal: (work: () => Promise<unknown>) => work(),
    ingest: {
      post: async () => true,
    },
  } as unknown as AiContext;
  const handlers = createAiHandlers(deps);
  return { handlers, context };
}

test("transcribe publishes working before awaiting the terminal result and supports retries", async () => {
  const states: TranscriptState[] = [];
  let release: (state: TranscriptState) => void = () => {};
  let job = new Promise<TranscriptState>((resolve) => { release = resolve; });
  const post: typeof postMedia = async (_, request) => { if (request.kind === "transcript") { expect(request.conversationId).toBe("conversation" as never); states.push(request.transcript); } return true; };
  const { handlers, context } = fixture({ post, whisper: { transcribe: () => job } });
  const pending = handlers.transcribe.execute(context, { kind: "transcribe", attachmentGuid: "memo" });
  await Bun.sleep(0);
  expect(states).toEqual([{ state: "working" }]);
  release({ state: "failed", error: "conversion failed" });
  expect(await pending).toEqual({ kind: "transcribe", transcript: { state: "failed", error: "conversion failed" } });
  job = Promise.resolve({ state: "ready", text: "hello" });
  expect(await handlers.transcribe.execute(context, { kind: "transcribe", attachmentGuid: "memo" })).toEqual({ kind: "transcribe", transcript: { state: "ready", text: "hello" } });
  expect(states.map((s) => s.state)).toEqual(["working", "failed", "working", "ready"]);
  expect(handlers.transcribe.longRunning).toBe(true);
});

test("transcribe publishes unavailable and thrown terminal failures", async () => {
  const states: TranscriptState[] = [];
  const post: typeof postMedia = async (_, request) => { if (request.kind === "transcript") states.push(request.transcript); return true; };
  const unavailable = fixture({ post });
  expect((await unavailable.handlers.transcribe.execute(unavailable.context, { kind: "transcribe", attachmentGuid: "memo" })).transcript.state).toBe("unavailable");
  const failed = fixture({ post, whisper: { transcribe: async () => { throw new Error("lost worker"); } } });
  await failed.handlers.transcribe.execute(failed.context, { kind: "transcribe", attachmentGuid: "memo" });
  expect(states.at(-1)).toEqual({ state: "failed", error: "lost worker" });
});

test("a person summary spends its own daily cap, and stops once it is gone", async () => {
  let left = 1;
  const summarized: unknown[] = [];
  const h = fixture({
    summaryBudget: { take: () => left-- > 0 },
    summarize: async (_ingest, personId) => { summarized.push(personId); return { ok: true, written: true }; },
  });
  const payload = { kind: "personSummary" as const, personId: "person-1" as never };
  expect(await h.handlers.personSummary.execute(h.context, payload)).toEqual({ kind: "personSummary", ok: true });
  await expect(h.handlers.personSummary.execute(h.context, payload)).rejects.toThrow("Daily person summary cap reached");
  expect(summarized).toEqual(["person-1"]);
  await expect(fixture().handlers.personSummary.execute(h.context, payload)).rejects.toThrow("Person summaries are not available");
});

test("transcribe rethrows on lease abort instead of overwriting the transcript with failed", async () => {
  const states: TranscriptState[] = [];
  const post: typeof postMedia = async (_, request) => { if (request.kind === "transcript") states.push(request.transcript); return true; };
  const controller = new AbortController();
  const h = fixture({
    post,
    whisper: {
      transcribe: async (_guid, _conv, signal) => {
        controller.abort(new Error("lease lost"));
        signal?.throwIfAborted();
        return { state: "ready", text: "never" };
      },
    },
  });
  await expect(
    h.handlers.transcribe.execute({ ...h.context, signal: controller.signal }, { kind: "transcribe", attachmentGuid: "memo" }),
  ).rejects.toThrow("lease lost");
  expect(states).toEqual([{ state: "working" }]);
});

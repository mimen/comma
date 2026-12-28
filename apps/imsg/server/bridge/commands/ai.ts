import type { GenericId } from "convex/values";
import type { TranscriptState } from "../../../shared/types";
import type { WhisperService } from "../../whisper";
import type { PrecomputeBudget } from "../budget";
import { postMedia } from "./media";
import { requireConversation, type AiContext, type AiHandlers } from "./types";

export interface AiCommandDeps {
  whisper?: Pick<WhisperService, "transcribe">;
  /** Writes one person's summary; absent where no gateway runs, and then the command fails with that reason. */
  summarize?: (ingest: AiContext["ingest"], personId: GenericId<"people">, signal: AbortSignal) => Promise<{ ok: true; written: boolean } | { ok: false; error: string }>;
  /** Person summaries spend it. */
  summaryBudget?: Pick<PrecomputeBudget, "take">;
  post?: typeof postMedia;
}

export function createAiHandlers(deps: AiCommandDeps) {
  const post = deps.post ?? postMedia;
  return {
    personSummary: {
      longRunning: true,
      execute: async (context, { personId }) => {
        if (!deps.summarize) throw new Error("Person summaries are not available");
        if (deps.summaryBudget && !deps.summaryBudget.take()) throw new Error("Daily person summary cap reached");
        const result = await deps.summarize(context.ingest, personId, context.signal);
        if (!result.ok) throw new Error(result.error);
        return { kind: "personSummary", ok: true };
      },
    },
    transcribe: {
      longRunning: true,
      execute: async (context, payload) => {
        const conversationId = requireConversation(context);
        const publish = async (transcript: TranscriptState) => {
          const found = await post(context.ingest, { kind: "transcript", attachmentGuid: payload.attachmentGuid, conversationId, transcript });
          if (!found) throw new Error("Attachment is not mirrored yet");
        };
        context.signal.throwIfAborted();
        await publish({ state: "working" });
        let transcript: TranscriptState;
        try {
          transcript = deps.whisper
            ? await deps.whisper.transcribe(payload.attachmentGuid, conversationId, context.signal)
            : { state: "unavailable", detail: "Whisper service is unavailable" };
        } catch (error) {
          if (context.signal.aborted) throw error;
          transcript = { state: "failed", error: error instanceof Error ? error.message : String(error) };
        }
        context.signal.throwIfAborted();
        await publish(transcript);
        return { kind: "transcribe", transcript };
      },
    },
  } satisfies AiHandlers;
}

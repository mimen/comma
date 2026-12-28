import { expect, test } from "bun:test";
import { getFunctionName, type FunctionArgs, type FunctionReference, type FunctionReturnType } from "convex/server";
import { createAiApi } from "./ai-api";

test("aiStatus queries the agent runner heartbeat", async () => {
  const reads: Array<{ name: string; args: unknown }> = [];
  const client: Parameters<typeof createAiApi>[0] = {
    async query<Ref extends FunctionReference<"query">>(ref: Ref, args: FunctionArgs<Ref>): Promise<FunctionReturnType<Ref>> {
      const name = getFunctionName(ref);
      reads.push({ name, args });
      return { suggestions: false, reactionSuggestions: false, agentHeartbeatAt: 1234 } as FunctionReturnType<Ref>;
    },
  };
  const api = createAiApi(client);
  expect(await api.aiStatus()).toEqual({ suggestions: false, reactionSuggestions: false, agentHeartbeatAt: 1234 });
  expect(reads).toEqual([{ name: "comma/suggestions:aiStatus", args: {} }]);
});

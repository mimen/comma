import { makeFunctionReference, type FunctionArgs, type FunctionReference, type FunctionReturnType } from "convex/server";
import type { AiStatus } from "@shared/types";

export const aiApi = {
  aiStatus: makeFunctionReference<"query", Record<string, never>, AiStatus>("comma/suggestions:aiStatus"),
};

interface AiClient {
  query<Ref extends FunctionReference<"query">>(ref: Ref, args: FunctionArgs<Ref>): Promise<FunctionReturnType<Ref>>;
}

export function createAiApi(client: AiClient) {
  return {
    aiStatus: (): Promise<AiStatus> => client.query(aiApi.aiStatus, {}),
  };
}

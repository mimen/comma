import type { ConvexReactClient } from "convex/react";
import type { CopyLink } from "./link";

export async function bootCopy(client: ConvexReactClient): Promise<CopyLink | null> {
  const { startCopy } = await import("./link");
  return await startCopy(client);
}

export async function startComparison(client: ConvexReactClient, runtime: import("./runtime").CopyRuntime): Promise<void> {
  const [{ sharedSideBySide }, { hearServerTerms }] = await Promise.all([import("./side-by-side"), import("./server-terms")]);
  const check = sharedSideBySide();
  runtime.compareWith(check, hearServerTerms(client, check));
}

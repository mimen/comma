import type { ConvexReactClient } from "convex/react";
import type { CopyLink } from "./link";

export async function bootCopy(client: ConvexReactClient): Promise<CopyLink | null> {
  const { startCopy } = await import("./link");
  return await startCopy(client);
}

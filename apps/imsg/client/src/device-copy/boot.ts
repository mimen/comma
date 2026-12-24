import { isCaughtUp } from "@/lib/live-socket";
import { signIn } from "@/lib/sign-in";
import { createCopyRuntime, type CopyRuntime } from "./runtime";

export { createCopyRuntime, type CopyRuntime } from "./runtime";

export async function bootCopy(): Promise<CopyRuntime | null> {
  const url = typeof document === "undefined"
    ? null
    : document.querySelector<HTMLMetaElement>('meta[name="comma-copy-worker"]')?.content;
  if (!url || typeof Worker === "undefined") return null;
  const [{ convexClient }, { startCopy }, { sharedSideBySide }, { hearServerTerms }] = await Promise.all([
    import("@/lib/identity"),
    import("./link"),
    import("./side-by-side"),
    import("./server-terms"),
  ]);
  const link = await startCopy(convexClient);
  if (!link) return null;
  const sideBySide = sharedSideBySide();
  hearServerTerms(convexClient, sideBySide);
  // Before the sign-in Convex calls itself connected, but it has no answers that the copy could give way to.
  return createCopyRuntime(link, sideBySide, () => signIn.state() === "answered" && isCaughtUp(convexClient.connectionState()) && navigator.onLine !== false);
}

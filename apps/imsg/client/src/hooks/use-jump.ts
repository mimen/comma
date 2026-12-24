import { useCallback, useState } from "react";
import type { JumpTarget } from "./use-messages";

/**
 * The message a thread was opened at, until something is sent from there. The page around an old message does not hold
 * the newest ones, so what was just sent would not be on it. The target is told apart as an object: the same search hit
 * opened again is a new one, and jumps again.
 */
export function useJump(opened: JumpTarget | null): { target: JumpTarget | null; leave: () => void } {
  const [left, setLeft] = useState<JumpTarget | null>(null);
  const leave = useCallback(() => setLeft(opened), [opened]);
  return { target: opened === left ? null : opened, leave };
}

import { flushSync } from "react-dom";

/**
 * Runs `change` and draws what it changed before this returns. A resize observer is told of a new height after the layout
 * and before the paint, so what is drawn from there is on screen together with that height. React left to itself draws it
 * a frame or two later.
 */
export const drawNow = (change: () => void): void => flushSync(change);

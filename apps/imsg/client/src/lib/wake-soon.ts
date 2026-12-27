/** After this long without an answer the channel counts as dead. A page that was merely busy loses nothing by a new one. */
const SILENT_MS = 100;

let channel: MessageChannel | null = null;
let waiting: (() => void) | null = null;
let answered = false;
let watching = false;

function wake(): void {
  answered = true;
  const run = waiting;
  waiting = null;
  run?.();
}

function post(): void {
  if (!channel) {
    channel = new MessageChannel();
    channel.port1.onmessage = wake;
  }
  channel.port2.postMessage(null);
}

function watch(): void {
  watching = true;
  answered = false;
  setTimeout(() => {
    watching = false;
    if (!waiting) return;
    if (answered) return watch();
    channel?.port1.close();
    channel = null;
    wake();
  }, SILENT_MS);
}

/**
 * Runs `run` as soon as the browser had a turn. The last one asked for counts, as React's scheduler only ever has one.
 *
 * WebKit carries a channel's messages through its network process. When that process ends and another takes its place, a
 * channel made before never delivers again. So one timer looks after the channel while something waits, and replaces it.
 */
export function wakeSoon(run: () => void): void {
  waiting = run;
  post();
  if (!watching) watch();
}

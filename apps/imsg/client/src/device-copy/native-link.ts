/** What the iPhone's screens ask the copy through. The Mac's page has the same over its worker (link.ts). */
import type { CopyLink } from "./link";
import type { NativeDeviceServer } from "./native-server";
import type { CopyStatus, DeviceCopy } from "./port";

const isSame = (a: CopyStatus, b: CopyStatus) => a.loaded === b.loaded && a.filled === b.filled && a.caughtUp === b.caughtUp;

export function nativeLink(copy: DeviceCopy, server: Pick<NativeDeviceServer, "reads" | "onConnection">): CopyLink {
  const { reads } = server;
  const listeners = new Set<() => void>();
  const tell = () => { for (const listener of listeners) listener(); };
  let status = copy.status();
  reads.setTaken(copy.place());
  copy.onStatus(() => {
    const next = copy.status();
    // The same object while it says the same, so a screen that shows it isn't drawn for every place.
    if (!isSame(status, next)) status = next;
    reads.setTaken(copy.place());
    tell();
  });
  server.onConnection(tell);
  reads.onArrived(tell);
  return {
    ask: (question) => copy.ask(question, true),
    act: (act) => copy.act(act),
    follow: (question, onAnswer) => copy.follow(question, onAnswer, true),
    settled: () => copy.idle(),
    status: () => status,
    compatible: reads.compatible,
    levelFor: reads.levelFor,
    told: reads.told,
    hasTaken: reads.hasTaken,
    concerns: reads.concerns,
    isArriving: reads.isArriving,
    onStatus: (run) => {
      listeners.add(run);
      return () => { listeners.delete(run); };
    },
  };
}

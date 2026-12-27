/** What the iPhone's screens ask the copy through. The Mac's page has the same over its worker (link.ts). */
import type { CopyLink } from "./link";
import type { DeviceCopy } from "./port";

export function nativeLink(copy: DeviceCopy): CopyLink {
  return {
    ask: (question) => copy.ask(question),
    act: (act) => copy.act(act),
    follow: (question, onAnswer) => copy.follow(question, onAnswer),
    status: () => copy.status(),
    onStatus: (run) => copy.onStatus(run),
  };
}

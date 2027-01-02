import type { BlueBubbles } from "../bluebubbles";
import type { BBScheduledMessage } from "../bb-types";
import { mapScheduledMessage } from "../scheduled";
import type { ConvexIngest } from "./convex-ingest";
import { bbValue } from "./live";
import { RetryWork } from "./retry";

type Lister = Pick<BlueBubbles, "listScheduledMessages">;
/** Per BlueBubbles, the interrupted messages Convex was last told about. */
const toldInterrupted = new WeakMap<Lister, ReadonlySet<string>>();
const attemptOf = ({ id, sendAt }: { id: number; sendAt: number }): string => `${id}:${sendAt}`;

/**
 * Whether BlueBubbles lost track of this message while sending it and Convex has not been told. Convex looks for a copy
 * before it lets one go again, so until it knows, moving its time could send it twice.
 */
export function mayHaveSentUnseen(bb: Lister, raw: BBScheduledMessage): boolean {
  const item = mapScheduledMessage(raw, raw.payload.chatGuid);
  return item.status === "interrupted" && !toldInterrupted.get(bb)?.has(attemptOf(item));
}

export async function publishScheduled(bb: Pick<BlueBubbles, "listScheduledMessages">, ingest: Pick<ConvexIngest, "post">): Promise<void> {
  const rows = bbValue(await bb.listScheduledMessages());
  const mapped = rows.map((raw) => mapScheduledMessage(raw, raw.payload.chatGuid));
  const items = mapped.map((item) => {
    return { bbId: item.id, chatGuid: item.chatGuid, text: item.text, sendAt: item.sendAt,
      status: item.status, error: item.error ?? undefined, sentAt: item.sentAt ?? undefined };
  });
  await ingest.post("scheduled", { items });
  toldInterrupted.set(bb, new Set(mapped.filter((item) => item.status === "interrupted").map(attemptOf)));
}

export class ScheduledMirror {
  private timer: ReturnType<typeof setInterval>;
  private work: RetryWork;

  constructor(bb: Pick<BlueBubbles, "listScheduledMessages">, ingest: Pick<ConvexIngest, "post">) {
    this.work = new RetryWork("scheduled", () => publishScheduled(bb, ingest));
    this.timer = setInterval(() => this.work.request(), 5 * 60_000);
    this.timer.unref();
    this.work.request();
  }

  get pending(): number { return this.work.pending; }
  request(): void { this.work.request(); }
  flush(): Promise<void> { return this.work.flush(); }
  stop(): void { clearInterval(this.timer); this.work.stop(); }
}

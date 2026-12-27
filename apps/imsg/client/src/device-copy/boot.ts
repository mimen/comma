import { isCaughtUp } from "@/lib/live-socket";
import { signIn } from "@/lib/sign-in";
import type { CopyLink } from "./link";
import type { Place } from "./place";
import type { Answer, CopyStatus, Question } from "./port";
import type { CompareInput, SideBySide } from "./side-by-side";

export interface CopyRuntime {
  getLink(): CopyLink | null;
  getStatus(): CopyStatus;
  isFallenBack(): boolean;
  /**
   * Whether the copy may be asked something now. If not, because the server has answered with something it doesn't have yet,
   * the server's answer is to be waited for. Without a connection this waits for what the copy is just taking in, and with
   * `waits` also with one: a search is asked at every key, and the copy has the change sooner than the server has searched.
   */
  mayAsk(waits?: boolean): Promise<boolean>;
  /** Fallen back, or left behind for now. The server answers instead, with a connection and without. */
  isSetAside(): boolean;
  subscribeState(listener: () => void): () => void;
  subscribeFollow(key: string, listener: () => void): () => void;
  getFollow(key: string): Answer | null;
  shouldUseCopy(input: Omit<CompareInput, "ready"> & { ready?: boolean }): boolean;
  dispose(): void;
}

interface Slot {
  /** What the server had told this page when the question was first asked, if that may matter to it. */
  after: Place | null;
  answer: Answer | null;
  listeners: Set<() => void>;
  stop: (() => void) | null;
}

/** The longest anything that isn't followed waits for the copy. */
const WAIT_AT_MOST_MS = 2_000;

const IDLE: CopyStatus = { loaded: false, filled: false, caughtUp: false };

function sideBySideKeyOf(followKey: string): string | null {
  try {
    const q = JSON.parse(followKey) as Question;
    switch (q.ask) {
      case "conversations": return "conversations";
      case "emailThreads": return "emailThreads";
      case "conversation": return `conversation:${q.conversationId}`;
      case "messages": return `messages:${q.conversationId}:${q.count}`;
      case "window": return q.around !== undefined ? `window:${q.conversationId}:${q.around}` : null;
      default: return null;
    }
  } catch {
    return null;
  }
}

/** The copy says how far it is a moment before its rows reach the page. Between two messages in a busy second there has to be room for it. */
const ROWS_MS = 250;

export function createCopyRuntime(link: CopyLink, sideBySide: SideBySide | null, connected: () => boolean = () => false): CopyRuntime {
  let status: CopyStatus = link.status();
  const stateListeners = new Set<() => void>();
  const follows = new Map<string, Slot>();

  const emit = (set: Set<() => void>) => {
    for (const fn of set) fn();
  };
  const isFallenBack = () => sideBySide?.isFallenBack() ?? false;
  /** For good after a lasting difference, or for as long as the copy is behind or in doubt. A lost connection doesn't change that. */
  const isSetAside = () => isFallenBack() || (sideBySide?.isLeftBehind() ?? false);
  /** The server has answered since the copy was last level with it. What a screen has from it is newer, also once the connection is gone. */
  let answeredSince = false;
  /**
   * Whether the copy may answer a question that was first asked when the server had told `after`. Not while the server is
   * ahead of it: a conversation opened now could show a message that is already gone from the list beside it. What was on
   * screen before stays. Without a connection the copy is all there is, once it has taken in what it was told before that.
   */
  const mayAnswer = (after: Place | null): boolean => {
    if (isSetAside()) return false;
    if (connected() && answeredSince && !status.caughtUp) return false;
    if (after === null || (link.hasTaken?.(after) ?? true)) return true;
    return !connected() && !(link.isArriving?.() ?? false);
  };
  const toldNow = () => link.told?.() ?? null;
  /** What a question first asked now waits for: nothing, if none of what the copy lacks can show in the conversation it is about. */
  const waitsFor = (key: string): Place | null => {
    const question = JSON.parse(key) as Question;
    return "conversationId" in question && question.conversationId !== undefined && link.concerns?.(question.conversationId) === false ? null : toldNow();
  };

  const attach = (key: string, slot: Slot) => {
    slot.stop = link.follow(JSON.parse(key) as Question, (answer) => {
      slot.answer = answer;
      emit(slot.listeners);
    });
  };
  /** Asks the copy what was held back, once it may answer. */
  const attachFollows = () => {
    for (const [key, slot] of follows) if (!slot.stop && mayAnswer(slot.after)) attach(key, slot);
  };
  const detachFollows = () => {
    for (const slot of follows.values()) {
      slot.stop?.();
      slot.stop = null;
      slot.answer = null;
      emit(slot.listeners);
    }
  };

  /** Counts how long the server has been ahead. A lost connection ends that, and the next one starts it anew. */
  const watchBehind = () => {
    if (answeredSince && !status.caughtUp && connected()) sideBySide?.behind(() => connected() && !status.caughtUp);
  };

  // A copy that is slow to take something in, on a busy disk or in a burst of messages, may differ without being wrong.
  sideBySide?.countWhile(() => (link.levelFor?.() ?? ROWS_MS) >= ROWS_MS);

  const stopStatus = link.onStatus(() => {
    const last = status;
    status = link.status();
    if (status === last) {
      watchBehind();
      return attachFollows();
    }
    if (status.caughtUp) {
      answeredSince = false;
      sideBySide?.caughtUp();
    }
    // A copy that starts over or falls behind may never be compared again, so what differed before no longer counts.
    if (!status.caughtUp) sideBySide?.setReady(false);
    attachFollows();
    emit(stateListeners);
    for (const slot of follows.values()) emit(slot.listeners);
  });

  const stopSideBySide = sideBySide?.subscribe(() => {
    if (isFallenBack()) detachFollows();
    else attachFollows();
    emit(stateListeners);
  }) ?? null;

  return {
    getLink: () => link,
    getStatus: () => status,
    isFallenBack,
    isSetAside,
    mayAsk: (waits = false) => new Promise((resolve) => {
      const after = toldNow();
      const isWorthWaiting = () => !mayAnswer(after) && !isSetAside() && (waits || !connected()) && (link.isArriving?.() ?? false);
      if (!isWorthWaiting()) return resolve(mayAnswer(after));
      const end = () => {
        stop();
        clearInterval(looking);
        clearTimeout(atMost);
        resolve(mayAnswer(after));
      };
      const look = () => { if (!isWorthWaiting()) end(); };
      const stop = link.onStatus(look);
      // With a connection nothing says that the copy has had its time, and every new change would give it more.
      const looking = setInterval(look, 100);
      const atMost = setTimeout(end, WAIT_AT_MOST_MS);
    }),
    subscribeState(listener) {
      stateListeners.add(listener);
      return () => { stateListeners.delete(listener); };
    },
    subscribeFollow(key, listener) {
      let slot = follows.get(key);
      if (!slot) {
        slot = { after: waitsFor(key), answer: null, listeners: new Set(), stop: null };
        follows.set(key, slot);
        if (mayAnswer(slot.after)) attach(key, slot);
      }
      slot.listeners.add(listener);
      return () => {
        const current = follows.get(key);
        if (!current) return;
        current.listeners.delete(listener);
        if (current.listeners.size === 0) {
          current.stop?.();
          follows.delete(key);
          const sbsKey = sideBySideKeyOf(key);
          if (sbsKey) sideBySide?.clearKey(sbsKey);
        }
      };
    },
    getFollow: (key) => (isFallenBack() ? null : follows.get(key)?.answer ?? null),
    shouldUseCopy(input) {
      if (isFallenBack()) return false;
      if (!sideBySide) return true;
      const ready = status.caughtUp && (input.ready ?? true);
      if (!ready) {
        sideBySide.setReady(false);
        // Connected, the server's answer in hand is newer than a copy that is still catching up. Where the server has not
        // answered yet nobody asks this, and the copy stays on screen.
        if (!status.caughtUp && connected()) {
          answeredSince = true;
          watchBehind();
        }
        return !isSetAside() && !answeredSince && !connected();
      }
      return sideBySide.compare({ ...input, ready: true }).useCopy;
    },
    dispose() {
      stopStatus();
      stopSideBySide?.();
      detachFollows();
      follows.clear();
      stateListeners.clear();
    },
  };
}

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

import { useConvex, useConvexAuth, usePaginatedQuery, useQuery } from "convex/react";
import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { todayWindow } from "@shared/today";
import type { ChatSummary } from "@shared/types";
import type { Question } from "@/device-copy/port";
import { conversationToChat, type ConvexConversation } from "@/lib/convex-adapters";
import { commaApi, todayApi } from "@/lib/convex-api";
import { applyCopyEmailOverlays, useCopyOverlays } from "@/lib/copy-overlays";
import { shouldUseCopy, useCopyFollow, useCopyStatus } from "@/lib/copy-start";
import { inLens, regularSenders } from "@/lib/mail-lens";
import { sameList, sharedBy, withOlder } from "@/lib/same-rows";
import { toTodayView, type TodayMode, type TodayView } from "@/lib/today";
import { useConnection } from "./use-connection";
import { useLatest } from "./use-latest";
import {
  getCachedTodayRow,
  isTodaySnapshotHydrated,
  noteTodaySnapshot,
  subscribeTodaySnapshot,
} from "@/lib/today-snapshot";

export type EmailThreadsStatus = "LoadingFirstPage" | "CanLoadMore" | "LoadingMore" | "Exhausted";

interface TodayContextValue {
  day: string;
  dayStart: number;
  /** undefined while loading; null before today's first build was requested. */
  view: TodayView | null | undefined;
  /** Update continues the model session; fresh starts a new one. */
  request: (mode: TodayMode) => Promise<void>;
  /** The Mail workspace's People lens, which Today ranks beside the Messages directory. */
  mail: readonly ChatSummary[];
  /** The mailing lists whose images load without asking, read off the same inbox threads. */
  regularSenders: ReadonlySet<string>;
  /** Shared Mail inbox threads feed (device copy when complete, live listEmailThreads beside it). */
  emailThreads: readonly ConvexConversation[];
  emailThreadsStatus: EmailThreadsStatus;
  loadMoreEmailThreads: (numItems: number) => void;
}

type InboxParts = Pick<TodayContextValue, "emailThreads" | "mail" | "regularSenders">;

const EMPTY_INBOX: InboxParts = { emailThreads: [], mail: [], regularSenders: new Set() };
/** The default is what a component outside the provider reads. */
const TodayContext = createContext<TodayContextValue>({
  ...EMPTY_INBOX,
  day: "",
  dayStart: 0,
  view: undefined,
  request: async () => undefined,
  emailThreadsStatus: "Exhausted",
  loadMoreEmailThreads: () => undefined,
});
const EMAIL_THREADS_QUESTION: Question = { ask: "emailThreads" };
const MAIL_PAGE = 50;

/** The LA day, moved forward at its midnight: a live query never reruns because time passed. */
function useTodayWindow() {
  const [current, setCurrent] = useState(() => todayWindow(Date.now()));
  useEffect(() => {
    // A day is 23 to 25 hours long, so 30 hours past midnight always lands in the next one.
    const next = todayWindow(current.start + 30 * 3_600_000).start;
    const timer = setTimeout(() => setCurrent(todayWindow(Date.now())), Math.max(1_000, next - Date.now()));
    return () => clearTimeout(timer);
  }, [current.start]);
  return current;
}

export function TodayProvider({ children }: { readonly children: ReactNode }) {
  // React Compiler takes the memos below apart, and then noteTodaySnapshot writes the ranking out as text on every draw.
  "use no memo";
  const { day, start } = useTodayWindow();
  const liveRow = useQuery(todayApi.get, { day });
  const { isAuthenticated } = useConvexAuth();
  const copyStatus = useCopyStatus();
  // Unreachable server fallback for a brand-new day with no cached row yet:
  // - Avoids flashing chronological order on a normal online cold boot while the WebSocket connects (~150 ms).
  // - Never hangs on SkeletonList when offline, after a disconnect, on retry failure, or when the device copy
  //   is already ready from disk while unauthenticated/disconnected.
  const serverUnavailable = useConnection(({ isWebSocketConnected, hasEverConnected, connectionRetries }) =>
    (typeof navigator !== "undefined" && navigator.onLine === false)
    || (!isWebSocketConnected && (hasEverConnected || connectionRetries > 0 || (copyStatus.filled && !isAuthenticated))));
  // Use the sealed local snapshot immediately on boot (covering both a cached ranking and `{ day, row: null }`),
  // upgrading to live Convex when it lands.
  const readSaved = () => {
    const saved = getCachedTodayRow(day);
    return saved === undefined && serverUnavailable && isTodaySnapshotHydrated() ? null : saved;
  };
  const savedRow = useSyncExternalStore(subscribeTodaySnapshot, readSaved, readSaved);
  const effectiveRow = liveRow !== undefined ? liveRow : savedRow;
  const view = useMemo(() => {
    if (liveRow !== undefined) noteTodaySnapshot(day, liveRow);
    return effectiveRow === undefined ? undefined : toTodayView(effectiveRow);
  }, [day, liveRow, effectiveRow]);
  const convex = useConvex();
  // Idempotent while a build is queued or running, so a double press is harmless.
  const request = useCallback(async (mode: TodayMode) => { await convex.mutation(todayApi.requestBuild, { day, dayStart: start, mode }); }, [convex, day, start]);
  const mail = useTodayMail();
  const value = useMemo(() => ({ day, dayStart: start, view, request, ...mail }), [day, start, view, request, mail]);
  return createElement(TodayContext.Provider, { value }, children);
}

const idOf = (row: ConvexConversation) => row._id;

/** The threads to show: the copy's, the server's, or the server's with the copy's older ones under them. */
function threadsToShow(
  copyRows: readonly ConvexConversation[] | null,
  results: readonly ConvexConversation[],
  status: EmailThreadsStatus,
  isAuthenticated: boolean,
  ready: boolean,
): readonly ConvexConversation[] {
  if (!copyRows) return results;
  if (!isAuthenticated || status === "LoadingFirstPage") return copyRows;
  const partial = status !== "Exhausted";
  const comparable = partial ? copyRows.slice(0, results.length) : copyRows;
  if (shouldUseCopy({
    key: "emailThreads",
    conversationIds: () => comparable.map(idOf),
    platforms: ["gmail"],
    copyValue: comparable,
    liveValue: results,
    ready,
  })) return copyRows;
  // A difference corrects the threads the server has answered for. The rest of the inbox stays, or the list would drop
  // to its first page for a moment on every new email.
  return partial && results.length > 0 ? withOlder(results, copyRows, idOf) : results;
}

/**
 * What Today, Mail and the composer hang off the inbox. While a read is on its way, Convex hands these threads over anew
 * with every answer to anything. What still says the same stays the same object, or the page drew again for each one.
 */
function inboxParts(): (rows: readonly ConvexConversation[], counted: number) => InboxParts {
  const rowOf = sharedBy(idOf, (row) => row);
  const summaryOf = sharedBy(idOf, conversationToChat);
  let last = EMPTY_INBOX;
  let lastCounted = 0;
  return (rows, counted) => {
    const emailThreads = sameList(last.emailThreads, rows.map(rowOf));
    if (emailThreads === last.emailThreads && counted === lastCounted) return last;
    lastCounted = counted;
    // What Mail would have loaded without the copy, which holds the whole inbox at once. Today ranks these (CONTEXT.md,
    // Today's platforms), or an old unanswered email would join it.
    const loaded = emailThreads.slice(0, counted);
    const mail = sameList(last.mail, loaded.filter((row) => inLens(row, "people")).map(summaryOf));
    // Images load without asking for a sender with three of them. Counting the whole inbox would let more senders see that
    // an email was opened.
    const senders = regularSenders(loaded);
    const known = last.regularSenders;
    const same = senders.size === known.size && [...senders].every((sender) => known.has(sender));
    return last = { emailThreads, mail, regularSenders: same ? known : senders };
  };
}

/**
 * Owns the app's one email-threads subscription, shared by Today and MailWorkspace.
 * Reads `{ ask: "emailThreads" }` from the device copy when complete, keeping live
 * `listEmailThreads` beside it for side-by-side comparison and correction.
 */
function useTodayMail(): InboxParts & Pick<TodayContextValue, "emailThreadsStatus" | "loadMoreEmailThreads"> {
  // Every memo this needs is written out below. The compiler's own on top of them add some 200 bytes to the first visit.
  "use no memo";
  const { isAuthenticated } = useConvexAuth();
  const { caughtUp } = useCopyStatus();
  // Follow the device copy immediately (even offline / before Convex auth lands), just like useConvexChats. After a fall
  // back it answers nothing.
  const copyAnswer = useCopyFollow(EMAIL_THREADS_QUESTION);
  const overlays = useCopyOverlays();
  const rawCopyRows = copyAnswer?.complete ? (copyAnswer.value as ConvexConversation[]) : null;
  const copyRows = useMemo(() => applyCopyEmailOverlays(rawCopyRows, overlays), [rawCopyRows, overlays]);

  const { results, status, loadMore } = usePaginatedQuery(
    commaApi.listEmailThreads,
    isAuthenticated ? {} : "skip",
    { initialNumItems: MAIL_PAGE },
  );
  const [counted, setCounted] = useState(MAIL_PAGE);
  // Only threads the server has answered for are compared with the copy, so beside it the whole inbox is live. Like
  // usePaginatedQuery's own page splits this sets that hook's state while it renders, and React renders again at once.
  if (copyRows && status === "CanLoadMore") loadMore(MAIL_PAGE * 2);

  const rows = useMemo(
    () => threadsToShow(copyRows, results, status, isAuthenticated, caughtUp),
    [copyRows, results, status, isAuthenticated, caughtUp],
  );
  // The copy's threads are among them, and it holds the whole inbox.
  const whole = rows !== results;
  const emailThreadsStatus: EmailThreadsStatus = whole ? "Exhausted" : status;
  const [partsOf] = useState(inboxParts);
  const parts = partsOf(rows, counted);
  const loadMoreEmailThreads = useLatest((numItems: number) => {
    if (whole) return setCounted((held) => (held < rows.length ? held + numItems : held));
    if (status !== "CanLoadMore") return;
    setCounted((held) => held + numItems);
    loadMore(numItems);
  });
  return useMemo(() => ({ ...parts, emailThreadsStatus, loadMoreEmailThreads }), [parts, emailThreadsStatus, loadMoreEmailThreads]);
}

export const useToday = (): TodayContextValue => useContext(TodayContext);

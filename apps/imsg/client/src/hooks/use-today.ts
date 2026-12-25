import { useConvex, useConvexAuth, usePaginatedQuery, useQuery } from "convex/react";
import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { todayWindow } from "@shared/today";
import type { ChatSummary } from "@shared/types";
import type { Question } from "@/device-copy/port";
import { conversationToChat, type ConvexConversation } from "@/lib/convex-adapters";
import { commaApi, todayApi } from "@/lib/convex-api";
import { applyCopyEmailOverlays, useCopyOverlays } from "@/lib/copy-overlays";
import { shouldUseCopy, useCopyFollow, useCopyStatus, useSideBySideFallenBack } from "@/lib/copy-start";
import { inLens, regularSenders } from "@/lib/mail-lens";
import { sharedBy } from "@/lib/same-rows";
import { toTodayView, type TodayMode, type TodayView } from "@/lib/today";
import { useConnection } from "./use-connection";
import { useLatest } from "./use-latest";
import { useSameList } from "./use-same-list";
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

const TodayContext = createContext<TodayContextValue | null>(null);
const EMAIL_THREADS_QUESTION: Question = { ask: "emailThreads" };
const MAIL_PAGE = 50;
const NO_THREADS: readonly ConvexConversation[] = [];
const NO_MAIL: readonly ChatSummary[] = [];
const NOOP_LOAD = () => undefined;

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
  const { day, start } = useTodayWindow();
  const cachedRow = useSyncExternalStore(
    subscribeTodaySnapshot,
    () => getCachedTodayRow(day),
    () => undefined,
  );
  const snapshotHydrated = useSyncExternalStore(
    subscribeTodaySnapshot,
    isTodaySnapshotHydrated,
    () => false,
  );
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
  const effectiveRow =
    liveRow !== undefined
      ? liveRow
      : cachedRow !== undefined
        ? cachedRow
        : (snapshotHydrated && serverUnavailable ? null : undefined);
  const view = useMemo(() => {
    if (liveRow !== undefined) noteTodaySnapshot(day, liveRow);
    return effectiveRow === undefined ? undefined : toTodayView(effectiveRow);
  }, [day, liveRow, effectiveRow]);
  const convex = useConvex();
  // Idempotent while a build is queued or running, so a double press is harmless.
  const request = useCallback(async (mode: TodayMode) => { await convex.mutation(todayApi.requestBuild, { day, dayStart: start, mode }); }, [convex, day, start]);
  const { mail, regular, emailThreads, emailThreadsStatus, loadMoreEmailThreads } = useTodayMail();
  const value = useMemo(
    () => ({ day, dayStart: start, view, request, mail, regularSenders: regular, emailThreads, emailThreadsStatus, loadMoreEmailThreads }),
    [day, start, view, request, mail, regular, emailThreads, emailThreadsStatus, loadMoreEmailThreads],
  );
  return createElement(TodayContext.Provider, { value }, children);
}

/** The live threads, and under them the older ones the server has not been asked for yet, as the copy holds them. */
function withOlder(live: readonly ConvexConversation[], copy: readonly ConvexConversation[]): readonly ConvexConversation[] {
  const oldest = live.at(-1)?.lastMessage?.dateCreated ?? 0;
  const listed = new Set(live.map((row) => row._id));
  return [...live, ...copy.filter((row) => !listed.has(row._id) && (row.lastMessage?.dateCreated ?? 0) <= oldest)];
}

/**
 * Owns the app's one email-threads subscription, shared by Today and MailWorkspace.
 * Reads `{ ask: "emailThreads" }` from the device copy when complete, keeping live
 * `listEmailThreads` beside it for side-by-side comparison and correction.
 */
function useTodayMail(): {
  mail: readonly ChatSummary[];
  regular: ReadonlySet<string>;
  emailThreads: readonly ConvexConversation[];
  emailThreadsStatus: EmailThreadsStatus;
  loadMoreEmailThreads: (numItems: number) => void;
} {
  const { isAuthenticated } = useConvexAuth();
  const fallenBack = useSideBySideFallenBack();
  const copyStatus = useCopyStatus();
  // Follow the device copy immediately (even offline / before Convex auth lands), just like useConvexChats.
  const copyAnswer = useCopyFollow(!fallenBack ? EMAIL_THREADS_QUESTION : null);
  const overlays = useCopyOverlays();
  const rawCopyRows = !fallenBack && copyAnswer?.complete ? (copyAnswer.value as ConvexConversation[]) : null;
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

  const usingCopy = useMemo(() => {
    if (!copyRows) return false;
    if (!isAuthenticated || status === "LoadingFirstPage") return true;
    const comparable = status !== "Exhausted" && copyRows.length > results.length
      ? copyRows.slice(0, results.length)
      : copyRows;
    return shouldUseCopy({
      key: "emailThreads",
      conversationIds: comparable.map((row) => row._id),
      platforms: ["gmail"],
      copyValue: comparable,
      liveValue: results,
      ready: copyStatus.caughtUp,
    });
  }, [copyRows, isAuthenticated, status, results, copyStatus.caughtUp]);

  // A difference corrects the threads the server has answered for. The rest of the inbox stays, or the list would drop
  // to its first page for a moment on every new email.
  const correcting = !usingCopy && copyRows !== null && results.length > 0 && status !== "Exhausted";
  // While a read is on its way, Convex hands these threads over anew with every answer to anything. What still says the
  // same stays the same object: the list pane, Mail and the composer hang off this, and drew again for each one.
  const [sameRow] = useState(() => sharedBy((row: ConvexConversation) => row._id, (row) => row));
  const emailThreads = useSameList(useMemo(
    () => (usingCopy && copyRows ? copyRows : correcting && copyRows ? withOlder(results, copyRows) : results).map(sameRow),
    [usingCopy, correcting, copyRows, results, sameRow],
  ));
  const showsCopy = usingCopy || correcting;
  const emailThreadsStatus: EmailThreadsStatus = showsCopy ? "Exhausted" : status;
  // What Mail would have loaded without the copy, which holds the whole inbox at once. Today ranks these (CONTEXT.md,
  // Today's platforms), or an old unanswered email would join it.
  const loaded = useMemo(() => emailThreads.slice(0, counted), [emailThreads, counted]);
  const [summaryOf] = useState(() => sharedBy((row: ConvexConversation) => row._id, conversationToChat));
  const mail = useSameList(useMemo(() => loaded.filter((row) => inLens(row, "people")).map(summaryOf), [loaded, summaryOf]));
  // Images load without asking for a sender with three of them. Counting the whole inbox would let more senders see that
  // an email was opened.
  const senders = useSameList(useMemo(() => [...regularSenders(loaded)].sort(), [loaded]));
  const regular = useMemo(() => new Set(senders), [senders]);
  const shownCount = emailThreads.length;
  const loadMoreEmailThreads = useLatest((numItems: number) => {
    if (showsCopy) return setCounted((held) => (held < shownCount ? held + numItems : held));
    if (status !== "CanLoadMore") return;
    setCounted((held) => held + numItems);
    loadMore(numItems);
  });
  return { mail, regular, emailThreads, emailThreadsStatus, loadMoreEmailThreads };
}

const OUTSIDE: TodayContextValue = {
  day: "",
  dayStart: 0,
  view: undefined,
  request: async () => undefined,
  mail: NO_MAIL,
  regularSenders: new Set(),
  emailThreads: NO_THREADS,
  emailThreadsStatus: "Exhausted",
  loadMoreEmailThreads: NOOP_LOAD,
};

export function useToday(): TodayContextValue {
  return useContext(TodayContext) ?? OUTSIDE;
}

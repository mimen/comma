import { useConvex, useQuery } from "convex/react";
import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { todayWindow } from "@shared/today";
import type { ChatSummary } from "@shared/types";
import { conversationToChat, type ConvexConversation } from "@/lib/convex-adapters";
import { todayApi } from "@/lib/convex-api";
import { applyCopyEmailOverlays, useCopyOverlays } from "@/lib/copy-overlays";
import { useAnswer } from "@/lib/copy-start";
import { inLens, regularSenders } from "@/lib/mail-lens";
import { sameList, sharedBy } from "@/lib/same-rows";
import { toTodayView, type TodayMode, type TodayView } from "@/lib/today";
import { useLatest } from "./use-latest";
import {
  getCachedTodayRow,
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
  /** Shared Mail inbox threads feed. */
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
  // The ranking saved here, until the server's lands. Without one Today shows the newest first, as without a saved list.
  const readSaved = () => getCachedTodayRow(day);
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

/** Mail and Today share the same inbox and agree about how many threads count toward Today's ranking. */
function useTodayMail(): InboxParts & Pick<TodayContextValue, "emailThreadsStatus" | "loadMoreEmailThreads"> {
  "use no memo";
  const [counted, setCounted] = useState(MAIL_PAGE);
  const answer = useAnswer({ ask: "emailThreads", count: counted });
  const [held, setHeld] = useState(answer);
  if (answer && answer !== held) setHeld(answer);
  const shown = answer ?? held;
  const rawRows = shown?.value ? (shown.value as ConvexConversation[]) : null;
  const overlays = useCopyOverlays();
  const rows = useMemo(() => applyCopyEmailOverlays(rawRows, overlays) ?? EMPTY_INBOX.emailThreads, [rawRows, overlays]);
  const emailThreadsStatus: EmailThreadsStatus = !shown ? "LoadingFirstPage"
    : !answer?.complete ? "LoadingMore" : answer.more ? "CanLoadMore" : "Exhausted";
  const [partsOf] = useState(inboxParts);
  const parts = partsOf(rows, counted);
  const loadMoreEmailThreads = useLatest((numItems: number) => {
    if (emailThreadsStatus === "CanLoadMore" || (emailThreadsStatus === "Exhausted" && counted < rows.length)) {
      setCounted(counted + numItems);
    }
  });
  return useMemo(() => ({ ...parts, emailThreadsStatus, loadMoreEmailThreads }), [parts, emailThreadsStatus, loadMoreEmailThreads]);
}

export const useToday = (): TodayContextValue => useContext(TodayContext);

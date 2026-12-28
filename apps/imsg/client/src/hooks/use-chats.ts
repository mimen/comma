import { useQuery } from "convex/react";
import { createElement, useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { agentApi } from "@/lib/agent-api";
import { conversationToChat, type ConvexConversation, withAgents, withDrafts, withTalk } from "@/lib/convex-adapters";
import { applyCopyOverlays, useCopyOverlays } from "@/lib/copy-overlays";
import { useAnswer, useIsOld } from "@/lib/copy-start";
import { commaApi, talkItemsApi } from "@/lib/convex-api";
import { usePendingRenames } from "@/lib/pending-renames";
import { useDirectoryWithPendingSends } from "@/lib/pending-sends";
import { useAgentSettings } from "@/lib/settings";
import { listCounts } from "@/lib/list-counts";
import { sharedBy } from "@/lib/same-rows";
import { matchesFilters } from "@shared/chat-state";
import type { ChatSummary, StateCounts, StateFilter, TypeFilter } from "@shared/types";
import { ChatDirectoryContext, useChatDirectory } from "./use-chat-directory";
import { useOffline } from "./use-offline";
import { useSameList } from "./use-same-list";

interface UseChatsResult {
  chats: ChatSummary[];
  /** The unfiltered universe — search-mode input. */
  allChats: ChatSummary[];
  counts: StateCounts | null;
  loading: boolean;
  /** "behind": connected, but something on screen comes from a copy that is behind. Sending works. */
  error: "offline" | "behind" | null;
  refresh: () => void;
}

const CONVERSATIONS_QUESTION = { ask: "conversations" } as const;

/** Only ChatDirectoryProvider follows the list. The rest of the app reads the directory. */
export function useConvexChats(): { chats: ChatSummary[] | null } {
  const answer = useAnswer(CONVERSATIONS_QUESTION);
  const overlays = useCopyOverlays();
  const rows = answer ? (answer.value as ConvexConversation[]) : null;
  const [summaryOf] = useState(() => sharedBy((row: ConvexConversation) => row._id, conversationToChat));
  const chats = useMemo(() => applyCopyOverlays(rows, overlays)?.map(summaryOf) ?? null, [rows, overlays, summaryOf]);
  return { chats: useSameList(chats) };
}

/**
 * Owns the app's one listConversations subscription. Each paginated query carries its own id,
 * so every hook that subscribed separately re-read all ~1,000 conversations, and a thread open
 * that mounted another held the thread's first query behind a second-long list page.
 */
export function ChatDirectoryProvider({ children }: { readonly children: ReactNode }) {
  const { chats: conversations } = useConvexChats();
  // A separate subscription: draft writes as the user types must not re-run listConversations pages.
  const drafts = useQuery(commaApi.listDrafts, {});
  const talk = useQuery(talkItemsApi.listOpen, {});
  const { agentPane } = useAgentSettings();
  const agentChats = useQuery(agentApi.listAgentChats, agentPane ? {} : "skip");
  const drafted = useMemo(() => conversations && drafts ? withDrafts(conversations, drafts) : conversations, [conversations, drafts]);
  const talked = useMemo(() => drafted && talk ? withTalk(drafted, talk) : drafted, [drafted, talk]);
  const chats = useSameList(useMemo(() => talked && agentChats ? withAgents(talked, agentChats) : talked, [talked, agentChats]));
  const shown = usePendingRenames(useDirectoryWithPendingSends(chats));
  return createElement(ChatDirectoryContext.Provider, { value: shown }, children);
}

/**
 * Fetches the complete chat list once and filters locally — filter/lens
 * switches are pure computation, no network.
 */
export function useChats(state: StateFilter, type: TypeFilter, freezeMembership = true, held: string | null = null): UseChatsResult {
  const directory = useChatDirectory();
  const all = useMemo(() => directory ?? [], [directory]);
  const loading = directory === null;
  const refresh = useCallback(() => undefined, []);
  const old = useIsOld();
  const offline = useOffline(old);
  const error = offline ? "offline" : old ? "behind" : null;

  // Passive review lenses (Unread, Settled) freeze membership so an item does
  // not jump while it is being inspected. The active triage queues enumerated
  // below must not: replying and Settle are defined to clear To review /
  // Waiting immediately.
  const frozenRef = useRef<{ state: StateFilter; guids: Set<string> }>({
    state,
    guids: new Set(),
  });
  const chats = useMemo(() => {
    if (state === "all" || state === "unresponded" || state === "waiting" || state === "drafts" || state === "talk" || state === "agents" || state === "snoozed" || !freezeMembership) {
      frozenRef.current = { state, guids: new Set() };
      return all.filter((c) => c.conversationId === held || matchesFilters(c, state, type));
    }
    if (frozenRef.current.state !== state) frozenRef.current = { state, guids: new Set() };
    const frozen = frozenRef.current.guids;
    return all.filter((c) => {
      if (matchesFilters(c, state, type)) {
        frozen.add(c.conversationId);
        return true;
      }
      return frozen.has(c.conversationId) && matchesFilters(c, "all", type);
    });
  }, [all, state, type, freezeMembership, held]);
  // Unknown, not zero, until the first list arrives: a zero would paint and then jump.
  const counts = useMemo(() => (directory === null ? null : listCounts(all, type)), [directory, all, type]);

  return { chats, allChats: all, counts, loading, error, refresh };
}

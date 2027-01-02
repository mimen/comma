import { WANTS_YOU } from "@shared/agent-attention";
import { matchesFilters, settleActionFor, settleLeavesLens } from "@shared/chat-state";
import { useQuery } from "convex/react";
import Reanimated, { useAnimatedStyle, useReducedMotion, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import type { ChatSummary, ConversationId, StateFilter, TypeFilter } from "@shared/types";
import { router, useGlobalSearchParams, usePathname } from "expo-router";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, type JSX, type ReactNode } from "react";
import { Platform, View } from "react-native";

import { ConversationListPane } from "@/components/conversation-list-pane";
import { useDesktopShellContext, useDesktopShellState } from "@/components/desktop-shell-context";
import { DesktopSplit } from "@/components/desktop-split";
import { SelectionEmpty, UnavailableState } from "@/components/empty-state";
import { EmailReader, TalkPersonDetail, ThreadBeside, ThreadView, UnknownSenderBanner } from "@/components/lazy-surfaces";
import { useAgentEnabled } from "@/hooks/use-agent";
import { useConversation } from "@/hooks/use-chat-directory";
import { useChats } from "@/hooks/use-chats";
import { useInboxMail } from "@/hooks/use-inbox-mail";
import { type JumpTarget } from "@/hooks/use-messages";
import { Springs } from "@/constants/springs";
import { useTheme } from "@/hooks/use-theme";
import { onTriageSettling, settleAllChats, toggleSettleChat } from "@/hooks/use-triage-actions";
import { advanceTarget, publishQueuePosition, queuePosition, useRenderedOrder } from "@/hooks/use-queue-position";
import { traceTriage } from "@/lib/triage-trace";
import { openAgentPane } from "@/lib/agent-pane";
import { goBackOrHome } from "@/lib/back-navigation";
import { nextInCatchUp } from "@/lib/catch-up";
import { endCatchUp, getCatchUp, passOn, startCatchUp, trackCatchUp, useCatchUp } from "@/lib/catch-up-session";
import { useActionSheet } from "@/lib/action-sheet";
import { markChatUnread, undoLastAction } from "@/lib/chat-actions";
import { commaApi, talkItemsApi } from "@/lib/convex-api";
import { openDeferMenu, snoozeToTomorrow } from "@/lib/later";
import { DEFAULT_INBOX_FILTERS, desktopInboxTitle, type HeldRow, type InboxFilters, type OpenTalkPerson } from "@/lib/inbox-model";
import {
  getListAdapter,
  isListMode,
  requestFocus,
  runEscapeClosers,
  setKeyboardRuntime,
  setListMode,
} from "@/lib/keyboard/controller";
import { markOpenStart } from "@/lib/open-timing";
import { lensFilters } from "@/lib/palette/saved-views";
import { conversationRoute, onSelectChat, type Selection } from "@/lib/selection";
import { playReceive } from "@/lib/sounds";
import { useReceiveSound } from "@/hooks/use-receive-sound";
import { openThreadSearch } from "@/lib/thread-search";
import { showToast } from "@/lib/toast";

/** The lenses where a reply or a settle moves straight on to the next conversation. */
const ADVANCING: ReadonlySet<StateFilter> = new Set(["unresponded", "unread"]);

const NO_CHATS: readonly ChatSummary[] = [];

function selectionOf(chat: ChatSummary): Selection {
  return { conversationId: chat.conversationId, name: chat.displayName, isGroup: chat.isGroup };
}

export function MessagesWorkspace({
  active,
  wide,
}: {
  readonly active: boolean;
  readonly wide: boolean;
}): JSX.Element {
  const theme = useTheme();
  const shell = useDesktopShellContext();
  const { closeTopSurface, closeUtility, dispatch, openHelp, openPalette, registerMessagesActions, store } = shell;
  const utilityOpen = useDesktopShellState((state) => state.utility?.workspace === "messages");
  const agentOpen = useDesktopShellState((state) => state.utility?.kind === "agent" && state.utility.workspace === "messages");
  const shellSelection = useDesktopShellState((state) => state.messages.selection);
  const agentEnabled = useAgentEnabled();
  const showSheet = useActionSheet();
  const [state, setState] = useState<StateFilter>("unresponded");
  const [type, setType] = useState<TypeFilter>(DEFAULT_INBOX_FILTERS.type);
  const [selectedId, setSelectedId] = useState<ConversationId | null>(() => (wide ? shellSelection?.conversationId ?? null : null));
  const [selectedTalkPersonId, setSelectedTalkPersonId] = useState<string | null>(null);
  // "reply" focuses the composer and marks read; "preview" (glide j/k) does neither.
  const [selectionIntent, setSelectionIntent] = useState<"reply" | "preview">(() => (wide && shellSelection ? shellSelection.intent : "reply"));
  const [jumpTarget, setJumpTarget] = useState<JumpTarget | null>(() => (wide ? shellSelection?.jumpTarget ?? null : null));
  // Route-originated shell state hydrates local selection during render, avoiding an extra effect pass.
  const [prevShellSelection, setPrevShellSelection] = useState(wide ? shellSelection : null);
  if (wide && shellSelection !== prevShellSelection) {
    setPrevShellSelection(shellSelection);
    if (
      shellSelection &&
      (shellSelection.conversationId !== selectedId ||
        shellSelection.jumpTarget?.guid !== jumpTarget?.guid ||
        shellSelection.jumpTarget?.dateCreated !== jumpTarget?.dateCreated)
    ) {
      setJumpTarget(shellSelection.jumpTarget ?? null);
      setSelectionIntent(shellSelection.intent);
      setSelectedId(shellSelection.conversationId);
      setSelectedTalkPersonId(null);
    }
  }
  const selectedChat = useConversation(selectedId);
  const selected = selectedChat ?? null;
  const talkPeopleQuery = useQuery(talkItemsApi.listOpenPeople, {});
  const talkPeople = useMemo(() => talkPeopleQuery ?? [], [talkPeopleQuery]);
  const pendingDraftsQuery = useQuery(commaApi.listPendingDrafts, {});
  const pendingDrafts = useMemo(() => pendingDraftsQuery ?? [], [pendingDraftsQuery]);
  const openPendingDraft = useCallback((draft: { draftId: string }) => {
    router.push({ pathname: "/new-chat", params: { draftId: draft.draftId } });
  }, []);
  const selectedTalkPerson = useMemo(
    () => (selectedTalkPersonId ? talkPeople.find((person) => person.personId === selectedTalkPersonId) ?? null : null),
    [selectedTalkPersonId, talkPeople],
  );
  // The conversation auto-advance opened. Only it slides in; a click cuts as before.
  const [advanced, setAdvanced] = useState<{ conversationId: ConversationId; from: string } | null>(null);
  // The open conversation keeps its slot in Unanswered or Unread after a reply or a read, until it is
  // left or settled; otherwise the row vanished under the cursor mid-reply.
  const [held, setHeld] = useState<HeldRow | null>(null);
  const { mail } = useInboxMail();
  const { chats, allChats, listed, loading, error, refresh } = useChats(state, type, !wide, wide ? held?.conversationId ?? null : null, mail);

  // Opening a conversation whose agent wants the user opens its pane, as does any pick in the Agents
  // lens. Focus stays where the open put it, so j/k keeps walking the list. Any pane already open stays put.
  const maybeAutoOpenAgent = useCallback((agent: ChatSummary["agent"] | undefined): void => {
    const shell = store.getState();
    if (!wide || !agentEnabled || shell.utility !== null) return;
    if (!active && shell.activeWorkspace !== "messages") return;
    const currentState = shell.messages.filters.state;
    if (agent && (currentState === "agents" || WANTS_YOU.has(agent.attention))) {
      dispatch({ type: "utility/toggled", utility: { kind: "agent", workspace: "messages" } });
    }
  }, [wide, active, agentEnabled, dispatch, store]);

  // Wide selection has one synchronous write path. Previously local state and
  // DesktopShell mirrored each other in opposing effects; clicking B while A
  // was selected made both effects publish their stale side and swap A/B every
  // commit.
  const commitChatSelection = useCallback((
    selection: Selection,
    intent: "reply" | "preview",
    target: JumpTarget | null = null,
    agent?: ChatSummary["agent"],
  ): void => {
    if (selection.conversationId !== store.getState().messages.selection?.conversationId) markOpenStart(selection.conversationId);
    setJumpTarget(target);
    setSelectionIntent(intent);
    setSelectedId(selection.conversationId);
    setSelectedTalkPersonId(null);
    dispatch({
      type: "messages/chat-selected",
      selection: {
        conversationId: selection.conversationId,
        ...(selection.name ? { name: selection.name } : {}),
        ...(selection.isGroup !== undefined ? { isGroup: selection.isGroup } : {}),
        jumpTarget: target ?? undefined,
        intent,
      },
    });
    maybeAutoOpenAgent(agent);
  }, [dispatch, maybeAutoOpenAgent, store]);

  useReceiveSound(loading ? null : allChats, playReceive);

  const handleSelectChatEvent = useEffectEvent((selection: Selection) => {
    const agent = allChats.find((chat) => chat.conversationId === selection.conversationId)?.agent;
    commitChatSelection(selection, "reply", selection.jumpTarget ?? null, agent);
    router.replace(conversationRoute(selection.conversationId, selection.jumpTarget));
  });

  const handleShellSelectionChange = useEffectEvent((conversationId: ConversationId) => {
    const agent = allChats.find((chat) => chat.conversationId === conversationId)?.agent;
    maybeAutoOpenAgent(agent);
  });

  // Wide-mode overlays (and the Contacts tab's "message them" action)
  // publish chats to open here instead of navigating. Also watch route-driven
  // shell selection changes (e.g. Forward or browser back/forward) so an agent
  // wanting attention auto-opens its pane.
  useEffect(() => {
    if (!wide) return;
    let lastConversationId = store.getState().messages.selection?.conversationId ?? null;
    const offSelectChat = onSelectChat(handleSelectChatEvent);
    const offStore = store.subscribe(() => {
      const nextId = store.getState().messages.selection?.conversationId ?? null;
      if (nextId === lastConversationId) return;
      lastConversationId = nextId;
      if (nextId !== null) handleShellSelectionChange(nextId);
    });
    return () => {
      offSelectChat();
      offStore();
    };
  }, [wide, store]);

  const applyStateAction = useEffectEvent((next: StateFilter) => {
    endCatchUp();
    const nextType = lensFilters(next, DEFAULT_INBOX_FILTERS.type).type;
    setState(next);
    setType(nextType);
    if (next !== "talk") setSelectedTalkPersonId(null);
    dispatch({ type: "messages/filters-changed", filters: { state: next, type: nextType } });
  });
  const applyTypeAction = useEffectEvent((next: TypeFilter) => {
    setType(next);
    dispatch({ type: "messages/filters-changed", filters: { state, type: next } });
  });
  const closeSelected = (): void => {
    setSelectedId(null);
    setSelectedTalkPersonId(null);
    dispatch({ type: "messages/chat-settled" });
    router.replace("/");
  };
  const clearSelectionAction = useEffectEvent(() => {
    traceTriage({ kind: "clear", via: "clearSelection" });
    closeSelected();
  });
  const openChatAction = useEffectEvent((chat: ChatSummary) => {
    commitChatSelection(selectionOf(chat), "reply", null, chat.agent);
    router.replace(conversationRoute(chat.conversationId));
  });
  const refreshAction = useEffectEvent(() => refresh());

  useEffect(() => {
    if (!wide) return;
    registerMessagesActions({
      // A lens the palette opens takes its own remembered People filter, as a tab click does.
      applyState: applyStateAction,
      applyType: applyTypeAction,
      clearSelection: clearSelectionAction,
      openChat: openChatAction,
      refresh: refreshAction,
    });
    return () => registerMessagesActions(null);
  }, [registerMessagesActions, wide]);

  const openChat = useCallback((chat: ChatSummary): void => {
    setSelectedTalkPersonId(null);
    if (wide) {
      commitChatSelection(selectionOf(chat), "reply", null, chat.agent);
      router.replace(conversationRoute(chat.conversationId));
      setListMode(false);
      requestFocus("composer");
      return;
    }
    router.push(conversationRoute(chat.conversationId));
  }, [wide, commitChatSelection]);

  // Every row holds this, so it asks the store what is open instead of changing with it, which drew all the rows again.
  const openTalkPerson = useCallback((person: OpenTalkPerson): void => {
    setSelectedTalkPersonId(person.personId);
    if (wide) {
      setSelectedId(null);
      if (store.getState().messages.selection !== null) {
        dispatch({ type: "messages/chat-settled" });
        router.replace("/");
      }
      setListMode(false);
    }
  }, [wide, dispatch, store]);

  // Auto-advance (round4 ux.md daily loop): in Unanswered and Unread, a settle moves straight on to
  // the next conversation in the order the list renders, with the composer focused.
  const order = useRenderedOrder() ?? NO_CHATS;
  useEffect(() => {
    if (!wide || !active) return;
    publishQueuePosition(queuePosition(order, selected?.conversationId));
    return () => publishQueuePosition(null);
  }, [active, order, selected?.conversationId, wide]);
  // The neighbor is remembered while the open conversation is still in the lens: by the time
  // a send's echo or a settle lands, the conversation has already left Unanswered.
  const [rememberedNext, setRememberedNext] = useState<{ forId: ConversationId; lens: StateFilter; next: ChatSummary | null } | null>(null);
  if (selected && order.some((chat) => chat.conversationId === selected.conversationId)) {
    const candidate = advanceTarget(order, selected.conversationId);
    if (
      rememberedNext?.forId !== selected.conversationId ||
      rememberedNext.lens !== state ||
      rememberedNext.next?.conversationId !== candidate?.conversationId
    ) {
      setRememberedNext({ forId: selected.conversationId, lens: state, next: candidate });
    }
  }
  const nextTarget =
    selected && rememberedNext?.forId === selected.conversationId && rememberedNext.lens === state
      ? rememberedNext.next
      : null;

  // Recompute the held row synchronously when selection or lens changes (not when list data updates).
  const [heldKey, setHeldKey] = useState<{ selectedId: ConversationId | null; state: StateFilter; type: TypeFilter }>({
    selectedId: null,
    state: "unresponded",
    type: DEFAULT_INBOX_FILTERS.type,
  });
  if (heldKey.selectedId !== selectedId || heldKey.state !== state || heldKey.type !== type) {
    setHeldKey({ selectedId, state, type });
    const chat = ADVANCING.has(state) ? listed.find((c) => c.conversationId === selectedId) : undefined;
    setHeld(chat && matchesFilters(chat, state, type) ? { conversationId: chat.conversationId, at: chat.lastMessage?.dateCreated ?? 0 } : null);
  }
  // A new message in it moves it up like any other, and that is the slot a reply then keeps.
  const heldLast = held ? listed.find((c) => c.conversationId === held.conversationId)?.lastMessage : undefined;
  if (held && heldLast && !heldLast.isFromMe && heldLast.dateCreated > held.at) setHeld({ ...held, at: heldLast.dateCreated });

  // A phone thread is a pushed route, not a selection: settling the one on screen replaces it with the next.
  // PhoneThread reads the route, so a desk route change does not re-render this workspace.
  const phoneThreadRef = useRef<ConversationId | null>(null);
  const setPhoneThread = useCallback((id: ConversationId | null) => { phoneThreadRef.current = id; }, []);

  // Catch up moves on by itself once the open conversation is handled, however it was: a reply, a settle, a snooze or a
  // pass. The list is what says so, so an undo puts the conversation back among the ones left.
  const catchUp = useCatchUp();
  const trackSitting = useEffectEvent((): void => {
    const justHandled = trackCatchUp(listed);
    const open = wide ? selectedId : phoneThreadRef.current;
    const sitting = getCatchUp();
    if (!sitting || !open || !justHandled.includes(open)) return;
    const nextId = nextInCatchUp(sitting.items, sitting.done, open);
    const next = listed.find((chat) => chat.conversationId === nextId);
    traceTriage({ kind: "advance", from: open, to: nextId, reason: "catch up" });
    if (!wide) {
      if (next) router.replace(conversationRoute(next.conversationId));
      else goBackOrHome(router);
      return;
    }
    if (!next) return closeSelected();
    setAdvanced({ conversationId: next.conversationId, from: selected?.displayName ?? "" });
    openChat(next);
  });
  useEffect(() => {
    if (catchUp && !loading) trackSitting();
  }, [catchUp, listed, loading]);
  const beginCatchUp = (): void => {
    const first = startCatchUp(listed)[0];
    const chat = wide && first ? listed.find((row) => row.conversationId === first.conversationId) : undefined;
    if (chat) openChat(chat);
  };
  /** Several settled together move nowhere: an open conversation among them closes. */
  const settleMany = (targets: readonly { chat: ChatSummary; anchor: string }[]): void => {
    if (targets.some(({ chat }) => chat.conversationId === selectedId)) closeSelected();
    void settleAllChats(targets);
  };
  const passSelected = useEffectEvent(() => {
    const sitting = getCatchUp();
    if (!selected || !sitting?.items.some((item) => item.conversationId === selected.conversationId)) {
      showToast("Pass works in Catch up");
      return;
    }
    passOn(selected.conversationId);
  });

  const handleTriageSettling = useEffectEvent((conversationId: ConversationId): void => {
    setHeld((current) => (current?.conversationId === conversationId ? null : current));
    if (catchUp) return;
    if (!ADVANCING.has(state)) return traceTriage({ kind: "advance", from: conversationId, to: null, reason: `lens ${state}` });
    if (!wide) {
      if (phoneThreadRef.current !== conversationId) return traceTriage({ kind: "advance", from: conversationId, to: null, reason: "thread not open" });
      const next = advanceTarget(order, conversationId);
      if (!next || next.conversationId === conversationId) return traceTriage({ kind: "advance", from: conversationId, to: null, reason: next ? "next is self" : "no next" });
      traceTriage({ kind: "advance", from: conversationId, to: next.conversationId, reason: "ok" });
      router.replace(conversationRoute(next.conversationId));
      return;
    }
    if (selected?.conversationId !== conversationId) return traceTriage({ kind: "advance", from: conversationId, to: null, reason: `selected ${selected?.conversationId.slice(-6) ?? "none"}` });
    const next = nextTarget;
    if (!next || next.conversationId === conversationId) return traceTriage({ kind: "advance", from: conversationId, to: null, reason: next ? "next is self" : "no next" });
    traceTriage({ kind: "advance", from: conversationId, to: next.conversationId, reason: "ok" });
    setAdvanced({ conversationId: next.conversationId, from: selected.displayName });
    openChat(next);
  });
  useEffect(() => onTriageSettling(handleTriageSettling), []);

  /** Glide-mode j/k: show the thread, keep list focus, don't mark read. */
  const previewChat = useCallback((chat: ChatSummary): void => {
    commitChatSelection(selectionOf(chat), "preview", null, chat.agent);
  }, [commitChatSelection]);

  const handleFiltersChange = useCallback((filters: InboxFilters): void => {
    setState(filters.state);
    setType(filters.type);
    if (filters.state !== "talk") setSelectedTalkPersonId(null);
    dispatch({ type: "messages/filters-changed", filters });
  }, [dispatch]);

  const openNewMessage = (): void => router.push("/new-chat");

  // Keyboard system (docs/keyboard-design.md, Slice 2): compose-first with an
  // Esc-entered glide mode. Handlers read latest state via useEffectEvent so the
  // runtime stays installed without ref-mirroring effects or React Compiler bailouts.
  const findInConversation = useEffectEvent(() => {
    if (selected) openThreadSearch();
  });
  const settleSelected = useEffectEvent(() => {
    if (!selected) {
      showToast("Select a conversation first");
      return;
    }
    const action = settleActionFor(selected);
    traceTriage({ kind: "settle-key", conversationId: selected.conversationId, lens: state, action, next: nextTarget?.conversationId ?? null });
    void toggleSettleChat(selected);
    if (catchUp) return;
    const advances = action === "settle" && ADVANCING.has(state);
    if (!advances && settleLeavesLens(action, state)) getListAdapter()?.selectNeighborOf(selected.conversationId);
  });
  const markUnreadSelected = useEffectEvent(() => {
    if (!selected) {
      showToast("Select a conversation first");
      return;
    }
    markChatUnread(selected, () => showToast("Marked unread — ⌘⇧Z to undo"));
  });
  const deferSelected = useEffectEvent((kind: "later" | "followUp" | "tomorrow") => {
    if (!selected) {
      showToast("Select a conversation first");
      return;
    }
    const leaves = !catchUp && kind !== "followUp" && state !== "all" && state !== "drafts" && state !== "talk";
    const onPicked = leaves ? () => getListAdapter()?.selectNeighborOf(selected.conversationId) : undefined;
    if (kind === "tomorrow") {
      snoozeToTomorrow(selected);
      onPicked?.();
      return;
    }
    openDeferMenu(showSheet, selected, kind, { onPicked });
  });
  const toggleDetails = useEffectEvent(() => {
    if (!selected) return;
    dispatch({
      type: "utility/toggled",
      utility: { kind: "chat-info", workspace: "messages", conversationId: selected.conversationId },
    });
  });
  const openAgent = useEffectEvent(() => {
    if (selected && agentEnabled) openAgentPane(selected.conversationId);
  });
  const handleEscape = useEffectEvent(() => {
    if (closeTopSurface() || runEscapeClosers()) return;
    if (agentOpen) {
      const focused = globalThis.document.activeElement;
      closeUtility();
      if (focused instanceof HTMLElement && focused.closest("[data-agent-pane]")) requestFocus("composer");
      return;
    }
    if (getListAdapter()?.clearSearch()) return;
    if (!isListMode()) {
      const activeElement = globalThis.document.activeElement;
      if (activeElement instanceof HTMLElement) activeElement.blur();
      setListMode(true);
      return;
    }
    if (utilityOpen) return closeUtility();
  });
  const handleClosePanel = useEffectEvent((): boolean => {
    if (closeTopSurface() || runEscapeClosers()) return true;
    if (getListAdapter()?.clearSearch()) return true;
    if (utilityOpen) {
      closeUtility();
      return true;
    }
    if (selectedTalkPerson) {
      setSelectedTalkPersonId(null);
      return true;
    }
    if (selected) {
      traceTriage({ kind: "clear", via: "closePanel" });
      setSelectedId(null);
      dispatch({ type: "messages/chat-settled" });
      router.replace("/");
      return true;
    }
    return false;
  });

  useEffect(() => {
    if (Platform.OS !== "web" || !wide || !active) return;
    setKeyboardRuntime({
      openPalette,
      openNewMessage,
      openHelp,
      moveSelection: (delta) => {
        setListMode(true);
        getListAdapter()?.move(delta);
      },
      activateSelection: () => getListAdapter()?.activate(),
      findInConversation,
      settleSelected,
      markUnreadSelected,
      deferSelected,
      passSelected,
      toggleDetails,
      openAgent,
      focusListSearch: () => getListAdapter()?.focusSearch(),
      undoLast: () => showToast(undoLastAction() ? "Undone" : "Nothing to undo"),
      escape: handleEscape,
      closePanel: handleClosePanel,
    });
    return () => {
      setKeyboardRuntime(null);
      setListMode(false);
    };
  }, [active, wide, openHelp, openPalette]);

  const lensLabel = catchUp ? "Catch up" : desktopInboxTitle({ state, type });
  const list = (
    <ConversationListPane
      chats={chats}
      allChats={allChats}
      listed={listed}
      filters={{ state, type }}
      loading={loading}
      offline={error === "offline"}
      behind={error === "behind"}
      wide={wide}
      active={active}
      selectedId={wide ? selected?.conversationId : undefined}
      talkPeople={talkPeople}
      pendingDrafts={pendingDrafts}
      selectedTalkPersonId={wide ? selectedTalkPerson?.personId ?? null : null}
      held={wide ? held : null}
      catchUp={catchUp}
      onCatchUp={beginCatchUp}
      onLeaveCatchUp={endCatchUp}
      onSettleMany={settleMany}
      onFiltersChange={handleFiltersChange}
      onOpenChat={openChat}
      onOpenTalkPerson={openTalkPerson}
      onOpenPendingDraft={openPendingDraft}
      onPreviewChat={previewChat}
      onRefresh={refresh}
      onNewMessage={openNewMessage}
    />
  );

  if (!wide) {
    return (
      <View style={{ flex: 1, backgroundColor: theme.background }}>
        <PhoneThread onChange={setPhoneThread} />
        {selectedTalkPerson ? (
          <TalkPersonDetail
            person={selectedTalkPerson}
            onClose={() => setSelectedTalkPersonId(null)}
          />
        ) : list}
      </View>
    );
  }

  return (
    <DesktopSplit
      list={list}
      detail={
        selectedTalkPerson ? (
          <TalkPersonDetail
            key={selectedTalkPerson.personId}
            person={selectedTalkPerson}
          />
        ) : selected ? (
          <ThreadEnter key={selected.conversationId + (jumpTarget?.guid ?? "")} animate={selected.conversationId === advanced?.conversationId}>
            {selected.route.platform === "gmail" ? <EmailReader conversationId={selected.conversationId} active={active} /> : selected.thread?.parentId ? (
              <ThreadBeside
                thread={selected}
                parentId={selected.thread.parentId}
                jumpTarget={jumpTarget}
                lensLabel={lensLabel}
                previewOnly={selectionIntent === "preview"}
                active={active}
                onClose={openChat}
              />
            ) : <ThreadView
              conversationId={selected.conversationId}
              isGroup={selected.isGroup}
              jumpTarget={jumpTarget}
              headerChat={selected}
              lensLabel={lensLabel}
              previewOnly={selectionIntent === "preview"}
              advancedFrom={selected.conversationId === advanced?.conversationId ? advanced.from : undefined}
              active={active}
            />}
            <UnknownSenderBanner key={selected.conversationId} chat={selected} />
          </ThreadEnter>
        ) : selectedId && selectedChat === null ? (
          <UnavailableState onBack={() => {
            setSelectedId(null);
            dispatch({ type: "messages/chat-settled" });
            router.replace("/");
          }} />
        ) : (
          <SelectionEmpty icon="chatbubble-ellipses-outline" message="Select a conversation" />
        )
      }
    />
  );
}

/** Reports the conversation the phone route shows, if any. */
function PhoneThread({ onChange }: { readonly onChange: (conversationId: ConversationId | null) => void }): null {
  const pathname = usePathname();
  const routeConversation = useGlobalSearchParams<{ conversationId?: ConversationId }>().conversationId;
  useEffect(() => {
    onChange(pathname.startsWith("/c/") ? routeConversation ?? null : null);
  }, [onChange, pathname, routeConversation]);
  return null;
}

/**
 * The next thread entering from 14px below on smooth (round4 motion.md, auto-advance).
 * Keyed per conversation by the caller, so each advance mounts and plays it once.
 */
function ThreadEnter({ animate, children }: { readonly animate: boolean; readonly children: ReactNode }) {
  const reduceMotion = useReducedMotion();
  const progress = useSharedValue(animate ? 0 : 1);
  useEffect(() => {
    if (!animate) return;
    progress.value = reduceMotion ? withTiming(1, { duration: 0 }) : withSpring(1, Springs.smooth);
  }, [animate, progress, reduceMotion]);
  const style = useAnimatedStyle(() => ({
    opacity: progress.value,
    transform: reduceMotion ? [] : [{ translateY: (1 - progress.value) * 14 }],
  }));
  return <Reanimated.View style={[{ flex: 1 }, style]}>{children}</Reanimated.View>;
}

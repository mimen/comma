import type { ChatSummary, ConversationId } from "@shared/types";
import { useConvexAuth, useQuery } from "convex/react";
import { router } from "expo-router";
import { memo, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Platform, Pressable, StyleSheet, Text, type TextInput, View } from "react-native";
import { MacConversationList } from "./mac-lists/mac-conversation-list";
import { NativeFlashList } from "./mac-lists/native-message-list";

import { disambiguators, type HandleTiebreak } from "@shared/address";
import { settleActionFor } from "@shared/chat-state";
import { ChatRow, type RowPick } from "./chat-row";
import { FilterChipRow, ViewTabs } from "./conversation-filters";
import { ConversationFiltersPanel, EmptyLens, PendingDraftRow, TalkPersonRow } from "./lazy-surfaces";
import { Collapse } from "./motion/collapse";
import { OfflineBar } from "./offline-bar";
import { SkeletonList } from "./skeleton-list";

import Menu08Icon from "@hugeicons/core-free-icons/Menu08Icon";
import PencilEdit02Icon from "@hugeicons/core-free-icons/PencilEdit02Icon";
import { ChromeIconButton } from "./sidebar/chrome-icon-button";
import { SidebarChrome } from "./sidebar/sidebar-chrome";
import { SidebarFooter } from "./sidebar/sidebar-footer";
import { SidebarFrame } from "./sidebar/sidebar-frame";
import { SidebarHeader } from "./sidebar/sidebar-header";
import { SidebarSearchField } from "./sidebar/sidebar-search-field";
import { SyntheticScrollThumb } from "./sidebar/synthetic-scroll-thumb";
import { CatchUpDonePanel, INBOX_ACTIONS_HEIGHT, InboxActions } from "./conversations/inbox-actions";
import { useConversationListKeyboard } from "./conversations/use-conversation-list-keyboard";
import { type ConversationListHandle, useConversationListViewport } from "./conversations/use-conversation-list-viewport";
import { useConversationSearch } from "./conversations/use-conversation-search";
import { PHONE_TAB_BAR_CLEARANCE } from "./phone-tab-bar";
import { TriageGeometry } from "@/constants/triage-theme";

import { publishRenderedOrder } from "@/hooks/use-queue-position";
import { onTriageResolved, onTriageUndo } from "@/hooks/use-triage-actions";
import { useTheme } from "@/hooks/use-theme";
import { useAppBadge } from "@/lib/app-badge";
import { useType } from "@/hooks/use-type";
import { useMinuteClock } from "@/lib/clock";
import type { CatchUp } from "@/lib/catch-up-session";
import { emptySearchText } from "@/lib/conversation-search";
import { listCounts } from "@/lib/list-counts";
import { accountsApi, commaApi } from "@/lib/convex-api";
import { usePendingScheduled } from "@/lib/pending-scheduled";
import {
  activeChips,
  checkboxCounts,
  DEFAULT_INBOX_FILTERS,
  DEFAULT_REFINEMENTS,
  deriveInboxModel,
  listModel,
  desktopInboxTitle,
  filterInbox,
  includePendingDrafts,
  includeTalkPeople,
  isTab,
  platformsInUse,
  tagsInUse,
  viewCounts,
  viewName,
  viewOf,
  VIEWS,
  type HeldRow,
  type InboxFilters,
  type InboxRow,
  type OpenTalkPerson,
  type PendingNewDraft,
  type Refinements,
} from "@/lib/inbox-model";
import {
  deleteView,
  hydrateInboxFilters,
  inboxFilterSnapshot,
  lensFilters,
  saveView,
  setLensFilters,
  subscribeInboxFilters,
  type SavedView,
} from "@/lib/palette/saved-views";
import { SIDEBAR_TITLE_HEIGHT } from "@/lib/sidebar-metrics";
import { isListMode, registerFocusTarget, requestFocus, subscribeListMode } from "@/lib/keyboard/controller";
import { keyboardDriven, subscribeKeyboardDriven } from "@/components/ui/interaction";
import { shortcutFor } from "@/lib/keyboard/registry";
import { namingOf, sharedBy } from "@/lib/same-rows";
import { useSameList } from "@/hooks/use-same-list";
import { nextLeaving, withLeaving, withoutLeaving, type LeavingRow } from "@/lib/leaving-rows";

const PENDING_SCHEDULED = new Set(["pending", "in-progress"]);
const EMPTY_TOGGLE_COUNTS = { attachments: 0, links: 0, pinned: 0, favorites: 0, settled: 0, scheduled: 0 };
const EMPTY_LIST: never[] = [];
const rowKey = (row: InboxRow): string => row.key;
const estimateInboxRowHeight = (row: InboxRow): number => (row.kind === "chat" || row.kind === "pending-draft" ? 72 : 34);

interface ConversationListPaneProps {
  chats: ChatSummary[];
  /** Unfiltered universe — what search mode searches. */
  allChats: ChatSummary[];
  /** `allChats` and the email threads from people, which the two tabs list. */
  listed: ChatSummary[];
  filters: InboxFilters;
  loading: boolean;
  offline: boolean;
  /** Connected, but something on screen is older than what the server has. */
  behind: boolean;
  wide: boolean;
  /** The Messages workspace is in front, so its lens chords are live. */
  active?: boolean;
  selectedId?: ConversationId;
  /** Open talk items for people without a Comma conversation yet. */
  talkPeople?: readonly OpenTalkPerson[];
  /** Pending new-thread drafts whose conversation does not exist yet. */
  pendingDrafts?: readonly PendingNewDraft[];
  selectedTalkPersonId?: string | null;
  /** The open conversation the workspace keeps in its slot after it is handled (desktop). */
  held?: HeldRow | null;
  /** The sitting of Catch up, whose conversations are the whole list while it lasts. */
  catchUp: CatchUp | null;
  onCatchUp: () => void;
  /** Settles the ticked rows, each on the message it showed. */
  onSettleMany: (targets: readonly { chat: ChatSummary; anchor: string }[]) => void;
  onLeaveCatchUp: () => void;
  onFiltersChange: (filters: InboxFilters) => void;
  onOpenChat: (chat: ChatSummary) => void;
  onOpenTalkPerson?: (person: OpenTalkPerson) => void;
  onOpenPendingDraft?: (draft: PendingNewDraft) => void;
  /** Glide-mode j/k selection: show the thread without focusing or marking
   * read. Required — keyboard moves must never fall back to opening. */
  onPreviewChat: (chat: ChatSummary) => void;
  onRefresh: () => void;
  onNewMessage: () => void;
}

export function ConversationListPane({
  chats,
  allChats,
  listed,
  filters,
  loading,
  offline,
  behind,
  wide,
  active = true,
  selectedId,
  talkPeople,
  pendingDrafts,
  selectedTalkPersonId = null,
  held = null,
  catchUp,
  onCatchUp,
  onLeaveCatchUp,
  onSettleMany,
  onFiltersChange,
  onOpenChat,
  onOpenTalkPerson,
  onOpenPendingDraft,
  onPreviewChat,
  onRefresh,
  onNewMessage,
}: ConversationListPaneProps) {
  const theme = useTheme();
  const type = useType();
  const iosMobile = Platform.OS === "ios" && !wide;
  const search = useConversationSearch({ filters, onFiltersChange });
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterMounted, setFilterMounted] = useState(false);
  const [filterAnchor, setFilterAnchor] = useState<{ x: number; y: number; width: number; height: number } | null>(null);
  const store = useSyncExternalStore(subscribeInboxFilters, inboxFilterSnapshot, inboxFilterSnapshot);

  // Refinements belong to the lens; People is the workspace's type lens, remembered per lens too.
  const refinements: Refinements = store.byLens[filters.state]?.refinements ?? DEFAULT_REFINEMENTS;
  const setRefinements = useCallback((next: Refinements) => {
    setLensFilters(filters.state, { type: filters.type, refinements: next });
  }, [filters.state, filters.type]);
  const setType = useCallback((type: InboxFilters["type"]) => {
    setLensFilters(filters.state, { type, refinements });
    onFiltersChange({ ...filters, type });
  }, [filters, refinements, onFiltersChange]);
  const selectLens = useCallback((lens: InboxFilters["state"]) => {
    const remembered = lensFilters(lens, DEFAULT_INBOX_FILTERS.type);
    onLeaveCatchUp();
    setPicked(null);
    search.applyFilters({ state: lens, type: remembered.type });
  }, [onLeaveCatchUp, search]);
  // Once the remembered filters load, the lens on screen takes its own People filter without wiping an active search.
  const syncHydratedLens = useEffectEvent(() => {
    const remembered = lensFilters(filters.state, DEFAULT_INBOX_FILTERS.type);
    if (remembered.type !== filters.type) onFiltersChange({ ...filters, type: remembered.type });
  });
  useEffect(() => { void hydrateInboxFilters().then(() => syncHydratedLens()); }, []);
  // The rows ticked to settle together, each with the message it showed then; null while not selecting.
  const [picked, setPicked] = useState<ReadonlyMap<ConversationId, string> | null>(null);
  const canSelect = isTab(filters.state) && !search.active && !catchUp;
  const ticked = canSelect ? picked : null;
  const togglePick = useCallback((chat: ChatSummary): void => {
    const guid = chat.lastMessage?.guid;
    if (guid === undefined) return;
    setPicked((current) => {
      const next = new Map(current);
      if (next.get(chat.conversationId) === guid) next.delete(chat.conversationId);
      else next.set(chat.conversationId, guid);
      return next;
    });
  }, []);
  const openView = useCallback((view: SavedView) => {
    setLensFilters(view.state, { type: view.type, refinements: view.refinements });
    onLeaveCatchUp();
    search.applyFilters({ state: view.state, type: view.type });
  }, [onLeaveCatchUp, search]);
  // ⌘1..⌘9 open the views in VIEWS order, while Messages is in front. Editable-safe: a chord never types.
  const selectLensFromKey = useEffectEvent(selectLens);
  useEffect(() => {
    if (Platform.OS !== "web" || !wide || !active) return;
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      const view = VIEWS[Number(event.key) - 1];
      if (!view) return;
      event.preventDefault();
      selectLensFromKey(view.id);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [wide, active]);
  // The "Has a scheduled message" refinement drops a cancelled or sent row on the tap, like the footer count.
  const scheduledRows = usePendingScheduled(useQuery(commaApi.listScheduled, {}));
  const scheduled = useMemo(() => new Set((scheduledRows ?? [])
    .filter((row) => PENDING_SCHEDULED.has(row.status))
    .flatMap((row) => (row.conversationId ? [row.conversationId] : []))), [scheduledRows]);
  useEffect(() => {
    const stopResolved = onTriageResolved(onRefresh);
    const stopUndo = onTriageUndo(onRefresh);
    return () => {
      stopResolved();
      stopUndo();
    };
  }, [onRefresh]);
  // Wide chrome sits in the flow above the list; the phone bar floats over it.
  const topBarH = wide ? 0 : SIDEBAR_TITLE_HEIGHT + INBOX_ACTIONS_HEIGHT;
  const filterBtnRef = useRef<View>(null);

  // Desktop opens filters as a popover mounted at the button; mobile as a sheet.
  // useCallback, not a bare arrow: the compiler can't prove a render-scope
  // function that touches a ref is never called during render, and bails.
  const openFilters = useCallback((): void => {
    setFilterMounted(true);
    if (wide && filterBtnRef.current) {
      filterBtnRef.current.measureInWindow((x, y, width, height) => {
        setFilterAnchor({ x, y, width, height });
        setFilterOpen(true);
      });
    } else {
      setFilterAnchor(null);
      setFilterOpen(true);
    }
  }, [wide]);
  // Search is a MODE, not a compound filter: typing searches the FULL
  // universe, superseding the badge filters; clearing the query
  // restores the badge view untouched (docs: Gmail/Superhuman convention).
  // Policy (lens wipe, deep-search tagging, clear paths) lives in
  // useConversationSearch; this pane only renders and scrolls.
  // Universe = allChats (search spans everything); blank-query browsing uses
  // useChats' FROZEN membership so triage rows never vanish mid-pass. (The
  // remount theory that motivated a single array was disproved by the
  // Playwright trap — the blur was keyboardDismissMode.)
  const browseIds = useMemo(() => new Set(chats.map((c) => c.conversationId)), [chats]);
  // Minute resolution: ages and the Today / This week boundary move with it.
  const now = useMinuteClock();
  const refine = useMemo(() => ({ refinements, scheduled, now }), [refinements, scheduled, now]);
  const talkPeopleCount = talkPeople?.length ?? 0;
  const pendingDraftsCount = pendingDrafts?.length ?? 0;
  // Each view counts what it would show: its own remembered People filter, the one opening it restores.
  const lensCounts = useMemo(() => loading ? null : viewCounts(allChats, listed,
    (lens) => lens === filters.state ? filters.type : store.byLens[lens]?.type ?? DEFAULT_INBOX_FILTERS.type,
    talkPeopleCount, pendingDraftsCount),
  [loading, allChats, listed, filters.state, filters.type, store.byLens, talkPeopleCount, pendingDraftsCount]);
  // Every badge counts unread conversations as the default inbox shows them, whatever view or filter is on screen.
  useAppBadge(loading ? undefined : listCounts(listed, DEFAULT_INBOX_FILTERS.type).unread);
  // A tab lists email threads too. Search leaves them to its "in Mail" link.
  const universe = isTab(filters.state) && !search.query.trim() ? listed : allChats;
  // Searching looks past the sitting, and clearing the search returns to it.
  const sitting = search.active ? null : catchUp;
  const sittingOver = sitting !== null && sitting.done.size === sitting.items.length;
  // Explicitly memoised: full passes over every conversation, plus a per-chat
  // participant scan while searching.
  const deskModel = useMemo(
    () => sitting
      ? listModel(sittingOver ? [] : sitting.items.flatMap(({ conversationId }) => listed.find((chat) => chat.conversationId === conversationId) ?? []))
      : deriveInboxModel(universe, filters, search.query, search.deepMatches, browseIds, refine, talkPeople, held, pendingDrafts),
    [sitting, sittingOver, listed, universe, filters, search.query, search.deepMatches, browseIds, refine, talkPeople, held, pendingDrafts],
  );
  const talkPeopleTotal = filters.state === "talk" && includeTalkPeople(filters.type) ? talkPeopleCount : 0;
  const talkPeopleShowing = filters.state === "talk" && includeTalkPeople(filters.type, refine) ? talkPeopleCount : 0;
  const pendingDraftsTotal = filters.state === "drafts" && includePendingDrafts(filters.type) ? pendingDraftsCount : 0;
  const pendingDraftsShowing = filters.state === "drafts" && includePendingDrafts(filters.type, refine) ? pendingDraftsCount : 0;
  // The lens as Also include widens it, before the narrowing controls, so what shows never outnumbers it.
  const lensTotal = useMemo(
    () => filterInbox(universe, filters, "", undefined, browseIds, { ...refine, refinements: { ...DEFAULT_REFINEMENTS, include: refine.refinements.include } }).length + talkPeopleTotal + pendingDraftsTotal,
    [universe, filters, browseIds, refine, talkPeopleTotal, pendingDraftsTotal]);
  const lensShowing = deskModel.listChats.length + talkPeopleShowing + pendingDraftsShowing;
  // Only passed to ConversationFiltersPanel; skipping until the popover opens avoids 8 O(N) scans on cold boot.
  const toggleCounts = useMemo(
    () => filterMounted ? checkboxCounts(universe, filters, browseIds, refine) : EMPTY_TOGGLE_COUNTS,
    [filterMounted, universe, filters, browseIds, refine],
  );
  const tags = useMemo(() => (filterMounted ? tagsInUse(allChats) : EMPTY_LIST), [filterMounted, allChats]);
  const platforms = useMemo(() => (filterMounted ? platformsInUse(universe) : EMPTY_LIST), [filterMounted, universe]);
  const { isAuthenticated } = useConvexAuth();
  const accounts = useQuery(accountsApi.listAccounts, isAuthenticated ? {} : "skip");
  const personalMail = useMemo(() => new Set((accounts ?? []).flatMap((account) => account.gmailApp === "personal" ? [account._id as string] : [])), [accounts]);
  const chips = activeChips(filters, refinements);
  const lensLabel = viewOf(filters.state).label;
  const clearAll = useCallback(() => {
    setLensFilters(filters.state, { type: DEFAULT_INBOX_FILTERS.type, refinements: DEFAULT_REFINEMENTS });
    onFiltersChange({ ...filters, type: DEFAULT_INBOX_FILTERS.type });
  }, [filters, onFiltersChange]);
  const removeChip = useCallback((chip: (typeof chips)[number]) => {
    const next = chip.remove(filters, refinements);
    setLensFilters(filters.state, { type: next.filters.type, refinements: next.refinements });
    if (next.filters.type !== filters.type) onFiltersChange(next.filters);
  }, [filters, refinements, onFiltersChange]);
  const glide = useSyncExternalStore(subscribeListMode, isListMode, () => false);
  // Glide follows the keyboard; a pointer click inside it must not leave the ring behind.
  const keyboardNav = useSyncExternalStore(subscribeKeyboardDriven, keyboardDriven, () => false);

  // A row that leaves the view (settle, swipe, a reply landing) stays in its slot and collapses
  // on smooth while the rows below close the gap. Switching lens or query cuts as before.
  // Tracked during render, not in an effect, so the row is never missing for a frame.
  // Section rows ride the same path, so an emptied age group folds away with its last row.
  const modelRows = deskModel.rows;
  const viewKey = sitting ? `catch-up|${sitting.items[0]?.conversationId}|${sittingOver}` : search.viewKey;
  const [seen, setSeen] = useState<{
    viewKey: string;
    rows: readonly InboxRow[];
    leaving: ReadonlyMap<string, LeavingRow<InboxRow>>;
  }>({ viewKey, rows: modelRows, leaving: new Map() });
  if (seen.viewKey !== viewKey || seen.rows !== modelRows) {
    setSeen({
      viewKey,
      rows: modelRows,
      leaving: seen.viewKey === viewKey ? nextLeaving(seen.rows, modelRows, seen.leaving, rowKey) : new Map(),
    });
  }
  const leaving = seen.leaving;
  const rows = useMemo(() => withLeaving(modelRows, leaving, rowKey), [modelRows, leaving]);
  // j/k scroll by rendered index, and a row still folding away sits in the list ahead of the ones after it.
  const keyboardModel = useMemo(() => {
    if (leaving.size === 0) return deskModel;
    const at = new Map(rows.map((row, index) => [rowKey(row), index]));
    return { ...deskModel, navigationEntries: deskModel.navigationEntries.map((entry) => ({ ...entry, index: at.get(rowKey(deskModel.rows[entry.index]!)) ?? entry.index })) };
  }, [deskModel, rows, leaving]);
  // The thread's "2 of 41" and auto-advance read the order this list renders.
  useEffect(() => publishRenderedOrder(deskModel.listChats), [deskModel.listChats]);
  useEffect(() => () => publishRenderedOrder(null), []);
  const dropLeaving = useCallback((key: string): void => {
    setSeen((current) => (current.leaving.has(key) ? { ...current, leaving: withoutLeaving(current.leaving, key) } : current));
  }, []);

  // All imperative list scrolling (glide pinning, view resets, reorder
  // recovery) and the synthetic thumb live in the viewport hook.
  const listRef = useRef<ConversationListHandle>(null);
  const viewport = useConversationListViewport({
    renderedChats: deskModel.listChats,
    chromeHeight: topBarH,
    viewKey,
    listRef,
  });

  // FlashList's cell memo compares renderItem by identity, so a fresh arrow here
  // re-renders every mounted row on every render of this pane.
  // One person's second number or email reads as a duplicate row without its handle.
  const [naming] = useState(() => sharedBy((chat: ChatSummary) => chat.conversationId, namingOf));
  const namings = useSameList(useMemo(() => allChats.map(naming), [allChats, naming]));
  const handles = useMemo(() => disambiguators(namings), [namings]);
  const renderRow = useCallback(
    ({ item: row }: { item: InboxRow }) => (
      <InboxCell
        row={row}
        gone={leaving.has(row.key)}
        onCollapsed={dropLeaving}
        labelColor={theme.textTertiary}
        handle={row.kind === "chat" ? handles.get(row.chat.conversationId) : undefined}
        personal={row.kind === "chat" && row.chat.route.accountId !== null && personalMail.has(row.chat.route.accountId)}
        selected={wide && (row.kind === "chat" ? selectedId === row.chat.conversationId : row.kind === "talk-person" ? selectedTalkPersonId === row.person.personId : false)}
        keyboardFocused={row.kind === "chat" && wide && glide && keyboardNav && selectedId === row.chat.conversationId}
        pick={ticked === null || row.kind !== "chat" ? undefined : pickOf(row.chat, ticked)}
        onPick={togglePick}
        onOpen={onOpenChat}
        onOpenTalkPerson={onOpenTalkPerson}
        onOpenPendingDraft={onOpenPendingDraft}
        agentLens={filters.state === "agents"}
        talkLens={filters.state === "talk"}
        boldUnread={filters.state === "unresponded" || filters.state === "unread"}
        done={row.kind === "chat" && sitting?.done.has(row.chat.conversationId) === true}
        markUnanswered={filters.state === "all" && !sitting}
        swipeTomorrow={filters.state === "unresponded"}
      />
    ),
    [theme.textTertiary, leaving, dropLeaving, handles, personalMail, wide, glide, keyboardNav, selectedId, selectedTalkPersonId, onOpenChat, onOpenTalkPerson, onOpenPendingDraft, filters.state, sitting, ticked, togglePick],
  );
  // Unanswered and Unread show what happened and the next step once they empty; other views say
  // their own line, and a search or a filter the plain one.
  const narrowed = search.query !== "" || chips.length > 0;
  const emptyText = search.active ? emptySearchText(search.deepSearch, offline) : narrowed ? "No conversations" : viewOf(filters.state).empty;
  const emptyLens = !narrowed && (filters.state === "unresponded" || filters.state === "unread") ? filters.state : null;

  useConversationListKeyboard({
    enabled: wide,
    model: keyboardModel,
    selectedId,
    viewport,
    clear: () => {
      if (!ticked) return search.clear();
      setPicked(null);
      return true;
    },
    onOpenChat,
    onPreviewChat,
  });

  const unregisterSearch = useRef<(() => void) | null>(null);
  const searchInputRef = useCallback((node: TextInput | null): undefined => {
    unregisterSearch.current?.();
    unregisterSearch.current = node ? registerFocusTarget("list-search", () => node) : null;
  }, []);

  const searchField = (
    <SidebarSearchField
      value={search.query}
      accessibilityLabel="Search conversations and messages"
      inputRef={searchInputRef}
      onUnmount={search.cancelDeepSearch}
      onChangeText={search.setQuery}
      onClear={() => search.clear()}
      shortcut={shortcutFor("list.focusSearch")}
    />
  );

  const filterButton = (
    <View>
      <ChromeIconButton
        ref={filterBtnRef}
        hugeIcon={Menu08Icon}
        accessibilityLabel={chips.length > 0 ? `Filter conversations, ${chips.length} active` : "Filter conversations"}
        onPress={openFilters}
      />
      {chips.length > 0 ? (
        <View pointerEvents="none" style={[styles.badge, { backgroundColor: theme.text, borderColor: theme.popBg }]}>
          <Text style={[styles.badgeText, { color: theme.popBg }]}>{chips.length}</Text>
        </View>
      ) : null}
    </View>
  );
  const viewTabs = <ViewTabs state={filters.state} counts={lensCounts} onSelect={selectLens} phone={!wide} />;
  // The tabs show the view; this names it for screen readers and the page outline.
  const viewHeading = <Text accessibilityRole="header" style={styles.visuallyHidden}>{desktopInboxTitle(filters)}</Text>;
  const targets = ticked ? deskModel.listChats.flatMap((chat) => pickOf(chat, ticked) === "on" && chat.lastMessage ? [{ chat, anchor: chat.lastMessage.guid }] : []) : null;
  const actions = (
    <InboxActions
      phone={!wide}
      catchingUp={sitting ? catchUpTitle(sitting) : null}
      onCatchUp={() => {
        search.clear();
        onCatchUp();
      }}
      onLeaveCatchUp={sittingOver ? null : onLeaveCatchUp}
      selected={targets ? targets.length : null}
      canSelect={canSelect}
      onSelect={() => setPicked(new Map())}
      onCancelSelect={() => setPicked(null)}
      onSettleSelected={() => {
        if (targets) onSettleMany(targets);
        setPicked(null);
      }}
    />
  );
  const newButton = <ChromeIconButton hugeIcon={PencilEdit02Icon} accessibilityLabel="New message" onPress={onNewMessage} />;
  const chrome = wide ? (
    <SidebarHeader
      testID="triage-queue-header"
      search={searchField}
      actions={
        <>
          {filterButton}
          {newButton}
        </>
      }
      below={
        <>
          {viewHeading}
          {viewTabs}
          {actions}
        </>
      }
    />
  ) : (
    <SidebarChrome tabs={<>{viewHeading}{viewTabs}</>} actions={<>{filterButton}{newButton}</>} below={actions} />
  );

  const listHeader = (
    <View
      style={{
        // The header owns the chrome offset on web so search/top items clear the frosted bar.
        paddingTop: Platform.OS === "web" ? topBarH : 0,
      }}
    >
      <OfflineBar offline={offline} behind={behind} empty={allChats.length === 0} />
      {!wide && (
        <View testID="phone-list-header">
          <View style={styles.phoneSearch}>{searchField}</View>
        </View>
      )}
      {search.active && search.mailMatches > 0 ? (
        <Pressable
          accessibilityRole="link"
          onPress={() => router.push({ pathname: "/search", params: { query: search.normalizedQuery } })}
          style={({ hovered }: { hovered?: boolean }) => [styles.mailMatches, hovered && { backgroundColor: theme.rowHover }]}
        >
          <Text style={[styles.lensNote, { color: theme.textSecondary, fontSize: type.secondary }]}>
            {search.mailMatches} {search.mailMatches === 1 ? "match" : "matches"} in Mail →
          </Text>
        </Pressable>
      ) : null}
      {!search.active && !sitting ? (
        <FilterChipRow
          chips={chips}
          views={store.views}
          phone={!wide}
          countLine={`${lensShowing} of ${lensTotal} match`}
          onRemove={removeChip}
          onClearAll={clearAll}
          onOpenView={openView}
          onDeleteView={(view) => deleteView(view.id)}
        />
      ) : null}
    </View>
  );

  const listEmpty = loading ? (
    <SkeletonList />
  ) : sitting ? (
    <CatchUpDonePanel empty={sitting.items.length === 0} onNextFive={onCatchUp} onLeave={onLeaveCatchUp} />
  ) : emptyLens ? (
    <EmptyLens
      lens={emptyLens}
      chats={listed}
      counts={{ unresponded: lensCounts?.unresponded ?? 0 }}
      now={Date.now()}
      onOpenChat={(chat) => {
        onOpenChat(chat);
        requestFocus("composer");
      }}
      onSeeAllWaiting={() => selectLens("waiting")}
      onGoToNeedsReply={() => selectLens("unresponded")}
    />
  ) : emptyText ? (
    <View style={styles.empty}>
      <Text style={[styles.emptyText, { color: theme.textSecondary }]}>{emptyText}</Text>
    </View>
  ) : null;

  const listContentStyle = {
    paddingTop: Platform.OS === "web" ? 0 : topBarH,
    // The phone's floating tab bar covers the last rows otherwise.
    paddingBottom: wide ? 12 : PHONE_TAB_BAR_CLEARANCE,
    paddingHorizontal: TriageGeometry.listGutter,
  };

  const pane = (
    <SidebarFrame
      chrome={chrome}
      footer={wide ? <SidebarFooter workspace="messages" /> : null}
      thumb={<SyntheticScrollThumb state={viewport.thumb} />}
    >
      {/* Filters ride the list header, passing behind the glass top bar.
          Wide search is sticky chrome. */}
      {Platform.OS === "web" ? (
        <MacConversationList
          testID="conversation-list-scroll"
          ref={listRef as never}
          data={loading ? EMPTY_LIST : rows}
          keyExtractor={rowKey}
          estimateItemHeight={estimateInboxRowHeight}
          contentContainerStyle={listContentStyle}
          onLayout={(e) => viewport.onLayout(e.nativeEvent.layout.height)}
          onScroll={viewport.onScroll}
          onViewableItemsChanged={viewport.onViewableItemsChanged}
          ListHeaderComponent={listHeader}
          ListEmptyComponent={listEmpty}
          renderItem={renderRow}
        />
      ) : (
        <NativeFlashList
          testID="conversation-list-scroll"
          // FlashListRef and MacConversationListHandle share scrollToOffset / scrollToIndex.
          ref={listRef as never}
          data={loading ? [] : rows}
          keyExtractor={rowKey}
          getItemType={(row: InboxRow) => row.kind}
          drawDistance={1500}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          viewabilityConfig={viewport.viewabilityConfig}
          onViewableItemsChanged={viewport.onViewableItemsChanged}
          contentContainerStyle={listContentStyle}
          automaticallyAdjustContentInsets={iosMobile ? false : undefined}
          automaticallyAdjustsScrollIndicatorInsets={iosMobile ? false : undefined}
          contentInsetAdjustmentBehavior={iosMobile ? "never" : undefined}
          showsVerticalScrollIndicator={false}
          onLayout={(e) => viewport.onLayout(e.nativeEvent.layout.height)}
          onScroll={viewport.onScroll}
          scrollEventThrottle={16}
          ListHeaderComponent={listHeader}
          ListEmptyComponent={listEmpty}
          renderItem={renderRow}
        />
      )}
      {filterMounted && (
        <ConversationFiltersPanel
          visible={filterOpen}
          onClose={() => setFilterOpen(false)}
          anchor={filterAnchor}
          type={filters.type}
          refinements={refinements}
          onTypeChange={setType}
          onRefinementsChange={setRefinements}
          onClearAll={clearAll}
          onSaveView={() => saveView({ name: viewName(filters, refinements), state: filters.state, type: filters.type, refinements })}
          tags={tags}
          platforms={platforms}
          counts={toggleCounts}
          showing={lensShowing}
          total={lensTotal}
          lensLabel={lensLabel}
        />
      )}
    </SidebarFrame>
  );
  return pane;
}

/** A row's box: nothing where there is nothing to settle, and empty again once a newer message arrives. */
const pickOf = (chat: ChatSummary, ticked: ReadonlyMap<ConversationId, string>): RowPick =>
  settleActionFor(chat) !== "settle" || !chat.lastMessage ? "none" : ticked.get(chat.conversationId) === chat.lastMessage.guid ? "on" : "off";

/** "Catch up, 2 of 5": the one the sitting is on. Only the name once it is over. */
function catchUpTitle({ items, done }: CatchUp): string {
  return done.size === items.length ? "Catch up" : `Catch up, ${done.size + 1} of ${items.length}`;
}

/**
 * One list cell. Memoized with primitive props so a click or a lens switch re-renders only the
 * cells whose row, selection or leave state changed, not all ~700 mounted ones.
 */
const InboxCell = memo(function InboxCell({ row, gone, onCollapsed, labelColor, handle, personal, selected, keyboardFocused, pick, onPick, onOpen, onOpenTalkPerson, onOpenPendingDraft, agentLens, talkLens, boldUnread, done, markUnanswered, swipeTomorrow }: {
  readonly row: InboxRow;
  readonly gone: boolean;
  readonly onCollapsed: (key: string) => void;
  readonly labelColor: string;
  readonly handle: HandleTiebreak | undefined;
  readonly personal: boolean;
  readonly selected: boolean;
  readonly keyboardFocused: boolean;
  readonly pick: RowPick | undefined;
  readonly onPick: (chat: ChatSummary) => void;
  readonly onOpen: (chat: ChatSummary) => void;
  readonly onOpenTalkPerson?: (person: OpenTalkPerson) => void;
  readonly onOpenPendingDraft?: (draft: PendingNewDraft) => void;
  readonly agentLens: boolean;
  readonly talkLens: boolean;
  readonly boldUnread: boolean;
  /** Handled already in this sitting of Catch up. */
  readonly done: boolean;
  readonly markUnanswered: boolean;
  readonly swipeTomorrow: boolean;
}) {
  return (
    // A leaving row ignores input, so a click mid-fold never reopens what was just settled.
    <View pointerEvents={gone ? "none" : "auto"}>
      <Collapse collapsed={gone} onCollapsed={() => onCollapsed(row.key)} rowKey={row.key}>
        {row.kind === "section" ? (
          <View style={styles.group}>
            <Text accessibilityRole="header" style={[styles.groupLabel, { color: labelColor }]}>{row.label}</Text>
            <Text style={[styles.groupCount, { color: labelColor }]}>{row.count}</Text>
          </View>
        ) : row.kind === "talk-person" ? (
          <TalkPersonRow person={row.person} selected={selected} onOpen={onOpenTalkPerson} />
        ) : row.kind === "pending-draft" ? (
          <PendingDraftRow draft={row.draft} onOpen={onOpenPendingDraft} />
        ) : (
          <ChatRow chat={row.chat} handle={handle} personal={personal} selected={selected} keyboardFocused={keyboardFocused} pick={pick} onPick={onPick} onOpen={onOpen} agentLens={agentLens} talkLens={talkLens} boldUnread={boldUnread} done={done} markUnanswered={markUnanswered} swipeTomorrow={swipeTomorrow} leaving={gone} />
        )}
      </Collapse>
    </View>
  );
});

const styles = StyleSheet.create({
  mailMatches: { borderRadius: 8, paddingBottom: 6 },
  visuallyHidden: { height: 1, overflow: "hidden", position: "absolute", width: 1, opacity: 0 },
  phoneSearch: { flexDirection: "row", paddingBottom: 6, paddingHorizontal: 8, paddingTop: 14 },
  lensNote: { fontWeight: "600", paddingHorizontal: 18, paddingTop: 10 },
  group: { flexDirection: "row", justifyContent: "space-between", paddingBottom: 6, paddingHorizontal: 18, paddingTop: 14 },
  groupLabel: { fontSize: 11.5 },
  // Three tabular digits wide, so a count that grows while pages load (9, 42, 261) never moves.
  groupCount: { fontSize: 11.5, fontVariant: ["tabular-nums"], minWidth: "3ch", textAlign: "right" } as object,
  badge: { alignItems: "center", borderRadius: 8, borderWidth: 1.5, height: 16, justifyContent: "center", minWidth: 16, paddingHorizontal: 3, position: "absolute", right: -3, top: -3 },
  badgeText: { fontSize: 10, fontVariant: ["tabular-nums"], fontWeight: "700" },
  empty: {
    alignItems: "center",
    paddingHorizontal: 24,
    paddingTop: 36,
  },
  emptyText: {
    fontSize: 15,
    textAlign: "center",
  },
});

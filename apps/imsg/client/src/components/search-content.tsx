import type { api as convexApi } from "@convex-api";
import { addressesMatch } from "@shared/address";
import { PROFILES } from "@shared/platform-profile";
import type { Contact, ConversationId, Platform } from "@shared/types";
import { useConvexAuth, useQuery } from "convex/react";
import { anyApi } from "convex/server";
import { router } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";

import { ListRow } from "./list-row";
import { SharedList } from "./shared-list";

import { contactsStillMatching, localDirectoryContacts, mergeContacts, searchMessagesFromCopy } from "@/device-copy/search-client";
import { useChatDirectory } from "@/hooks/use-chat-directory";
import { useLayoutMode } from "@/hooks/use-layout-mode";
import { useOffline } from "@/hooks/use-offline";
import { useTheme } from "@/hooks/use-theme";
import { api, type SearchHit } from "@/lib/api";
import { CANT_SEARCH } from "@/lib/conversation-search";
import { createTurns, onSearchOutdated, useCopyStatus, useSideBySideFallenBack } from "@/lib/copy-start";
import { formatListTimestamp } from "@/lib/format";
import { conversationRoute, selectChat } from "@/lib/selection";
import { startWait } from "@/lib/timings";
import { showToast } from "@/lib/toast";

const accountsApi = anyApi.comma.accounts as unknown as typeof convexApi.comma.accounts;
const PAGE_SIZE = 50;
/** How long the typing has to stop before the server is asked. */
const TYPING_PAUSE_MS = 350;
/** How long "Searching…" waits for the server's contacts. Offline they never come. */
const CONTACTS_WAIT_MS = 2_000;

const NO_CONTACTS: Contact[] = [];
const NO_HITS: SearchHit[] = [];

type SearchRow =
  | { kind: "header"; key: string; label: string }
  | { kind: "contact"; key: string; contact: Contact }
  | { kind: "message"; key: string; message: SearchHit };

/** Search UI shared by the mobile route and the desktop overlay panel. */
export function SearchContent({
  initialQuery,
  scopeConversation,
  scopeLabel,
  onClose,
}: {
  initialQuery?: string;
  /** When set, search only this conversation (in-thread search). */
  scopeConversation?: ConversationId;
  scopeLabel?: string;
  onClose: () => void;
}) {
  const theme = useTheme();
  const { wide } = useLayoutMode();
  const [query, setQuery] = useState(initialQuery ?? "");
  const [prevInitialQuery, setPrevInitialQuery] = useState(initialQuery);
  if (initialQuery !== prevInitialQuery) {
    setPrevInitialQuery(initialQuery);
    if (initialQuery !== undefined) setQuery(initialQuery);
  }
  // Each answer carries what it answers, so one is never taken for the answer to newer words.
  const [remote, setRemote] = useState<{ query: string; contacts: Contact[] }>({ query: "", contacts: [] });
  const [answer, setAnswer] = useState<{ key: string; count: number; hits: SearchHit[]; total: number; searched: boolean }>({ key: "", count: 0, hits: [], total: 0, searched: true });
  /** The search the server was asked for, because the copy can't answer it. */
  const [askedServer, setAskedServer] = useState("");
  const offline = useOffline();
  const [pageSize, setPageSize] = useState(PAGE_SIZE);
  const lastContactsQueryRef = useRef("");
  const [turns] = useState(createTurns);
  const directory = useChatDirectory();
  const copyStatus = useCopyStatus();
  const fallenBack = useSideBySideFallenBack();
  const copyReady = copyStatus.filled && !fallenBack;
  const minLength = copyReady ? 1 : 2;
  const { isAuthenticated } = useConvexAuth();
  // Mail is not in the Messages directory, so a connected mailbox offers Gmail by its account.
  const mailbox = useQuery(accountsApi.listAccounts, isAuthenticated && !scopeConversation ? {} : "skip")
    ?.some((account) => account.platform === "gmail" && account.connected);
  // Offered only once there is a second platform to search, and never inside one conversation.
  const platforms = scopeConversation ? []
    : [...new Set([...(directory ?? []).map((chat) => chat.route.platform), ...(mailbox ? ["gmail" as const] : [])])];
  const [platform, setPlatform] = useState<Platform | null>(null);

  const trimmed = query.trim();
  const searchKey = `${trimmed}|${scopeConversation ?? ""}|${platform ?? ""}`;
  const [prevSearchKey, setPrevSearchKey] = useState(searchKey);
  if (searchKey !== prevSearchKey) {
    setPrevSearchKey(searchKey);
    setPageSize(PAGE_SIZE);
  }

  const localContacts = useMemo(
    () => (!scopeConversation && !platform && trimmed.length >= minLength ? localDirectoryContacts(directory, trimmed, 6) : []),
    [directory, scopeConversation, platform, trimmed, minLength],
  );
  const active = trimmed.length >= minLength;
  const wantsContacts = active && !scopeConversation && !platform && trimmed.length >= 2;
  const contactsAnswered = !wantsContacts || remote.query === trimmed;
  const remoteContacts = useMemo(
    () => (!wantsContacts ? NO_CONTACTS : contactsAnswered ? remote.contacts : contactsStillMatching(remote.contacts, trimmed)),
    [wantsContacts, contactsAnswered, remote, trimmed],
  );
  const contacts = useMemo(() => mergeContacts(localContacts, remoteContacts, 6), [localContacts, remoteContacts]);
  // The last answer stays on screen while newer words are searched.
  const cantSearch = active && (answer.key === searchKey ? !answer.searched : askedServer === searchKey && offline);
  const messages = active && !cantSearch ? answer.hits : NO_HITS;
  const total = active && !cantSearch ? answer.total : 0;
  const answered = answer.key === searchKey && answer.count >= pageSize;
  const searching = active && !cantSearch && (!answered || (messages.length === 0 && !contactsAnswered));

  useEffect(() => {
    if (trimmed.length < minLength) {
      lastContactsQueryRef.current = "";
      return;
    }
    // A search still in flight when the query changes lands nothing: an older query never overwrites a newer one.
    let current = true;
    let asked = 0;
    const landed = startWait("search");
    let contactsTimer: ReturnType<typeof setTimeout> | undefined;
    const run = () => {
      const ask = ++asked;
      // Message search runs independently of api.contacts so device-copy hits paint immediately even offline.
      const opts = {
        count: pageSize,
        ...(scopeConversation ? { conversationId: scopeConversation } : platform ? { platform } : {}),
      };
      void searchMessagesFromCopy(trimmed, opts, api.search, () => { if (current && ask === asked) setAskedServer(searchKey); }, turns)
        .then((result) => {
          if (!current || ask !== asked) return;
          setAnswer({ key: searchKey, count: pageSize, hits: result.hits, total: result.total, searched: result.searched });
          landed();
        })
        .catch(() => {
          if (current && ask === asked) setAnswer({ key: searchKey, count: pageSize, hits: [], total: 0, searched: false });
        });
      if (!wantsContacts) {
        lastContactsQueryRef.current = "";
      } else if (lastContactsQueryRef.current !== trimmed) {
        // The copy answers every key by itself. Contacts are the server's, which reads all of them for each search, so
        // they wait until the typing stops.
        clearTimeout(contactsTimer);
        contactsTimer = setTimeout(() => {
          lastContactsQueryRef.current = trimmed;
          const land = (found: Contact[]) => {
            if (lastContactsQueryRef.current === trimmed) setRemote({ query: trimmed, contacts: found.slice(0, 6) });
          };
          const gaveUp = setTimeout(land, CONTACTS_WAIT_MS, []);
          void api.contacts(trimmed).catch(() => []).then((found) => {
            clearTimeout(gaveUp);
            land(found);
          });
        }, copyReady ? TYPING_PAUSE_MS : 0);
      }
    };
    if (copyReady) {
      run();
      const stop = onSearchOutdated(run);
      return () => {
        current = false;
        clearTimeout(contactsTimer);
        stop();
      };
    }
    const handle = setTimeout(run, TYPING_PAUSE_MS);
    return () => {
      current = false;
      clearTimeout(contactsTimer);
      clearTimeout(handle);
    };
  }, [trimmed, searchKey, wantsContacts, minLength, scopeConversation, platform, pageSize, copyReady, turns]);

  const open = (conversationId: ConversationId, name: string) => {
    onClose();
    if (!selectChat({ conversationId, name })) router.push(conversationRoute(conversationId));
  };
  // Counts taps on a contact, and closing: a lookup that lands after either is not opened.
  const taps = useRef(0);
  // Both platforms pass null as it goes. A cleanup returned from here would never run on the web.
  const root = useCallback((node: View | null) => { if (!node) taps.current += 1; }, []);
  const openContact = (contact: Contact) => {
    const tap = ++taps.current;
    // A listed 1:1 opens on the tap; findChat resolves the rest.
    const listed = directory?.find((chat) => !chat.isGroup && chat.participants.length === 1
      && addressesMatch(chat.participants[0]!.address, contact.address));
    if (listed) return open(listed.conversationId, contact.name);
    api
      .findChat(contact.address)
      .then(({ conversationId }) => { if (tap === taps.current) open(conversationId, contact.name); })
      .catch(() => { if (tap === taps.current) showToast(`Couldn't open a chat with ${contact.name}.`); });
  };

  const openMessage = (message: SearchHit) => {
    taps.current += 1;
    onClose();
    if (message.platform === "gmail") {
      // The wide shell opens it in Mail's reader; the phone opens the thread screen.
      router.push(wide ? { pathname: "/mail", params: { thread: message.conversationId } } : conversationRoute(message.conversationId));
      return;
    }
    const jumpTarget = { guid: message.guid, dateCreated: message.dateCreated };
    if (!selectChat({ conversationId: message.conversationId, jumpTarget })) router.push(conversationRoute(message.conversationId, jumpTarget));
  };

  const hasMore = messages.length > 0 && messages.length < total;
  const loadMore = () => {
    if (hasMore && !searching) setPageSize((n) => Math.min(total, n + PAGE_SIZE));
  };

  const rows: SearchRow[] = [
    ...(contacts.length > 0
      ? [
          { kind: "header", key: "h-contacts", label: "Contacts" } as const,
          ...contacts.map(
            (contact) =>
              ({ kind: "contact", key: `c-${contact.address}-${contact.name}`, contact }) as const,
          ),
        ]
      : []),
    ...(messages.length > 0
      ? [
          {
            kind: "header",
            key: "h-messages",
            label: total > messages.length ? `Messages (${messages.length} of ${total})` : "Messages",
          } as const,
          ...messages.map((message) => ({ kind: "message", key: message.guid, message }) as const),
        ]
      : []),
  ];

  return (
    <View ref={root} style={{ flex: 1, backgroundColor: theme.background }}>
      <TextInput
        value={query}
        onChangeText={setQuery}
        placeholder={scopeLabel ? `Search in ${scopeLabel}` : "Search contacts and messages…"}
        placeholderTextColor={theme.textTertiary}
        autoFocus
        style={[styles.input, { color: theme.text, backgroundColor: theme.field }]}
      />
      {platforms.length > 1 && (
        <View accessibilityRole="radiogroup" accessibilityLabel="Search in" style={styles.platforms}>
          {[null, ...platforms].map((value) => {
            const selected = platform === value;
            return (
              <Pressable
                key={value ?? "all"}
                accessibilityRole="radio"
                accessibilityState={{ selected }}
                onPress={() => setPlatform(value)}
                style={[styles.platform, { borderColor: theme.divider }, selected && { backgroundColor: theme.accent, borderColor: theme.accent }]}
              >
                <Text style={[styles.platformLabel, { color: selected ? theme.onAccent : theme.textSecondary }]}>
                  {value ? PROFILES[value].name : "Everywhere"}
                </Text>
              </Pressable>
            );
          })}
        </View>
      )}
      <SharedList
        data={rows}
        keyExtractor={(row) => row.key}
        keyboardShouldPersistTaps="handled"
        onEndReached={loadMore}
        onEndReachedThreshold={0.4}
        ListFooterComponent={
          hasMore ? (
            <Pressable
              accessibilityRole="button"
              onPress={loadMore}
              style={({ hovered, pressed }) => [
                styles.loadMore,
                hovered && !pressed && { backgroundColor: theme.rowHover },
                pressed && { backgroundColor: theme.rowSelected },
              ]}
            >
              <Text style={[styles.loadMoreLabel, { color: theme.accent }]}>
                Show more ({messages.length} of {total})
              </Text>
            </Pressable>
          ) : null
        }
        ListEmptyComponent={
          trimmed.length >= minLength ? (
            searching ? (
              <Text style={[styles.emptyDetail, styles.emptyBlock, { color: theme.textSecondary }]}>Searching…</Text>
            ) : cantSearch ? (
              <View style={styles.emptyBlock}>
                <Text style={[styles.emptyTitle, { color: theme.text }]}>{CANT_SEARCH}</Text>
              </View>
            ) : (
              <View style={styles.emptyBlock}>
                <Text style={[styles.emptyTitle, { color: theme.text }]}>No results for “{query.trim()}”</Text>
                <Text style={[styles.emptyDetail, { color: theme.textSecondary }]}>
                  {scopeLabel ? `Searched every message in ${scopeLabel}.` : "Searched contacts and the text of every message."}
                </Text>
              </View>
            )
          ) : null
        }
        renderItem={({ item }) => {
          if (item.kind === "header") {
            return (
              <Text style={[styles.sectionHeader, { color: theme.textTertiary }]}>
                {item.label}
              </Text>
            );
          }
          if (item.kind === "contact") {
            return (
              <ListRow
                onPress={() => openContact(item.contact)}
                title={item.contact.name}
                subtitle={item.contact.address}
              />
            );
          }
          const m = item.message;
          return (
            <Pressable
              style={({ hovered, pressed }) => [
                styles.row,
                hovered && !pressed && { backgroundColor: theme.rowHover },
                pressed && { backgroundColor: theme.rowSelected },
              ]}
              onPress={() => openMessage(m)}
            >
              <View style={styles.messageTop}>
                <Text style={[styles.rowTitle, { color: theme.text }]}>
                  {m.isFromMe ? "You" : (m.sender?.name ?? m.sender?.address ?? "?")}
                </Text>
                <Text style={[styles.rowSub, { color: theme.textTertiary }]}>
                  {formatListTimestamp(m.dateCreated)}
                </Text>
              </View>
              <Text numberOfLines={2} style={[styles.rowSub, { color: theme.textSecondary }]}>
                {m.text}
              </Text>
            </Pressable>
          );
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  platforms: { flexDirection: "row", gap: 6, marginHorizontal: 16, marginBottom: 6 },
  platform: { borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 10, paddingVertical: 4 },
  platformLabel: { fontSize: 12.5, fontWeight: "600" },
  input: {
    margin: 12,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 15,
  },
  sectionHeader: {
    fontSize: 12,
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 4,
  },
  row: {
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  rowTitle: {
    fontSize: 16,
    fontWeight: "600",
  },
  rowSub: {
    fontSize: 14,
    marginTop: 1,
  },
  messageTop: {
    flexDirection: "row",
    justifyContent: "space-between",
    gap: 8,
  },
  emptyBlock: {
    alignItems: "center",
    gap: 6,
    marginTop: 64,
    paddingHorizontal: 22,
  },
  emptyTitle: {
    fontSize: 13.5,
    fontWeight: "600",
    textAlign: "center",
  },
  emptyDetail: {
    fontSize: 12.5,
    lineHeight: 17.5,
    textAlign: "center",
  },
  loadMore: {
    alignItems: "center",
    paddingVertical: 12,
    paddingHorizontal: 16,
  },
  loadMoreLabel: {
    fontSize: 13.5,
    fontWeight: "600",
  },
});

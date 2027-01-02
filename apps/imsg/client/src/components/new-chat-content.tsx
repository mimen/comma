import Ionicons from "@expo/vector-icons/Ionicons";
import { addressesMatch, formatAddress } from "@shared/address";
import { conversationRoute } from "@shared/imessage";
import type { Contact, ConversationId } from "@shared/types";
import { useQuery } from "convex/react";
import { router } from "expo-router";
import { Fragment, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";

import { ChipField, ComposeSheet, SheetField, SheetFooter, WEB_INPUT } from "@/components/compose-sheet";
import { useAirtableSearch } from "@/hooks/use-airtable-search";
import { useChatDirectory } from "@/hooks/use-chat-directory";
import { useLayoutMode } from "@/hooks/use-layout-mode";
import { useTheme } from "@/hooks/use-theme";
import { api } from "@/lib/api";
import { commaApi, commaDraftsApi } from "@/lib/convex-api";
import { runCommand } from "@/lib/convex-commands";
import { convexClient } from "@/lib/identity";
import type { PendingNewDraft } from "@/lib/inbox-model";
import { messagingCommandError } from "@/lib/messaging-api";
import { afterPaint } from "@/lib/after-paint";

import { composeSections, type ComposeRow } from "@/lib/palette/compose-rows";
import { pendingSends } from "@/lib/pending-sends";
import { conversationRoute as threadHref, selectChat } from "@/lib/selection";
import { showToast } from "@/lib/toast";

import { PersonAvatar } from "./avatar";
import { PaletteListRow, PaletteSectionHeader, paletteStyles, usePaletteCursor } from "./palette/palette-list";

/** Opens a conversation in the shell, or as a route on a phone. */
function show(conversationId: ConversationId, name?: string): void {
  if (!selectChat({ conversationId, ...(name ? { name } : {}) })) router.push(threadHref(conversationId));
}

type PendingDraftLoad = PendingNewDraft | { readonly promotedConversationId: ConversationId } | null | undefined;

/** Subscribes to a pending new-thread draft only when opened via draftId, keeping the non-draft NewChatContent self-contained. */
function PendingDraftBridge({ draftId, onLoad }: { draftId: string; onLoad: (value: PendingDraftLoad) => void }): null {
  const value = useQuery(commaApi.getPendingDraft, { draftId: draftId as never }) as PendingDraftLoad;
  const lastRef = useRef<PendingDraftLoad>(undefined);
  if (lastRef.current !== value) {
    lastRef.current = value;
    queueMicrotask(() => onLoad(value));
  }
  return null;
}

/**
 * New message, on the compose sheet. The To field searches people as you type and its rows replace the body until
 * someone is picked; then the body takes the first message. On the web, arrows rove the rows, Enter adds the selected
 * one from To and sends from the body, and ⇧Enter is a new line.
 */
export function NewChatContent({ onClose, initialContact, draftId, presentation }: {
  onClose: () => void;
  /** Pre-fills the recipient: the person view's "Message" for someone with no thread yet. */
  initialContact?: Contact;
  /** Opens a pending new-thread draft stored in comma_drafts. */
  draftId?: string;
  /** A phone route draws the sheet as its page. */
  presentation?: "overlay" | "screen";
}): React.JSX.Element {
  const theme = useTheme();
  const { wide } = useLayoutMode();
  const [recipients, setRecipients] = useState<Contact[]>(initialContact ? [initialContact] : []);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<{ needle: string; contacts: Contact[] }>({ needle: "", contacts: [] });
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [pendingDraft, setPendingDraft] = useState<PendingNewDraft | null>(null);
  const [pendingMissing, setPendingMissing] = useState(false);
  const [unknownBlockedAddress, setUnknownBlockedAddress] = useState<string | null>(null);
  const [clearingUnknown, setClearingUnknown] = useState(false);
  const hydratedDraftRef = useRef<{ draftId: string; updatedAt: number; text: string } | null>(null);
  const dirtyLocalRef = useRef(false);
  const pendingSaveRef = useRef<{ draftId: string; text: string } | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toRef = useRef<TextInput>(null);
  const bodyRef = useRef<TextInput>(null);
  const directory = useChatDirectory();

  const handlePendingLoad = (value: PendingDraftLoad): void => {
    if (value === undefined) return;
    if (value === null) {
      setPendingDraft(null);
      setPendingMissing(true);
      return;
    }
    if ("promotedConversationId" in value) {
      onClose();
      show(value.promotedConversationId);
      return;
    }
    setPendingMissing(false);
    setPendingDraft(value);
    const prev = hydratedDraftRef.current;
    if (!dirtyLocalRef.current && (prev?.draftId !== value.draftId || prev.updatedAt !== value.updatedAt || prev.text !== value.text)) {
      hydratedDraftRef.current = { draftId: value.draftId, updatedAt: value.updatedAt, text: value.text };
      setRecipients([{ address: value.address, name: value.displayName }]);
      setText(value.text);
    }
  };

  const cancelPendingSave = (): void => {
    if (saveTimerRef.current !== null) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    pendingSaveRef.current = null;
  };

  const handleTextChange = (next: string): void => {
    setText(next);
    if (!draftId || !pendingDraft) return;
    dirtyLocalRef.current = true;
    pendingSaveRef.current = { draftId, text: next };
    if (saveTimerRef.current !== null) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      const queued = pendingSaveRef.current;
      pendingSaveRef.current = null;
      if (queued) convexClient.mutation(commaDraftsApi.setPendingDraft, { draftId: queued.draftId as never, text: queued.text }).catch(() => undefined);
    }, 350);
  };

  const discardPending = (): void => {
    if (!draftId || sending) return;
    cancelPendingSave();
    convexClient.mutation(commaDraftsApi.clearPendingDraft, { draftId: draftId as never })
      .then(() => onClose())
      .catch(() => showToast("Couldn't discard the draft"));
  };

  const needle = query.trim();
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchSeqRef = useRef(0);
  const lastNeedleRef = useRef("");
  const searching = needle.length >= 2 && results.needle !== needle;

  // Unlinked Airtable humans can be added, then land as a recipient, as on the Contacts surfaces.
  const { results: airtableResults, add: addAirtableContact, addingId, search: searchAirtable, cancel: cancelAirtable } = useAirtableSearch((_personId, human) => {
    const address = human.phone ?? human.email;
    if (address) addRecipient({ address, name: human.display_name });
  });

  const sections = useMemo(() => composeSections({
    query,
    recipients,
    directory: directory ?? [],
    contacts: needle.length >= 2 ? results.contacts : [],
    airtable: airtableResults,
  }), [query, recipients, directory, needle, results.contacts, airtableResults]);
  const rows = useMemo(() => sections.flatMap((section) => section.rows), [sections]);
  const cursor = usePaletteCursor(useMemo(() => rows.map((row) => row.key), [rows]));
  const picking = needle !== "" || recipients.length === 0;

  // The last answer stays on screen while the next one loads, so rows never blank between keys;
  // the directory's own matches fill in instantly in the meantime.
  const handleQueryChange = (next: string): void => {
    setQuery(next);
    const nextNeedle = next.trim();
    if (nextNeedle === lastNeedleRef.current) return;
    lastNeedleRef.current = nextNeedle;
    cursor.reset();
    searchAirtable(nextNeedle);
    if (searchTimerRef.current !== null) {
      clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
    const seq = ++searchSeqRef.current;
    if (nextNeedle.length < 2) return;
    searchTimerRef.current = setTimeout(() => {
      searchTimerRef.current = null;
      api.contacts(nextNeedle).then((found) => {
        if (seq === searchSeqRef.current) setResults({ needle: nextNeedle, contacts: found });
      }).catch(() => {
        if (seq === searchSeqRef.current) setResults({ needle: nextNeedle, contacts: [] });
      });
    }, 150);
  };

  const addRecipient = (contact: Contact): void => {
    setRecipients((current) => (current.some((x) => addressesMatch(x.address, contact.address)) ? current : [...current, contact]));
    handleQueryChange("");
    toRef.current?.focus();
  };

  const [only] = recipients;
  const existing = recipients.length === 1 && only ? directory?.find((chat) => !chat.isGroup && conversationRoute(chat).service === "iMessage" &&
    chat.participants.length === 1 && addressesMatch(chat.participants[0]?.address ?? "", only.address)) : undefined;
  const unknownAddress = pendingDraft?.unknownSend ? pendingDraft.address : unknownBlockedAddress;
  const canSend = recipients.length > 0 && text.trim().length > 0 && !sending && !unknownAddress;

  const confirmNotSent = (): void => {
    if (!unknownAddress || clearingUnknown) return;
    setClearingUnknown(true);
    convexClient.mutation(commaDraftsApi.markCreateChatNotSent, { address: unknownAddress })
      .then(() => {
        setUnknownBlockedAddress(null);
      })
      .catch((e: unknown) => showToast(messagingCommandError(e, "Couldn't clear the previous send")))
      .finally(() => setClearingUnknown(false));
  };

  const send = (): void => {
    const body = text.trim();
    if (recipients.length === 0 || body === "" || sending || unknownAddress) return;
    cancelPendingSave();
    setSending(true);
    // Someone with an iMessage thread gets an ordinary send there, so its bubble, Cancel, Retry and failure toast are the
    // composer's, and Retry never repeats a message that may have gone out.
    if (existing) {
      if (draftId) {
        convexClient.mutation(commaDraftsApi.clearPendingDraft, { draftId: draftId as never }).catch(() => undefined);
      }
      pendingSends.send(existing, { text: body }).catch(() => undefined);
      // Mounting the thread costs a long frame; the Sending ring paints first, on the frame of the click.
      afterPaint(() => {
        onClose();
        show(existing.conversationId, existing.displayName);
      });
      return;
    }
    const payload = draftId
      ? { kind: "createChat" as const, addresses: recipients.map((c) => c.address), text: body, service: "auto" as const }
      : { kind: "createChat" as const, addresses: recipients.map((c) => c.address), text: body };
    runCommand(null, payload, draftId ? { pendingDraftId: draftId as never } : undefined)
      .then(({ conversationId }) => {
        onClose();
        if (conversationId) show(conversationId);
      })
      .catch((e: unknown) => {
        const msg = e instanceof Error ? e.message : "";
        if (recipients.length === 1 && only && /may have already gone out/i.test(msg)) {
          setUnknownBlockedAddress(only.address);
        }
        const detail = e instanceof Error ? /"error"\s*:\s*"([^"]+)"/.exec(e.message)?.[1] : undefined;
        showToast(messagingCommandError(e, detail ? `Couldn't start: ${detail.slice(0, 120)}` : e instanceof Error ? `Couldn't start: ${e.message.slice(0, 120)}` : "Couldn't start the conversation"));
      })
      .finally(() => setSending(false));
  };

  const choose = (row: ComposeRow): void => {
    if (row.kind === "airtable") void addAirtableContact(row.human);
    else addRecipient(row.contact);
  };
  /** Enter in To: add the selected row, or move on to the body once someone is picked. */
  const submitTo = (): void => {
    const row = rows[cursor.indexRef.current];
    if (row && needle !== "") return choose(row);
    if (needle === "" && recipients.length > 0) bodyRef.current?.focus();
    else if (row) choose(row);
  };

  const onKey = useEffectEvent((e: KeyboardEvent): void => {
    const inBody = document.activeElement === (bodyRef.current as unknown as Element | null);
    const inTo = document.activeElement === (toRef.current as unknown as Element | null);
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && inTo && picking) {
      e.preventDefault();
      e.stopPropagation();
      cursor.move(e.key === "ArrowDown" ? 1 : -1);
    } else if (e.key === "Enter" && (inTo || (inBody && !e.shiftKey))) {
      e.preventDefault();
      e.stopPropagation();
      if (inBody) send();
      else submitTo();
    }
  });
  useEffect(() => {
    if (Platform.OS === "web") document.addEventListener("keydown", onKey, true);
    return () => {
      if (Platform.OS === "web") document.removeEventListener("keydown", onKey, true);
      if (searchTimerRef.current !== null) {
        clearTimeout(searchTimerRef.current);
        searchTimerRef.current = null;
      }
      if (saveTimerRef.current !== null) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      const queued = pendingSaveRef.current;
      pendingSaveRef.current = null;
      if (queued) {
        convexClient.mutation(commaDraftsApi.setPendingDraft, { draftId: queued.draftId as never, text: queued.text }).catch(() => undefined);
      }
      searchSeqRef.current += 1;
      cancelAirtable();
    };
  }, [cancelAirtable]);

  const lockedPending = draftId !== undefined && pendingDraft !== null;
  let flatIndex = -1;
  return (
    <ComposeSheet title="New message" presentation={presentation} dirty={!lockedPending && text.trim() !== ""} onClose={onClose}>
      {draftId ? <PendingDraftBridge draftId={draftId} onLoad={handlePendingLoad} /> : null}
      {lockedPending ? (
        <>
          <SheetField label="To">
            <View testID="pending-draft-recipient" style={styles.pendingRecipient}>
              <Text numberOfLines={1} style={[styles.pendingName, { color: theme.text }]}>{pendingDraft.displayName}</Text>
              {pendingDraft.formattedAddress !== pendingDraft.displayName ? (
                <Text numberOfLines={1} style={[styles.pendingAddress, { color: theme.textSecondary }]}>{pendingDraft.formattedAddress}</Text>
              ) : null}
              <Text style={[styles.pendingTag, { color: theme.textTertiary }]}>Starts a new thread</Text>
            </View>
          </SheetField>
          {pendingDraft.note ? (
            <View style={[styles.pendingNote, { backgroundColor: theme.field, borderBottomColor: theme.divider }]}>
              <Text style={[styles.pendingNoteText, { color: theme.textSecondary }]}>{pendingDraft.note}</Text>
            </View>
          ) : null}
        </>
      ) : (
        <ChipField
          label="To"
          chips={recipients.map((contact) => ({ key: contact.address, label: contact.name === contact.address ? formatAddress(contact.address) : contact.name }))}
          onRemove={(address) => {
            setRecipients((current) => current.filter((c) => c.address !== address));
            setUnknownBlockedAddress(null);
          }}
          input={{
            ref: toRef,
            value: query,
            onChangeText: handleQueryChange,
            placeholder: recipients.length === 0 ? "Name, number, or email" : "Add another",
            autoFocus: true,
            spellCheck: false,
            // react-native-web reads blurOnSubmit, not submitBehavior; Enter picks and keeps typing.
            blurOnSubmit: false,
            onSubmitEditing: submitTo,
          }}
        />
      )}
      {unknownAddress ? (
        <View testID="unknown-create-chat-banner" style={[styles.unknownBanner, { backgroundColor: theme.field, borderBottomColor: theme.divider }]}>
          <Text style={[styles.unknownText, { color: theme.text }]}>
            Couldn&apos;t confirm whether this message went out. Check Messages before trying again.
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="It was not sent"
            disabled={clearingUnknown}
            onPress={confirmNotSent}
            style={({ hovered }) => [styles.unknownAction, { borderColor: theme.divider, opacity: clearingUnknown ? 0.5 : 1 }, hovered && { backgroundColor: theme.rowHover }]}
          >
            <Text style={[styles.unknownActionText, { color: theme.text }]}>
              {clearingUnknown ? "Clearing…" : "It was not sent"}
            </Text>
          </Pressable>
        </View>
      ) : null}
      {draftId && pendingMissing ? (
        <View style={styles.emptyState}>
          <Text style={[styles.emptyStateText, { color: theme.textSecondary }]}>This draft is no longer available.</Text>
        </View>
      ) : draftId && !pendingDraft ? (
        <View style={styles.emptyState}>
          <Text style={[styles.emptyStateText, { color: theme.textSecondary }]}>Loading draft…</Text>
        </View>
      ) : !lockedPending && picking ? (
        <ScrollView keyboardShouldPersistTaps="handled" style={styles.fill} contentContainerStyle={styles.rows}>
          {sections.map((section) => (
            <Fragment key={section.title}>
              <PaletteSectionHeader title={section.title} />
              {section.rows.map((row) => {
                flatIndex += 1;
                const index = flatIndex;
                const name = row.kind === "airtable" ? row.human.display_name : row.contact.name;
                const address = row.kind === "airtable" ? row.human.phone ?? row.human.email ?? null : row.contact.address;
                const adding = row.kind === "airtable" && addingId === row.human.record_id;
                return (
                  <PaletteListRow
                    key={row.key}
                    paletteKey={row.key}
                    selected={index === cursor.selectedIndex}
                    disabled={adding}
                    onPress={() => choose(row)}
                    onHover={() => cursor.setSelectedIndex(index)}
                  >
                    {row.kind === "raw" ? (
                      <View style={[paletteStyles.iconBadge, { backgroundColor: theme.field }]}>
                        <Ionicons aria-hidden name={address?.includes("@") ? "mail-outline" : "call-outline"} size={14} color={theme.icon} />
                      </View>
                    ) : (
                      <PersonAvatar address={address ?? name} name={name} size={28} />
                    )}
                    <View style={paletteStyles.textCol}>
                      <Text numberOfLines={1} style={[paletteStyles.title, { color: theme.text }]}>
                        {row.kind === "raw" ? formatAddress(row.contact.address) : name}
                      </Text>
                      {row.kind !== "raw" && address && formatAddress(address) !== name ? (
                        <Text numberOfLines={1} style={[paletteStyles.subtitle, { color: theme.textSecondary }]}>{formatAddress(address)}</Text>
                      ) : null}
                    </View>
                    {adding ? <Text style={[paletteStyles.hint, { color: theme.textSecondary }]}>Adding…</Text> : null}
                  </PaletteListRow>
                );
              })}
            </Fragment>
          ))}
          {rows.length === 0 && needle.length >= 2 ? (
            <Text style={[paletteStyles.empty, { color: theme.textSecondary }]}>
              {searching ? "Searching…" : `No one matches “${needle}”. Type a full number or email to start a new conversation.`}
            </Text>
          ) : null}
        </ScrollView>
      ) : (
        <TextInput
          ref={bodyRef}
          accessibilityLabel="Message"
          placeholder="Message"
          placeholderTextColor={theme.textTertiary}
          value={text}
          onChangeText={handleTextChange}
          multiline
          style={[styles.body, { color: theme.text }, WEB_INPUT]}
        />
      )}
      <SheetFooter
        note={existing ? `This continues your conversation with ${existing.displayName}.` : lockedPending ? "Sends via iMessage or SMS when you press Send." : wide ? "↩ to send, ⇧↩ for a new line" : undefined}
        onDiscard={lockedPending ? discardPending : undefined}
        ready={canSend}
        sending={sending}
        onSend={send}
      />
    </ComposeSheet>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  rows: { paddingBottom: 8, paddingHorizontal: 6, paddingTop: 6 },
  body: { flex: 1, fontSize: 14, lineHeight: 21, paddingHorizontal: 16, paddingTop: 12, textAlignVertical: "top" },
  pendingRecipient: { alignItems: "center", flex: 1, flexDirection: "row", flexWrap: "wrap", gap: 6 },
  pendingName: { fontSize: 13.5, fontWeight: "600" },
  pendingAddress: { fontSize: 12.5 },
  pendingTag: { fontSize: 12, fontWeight: "500" },
  pendingNote: { borderBottomWidth: StyleSheet.hairlineWidth, paddingHorizontal: 16, paddingVertical: 8 },
  pendingNoteText: { fontSize: 12.5, lineHeight: 18 },
  unknownBanner: { alignItems: "center", borderBottomWidth: StyleSheet.hairlineWidth, flexDirection: "row", gap: 12, justifyContent: "space-between", paddingHorizontal: 16, paddingVertical: 10 },
  unknownText: { flex: 1, fontSize: 12.5, lineHeight: 18 },
  unknownAction: { borderRadius: 6, borderWidth: 1, paddingHorizontal: 10, paddingVertical: 5 },
  unknownActionText: { fontSize: 12.5, fontWeight: "600" },
  emptyState: { alignItems: "center", flex: 1, justifyContent: "center", padding: 24 },
  emptyStateText: { fontSize: 14 },
});

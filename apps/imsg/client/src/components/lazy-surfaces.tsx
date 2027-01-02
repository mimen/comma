import type { ComponentProps, JSX, ReactNode } from "react";
import { StyleSheet } from "react-native";

import { afterFirstPaint, deferred, page } from "@/components/deferred";
import { OverlayShell } from "@/components/overlay-shell";
import type { RowPan as RowPanComponent } from "@/components/row-pan";
import { loadSharedList } from "@/components/shared-list";
import { WorkspaceFrame } from "@/components/workspace-frame";
import { clearPickRequest } from "@/lib/later";
import { showToast } from "@/lib/toast";

const empty = () => <></>;

/** New message and Forward draw their own sheet over the page, so on a wide window there is no place for them before. */
function SheetPlace({ presentation, onClose, failed, children }: {
  readonly presentation?: "overlay" | "screen";
  readonly onClose: () => void;
  readonly failed: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  "use no memo";
  if (presentation === "screen") return <>{children}</>;
  return <OverlayShell visible={failed} onClose={onClose} cardStyle={styles.sheet}>{children}</OverlayShell>;
}

/**
 * A surface that draws the shared list asks for the list's file in the same moment as for its own, and shows once it has
 * both. Its list is then there on its first frame.
 */
const withList = <T,>(surface: Promise<T>): Promise<T> => Promise.all([surface, loadSharedList()]).then(([loaded]) => loaded);

export const AgentPane = page(() => import("@/components/agent/agent-pane").then((m) => m.AgentPane));
export const ChatInfoContent = page(() => import("@/components/chat-info-content").then((m) => m.ChatInfoContent));
/** Floats over the page with no card of its own, so there is no pane to say anything in. */
export const CommandPalette = deferred(() => import("@/components/command-palette").then((m) => m.CommandPalette), empty);
export const ContactsWorkspace = page(
  () => withList(import("@/components/contacts-workspace")).then((m) => m.ContactsWorkspace),
  ({ wide, children }) => <WorkspaceFrame workspace="contacts" wide={wide}>{children}</WorkspaceFrame>,
);
/** Its own chunk: the Mail list and reader load on the first visit, off the first-visit bundle. */
export const MailWorkspace = page(
  () => withList(import("@/components/mail-workspace")).then((m) => m.MailWorkspace),
  ({ wide, children }) => <WorkspaceFrame workspace="mail" wide={wide}>{children}</WorkspaceFrame>,
);
/** The Mail reader in the Messages pane, for an email row in Unanswered or All. Same chunk as the Mail workspace, without its list. */
export const EmailReader = page(() => import("@/components/mail-workspace").then((m) => m.EmailReader));
const loadTalkPerson = () => import("@/components/conversations/talk-person-detail");
export const TalkPersonDetail = page(() => loadTalkPerson().then((m) => m.TalkPersonDetail));
/** Person-only rows in the To talk to lens. Same chunk as TalkPersonDetail so first visit stays lean. */
export const TalkPersonRow = deferred(
  () => loadTalkPerson().then((m) => m.TalkPersonRow),
  empty,
);
/** New-thread draft rows in the Drafts lens, kept off the first-visit bundle. */
export const PendingDraftRow = deferred(
  () => import("@/components/conversations/pending-draft-row").then((m) => m.PendingDraftRow),
  empty,
);
export const ForwardContent = page(() => withList(import("@/components/forward-content")).then((m) => m.ForwardContent), SheetPlace);
export const NewChatContent = page(() => import("@/components/new-chat-content").then((m) => m.NewChatContent), SheetPlace);
export const PersonContent = page(() => import("@/components/person-content").then((m) => m.PersonContent));
export const ScheduledContent = page(() => import("@/components/scheduled-content").then((m) => m.ScheduledContent));
/** Loaded on first "Pick date…" tap so LaterPicker and ScheduleEditor stay off the first-visit bundle. */
export const LaterPicker = deferred(
  () => import("@/components/later-picker").then((m) => m.LaterPicker),
  empty,
  () => {
    clearPickRequest();
    showToast("Couldn't open date picker. Try again.");
  },
);
export const SearchContent = page(() => withList(import("@/components/search-content")).then((m) => m.SearchContent));
/** A conversation opens right after the list paints, so its chunk preloads right after first paint. */
export const ThreadView = page(() => import("@/components/thread-view").then((m) => m.ThreadView));
afterFirstPaint(() => { void ThreadView.preload().catch(() => undefined); });
export const ThreadBeside = page(() => import("@/components/thread-view").then((m) => m.ThreadBeside));
export const SettingsContent = page(() => import("@/components/settings-content").then((m) => m.SettingsContent));
/** Until the gesture chunk lands a phone row renders still, so the list never waits on swiping. */
export const RowPan = deferred(
  () => import("@/components/row-pan").then((m) => m.RowPan),
  ({ children }: ComponentProps<typeof RowPanComponent>) => <>{children}</>,
);
/** Off the first-visit path: loads on first long-press or right-click. */
export const TapbackTray = deferred(() => import("@/components/tapback-tray").then((m) => m.TapbackTray), empty);
/** Loads on first filter open instead of on cold boot, then stays mounted so close animations finish. */
/** Empty state for Unanswered / Unread once cleared. */
export const EmptyLens = deferred(
  () => import("@/components/empty-lens").then((m) => m.EmptyLens),
  empty,
);
export const ConversationFiltersPanel = deferred(
  () => import("@/components/conversation-filters-panel").then((m) => m.ConversationFiltersPanel),
  empty,
);
export const KeyboardHelp = deferred(() => import("@/components/keyboard-help").then((m) => m.KeyboardHelp), empty);
export const UnknownSenderBanner = deferred(
  () => import("@/components/unknown-sender-banner").then((m) => m.UnknownSenderBanner),
  empty,
);
export const ActionSheetModal = deferred(
  () => import("@/lib/action-sheet-modal").then((m) => m.ActionSheetModal),
  empty,
);
export const LightboxModal = deferred(
  () => import("@/lib/lightbox-modal").then((m) => m.LightboxModal),
  empty,
);
export const ReleaseUpdateBanners = deferred(
  () => import("@/components/release-update-banners").then((m) => m.ReleaseUpdateBanners),
  empty,
  undefined,
  true,
);
/** Dev and fixture only, so it is not preloaded. */
export const UiGallery = page(() => import("@/components/ui-gallery").then((m) => m.UiGallery));

const styles = StyleSheet.create({ sheet: { borderRadius: 16, height: 220, maxWidth: "92%", width: 440 } });

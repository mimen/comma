import { useSyncExternalStore, type ComponentProps, type ComponentType, type JSX } from "react";
import { Platform, StyleSheet, View } from "react-native";

import { ErrorState } from "@/components/empty-state";
import type { RowPan as RowPanComponent } from "@/components/row-pan";
import { clearPickRequest } from "@/lib/later";
import { showToast } from "@/lib/toast";

/**
 * Surfaces off the first-paint path load as their own web chunks. Until the chunk arrives the
 * surface renders an empty view that fills the pane, card or screen it would fill, so nothing
 * around it moves. A plain state update shows it, not Suspense: a lazy boundary inside an overlay
 * portal stayed on its fallback after another lazy surface had loaded.
 */
function afterFirstPaint(run: () => void): void {
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(run, 0)));
  } else {
    setTimeout(run, 0);
  }
}

const fill = () => <View style={styles.fill} />;
const empty = () => <></>;

/**
 * Whether the file never came. If it did come and the page still isn't there, a release took the file away: the server
 * answers a path it doesn't know with the start page, so asking again never helps and a reload does.
 */
const neverCame = (error: unknown): boolean => Platform.OS !== "web" || String(error).includes("Failed to load chunk");

/**
 * A pane or page that fills its place (`fill`) and whose code doesn't come says so there, with a way to load it. What
 * has a fallback of its own (a row, a picker, an overlay) keeps showing that.
 */
export function deferred<P extends object>(
  load: () => Promise<ComponentType<P>>,
  Fallback: (props: P) => JSX.Element = fill,
  onLoadError?: () => void,
  waitForPaint = false,
) {
  let loaded = false;
  let shown: ComponentType<P> = Fallback;
  let pending: Promise<ComponentType<P>> | null = null;
  const listeners = new Set<() => void>();
  const show = (next: ComponentType<P>): void => {
    shown = next;
    for (const listener of listeners) listener();
  };
  const preload = (): Promise<ComponentType<P>> =>
    (pending ??= load().then(
      (Component) => {
        loaded = true;
        show(Component);
        return Component;
      },
      (error: unknown) => {
        pending = null;
        throw error;
      },
    ));
  const start = (): void => {
    if (!loaded) show(Fallback);
    void preload().catch((error: unknown) => {
      onLoadError?.();
      if (Fallback === fill) show(neverCame(error) ? Unreached : Gone);
    });
  };
  const Unreached = (): JSX.Element =>
    <ErrorState title="Couldn't load this page" message="Check your connection, then try again." onRetry={start} />;
  const Gone = (): JSX.Element =>
    <ErrorState title="Couldn't load this page" message="Comma may have been updated since you opened it." action="Reload" onRetry={() => window.location.reload()} />;
  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    if (!loaded) {
      if (waitForPaint) afterFirstPaint(start);
      else start();
    }
    return () => {
      listeners.delete(listener);
    };
  };
  const getSnapshot = (): ComponentType<P> => shown;
  function Deferred(props: P): JSX.Element {
    const Shown = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
    return <Shown {...props} />;
  }
  return Object.assign(Deferred, { preload });
}

export const AgentPane = deferred(() => import("@/components/agent/agent-pane").then((m) => m.AgentPane));
export const ChatInfoContent = deferred(() => import("@/components/chat-info-content").then((m) => m.ChatInfoContent));
/** Floats over the page with no card of its own, so there is no pane to say anything in. */
export const CommandPalette = deferred(() => import("@/components/command-palette").then((m) => m.CommandPalette), empty);
export const ContactsWorkspace = deferred(() => import("@/components/contacts-workspace").then((m) => m.ContactsWorkspace));
/** Its own chunk: the Mail list and reader load on the first visit, off the first-visit bundle. */
export const MailWorkspace = deferred(() => import("@/components/mail-workspace").then((m) => m.MailWorkspace));
/** The Mail reader in the Messages pane, for an email row Today ranks. Same chunk as the Mail workspace. */
export const EmailReader = deferred(() => import("@/components/mail-workspace").then((m) => m.EmailReader));
const loadTalkPerson = () => import("@/components/conversations/talk-person-detail");
export const TalkPersonDetail = deferred(() => loadTalkPerson().then((m) => m.TalkPersonDetail));
/** Person-only rows in the To talk to lens. Same chunk as TalkPersonDetail so first visit stays lean. */
export const TalkPersonRow = deferred(
  () => loadTalkPerson().then((m) => m.TalkPersonRow),
  empty,
);
export const ForwardContent = deferred(() => import("@/components/forward-content").then((m) => m.ForwardContent));
export const NewChatContent = deferred(() => import("@/components/new-chat-content").then((m) => m.NewChatContent));
export const PersonContent = deferred(() => import("@/components/person-content").then((m) => m.PersonContent));
export const ScheduledContent = deferred(() => import("@/components/scheduled-content").then((m) => m.ScheduledContent));
/** Loaded on first "Pick date…" tap so LaterPicker and ScheduleEditor stay off the first-visit bundle. */
export const LaterPicker = deferred(
  () => import("@/components/later-picker").then((m) => m.LaterPicker),
  empty,
  () => {
    clearPickRequest();
    showToast("Couldn't open date picker. Try again.");
  },
);
export const SearchContent = deferred(() => import("@/components/search-content").then((m) => m.SearchContent));
/** A conversation opens right after the list paints, so its chunk preloads right after first paint. */
export const ThreadView = deferred(() => import("@/components/thread-view").then((m) => m.ThreadView));
afterFirstPaint(() => { void ThreadView.preload().catch(() => undefined); });
export const ThreadBeside = deferred(() => import("@/components/thread-view").then((m) => m.ThreadBeside));
export const SettingsContent = deferred(() => import("@/components/settings-content").then((m) => m.SettingsContent));
/** Until the gesture chunk lands a phone row renders still, so the list never waits on swiping. */
export const RowPan = deferred(
  () => import("@/components/row-pan").then((m) => m.RowPan),
  ({ children }: ComponentProps<typeof RowPanComponent>) => <>{children}</>,
);
/** Off the first-visit path: loads on first long-press or right-click. */
export const TapbackTray = deferred(() => import("@/components/tapback-tray").then((m) => m.TapbackTray), empty);
/** Loads on first filter open instead of on cold boot, then stays mounted so close animations finish. */
/** Empty state for To review / Unread once cleared; never shown on the Today first paint. */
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
export const UiGallery = deferred(() => import("@/components/ui-gallery").then((m) => m.UiGallery));

const styles = StyleSheet.create({ fill: { flex: 1 } });

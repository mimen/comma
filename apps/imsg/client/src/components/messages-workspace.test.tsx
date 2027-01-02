import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { ChatSummary } from "@shared/types";
import type { ReactNode } from "react";

import type { OpenTalkPerson } from "@/lib/inbox-model";

if (process.env.COMMA_MESSAGES_WORKSPACE_CHILD !== "1") {
  test("what the workspace hands the rows of its list", async () => {
    const child = Bun.spawn([process.execPath, "test", "--timeout", "30000", import.meta.filename], {
      cwd: import.meta.dir, env: { ...process.env, COMMA_MESSAGES_WORKSPACE_CHILD: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ exit, output: exit ? stdout + stderr : "" }).toEqual({ exit: 0, output: "" });
  }, 60_000);
} else {
  const { JSDOM } = await import("jsdom");
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const dom = new JSDOM("<div id='root'></div>");
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement });
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

  const nothing = () => null;
  const off = () => () => undefined;
  const chats = ["a", "b"].map((id) => ({ conversationId: id, displayName: id, isGroup: false, participants: [], route: { platform: "imessage", accountId: null, imessage: null }, flags: {}, lastMessage: null })) as unknown as ChatSummary[];
  const routes: string[] = [];
  interface Pane { selectedId?: string; selectedTalkPersonId: string | null; onOpenChat: (chat: ChatSummary) => void; onOpenTalkPerson: (person: OpenTalkPerson) => void }
  let pane: Pane;
  const people = [{ personId: "p1" }, { personId: "p2" }] as unknown as OpenTalkPerson[];

  mock.module("react-native", () => ({ Platform: { OS: "web", select: (options: Record<string, unknown>) => options.web ?? options.default }, View: ({ children }: { children?: ReactNode }) => children, StyleSheet: { create: <T,>(styles: T) => styles } }));
  mock.module("react-native-reanimated", () => ({ default: { View: ({ children }: { children?: ReactNode }) => children }, useAnimatedStyle: () => ({}), useReducedMotion: () => true, useSharedValue: (value: number) => ({ value }), withSpring: Number, withTiming: Number }));
  mock.module("expo-router", () => ({ router: { replace: (to: string) => { routes.push(to); }, push: nothing }, usePathname: () => "/", useGlobalSearchParams: () => ({}) }));
  mock.module("convex/react", () => ({ useQuery: () => people }));
  mock.module("@/constants/springs", () => ({ Springs: {} }));
  mock.module("@/components/conversation-list-pane", () => ({ ConversationListPane: (props: Pane) => { pane = props; return null; } }));
  mock.module("@/components/desktop-split", () => ({ DesktopSplit: ({ list }: { list: ReactNode }) => list }));
  mock.module("@/components/empty-state", () => ({ SelectionEmpty: nothing, UnavailableState: nothing }));
  mock.module("@/components/lazy-surfaces", () => ({ EmailReader: nothing, TalkPersonDetail: nothing, ThreadBeside: nothing, ThreadView: nothing, UnknownSenderBanner: nothing }));
  mock.module("@/hooks/use-agent", () => ({ useAgentEnabled: () => false }));
  mock.module("@/hooks/use-chat-directory", () => ({ useConversation: (id: string | null) => id && chats.find((chat) => chat.conversationId === id) }));
  const listed = { chats, allChats: chats, listed: chats, loading: false, error: null, refresh: () => undefined };
  mock.module("@/hooks/use-chats", () => ({ useChats: () => listed }));
  mock.module("@/hooks/use-inbox-mail", () => ({ useInboxMail: () => ({ mail: [] }) }));
  mock.module("@/hooks/use-theme", () => ({ useTheme: () => ({}) }));
  mock.module("@/hooks/use-receive-sound", () => ({ useReceiveSound: nothing }));
  mock.module("@/hooks/use-triage-actions", () => ({ onTriageSettling: off, settleAllChats: async () => undefined, toggleSettleChat: async () => undefined }));
  mock.module("@/hooks/use-queue-position", () => ({ advanceTarget: nothing, publishQueuePosition: nothing, queuePosition: nothing, useRenderedOrder: () => chats }));
  mock.module("@/lib/action-sheet", () => ({ useActionSheet: () => nothing }));
  mock.module("@/lib/agent-pane", () => ({ openAgentPane: nothing }));
  mock.module("@/lib/chat-actions", () => ({ markChatUnread: nothing, undoLastAction: nothing }));
  mock.module("@/lib/later", () => ({ openDeferMenu: nothing, snoozeToTomorrow: nothing }));
  mock.module("@/lib/keyboard/controller", () => ({ getListAdapter: nothing, isListMode: () => false, requestFocus: nothing, runEscapeClosers: () => false, setKeyboardRuntime: nothing, setListMode: nothing }));
  mock.module("@/lib/open-timing", () => ({ markOpenStart: nothing }));
  mock.module("@/lib/palette/saved-views", () => ({ lensFilters: () => ({ type: "all" }) }));
  mock.module("@/lib/selection", () => ({ conversationRoute: (id: string) => `/c/${id}`, onSelectChat: off }));
  mock.module("@/lib/sounds", () => ({ playReceive: nothing }));
  mock.module("@/lib/thread-search", () => ({ openThreadSearch: nothing }));
  mock.module("@/lib/toast", () => ({ showToast: nothing }));

  const { createDesktopShellStore, DesktopShellContext } = await import("./desktop-shell-context");
  const { INITIAL_DESKTOP_SHELL_STATE } = await import("@/lib/desktop-coordinator/reducer");
  const { MessagesWorkspace } = await import("./messages-workspace");

  let store: ReturnType<typeof createDesktopShellStore>;
  let root: ReturnType<typeof createRoot>;
  beforeEach(async () => {
    routes.length = 0;
    store = createDesktopShellStore(INITIAL_DESKTOP_SHELL_STATE);
    const shell = { store, dispatch: store.dispatch, closeTopSurface: () => false, closeUtility: nothing, openHelp: nothing, openPalette: nothing, registerMessagesActions: nothing };
    root = createRoot(document.getElementById("root")!);
    await act(async () => { root.render(createElement(DesktopShellContext.Provider, { value: shell }, createElement(MessagesWorkspace, { active: true, wide: true }))); });
  });
  afterEach(async () => { await act(async () => { root.unmount(); }); });
  const open = async (chat: ChatSummary) => { await act(async () => { pane.onOpenChat(chat); }); };
  const openPerson = async (person: OpenTalkPerson) => { await act(async () => { pane.onOpenTalkPerson(person); }); };
  /** What is open on screen and in the shell, and the address. */
  const now = () => ({ chat: pane.selectedId, shell: store.getState().messages.selection?.conversationId as string | undefined, person: pane.selectedTalkPersonId, at: routes.at(-1) });
  const chat = (id: string) => ({ chat: id, shell: id, person: null, at: `/c/${id}` });
  const person = (id: string) => ({ chat: undefined, shell: undefined, person: id, at: "/" });

  // Each cell of the list is behind a memo, so one new function here draws every mounted row again.
  test("opening a conversation or a person gives the rows no new handlers", async () => {
    const { onOpenChat, onOpenTalkPerson } = pane;
    for (const press of [() => open(chats[0]!), () => open(chats[1]!), () => openPerson(people[0]!), () => open(chats[0]!)]) {
      await press();
      expect(pane.onOpenChat).toBe(onOpenChat);
      expect(pane.onOpenTalkPerson).toBe(onOpenTalkPerson);
    }
    expect(now()).toEqual(chat("a"));
  });

  test("each press acts on what is open at that press", async () => {
    await openPerson(people[0]!);
    expect({ ...now(), routes: routes.length }, "nothing was open, so the address stays").toEqual({ ...person("p1"), at: undefined, routes: 0 });
    await openPerson(people[1]!);
    expect(now().person).toBe("p2");
    await openPerson(people[0]!);
    expect(now().person).toBe("p1");
    await open(chats[0]!);
    expect(now()).toEqual(chat("a"));
    await openPerson(people[1]!);
    expect(now()).toEqual(person("p2"));
    await open(chats[1]!);
    await openPerson(people[0]!);
    expect(now()).toEqual(person("p1"));
    expect(routes).toEqual(["/c/a", "/", "/c/b", "/"]);
  });

  test("two presses before the next draw end on the second", async () => {
    await act(async () => { pane.onOpenChat(chats[0]!); pane.onOpenTalkPerson(people[0]!); });
    expect(now()).toEqual(person("p1"));
    await act(async () => { pane.onOpenTalkPerson(people[1]!); pane.onOpenChat(chats[1]!); });
    expect(now()).toEqual(chat("b"));
    await act(async () => { pane.onOpenTalkPerson(people[0]!); pane.onOpenTalkPerson(people[1]!); });
    expect(now()).toEqual(person("p2"));
  });
}

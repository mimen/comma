import { expect, mock, test } from "bun:test";

/** The New message sheet over the real pendingSends. Module mocks leak across files, so it runs in a process of its own. */
if (process.env.COMMA_NEW_CHAT_CHILD !== "1") {
  test("the New message sheet sends through the outbox", async () => {
    const child = Bun.spawn([process.execPath, "test", "--timeout", "30000", import.meta.filename], {
      cwd: import.meta.dir, env: { ...process.env, COMMA_NEW_CHAT_CHILD: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ exit, output: exit ? stdout + stderr : "" }).toEqual({ exit: 0, output: "" });
  }, 30_000);
} else {
  const { JSDOM } = await import("jsdom");
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { getFunctionName } = await import("convex/server");

  const dom = new JSDOM("<div id='root'></div>");
  Object.assign(globalThis, { window: dom.window, document: dom.window.document });
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

  const Nothing = () => null;
  const Children = ({ children }: { children?: React.ReactNode }) => children;
  let type: (text: string) => void = () => {};
  let press: () => void = () => {};
  mock.module("react-native", () => ({
    Platform: { OS: "ios" }, StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 }, Pressable: Nothing, ScrollView: Nothing, Text: Nothing, View: Nothing,
    TextInput: ({ onChangeText }: { onChangeText: (text: string) => void }) => { type = onChangeText; return null; },
  }));
  mock.module("@expo/vector-icons/Ionicons", () => ({ default: Nothing }));
  mock.module("expo-router", () => ({ router: { push: () => undefined } }));
  mock.module("@/components/compose-sheet", () => ({
    ChipField: Nothing, ComposeSheet: Children, SheetField: Children, WEB_INPUT: {},
    SheetFooter: ({ onSend }: { onSend: () => void }) => { press = onSend; return null; },
  }));
  mock.module("./avatar", () => ({ PersonAvatar: Nothing }));
  mock.module("./palette/palette-list", () => ({
    PaletteListRow: Nothing, PaletteSectionHeader: Nothing, paletteStyles: {},
    usePaletteCursor: () => ({ selectedIndex: 0, setSelectedIndex: () => {}, move: () => {}, reset: () => {}, indexRef: { current: 0 } }),
  }));
  mock.module("@/hooks/use-airtable-search", () => ({ useAirtableSearch: () => ({ results: [], add: async () => {}, addingId: null, search: () => {}, cancel: () => {} }) }));
  mock.module("@/hooks/use-connection", () => ({ useConnection: () => null }));
  mock.module("@/hooks/use-layout-mode", () => ({ useLayoutMode: () => ({ wide: true }) }));
  mock.module("@/hooks/use-theme", () => ({ useTheme: () => ({}) }));
  mock.module("@/lib/api", () => ({ api: {} }));
  mock.module("@/lib/presence-api", () => ({ useRouteStatus: () => null }));
  const opened: string[] = [];
  mock.module("@/lib/selection", () => ({ conversationRoute: () => "/", selectChat: ({ conversationId }: { conversationId: string }) => { opened.push(conversationId); return true; } }));
  mock.module("@/lib/toast", () => ({ showToast: () => {} }));
  const alex = {
    conversationId: "conv-alex", displayName: "Alex Rivera", isGroup: false, participants: [{ address: "+16195550101" }],
    route: { platform: "imessage", accountId: null, imessage: { chatGuid: "iMessage;-;+16195550101" } },
  };
  mock.module("@/hooks/use-chat-directory", () => ({ useChatDirectory: () => [alex] }));

  /** Every command ends unknown: the Mac took it and never said whether it went out. */
  const calls: { name: string; kind?: string; conversationId?: string }[] = [];
  const convexClient = {
    mutation: async (ref: unknown, args: { payload?: { kind: string }; conversationId?: string }) => {
      calls.push({ name: getFunctionName(ref as never), ...(args.payload ? { kind: args.payload.kind } : {}), ...(args.conversationId ? { conversationId: args.conversationId } : {}) });
      return `cmd-${calls.length}`;
    },
    watchQuery: (_ref: unknown, { commandId }: { commandId: string }) => ({
      localQueryResult: () => ({ commandId, clientKey: "key", status: "unknown", updatedAt: 0, error: "No answer" }),
      onUpdate: () => () => undefined,
    }),
    connectionState: () => ({ isWebSocketConnected: true }),
    subscribeToConnectionState: () => () => undefined,
  };
  mock.module("@/lib/identity", () => ({ convexClient }));

  const { pendingSends } = await import("@/lib/pending-sends");
  const { NewChatContent } = await import("./new-chat-content");
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

  async function sendTo(address: string) {
    calls.length = 0;
    opened.length = 0;
    const root = createRoot(document.createElement("div"));
    let closed = 0;
    await act(async () => { root.render(createElement(NewChatContent, { onClose: () => { closed += 1; }, initialContact: { address, name: "Alex Rivera" } as never })); });
    await act(async () => type("Doors at nine"));
    await act(async () => press());
    await settle();
    await act(async () => root.unmount());
    return closed;
  }

  test("to someone with a thread, a send whose outcome is unknown is retried through the double-send check", async () => {
    expect(await sendTo("+16195550101")).toBe(1);
    expect(opened).toEqual(["conv-alex"]);
    const [bubble] = pendingSends.read("conv-alex" as never);
    expect(bubble).toMatchObject({ text: "Doors at nine", sendState: "failed" });
    calls.length = 0;
    await pendingSends.retry("conv-alex" as never, bubble!).catch(() => undefined);
    // retrySend refuses while the first copy may still turn up; a second enqueue would text the person twice.
    expect(calls.map((call) => call.name)).toEqual(["comma/pendingSends:retrySend"]);
  });

  test("to someone new, it still starts a conversation and keeps the sheet open when that fails", async () => {
    expect(await sendTo("+16195550199")).toBe(0);
    expect(opened).toEqual([]);
    expect(calls).toEqual([{ name: "comma/outbox:enqueue", kind: "createChat" }]);
  });
}

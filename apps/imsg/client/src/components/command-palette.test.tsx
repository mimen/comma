import { expect, jest, mock, test } from "bun:test";

/** ⌘K's search over the device copy. Module mocks leak across files, so it runs in a process of its own. */
if (process.env.COMMA_PALETTE_CHILD !== "1") {
  test("the palette's search over the device copy", async () => {
    const child = Bun.spawn([process.execPath, "test", "--timeout", "30000", import.meta.filename], {
      cwd: import.meta.dir, env: { ...process.env, COMMA_PALETTE_CHILD: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ exit, output: exit ? stdout + stderr : "" }).toEqual({ exit: 0, output: "" });
  });
} else {
  const { JSDOM } = await import("jsdom");
  const { act, createElement, useSyncExternalStore } = await import("react");
  const { createRoot } = await import("react-dom/client");
  type CopyLink = import("@/device-copy/link").CopyLink;
  type CopyStatus = import("@/device-copy/port").CopyStatus;

  const dom = new JSDOM("<div id='root'></div>", { pretendToBeVisual: true });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document });
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

  let type!: (query: string) => void;
  const box = ({ children }: { children?: unknown }) => createElement("div", null, typeof children === "function" ? null : children as never);
  const nothing = () => undefined;
  mock.module("react-native", () => ({
    Platform: { OS: "web" }, Pressable: box, ScrollView: box, Text: box, View: box, StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    TextInput: ({ onChangeText }: { onChangeText: (query: string) => void }) => { type = onChangeText; return null; },
  }));
  mock.module("react-native-reanimated", () => ({ default: { View: box }, useAnimatedStyle: () => ({}), useReducedMotion: () => true, useSharedValue: (value: number) => ({ value }), withSpring: (value: number) => value }));
  mock.module("@expo/vector-icons/Ionicons", () => ({ default: () => null }));
  mock.module("expo-router", () => ({ router: { push: nothing, navigate: nothing } }));
  mock.module("convex/react", () => ({ useQuery: nothing }));
  mock.module("@/constants/springs", () => ({ Springs: {} }));
  for (const [name, exports] of Object.entries({
    "@/hooks/use-theme": { useTheme: () => ({}) }, "@/hooks/use-today": { useToday: () => ({}) }, "@/hooks/use-triage-actions": { toggleSettleChat: nothing },
    "@/hooks/use-chat-directory": { useConversation: () => null }, "@/hooks/use-agent-toasts": { openAgentChat: nothing },
    "@/lib/palette/saved-views": { inboxFilterSnapshot: () => ({ views: [] }), setLensFilters: nothing }, "@/lib/settings": { useAgentSettings: () => ({ agentPane: false }) },
    "@/lib/keyboard/controller": { getListAdapter: () => null, runCommand: nothing }, "@/lib/timings": { startWait: () => nothing },
    "./avatar": { ChatAvatar: () => null, PersonAvatar: () => null }, "./service-label": { SourceIcon: () => null },
    "./palette/palette-list": { PaletteListRow: box, PaletteSectionHeader: () => null, paletteStyles: {}, usePaletteCursor: () => ({ reset: nothing, selectedIndex: 0, indexRef: { current: 0 }, setSelectedIndex: nothing }) },
  })) mock.module(name, () => exports);
  let offline = false;
  const network = new Set<() => void>();
  const setOffline = (next: boolean) => act(async () => { offline = next; for (const run of [...network]) run(); });
  mock.module("@/hooks/use-offline", () => ({
    useOffline: () => useSyncExternalStore((run) => { network.add(run); return () => { network.delete(run); }; }, () => offline),
  }));
  let askServer: () => Promise<unknown[]> = async () => [];
  const contactsAsked: string[] = [];
  mock.module("@/lib/api", () => ({ api: { contacts: async (query: string) => { contactsAsked.push(query); return []; } } }));

  const { runtimeForLink, fakeServer } = await import("@/device-copy/fakes");
  const { setCopyRuntimeForTests } = await import("@/lib/copy-start");
  const { CommandPalette } = await import("./command-palette");

  let status: CopyStatus;
  let held: string;
  const listeners = new Set<() => void>();
  const link: CopyLink = {
    ask: async () => ({ value: { rows: [{ guid: held, _id: held, _creationTime: 1, text: held, conversationId: "c-1", dateCreated: 1_000, isFromMe: true, reactions: [], mentions: [], attachmentGuids: [] }], total: 1, conversationIds: ["c-1"] }, complete: true }),
    act: async () => null, settled: async () => undefined, follow: () => nothing, status: () => status,
    onStatus: (run) => { listeners.add(run); return () => { listeners.delete(run); }; },
  };
  const key = (query: string) => act(async () => { type(query); for (let i = 0; i < 8; i++) await Promise.resolve(); });
  const pass = (ms: number) => act(async () => { jest.advanceTimersByTime(ms); });
  const catchUp = (next: string) => act(async () => {
    held = next;
    status = { ...status, caughtUp: true };
    for (const run of [...listeners]) run();
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });

  test("answers again once the copy has caught up, and asks for contacts when the typing stops", async () => {
    // Time passes only where this test lets it. On a busy machine two keys lay so far apart that the typing seemed over.
    jest.useFakeTimers();
    status = { loaded: true, filled: true, caughtUp: false };
    held = "lantern, unsent overnight";
    const server = fakeServer().answers;
    setCopyRuntimeForTests(runtimeForLink(link, { server: { ...server, async search() {
      const rows = await askServer();
      return { value: { rows, total: rows.length, conversationIds: [] }, complete: false };
    } } }));
    const node = dom.window.document.getElementById("root")!;
    const root = createRoot(node);
    await act(async () => {
      root.render(createElement(CommandPalette, { chats: [], onClose: nothing, onOpenChat: nothing, onApplyState: nothing, onApplyType: nothing, onShowHelp: nothing }));
    });
    for (const query of ["la", "lan", "lant", "lantern"]) {
      await pass(100);
      await key(query);
    }
    expect(node.textContent).toContain("unsent overnight");
    await catchUp("lantern, arrived overnight");
    expect(node.textContent).toContain("arrived overnight");
    expect(node.textContent).not.toContain("unsent overnight");
    expect(contactsAsked).toEqual([]);
    await pass(320);
    expect(contactsAsked).toEqual(["lantern"]);
    await act(async () => { root.unmount(); });
    expect(listeners.size, "a closed palette listens to nothing but its runtime").toBe(1);
  });

  test("says that it can't search where nobody can look, and answers by itself once the copy is there", async () => {
    jest.useFakeTimers();
    status = { loaded: true, filled: false, caughtUp: false };
    held = "the lantern";
    askServer = () => new Promise(() => undefined);
    const server = fakeServer().answers;
    setCopyRuntimeForTests(runtimeForLink(link, { server: { ...server, async search() {
      const rows = await askServer();
      return { value: { rows, total: rows.length, conversationIds: [] }, complete: false };
    } } }));
    const node = dom.window.document.getElementById("root")!;
    const root = createRoot(node);
    await act(async () => {
      root.render(createElement(CommandPalette, { chats: [], onClose: nothing, onOpenChat: nothing, onApplyState: nothing, onApplyType: nothing, onShowHelp: nothing }));
    });
    await setOffline(true);
    await key("lantern");
    await pass(300);
    expect(node.textContent).toContain("Can't search right now");
    expect(node.textContent).not.toContain("No results");
    await setOffline(false);
    expect(node.textContent).toContain("Searching");
    await setOffline(true);
    await act(async () => {
      status = { loaded: true, filled: true, caughtUp: false };
      for (const run of [...listeners]) run();
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });
    expect(node.textContent).toContain("the lantern");
    await act(async () => { root.unmount(); });
  });
}

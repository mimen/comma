import { expect, mock, test } from "bun:test";

/** The search screen over the device copy. Module mocks leak across files, so it runs in a process of its own. */
if (process.env.COMMA_SEARCH_SCREEN_CHILD !== "1") {
  test("the search screen over the device copy", async () => {
    const child = Bun.spawn([process.execPath, "test", import.meta.filename], {
      cwd: import.meta.dir, env: { ...process.env, COMMA_SEARCH_SCREEN_CHILD: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ exit, output: exit ? stdout + stderr : "" }).toEqual({ exit: 0, output: "" });
  });
} else {
  const { JSDOM } = await import("jsdom");
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  type CopyLink = import("@/device-copy/link").CopyLink;
  type CopyStatus = import("@/device-copy/port").CopyStatus;

  const dom = new JSDOM("<div id='root'></div>", { pretendToBeVisual: true });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document });
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

  const box = ({ children }: { children?: unknown }) => createElement("div", null, typeof children === "function" ? null : children as never);
  const list = ({ data, renderItem, ListEmptyComponent }: { data: readonly unknown[]; renderItem: (row: { item: unknown }) => unknown; ListEmptyComponent?: unknown }) =>
    createElement("div", null, data.length ? data.map((item, i) => createElement("div", { key: i }, renderItem({ item }) as never)) : ListEmptyComponent as never);
  mock.module("react-native", () => ({
    FlatList: list, Platform: { OS: "web" }, Pressable: box, StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 }, Text: box, TextInput: () => null, View: box,
  }));
  mock.module("./mac-lists/mac-conversation-list", () => ({ MacConversationList: list }));
  mock.module("./list-row", () => ({ ListRow: ({ title }: { title: string }) => createElement("div", null, title) }));
  mock.module("expo-router", () => ({ router: { push: () => undefined } }));
  mock.module("convex/react", () => ({ useConvexAuth: () => ({ isAuthenticated: false }), useQuery: () => undefined }));
  mock.module("@/hooks/use-theme", () => ({ useTheme: () => ({}) }));
  mock.module("@/hooks/use-layout-mode", () => ({ useLayoutMode: () => ({ wide: true }) }));
  mock.module("@/hooks/use-chat-directory", () => ({ useChatDirectory: () => [] }));
  mock.module("@/lib/selection", () => ({ conversationRoute: () => "/", selectChat: () => true }));
  mock.module("@/lib/timings", () => ({ startWait: () => () => undefined }));
  const contactsAsked: string[] = [];
  const searchesAsked: string[] = [];
  mock.module("@/lib/api", () => ({ api: {
    contacts: async (query: string) => { contactsAsked.push(query); return []; },
    search: async (query: string) => { searchesAsked.push(query); return []; },
  } }));

  const { createCopyRuntime } = await import("@/device-copy/boot");
  const { setCopyRuntimeForTests } = await import("@/lib/copy-start");
  const { SearchContent } = await import("./search-content");

  let status: CopyStatus;
  let held: { guid: string; text: string }[];
  const listeners = new Set<() => void>();
  const link: CopyLink = {
    ask: async (question) => {
      const rows = question.ask === "search" ? held.filter((row) => row.text.includes(question.query)) : [];
      return { value: { rows: rows.map((row, i) => ({ ...row, _id: row.guid, _creationTime: i, conversationId: "c-1", dateCreated: 1_000 - i, isFromMe: true, reactions: [], mentions: [], attachmentGuids: [] })), total: rows.length, conversationIds: ["c-1"] }, complete: true };
    },
    act: async () => null,
    follow: () => () => undefined,
    status: () => status,
    onStatus: (run) => { listeners.add(run); return () => { listeners.delete(run); }; },
  };

  async function screen(start: CopyStatus, run: (type: (query: string) => Promise<void>, text: () => string) => Promise<void>) {
    status = start;
    contactsAsked.length = searchesAsked.length = 0;
    setCopyRuntimeForTests(createCopyRuntime(link, null));
    const node = dom.window.document.getElementById("root")!;
    const root = createRoot(node);
    try {
      await run(async (query) => {
        await act(async () => {
          root.render(createElement(SearchContent, { initialQuery: query, onClose: () => undefined }));
          for (let i = 0; i < 6; i++) await Promise.resolve();
        });
      }, () => node.textContent ?? "");
    } finally {
      await act(async () => { root.unmount(); });
    }
  }

  test("asks the server for contacts once the typing stops, not on every key", async () => {
    held = [{ guid: "m-1", text: "the lantern" }];
    await screen({ loaded: true, filled: true, caughtUp: true }, async (type, text) => {
      for (const query of ["l", "la", "lan", "lant", "lante"]) await type(query);
      expect(text()).toContain("the lantern");
      expect(searchesAsked).toEqual([]);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
      expect(contactsAsked).toEqual(["lante"]);
    });
  });

  test("a search typed while the copy is catching up is answered again once it has", async () => {
    held = [{ guid: "m-unsent", text: "lantern, unsent overnight" }];
    await screen({ loaded: true, filled: true, caughtUp: false }, async (type, text) => {
      await type("lantern");
      expect(text()).toContain("unsent overnight");
      await act(async () => {
        held = [{ guid: "m-new", text: "lantern, arrived overnight" }];
        status = { loaded: true, filled: true, caughtUp: true };
        for (const run of [...listeners]) run();
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(text()).toContain("arrived overnight");
      expect(text()).not.toContain("unsent overnight");
    });
  });
}

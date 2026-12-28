import { expect, mock, test } from "bun:test";

/** The search screen over the device copy. Module mocks leak across files, so it runs in a process of its own. */
if (process.env.COMMA_SEARCH_SCREEN_CHILD !== "1") {
  test("the search screen over the device copy", async () => {
    const child = Bun.spawn([process.execPath, "test", "--timeout", "30000", import.meta.filename], {
      cwd: import.meta.dir, env: { ...process.env, COMMA_SEARCH_SCREEN_CHILD: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ exit, output: exit ? stdout + stderr : "" }).toEqual({ exit: 0, output: "" });
  }, 30_000);
} else {
  const { JSDOM } = await import("jsdom");
  const { act, createElement, useSyncExternalStore } = await import("react");
  const { createRoot } = await import("react-dom/client");
  type CopyLink = import("@/device-copy/link").CopyLink;
  type CopyStatus = import("@/device-copy/port").CopyStatus;

  const dom = new JSDOM("<div id='root'></div>", { pretendToBeVisual: true });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document });
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

  /** react-native-web calls a ref with the node and with null, and drops a cleanup it returns. */
  const webRefs = new WeakMap<object, (node: unknown) => void>();
  const asOnWeb = (ref?: (node: unknown) => unknown) => {
    if (!ref) return undefined;
    if (!webRefs.has(ref)) webRefs.set(ref, (node) => { ref(node); });
    return webRefs.get(ref) as never;
  };
  const box = ({ children, onPress, ref }: { children?: unknown; onPress?: () => void; ref?: (node: unknown) => unknown }) => createElement("div", { ref: asOnWeb(ref), onClick: onPress }, typeof children === "function" ? null : children as never);
  const list = ({ data, renderItem, ListEmptyComponent }: { data: readonly unknown[]; renderItem: (row: { item: unknown }) => unknown; ListEmptyComponent?: unknown }) =>
    createElement("div", null, data.length ? data.map((item, i) => createElement("div", { key: i }, renderItem({ item }) as never)) : ListEmptyComponent as never);
  mock.module("react-native", () => ({
    FlatList: list, Platform: { OS: "web" }, Pressable: box, StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 }, Text: box, TextInput: () => null, View: box,
  }));
  mock.module("./mac-lists/mac-conversation-list", () => ({ MacConversationList: list }));
  mock.module("./list-row", () => ({ ListRow: ({ title, onPress }: { title: string; onPress: () => void }) => createElement("div", { onClick: onPress, "data-contact": title }, title) }));
  const opened: string[] = [];
  const toasts: string[] = [];
  mock.module("@/lib/toast", () => ({ showToast: (message: string) => { toasts.push(message); } }));
  mock.module("expo-router", () => ({ router: { push: () => undefined } }));
  mock.module("convex/react", () => ({ useConvexAuth: () => ({ isAuthenticated: false }), useQuery: () => undefined }));
  mock.module("@/hooks/use-theme", () => ({ useTheme: () => ({}) }));
  mock.module("@/hooks/use-layout-mode", () => ({ useLayoutMode: () => ({ wide: true }) }));
  mock.module("@/hooks/use-chat-directory", () => ({ useChatDirectory: () => [] }));
  mock.module("@/lib/selection", () => ({ conversationRoute: () => "/", selectChat: ({ conversationId }: { conversationId: string }) => { opened.push(conversationId); return true; } }));
  mock.module("@/lib/timings", () => ({ startWait: () => () => undefined }));
  let findChat: () => Promise<{ conversationId: string }>;
  let known: { address: string; name: string }[] = [];
  const contactsAsked: string[] = [];
  const searchesAsked: string[] = [];
  let offline = false;
  const network = new Set<() => void>();
  const setOffline = (next: boolean) => act(async () => { offline = next; for (const run of [...network]) run(); });
  mock.module("@/hooks/use-offline", () => ({
    useOffline: () => useSyncExternalStore((run) => { network.add(run); return () => { network.delete(run); }; }, () => offline),
  }));
  let askServer: () => Promise<unknown[]> = async () => [];
  mock.module("@/lib/api", () => ({ api: {
    contacts: async (query: string) => { contactsAsked.push(query); return known; },
    findChat: () => findChat(),
  } }));

  const { runtimeForLink, fakeServer } = await import("@/device-copy/fakes");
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
    act: async () => null, settled: async () => undefined,
    follow: () => () => undefined,
    status: () => status,
    onStatus: (run) => { listeners.add(run); return () => { listeners.delete(run); }; },
  };

  async function screen(start: CopyStatus, run: (type: (query: string) => Promise<void>, text: () => string) => Promise<void>) {
    status = start;
    contactsAsked.length = searchesAsked.length = opened.length = toasts.length = 0;
    const server = fakeServer().answers;
    setCopyRuntimeForTests(runtimeForLink(link, { server: { ...server, async search({ query }) {
      searchesAsked.push(query);
      const rows = await askServer();
      return { value: { rows, total: rows.length, conversationIds: [] }, complete: false };
    } } }));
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

  test("a contact only the server knows stays while more of the name is typed, and goes with the first letter that doesn't fit", async () => {
    held = [];
    known = [{ address: "+15551230001", name: "Zoë Lindqvist" }];
    try {
      await screen({ loaded: true, filled: true, caughtUp: true }, async (type, text) => {
        await type("zo");
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
        expect(contactsAsked).toEqual(["zo"]);
        for (const query of ["zoe", "zoe l", "zoe li"]) {
          await type(query);
          expect(text(), query).toContain("Zoë Lindqvist");
        }
        await type("zoe lo");
        expect(text()).not.toContain("Zoë Lindqvist");
        expect(contactsAsked).toEqual(["zo"]);
      });
    } finally {
      known = [];
    }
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

  const pause = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

  test("never says there are no results before it has looked, with or without the copy", async () => {
    held = [];
    known = [{ address: "dana@example.test", name: "Dana" }];
    for (const filled of [true, false]) {
      await screen({ loaded: true, filled, caughtUp: true }, async (type, text) => {
        await type("dan");
        expect(text()).toContain("Searching");
        await pause(400);
        expect(text()).toContain("Dana");
        await type("danb");
        expect(text(), "the contact went with its words, and the new ones are not answered").toContain("Searching");
        known = [];
        await pause(400);
        expect(text()).toContain("No results");
        known = [{ address: "dana@example.test", name: "Dana" }];
      });
    }
    known = [];
  });

  test("says that it can't search where nobody can look, and answers once somebody can", async () => {
    let land!: (hits: unknown[]) => void;
    askServer = () => new Promise((resolve) => { land = resolve; });
    try {
      await screen({ loaded: true, filled: false, caughtUp: false }, async (type, text) => {
        await setOffline(true);
        await type("lantern");
        await pause(400);
        expect(text()).toContain("Can't search right now");
        expect(text()).not.toContain("No results");
        await setOffline(false);
        expect(text(), "the connection is back, the answer is on its way").toContain("Searching");
        await act(async () => { land([{ guid: "m-srv", conversationId: "c-1", dateCreated: 1, text: "the lantern", isFromMe: true }]); for (let i = 0; i < 6; i++) await Promise.resolve(); });
        expect(text()).toContain("the lantern");
        askServer = async () => { throw new Error("the server failed"); };
        await type("lanterns");
        await pause(400);
        expect(text()).toContain("Can't search right now");
        expect(text(), "what answered the words before is gone").not.toContain("the lantern");
      });
      // A copy that can answer does, also without a connection.
      held = [];
      await screen({ loaded: true, filled: true, caughtUp: false }, async (type, text) => {
        await setOffline(true);
        await type("lantern");
        await pause(2_500);
        expect(text()).toContain("No results");
        expect(searchesAsked).toEqual([]);
      });
    } finally {
      askServer = async () => [];
      await setOffline(false);
    }
  });

  test("backspacing to too few letters stops searching", async () => {
    await screen({ loaded: true, filled: false, caughtUp: false }, async (type, text) => {
      await type("dan");
      await type("d");
      await pause(400);
      expect(text()).toBe("");
    });
  });

  test("a contact whose chat can't be found says so, and one found after Search closed opens nothing", async () => {
    held = [];
    known = [{ address: "dana@example.test", name: "Dana" }];
    const tapDana = () => act(async () => { dom.window.document.querySelector<HTMLElement>("[data-contact]")!.click(); await Promise.resolve(); });
    let land!: (found: { conversationId: string }) => void;
    await screen({ loaded: true, filled: true, caughtUp: true }, async (type) => {
      await type("dan");
      await pause(400);
      findChat = async () => { throw new Error("offline"); };
      await tapDana();
      expect(toasts).toEqual(["Couldn't open a chat with Dana."]);
      findChat = () => new Promise((resolve) => { land = resolve; });
      await tapDana();
    });
    await act(async () => { land({ conversationId: "c-late" }); await Promise.resolve(); });
    expect(opened).toEqual([]);
    known = [];
  });
}

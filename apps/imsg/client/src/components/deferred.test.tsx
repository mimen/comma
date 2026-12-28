import { expect, jest, mock, test } from "bun:test";
import type { ComponentType, ReactNode } from "react";

// Its own process: the stand-ins below would reach every test file that ran after this one.
if (process.env.COMMA_DEFERRED_CHILD !== "1") {
  test("a pane whose code doesn't come says so and can be loaded again", async () => {
    const child = Bun.spawn([process.execPath, "test", "--timeout", "30000", import.meta.filename], {
      cwd: import.meta.dir, env: { ...process.env, COMMA_DEFERRED_CHILD: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ exit, output: exit ? stdout + stderr : "" }).toEqual({ exit: 0, output: "" });
  }, 30_000);
} else {
  const { JSDOM } = await import("jsdom");
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const dom = new JSDOM("<div id='root'></div>");
  let reloads = 0;
  Object.assign(globalThis, { document: dom.window.document, window: { location: { reload: () => { reloads++; } } } });
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

  const Host = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
  const Button = ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) => createElement("button", { onClick: onPress }, children);
  mock.module("react-native", () => ({
    View: Host, Text: Host, Pressable: Button, ActivityIndicator: () => null, Platform: { OS: "web" },
    StyleSheet: { create: <T,>(styles: T) => styles },
  }));
  mock.module("@expo/vector-icons/Ionicons", () => ({ default: () => null }));
  mock.module("@/hooks/use-theme", () => ({ useTheme: () => ({}) }));
  mock.module("@/hooks/use-triage-theme", () => ({ useTriageTheme: () => ({}) }));
  mock.module("@/hooks/use-type", () => ({ useType: () => ({}) }));
  mock.module("@/constants/theme", () => ({ Spacing: { two: 8 } }));
  /** How often every file that hasn't come was given up, so that the next to ask makes new requests. */
  let anew = 0;
  mock.module("@/lib/web-router/async-require", () => ({ askAnew: () => { anew++; } }));
  const { COMING, deferred, page } = await import("./deferred");

  const Contacts = () => createElement("p", null, "Everyone you know");
  const OFFLINE = new Error("Failed to load chunk https://comma.test/_expo/contacts.js");
  /** The server answers a file a release took away with the start page, so it loads and the page isn't in it. */
  const TAKEN_AWAY = new Error("Requiring unknown module \"412\".");

  type Answer = Error | ComponentType | Promise<ComponentType>;
  type Load = () => Promise<ComponentType>;

  /** A page whose code comes or fails as `answers` says, one answer each time it is asked for. `before` runs before it is opened. */
  async function open<T extends ComponentType>(answers: Answer[], surface: (load: Load) => T, before?: (surface: T) => Promise<void>) {
    let asked = 0;
    const Surface = surface(async () => {
      const answer = answers[asked++];
      if (!answer || answer instanceof Error) throw answer ?? new Error("asked too often");
      return await answer;
    });
    const place = document.createElement("div");
    const mount = async () => {
      const root = createRoot(place);
      await act(async () => { root.render(createElement(Surface)); });
      return () => act(async () => { root.unmount(); });
    };
    await before?.(Surface);
    const close = await mount();
    return {
      Surface, says: () => place.textContent ?? "", asked: () => asked, close, reopen: mount,
      press: async (label: string) => {
        const button = [...place.querySelectorAll("button")].find((each) => each.textContent === label);
        if (!button) throw new Error(`no ${label} button in "${place.textContent}"`);
        await act(async () => { button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
      },
    };
  }

  test("code that comes shows, with nothing said", async () => {
    const opened = await open([Contacts], (load) => page(load));
    expect(opened.says()).toBe("Everyone you know");
  });

  test("with the connection gone it says so, and Try again loads it once the connection is back", async () => {
    anew = 0;
    const opened = await open([OFFLINE, OFFLINE, Contacts], (load) => page(load));
    expect({ says: opened.says(), anew }).toEqual({ says: expect.stringContaining("Couldn't load this page"), anew: 0 });
    await opened.press("Try again");
    expect({ says: opened.says(), anew }).toEqual({ says: expect.stringContaining("Couldn't load this page"), anew: 1 });
    await opened.press("Try again");
    expect({ says: opened.says(), anew }).toEqual({ says: "Everyone you know", anew: 2 });
    expect({ asked: opened.asked(), reloads }).toEqual({ asked: 3, reloads: 0 });
  });

  test("code a release took away can't be asked for again, so the button reloads Comma", async () => {
    const opened = await open([TAKEN_AWAY], (load) => page(load));
    expect(opened.says()).toContain("Couldn't load this page");
    await opened.press("Reload");
    expect({ asked: opened.asked(), reloads }).toEqual({ asked: 1, reloads: 1 });
  });

  test("opening it again asks again by itself", async () => {
    const opened = await open([OFFLINE, Contacts], (load) => page(load));
    await opened.close();
    await opened.reopen();
    expect(opened.says()).toBe("Everyone you know");
  });

  test("a row, picker or overlay keeps its own fallback and its own answer to a failure", async () => {
    let told = 0;
    const opened = await open([OFFLINE], (load) => deferred(load, () => createElement("p", null, "a still row"), () => { told++; }));
    expect({ says: opened.says(), told }).toEqual({ says: "a still row", told: 1 });
  });

  /** Lets `ms` pass, with what they set off. */
  const wait = (ms: number) => act(async () => { jest.advanceTimersByTime(ms); });

  test("code that never answers is said after ten seconds. Try again asks anew, and the first to come opens the page", async () => {
    jest.useFakeTimers();
    try {
      const first = Promise.withResolvers<ComponentType>();
      const opened = await open([first.promise, new Promise(() => undefined)], (load) => page(load));
      await wait(9_900);
      expect(opened.says()).toBe("");
      await wait(200);
      expect(opened.says()).toContain("Couldn't load this page");
      expect(opened.says()).toContain("Try again");
      await opened.press("Try again");
      expect({ says: opened.says(), asked: opened.asked() }).toEqual({ says: "", asked: 2 });
      await act(async () => { first.resolve(Contacts); });
      expect(opened.says()).toBe("Everyone you know");
      await wait(20_000);
      expect(opened.says()).toBe("Everyone you know");
    } finally {
      jest.useRealTimers();
    }
  });

  test("code that comes after the message leaves it there, and the next press shows the page without asking again", async () => {
    jest.useFakeTimers();
    try {
      const code = Promise.withResolvers<ComponentType>();
      const opened = await open([code.promise], (load) => page(load));
      await wait(10_100);
      await act(async () => { code.resolve(Contacts); });
      expect(opened.says()).toContain("Couldn't load this page");
      await opened.press("Try again");
      expect({ says: opened.says(), asked: opened.asked() }).toEqual({ says: "Everyone you know", asked: 1 });
    } finally {
      jest.useRealTimers();
    }
  });

  test("the ten seconds count from the press, not from when the code was asked for ahead", async () => {
    jest.useFakeTimers();
    try {
      const silent = () => new Promise<ComponentType>(() => undefined);
      const opened = await open([silent(), silent()], (load) => page(load), async (surface) => {
        void surface.preload();
        await wait(8_000);
      });
      await wait(9_900);
      expect(opened.says()).toBe("");
      await wait(200);
      expect(opened.says()).toContain("Couldn't load this page");
    } finally {
      jest.useRealTimers();
    }
  });

  test("a page left before its code failed doesn't greet the next to open it with the message", async () => {
    jest.useFakeTimers();
    try {
      const opened = await open([new Promise(() => undefined), Contacts], (load) => page(load));
      await wait(5_000);
      await opened.close();
      await wait(6_000);
      expect(opened.Surface.get()).toBe(COMING);
      await opened.reopen();
      expect({ says: opened.says(), asked: opened.asked() }).toEqual({ says: "Everyone you know", asked: 2 });
    } finally {
      jest.useRealTimers();
    }
  });

  test("presses on the same menu fail together, ten seconds after the first, and none of them opens it later", async () => {
    jest.useFakeTimers();
    try {
      const code = Promise.withResolvers<ComponentType>();
      const Menu = deferred(() => code.promise, () => createElement("p", null, "closed"), undefined, true);
      const said: string[] = [];
      const press = (name: string) => { Menu.demand().then(() => said.push(`${name} opened`), () => said.push(`${name} failed`)); };
      press("first");
      await wait(6_000);
      press("second");
      await wait(4_100);
      expect(said).toEqual(["first failed", "second failed"]);
      await act(async () => { code.resolve(Contacts); });
      expect(said).toHaveLength(2);
      press("third");
      await wait(0);
      expect(said.at(-1)).toBe("third opened");
    } finally {
      jest.useRealTimers();
    }
  });

  test("Try again also asks anew for the surface a page is made of", async () => {
    jest.useFakeTimers();
    try {
      const answers = [new Promise<ComponentType>(() => undefined), Promise.resolve(Contacts)];
      const pane = page(() => answers.shift()!);
      const opened = await open([Contacts, Contacts], (load) => page(() => Promise.all([load(), pane.preload()]).then(([screen]) => screen)));
      await wait(10_100);
      await opened.press("Try again");
      expect(opened.says()).toBe("Everyone you know");
    } finally {
      jest.useRealTimers();
    }
  });

  test("the page before it may stay for a second, and no longer once the code came or failed", async () => {
    jest.useFakeTimers();
    try {
      const code = Promise.withResolvers<ComponentType>();
      const { Surface } = await open([code.promise], (load) => page(load));
      expect(Surface.get()).toBe(COMING);
      await wait(1_100);
      expect(Surface.get()).not.toBe(COMING);
      expect(Surface.get().Component).toBeUndefined();
      await act(async () => { code.resolve(Contacts); });
      expect(Surface.get().Component).toBe(Contacts);
      const failed = await open([OFFLINE], (load) => page(load));
      expect(failed.Surface.get()).not.toBe(COMING);
    } finally {
      jest.useRealTimers();
    }
  });

  test("what stands around a page is there before its code, and stays when the code doesn't come", async () => {
    const code = Promise.withResolvers<ComponentType>();
    const opened = await open([code.promise], (load) => page(load, ({ failed, children }) => createElement("section", null, failed ? "sidebar, failed" : "sidebar", children)));
    expect(opened.says()).toBe("sidebar");
    await act(async () => { code.reject(OFFLINE); });
    expect(opened.says()).toContain("sidebar, failedCouldn't load this page");
  });
}
